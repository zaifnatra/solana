#!/usr/bin/env python3
"""Opt-in R2 dump and isolated restore jobs. Never prints subprocess output."""

import argparse
import contextlib
import datetime
import fcntl
import hashlib
import http.server
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from urllib.parse import urlsplit


class JobError(Exception):
    """Only static, non-sensitive diagnostics may be emitted."""


def run(args, *, env=None, timeout=1800):
    try:
        result = subprocess.run(args, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=timeout, check=True)
        return result.stdout
    except (OSError, subprocess.SubprocessError):
        # pg/SDK error text can contain passwords, DSNs or row contents.
        raise JobError(f"{Path(args[0]).name} failed; check private configuration") from None


def atomic_json(path, value):
    path = Path(path)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=".pending-")
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(value, stream, allow_nan=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def read_json(path):
    if Path(path).stat().st_size > 65536:
        raise JobError("metadata exceeds size limit")
    try:
        return json.loads(Path(path).read_text())
    except (ValueError, UnicodeError):
        raise JobError("invalid metadata") from None


def digest(path):
    value = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def validate_manifest(value, prefix, maximum):
    if not isinstance(value, dict) or value.get("version") != 1:
        raise JobError("unsupported backup manifest")
    pattern = re.escape(prefix) + r"/\d{8}T\d{6}Z-[a-f0-9]{32}\.dump"
    if not isinstance(value.get("key"), str) or not re.fullmatch(pattern, value["key"]):
        raise JobError("backup key is outside the configured prefix")
    if not isinstance(value.get("sha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", value["sha256"]):
        raise JobError("invalid checksum")
    if type(value.get("bytes")) is not int or not 0 < value["bytes"] <= maximum:
        raise JobError("backup exceeds configured size limit")
    if type(value.get("created_at")) is not int or not 0 < value["created_at"] <= time.time() + 300:
        raise JobError("invalid backup timestamp")
    return value


class Storage:
    def __init__(self, env):
        self.env = dict(env)
        self.bucket = env.get("MTL_R2_BUCKET", "")
        self.prefix = env.get("MTL_BACKUP_PREFIX", "postgres/v1")
        self.endpoint = env.get("MTL_R2_ENDPOINT", "")
        url = urlsplit(self.endpoint)
        if (url.scheme != "https" or url.username or url.password or url.query or url.fragment
                or url.path not in ("", "/") or url.port not in (None, 443)
                or not re.fullmatch(r"[a-f0-9]{32}\.r2\.cloudflarestorage\.com", url.hostname or "")):
            raise JobError("set the HTTPS R2 account endpoint")
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", self.bucket):
            raise JobError("invalid R2 bucket")
        if not re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*", self.prefix):
            raise JobError("invalid backup prefix")
        credentials = env.get("AWS_SHARED_CREDENTIALS_FILE", "")
        if not credentials or not Path(credentials).is_file():
            raise JobError("mount the bucket-scoped AWS credentials file")
        for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"):
            self.env.pop(name, None)
        self.env.update(AWS_DEFAULT_REGION="auto", AWS_EC2_METADATA_DISABLED="true",
                        AWS_REQUEST_CHECKSUM_CALCULATION="WHEN_REQUIRED",
                        AWS_RESPONSE_CHECKSUM_VALIDATION="WHEN_REQUIRED")

    def copy(self, source, destination):
        run(["aws", "--endpoint-url", self.endpoint, "s3", "cp", source, destination,
             "--only-show-errors", "--no-progress"], env=self.env)

    def uri(self, key):
        return f"s3://{self.bucket}/{key}"

    def upload(self, path, key):
        self.copy(str(path), self.uri(key))

    def download(self, key, path):
        self.copy(self.uri(key), str(path))


def database_env(env, work):
    result = dict(env)
    if env.get("PGSSLMODE") != "verify-full" or env.get("PGUSER") != "mtl_audit":
        raise JobError("dumps require mtl_audit with PGSSLMODE=verify-full")
    if not env.get("PGHOST") or not env.get("PGDATABASE"):
        raise JobError("set the private PGHOST and PGDATABASE")
    if not Path(env.get("PGSSLROOTCERT", "")).is_file():
        raise JobError("mount the PostgreSQL CA certificate")
    source = Path(env.get("MTL_PGPASS_FILE", "/run/secrets/pgpass"))
    target = work / "pgpass"
    shutil.copyfile(source, target)
    target.chmod(0o600)  # Compose bind-mounted secret modes are not portable.
    for name in ("PGPASSWORD", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS"):
        result.pop(name, None)
    result.update(PGPASSFILE=str(target), PGCONNECT_TIMEOUT="10")
    return result


def dump(env, work, storage, maximum):
    path = work / "backup.dump"
    run(["pg_dump", "--format=custom", "--no-owner", "--no-privileges",
         "--lock-wait-timeout=30s", "--file", str(path)], env=database_env(env, work))
    size = path.stat().st_size
    if not 0 < size <= maximum:
        raise JobError("dump exceeds configured size limit")
    run(["pg_restore", "--list", str(path)])
    created = int(time.time())
    stamp = datetime.datetime.fromtimestamp(created, datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    key = f"{storage.prefix}/{stamp}-{uuid.uuid4().hex}.dump"
    manifest = {"version": 1, "key": key, "bytes": size,
                "sha256": digest(path), "created_at": created}
    metadata = work / "manifest.json"
    atomic_json(metadata, manifest)
    storage.upload(path, key)
    storage.upload(metadata, key + ".json")
    # Commit marker is last: interrupted uploads never replace the last good dump.
    storage.upload(metadata, storage.prefix + "/latest.json")
    return created


@contextlib.contextmanager
def temporary_postgres(work):
    data = work / "pgdata"
    socket = work / "socket"
    socket.mkdir(mode=0o700)
    # Do not inherit production credentials or libpq settings into the restore.
    env = {k: v for k, v in os.environ.items() if not k.startswith(("PG", "MTL_DATABASE"))}
    env.update(PGHOST=str(socket), PGPORT="55432", PGUSER="restore", PGDATABASE="restore")
    run(["initdb", "-D", str(data), "-U", "restore", "--auth-local=trust", "--auth-host=reject"], env=env)
    options = f"-c listen_addresses='' -c unix_socket_directories='{socket}' -p 55432 -c shared_buffers=32MB -c max_connections=5 -c work_mem=2MB"
    try:
        run(["pg_ctl", "-D", str(data), "-l", str(work / "postgres.log"), "-o", options,
             "-w", "-t", "30", "start"], env=env, timeout=40)
        run(["createdb", "restore"], env=env, timeout=30)
        yield env
    finally:
        # Even failed startup may have created a process; never leave it behind.
        run(["pg_ctl", "-D", str(data), "-m", "immediate", "-w", "-t", "30", "stop"],
            env=env, timeout=40)


def restore(env, work, storage, maximum):
    metadata = work / "latest.json"
    storage.download(storage.prefix + "/latest.json", metadata)
    manifest = validate_manifest(read_json(metadata), storage.prefix, maximum)
    if time.time() - manifest["created_at"] > 26 * 3600:
        raise JobError("latest dump is older than 26 hours")
    path = work / "backup.dump"
    storage.download(manifest["key"], path)
    if path.stat().st_size != manifest["bytes"] or digest(path) != manifest["sha256"]:
        raise JobError("dump checksum or size mismatch")
    with temporary_postgres(work) as local:
        run(["pg_restore", "--exit-on-error", "--single-transaction", "--no-owner",
             "--no-privileges", "--dbname=restore", str(path)], env=local)
        audit = dict(local, MTL_DATABASE_URL=f"host={local['PGHOST']} port=55432 user=restore dbname=restore sslmode=disable",
                     MTL_ALLOW_INSECURE_LOCAL_DB="1")
        run(["mtl-audit", "check-db"], env=audit)
    return manifest["created_at"]


def job(action, env):
    state = Path(env.get("MTL_BACKUP_STATE_DIR", "/state"))
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (state / "job.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise JobError("another backup or restore job is active") from None
        path = state / f"{action}.json"
        record = read_json(path) if path.exists() else {}
        started = time.time()
        record.update(last_attempt=started, success=0)
        atomic_json(path, record)
        try:
            maximum = int(env.get("MTL_BACKUP_MAX_BYTES", str(10 * 1024**3)))
            if maximum <= 0:
                raise JobError("backup size limit must be positive")
            storage = Storage(env)
            with tempfile.TemporaryDirectory(prefix="mtl-job-", dir=env.get("MTL_BACKUP_WORK_DIR", "/work")) as directory:
                stamp = {"dump": dump, "restore": restore}[action](env, Path(directory), storage, maximum)
            record.update(last_success=time.time(), backup_timestamp=stamp, success=1)
        finally:
            record["duration"] = time.time() - started
            atomic_json(path, record)


def metrics(state):
    lines = ["# TYPE mtl_database_monitoring_enabled gauge", "mtl_database_monitoring_enabled 1"]
    for action in ("dump", "restore"):
        path = Path(state) / f"{action}.json"
        try:
            record = read_json(path) if path.exists() else {}
            if not isinstance(record, dict):
                record = {}
        except (OSError, JobError):
            record = {}
        for key in ("last_attempt", "last_success", "backup_timestamp", "success", "duration"):
            value = record.get(key, 0)
            if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
                value = 0
            lines.append(f'mtl_database_job_{key}{{job_type="{action}"}} {value}')
    return "\n".join(lines) + "\n"


def serve(state):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/metrics":
                self.send_error(404)
                return
            body = metrics(state).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; version=0.0.4")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    http.server.ThreadingHTTPServer(("0.0.0.0", 9407), Handler).serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("dump", "restore", "serve"))
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.action == "serve":
            serve(os.environ.get("MTL_BACKUP_STATE_DIR", "/state"))
        else:
            job(args.action, os.environ)
            print(f"PostgreSQL {args.action} verified successfully.")
    except (JobError, OSError, ValueError):
        print(f"PostgreSQL {args.action} failed; no success recorded. Check private configuration.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
