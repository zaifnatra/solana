#!/usr/bin/env python3
"""Validate a nonsecret cutover evidence bundle. Never connects or deploys."""
import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import ipaddress
import json
from pathlib import Path
import re
import sys

COMMON = {"status", "completed_at", "report"}
BINDING = {"commit", "image", "importer_sha256"}
SCHEMAS = {
    "candidate": BINDING | {"hostname", "cluster_id", "database_host", "database_ipv4",
                             "database_port", "pool_size"},
    "build": COMMON | BINDING,
    "network": COMMON | {"cluster_id", "database_host", "database_ipv4", "database_port",
                         "ca_sha256", "private_dns_verified", "tls_hostname_verified",
                         "trusted_sources_verified", "egress_allowlist_verified",
                         "host_access_blocked", "metrics_unpublished"},
    "backup": COMMON | {"cluster_id", "dump_sha256"},
    "restore": COMMON | {"cluster_id", "dump_sha256", "audit_ok", "duration_seconds"},
    "pitr": COMMON | {"cluster_id", "audit_ok", "rpo_seconds", "duration_seconds"},
    "import_rehearsal": COMMON | BINDING | {"production_backup_sha256", "audit_ok",
                                           "duration_seconds", "production_backup_copy"},
    "smoke": COMMON | BINDING | {"disposable_database", "passed"},
    "monitoring": COMMON | {"hostname", "started_at", "ended_at", "continuous",
                            "alert_drill_passed"},
    "maintenance": {"starts_at", "ends_at", "announced_at", "operator", "change_reference"},
}
HEX = re.compile(r"[a-f0-9]{64}\Z")
IMAGE = re.compile(r"[a-z0-9][a-z0-9./_-]*@sha256:[a-f0-9]{64}\Z")
HOST = re.compile(r"(?=.{1,253}\Z)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+"
                  r"[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?\Z")
