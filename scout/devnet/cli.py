#!/usr/bin/env python3
"""Offline CLI for scout_game Devnet manifest validation and season reset rehearsal (#98).

Never submits public RPC transactions, never deploys programs, and fails closed on
mainnet, unsupported genesis hashes, or program/IDL/PDA/authority mismatches.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request

from .constants import (
    FORBIDDEN_GENESIS_HASHES,
    FROZEN_IDL_SHA256_V1,
    FROZEN_PROGRAM_ID_V1,
    LOOPBACK_RPC_RE,
)
from .manifest import validate_manifest, verify_observed_cluster_state
from .rehearsal import (
    classify_incident,
    rehearse_season_reset,
    verify_rollback_posture,
)
from .snapshot import validate_snapshot, validate_snapshot_against_manifest


def _load_json(path: Path) -> object:
    return json.loads(path.read_text(encoding="utf-8"))


def _read_only_local_genesis_check(manifest: dict) -> dict:
    """Read-only JSON-RPC getGenesisHash check strictly restricted to loopback local validators."""
    man_res = validate_manifest(manifest, allow_localnet=True)
    errors = list(man_res["errors"])
    rpc_url = manifest.get("rpc_url") if isinstance(manifest, dict) else None
    if not isinstance(rpc_url, str) or not LOOPBACK_RPC_RE.fullmatch(rpc_url):
        errors.append(
            "check-local-rpc only permits loopback http://127.0.0.1:<port> or http://localhost:<port> URLs"
        )
        return {"ok": False, "errors": errors}

    if errors:
        return {"ok": False, "errors": errors}

    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getGenesisHash"}).encode("utf-8")
    req = urllib.request.Request(
        rpc_url,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        return {"ok": False, "errors": [f"Local RPC getGenesisHash failed: {exc}"]}

    actual = body.get("result")
    if actual in FORBIDDEN_GENESIS_HASHES:
        return {
            "ok": False,
            "errors": [f"Forbidden mainnet/testnet genesis returned by RPC: {actual}"],
        }
    if actual != manifest["genesis_hash"]:
        return {
            "ok": False,
            "errors": [
                f"Local RPC genesis mismatch: expected {manifest['genesis_hash']}, got {actual!r}"
            ],
        }
    return {"ok": True, "errors": [], "genesis_hash": actual}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_man = sub.add_parser("validate-manifest", help="Validate a release manifest offline")
    p_man.add_argument("--manifest", type=Path, required=True)
    p_man.add_argument("--idl", type=Path, default=None)
    p_man.add_argument("--binary", type=Path, default=None)
    p_man.add_argument("--allow-localnet", action="store_true")
    p_man.add_argument(
        "--no-pin-idl",
        action="store_true",
        help="Skip pinned v1 IDL SHA-256 check (localnet rehearsal only; refused for devnet)",
    )
    p_man.add_argument(
        "--no-pin-program",
        action="store_true",
        help="Skip pinned v1 program ID check (localnet rehearsal only; refused for devnet)",
    )

    p_snap = sub.add_parser("validate-snapshot", help="Validate a Snapshot Schema v1 file offline")
    p_snap.add_argument("--snapshot", type=Path, required=True)
    p_snap.add_argument("--manifest", type=Path, default=None)

    p_obs = sub.add_parser(
        "verify-observed",
        help="Verify observed cluster/program/config fixture against a manifest",
    )
    p_obs.add_argument("--manifest", type=Path, required=True)
    p_obs.add_argument("--observed", type=Path, required=True)
    p_obs.add_argument("--allow-localnet", action="store_true")
    p_obs.add_argument(
        "--pre-season",
        action="store_true",
        help="Explicit opt-in when verifying cluster/config before create_season has run",
    )

    p_tri = sub.add_parser("triage", help="Classify an observed cluster incident without reminting")
    p_tri.add_argument("--manifest", type=Path, required=True)
    p_tri.add_argument("--observed", type=Path, required=True)
    p_tri.add_argument("--allow-localnet", action="store_true")
    p_tri.add_argument(
        "--operator-confirmed-genesis",
        default=None,
        help="Explicit operator-verified 32-byte genesis hash confirming a genuine cluster reset",
    )

    p_res = sub.add_parser("rehearse-reset", help="Rehearse archiving a season and starting a new one")
    p_res.add_argument("--prev-manifest", type=Path, required=True)
    p_res.add_argument("--prev-snapshot", type=Path, required=True)
    p_res.add_argument("--next-manifest", type=Path, required=True)
    p_res.add_argument("--next-snapshot", type=Path, required=True)
    p_res.add_argument(
        "--reason",
        choices=["scheduled_rollover", "cluster_genesis_reset"],
        default="scheduled_rollover",
    )
    p_res.add_argument("--allow-localnet", action="store_true")
    p_res.add_argument(
        "--unplanned-reset",
        action="store_true",
        help="Allow archiving a running pre-reset snapshot for an unplanned cluster_genesis_reset",
    )
    p_res.add_argument(
        "--approve-change",
        action="append",
        default=[],
        help="Explicitly approve a cross-season change (e.g. genesis_hash, binary_sha256, authorities.admin)",
    )
    p_res.add_argument("--out-archive", type=Path, default=None)

    p_rb = sub.add_parser("check-rollback", help="Verify finalized on-chain rollback freeze posture")
    p_rb.add_argument("--manifest", type=Path, required=True)
    p_rb.add_argument("--snapshot", type=Path, required=True)
    p_rb.add_argument("--observed", type=Path, required=True)
    p_rb.add_argument("--allow-localnet", action="store_true")

    p_rpc = sub.add_parser(
        "check-local-rpc",
        help="Read-only genesis check against an owned loopback local validator only",
    )
    p_rpc.add_argument("--manifest", type=Path, required=True)

    args = parser.parse_args(argv)

    try:
        if args.command == "validate-manifest":
            manifest = _load_json(args.manifest)
            is_localnet_manifest = isinstance(manifest, dict) and manifest.get("cluster") == "localnet"
            if (args.no_pin_idl or args.no_pin_program) and not (
                args.allow_localnet and is_localnet_manifest
            ):
                result = {
                    "ok": False,
                    "errors": [
                        "--no-pin-idl and --no-pin-program are restricted to localnet rehearsal "
                        "(--allow-localnet with a localnet manifest); devnet manifests always enforce v1 pins"
                    ],
                }
            else:
                expected_idl = None if args.no_pin_idl else FROZEN_IDL_SHA256_V1
                expected_prog = None if args.no_pin_program else FROZEN_PROGRAM_ID_V1
                result = validate_manifest(
                    manifest,
                    allow_localnet=args.allow_localnet,
                    expected_program_id=expected_prog,
                    expected_idl_sha256=expected_idl,
                    idl_path=args.idl,
                    binary_path=args.binary,
                )
        elif args.command == "validate-snapshot":
            snapshot = _load_json(args.snapshot)
            if args.manifest is not None:
                result = validate_snapshot_against_manifest(snapshot, _load_json(args.manifest))
            else:
                result = validate_snapshot(snapshot)
        elif args.command == "verify-observed":
            result = verify_observed_cluster_state(
                _load_json(args.manifest),
                _load_json(args.observed),
                allow_localnet=args.allow_localnet,
                require_season=not args.pre_season,
            )
        elif args.command == "triage":
            triage = classify_incident(
                _load_json(args.manifest),
                _load_json(args.observed),
                allow_localnet=args.allow_localnet,
                operator_confirmed_genesis=args.operator_confirmed_genesis,
            )
            # Fail closed: exit 0 ONLY when classification == "healthy".
            result = {"ok": triage["classification"] == "healthy", **triage}
        elif args.command == "rehearse-reset":
            result = rehearse_season_reset(
                _load_json(args.prev_manifest),
                _load_json(args.prev_snapshot),
                _load_json(args.next_manifest),
                _load_json(args.next_snapshot),
                reset_reason=args.reason,
                allow_localnet=args.allow_localnet,
                unplanned_reset=args.unplanned_reset,
                approved_changes=set(args.approve_change),
            )
            if result["ok"] and args.out_archive is not None:
                args.out_archive.parent.mkdir(parents=True, exist_ok=True)
                args.out_archive.write_text(
                    json.dumps(result["archive_proof"], indent=2) + "\n", encoding="utf-8"
                )
        elif args.command == "check-rollback":
            result = verify_rollback_posture(
                _load_json(args.manifest),
                _load_json(args.snapshot),
                _load_json(args.observed),
                allow_localnet=args.allow_localnet,
            )
        elif args.command == "check-local-rpc":
            result = _read_only_local_genesis_check(_load_json(args.manifest))
        else:
            result = {"ok": False, "errors": [f"Unknown command: {args.command}"]}
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        result = {"ok": False, "errors": [str(exc)]}

    print(json.dumps(result, indent=2))
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