PRIVATE = tuple(ipaddress.ip_network(value) for value in
                ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def timestamp(value):
    if not isinstance(value, str) or not value.endswith("Z"):
        raise ValueError("UTC timestamp required")
    result = datetime.fromisoformat(value[:-1] + "+00:00")
    if result.utcoffset() != timedelta(0):
        raise ValueError("UTC timestamp required")
    return result


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def hostname(value):
    if not matches(HOST, value):
        return False
    return not any(value == suffix or value.endswith("." + suffix) for suffix in
                   ("localhost", "local", "invalid", "test", "example", "example.com",
                    "example.net", "example.org"))


def number(value, minimum, maximum):
    return type(value) is int and minimum <= value <= maximum


def validate(bundle, directory, now=None):
    """Return safe field-only failures. Reports are hashed, never printed or executed."""
    now = now or datetime.now(timezone.utc)
    errors = []

    def require(condition, message):
        if not condition:
            errors.append(message)

    expected = set(SCHEMAS) | {"format"}
    if not isinstance(bundle, dict) or set(bundle) != expected:
        return ["bundle: required sections are missing or unknown fields are present"]
    require(type(bundle["format"]) is int and bundle["format"] == 1, "format: must be 1")
    for section, keys in SCHEMAS.items():
        value = bundle[section]
        require(isinstance(value, dict) and set(value) == keys,
                f"{section}: required fields are missing or unknown fields are present")
    if errors:
        return errors

    candidate = bundle["candidate"]
    require(matches(re.compile(r"[a-f0-9]{40}\Z"), candidate["commit"]),
            "candidate.commit: full lowercase commit SHA required")
    require(matches(IMAGE, candidate["image"]), "candidate.image: immutable image digest required")
    require(matches(HEX, candidate["importer_sha256"]), "candidate.importer_sha256: required")
    require(hostname(candidate["hostname"]), "candidate.hostname: real public hostname required")
    require(hostname(candidate["database_host"]), "candidate.database_host: provider DNS name required")
    require(matches(re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{2,127}\Z"), candidate["cluster_id"]),
            "candidate.cluster_id: nonsecret provider resource ID required")
    try:
        if not isinstance(candidate["database_ipv4"], str):
            raise ValueError("string address required")
        address = ipaddress.IPv4Address(candidate["database_ipv4"])
        require(any(address in subnet for subnet in PRIVATE),
                "candidate.database_ipv4: RFC1918 private address required")
        require(all(address not in ipaddress.ip_network(subnet)
                    for subnet in ("172.30.251.0/24", "172.30.252.0/24")),
                "candidate.database_ipv4: overlaps proxy or database bridge")
    except (ValueError, TypeError):
        errors.append("candidate.database_ipv4: IPv4 address required")
    require(number(candidate["database_port"], 1, 65535), "candidate.database_port: invalid port")
    require(number(candidate["pool_size"], 1, 8), "candidate.pool_size: must be 1-8 (reviewed app role budget)")

    completed = {}
    ages = {"build": 30 * 24, "network": 24, "backup": 26, "restore": 7 * 24,
            "pitr": 90 * 24, "import_rehearsal": 7 * 24, "smoke": 24, "monitoring": 1}
    root = Path(directory).resolve()
    for section, hours in ages.items():
        item = bundle[section]
        require(item["status"] == "passed", f"{section}.status: must be passed")
        try:
            when = timestamp(item["completed_at"])
            completed[section] = when
            require(timedelta(0) <= now - when <= timedelta(hours=hours),
                    f"{section}.completed_at: future or stale evidence")
        except (ValueError, TypeError, OverflowError):
            errors.append(f"{section}.completed_at: UTC timestamp ending in Z required")
        report = item["report"]
        if not isinstance(report, dict) or set(report) != {"path", "sha256"}:
            errors.append(f"{section}.report: relative path and sha256 required")
            continue
        if (not isinstance(report["path"], str) or not report["path"]
                or not matches(HEX, report["sha256"])):
            errors.append(f"{section}.report: invalid path or digest")
            continue
        try:
            relative = Path(report["path"])
            path = (root / relative).resolve()
            if relative.is_absolute() or not path.is_relative_to(root) or not path.is_file():
                raise ValueError("report outside evidence directory or missing")
            size = path.stat().st_size
            if not 0 < size <= 4 * 1024 * 1024:
                raise ValueError("empty or oversized report")
            require(hashlib.sha256(path.read_bytes()).hexdigest() == report["sha256"],
                    f"{section}.report: digest mismatch")
        except (OSError, ValueError, RuntimeError):
            errors.append(f"{section}.report: missing, unsafe, empty or oversized file")

    for section in ("build", "import_rehearsal", "smoke"):
        for field in BINDING:
            require(bundle[section][field] == candidate[field],
                    f"{section}.{field}: does not match candidate")
    for section in ("import_rehearsal", "smoke"):
        if "build" in completed and section in completed:
            require(completed[section] >= completed["build"], f"{section}: predates candidate build")
    for section in ("network", "backup", "restore", "pitr"):
        require(bundle[section]["cluster_id"] == candidate["cluster_id"],
                f"{section}.cluster_id: does not match candidate")
    for field in ("database_host", "database_ipv4", "database_port"):
        require(bundle["network"][field] == candidate[field], f"network.{field}: does not match candidate")
    require(matches(HEX, bundle["network"]["ca_sha256"]), "network.ca_sha256: required")
    for field in ("private_dns_verified", "tls_hostname_verified", "trusted_sources_verified",
                  "egress_allowlist_verified", "host_access_blocked", "metrics_unpublished"):
        require(bundle["network"][field] is True, f"network.{field}: must be true")
    require(matches(HEX, bundle["backup"]["dump_sha256"]), "backup.dump_sha256: required")
    require(bundle["restore"]["dump_sha256"] == bundle["backup"]["dump_sha256"],
            "restore.dump_sha256: must restore the recorded recent backup")
    for section in ("restore", "pitr", "import_rehearsal"):
        require(bundle[section]["audit_ok"] is True, f"{section}.audit_ok: must be true")
        require(number(bundle[section]["duration_seconds"], 1, 14400),
                f"{section}.duration_seconds: must meet 4-hour RTO")
    require(number(bundle["pitr"]["rpo_seconds"], 0, 300), "pitr.rpo_seconds: must meet 5-minute RPO")
    rehearsal = bundle["import_rehearsal"]
    require(matches(HEX, rehearsal["production_backup_sha256"]),
            "import_rehearsal.production_backup_sha256: required")
    require(rehearsal["production_backup_copy"] is True,
            "import_rehearsal.production_backup_copy: a real backup copy is required")
    require(bundle["smoke"]["disposable_database"] is True, "smoke.disposable_database: must be true")
    require(bundle["smoke"]["passed"] is True, "smoke.passed: must be true")
    if "backup" in completed and "restore" in completed:
        require(completed["restore"] >= completed["backup"], "restore: predates recorded backup")

    monitoring = bundle["monitoring"]
    require(monitoring["hostname"] == candidate["hostname"], "monitoring.hostname: does not match candidate")
    require(monitoring["continuous"] is True, "monitoring.continuous: uninterrupted baseline required")
    require(monitoring["alert_drill_passed"] is True, "monitoring.alert_drill_passed: must be true")
    try:
        start, end = timestamp(monitoring["started_at"]), timestamp(monitoring["ended_at"])
        require(end - start >= timedelta(days=7), "monitoring: at least seven continuous days required")
        require(timedelta(0) <= now - end <= timedelta(hours=1), "monitoring.ended_at: future or stale baseline")
        if "monitoring" in completed:
            require(completed["monitoring"] >= end, "monitoring: report predates baseline end")
    except (ValueError, TypeError, OverflowError):
        errors.append("monitoring: valid UTC start and end required")

    maintenance = bundle["maintenance"]
    for field in ("operator", "change_reference"):
        value = maintenance[field]
        require(isinstance(value, str) and 3 <= len(value.strip()) <= 160,
                f"maintenance.{field}: named operator and approved change record required")
    try:
        start, end, announced = (timestamp(maintenance[field]) for field in
                                 ("starts_at", "ends_at", "announced_at"))
        require(end - start == timedelta(minutes=30), "maintenance: exactly 30 minutes required")
        require(now < end and now >= start - timedelta(days=7),
                "maintenance: window expired or more than seven days away")
        require(announced <= min(now, start), "maintenance.announced_at: must already be announced")
        duration = rehearsal["duration_seconds"]
        if number(duration, 1, 1200):
            require(end - max(start, now) >= timedelta(seconds=duration + 600),
                    "maintenance: insufficient remaining time for rehearsed import plus 10-minute reserve")
        require(number(duration, 1, 1200),
                "import_rehearsal.duration_seconds: exceeds 20-minute import budget (10 minutes reserved)")
    except (ValueError, TypeError, OverflowError):
        errors.append("maintenance: valid UTC window and announcement required")
    return errors


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path, help="nonsecret JSON bundle; reports resolve beside it")
    args = parser.parse_args()
    try:
        if args.evidence.stat().st_size > 1024 * 1024:
            raise ValueError("oversized bundle")
        bundle = json.loads(args.evidence.read_text(), object_pairs_hook=unique_object,
                            parse_constant=lambda _: (_ for _ in ()).throw(ValueError("nonfinite number")))
        failures = validate(bundle, args.evidence.parent)
    except (OSError, ValueError, TypeError, RecursionError):
        print("BLOCKED: unreadable or malformed evidence bundle (contents withheld)", file=sys.stderr)
        return 1
    if failures:
        for failure in failures:
            print(f"BLOCKED: {failure}", file=sys.stderr)
        return 1
    print("Evidence checks passed. Operator must verify the reports and perform the maintenance "
          "runbook's final backup, write barrier and pre-write go/no-go. No deployment was performed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
