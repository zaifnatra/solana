"""Offline season reset, archive proof, incident triage, and rollback rehearsal (#98)."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from .constants import (
    ARCHIVE_SCHEMA_VERSION,
    FORBIDDEN_GENESIS_HASHES,
    FROZEN_IDL_SHA256_V1,
    INITIAL_GRANT,
)
from .manifest import (
    compute_manifest_sha256,
    validate_manifest,
    verify_observed_cluster_state,
)
from .snapshot import validate_snapshot, validate_snapshot_against_manifest

VALID_RESET_REASONS = frozenset({"scheduled_rollover", "cluster_genesis_reset"})


def _canonical_sha256(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def classify_incident(
    manifest: dict[str, Any],
    observed: dict[str, Any],
    *,
    allow_localnet: bool = False,
) -> dict[str, Any]:
    """Classify an observed cluster/account condition without ever permitting automatic reminting.

    Missing accounts or RPC outages trigger investigation and freeze, never a reset or remint.
    Mainnet or unsupported genesis hashes fail closed immediately.
    """
    if not isinstance(observed, dict):
        return {
            "classification": "invalid_observation",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "reasons": ["Observed state must be a JSON object"],
        }

    if observed.get("rpc_reachable") is False:
        return {
            "classification": "rpc_outage",
            "action": "freeze_and_investigate",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "reasons": [
                "RPC is unreachable; freeze new activity, preserve pending signatures, and investigate"
            ],
        }

    obs_genesis = observed.get("genesis_hash")
    if obs_genesis in FORBIDDEN_GENESIS_HASHES:
        return {
            "classification": "forbidden_genesis",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "reasons": [f"Forbidden mainnet/testnet genesis_hash detected: {obs_genesis}"],
        }

    if obs_genesis is not None and obs_genesis != manifest.get("genesis_hash"):
        return {
            "classification": "genesis_changed",
            "action": "freeze_archive_and_approve_new_season",
            "auto_remint_allowed": False,
            "reset_confirmed": True,
            "reasons": [
                f"Cluster genesis changed from {manifest.get('genesis_hash')} to {obs_genesis}; "
                "archive prior season proof and require an explicitly approved new season"
            ],
        }

    if observed.get("account_missing") is True:
        return {
            "classification": "missing_account",
            "action": "freeze_and_investigate",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "reasons": [
                "Expected program or season account is missing on the same genesis; "
                "investigate before any action and never auto-remint"
            ],
        }

    check = verify_observed_cluster_state(manifest, observed, allow_localnet=allow_localnet)
    if not check["ok"]:
        return {
            "classification": "program_or_authority_mismatch",
            "action": "freeze_and_investigate",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "reasons": check["errors"],
        }

    return {
        "classification": "healthy",
        "action": "continue",
        "auto_remint_allowed": False,
        "reset_confirmed": False,
        "reasons": [],
    }


def build_archive_proof(
    manifest: dict[str, Any],
    snapshot: dict[str, Any],
    *,
    allow_localnet: bool = False,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
    require_frozen: bool = True,
) -> dict[str, Any]:
    """Validate a season manifest + snapshot and emit a deterministic archived-evidence proof."""
    man_res = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_idl_sha256=expected_idl_sha256,
    )
    snap_res = validate_snapshot_against_manifest(snapshot, manifest)
    errors = list(man_res["errors"]) + list(snap_res["errors"])

    if isinstance(snapshot, dict) and isinstance(snapshot.get("season"), dict):
        if require_frozen and snapshot["season"].get("buysPaused") is not True:
            errors.append(
                "Season must have buysPaused=true before emitting a final reset archive proof"
            )

    if (
        man_res["ok"]
        and snap_res["ok"]
        and int(snapshot["slot"]) < int(manifest["season"]["slot_high_water_mark"])
    ):
        errors.append(
            f"Snapshot slot {snapshot['slot']} regressed below manifest slot_high_water_mark "
            f"{manifest['season']['slot_high_water_mark']}"
        )

    if errors:
        return {"ok": False, "errors": errors, "archive": None}

    body = {
        "schema_version": ARCHIVE_SCHEMA_VERSION,
        "status": "archived_evidence",
        "live_on_chain": False,
        "cluster": manifest["cluster"],
        "genesis_hash": manifest["genesis_hash"],
        "program_id": manifest["program_id"],
        "idl_sha256": manifest["idl_sha256"],
        "manifest_sha256": compute_manifest_sha256(manifest),
        "snapshot_sha256": snap_res["snapshotSha256"],
        "season_id": manifest["season"]["season_id"],
        "season_pda": manifest["pdas"]["season"],
        "slot_high_water_mark": snapshot["slot"],
        "totals": snap_res["totals"],
    }
    archive = {**body, "archive_sha256": _canonical_sha256(body)}
    return {"ok": True, "errors": [], "archive": archive}


def verify_archive_proof(archive: dict[str, Any], snapshot: dict[str, Any]) -> dict[str, Any]:
    """Verify an archived-evidence proof against its underlying Snapshot v1."""
    errors: list[str] = []
    if not isinstance(archive, dict):
        return {"ok": False, "errors": ["Archive proof must be a JSON object"]}

    if archive.get("schema_version") != ARCHIVE_SCHEMA_VERSION:
        errors.append(f"Unsupported archive schema_version: {archive.get('schema_version')!r}")
    if archive.get("status") != "archived_evidence":
        errors.append("Archive status must be 'archived_evidence'")
    if archive.get("live_on_chain") is not False:
        errors.append("Archived season proof must explicitly set live_on_chain=false")

    snap_res = validate_snapshot(snapshot)
    if not snap_res["ok"]:
        errors.extend(snap_res["errors"])
    elif archive.get("snapshot_sha256") != snap_res["snapshotSha256"]:
        errors.append(
            f"Archive snapshot_sha256 mismatch: archive={archive.get('snapshot_sha256')!r}, "
            f"snapshot={snap_res['snapshotSha256']!r}"
        )

    if "archive_sha256" not in archive:
        errors.append("Archive proof missing archive_sha256")
    else:
        body = {k: v for k, v in archive.items() if k != "archive_sha256"}
        recomputed = _canonical_sha256(body)
        if archive.get("archive_sha256") != recomputed:
            errors.append(
                f"archive_sha256 mismatch: expected {recomputed}, got {archive.get('archive_sha256')!r}"
            )

    return {"ok": len(errors) == 0, "errors": errors}


def rehearse_season_reset(
    prev_manifest: dict[str, Any],
    prev_snapshot: dict[str, Any],
    next_manifest: dict[str, Any],
    next_snapshot: dict[str, Any],
    *,
    reset_reason: str = "scheduled_rollover",
    allow_localnet: bool = False,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
) -> dict[str, Any]:
    """Rehearse archiving a frozen season and transitioning to a fresh approved season offline.

    Enforces:
    - Prior season manifest + snapshot are valid, conserved, and frozen (`buysPaused=true`).
    - Next season manifest + snapshot are valid, conserved, and fail closed on mainnet/ABI/authority drift.
    - Season ID strictly increases and season PDA is distinct (no season ID reuse).
    - For `cluster_genesis_reset`: genesis hash must differ from the archived season.
    - For `scheduled_rollover`: genesis hash matches and slot does not regress.
    - Zero carried-over positions, supply, reserve, fees, or auto-reminted balances in the fresh season.
    """
    errors: list[str] = []

    if reset_reason not in VALID_RESET_REASONS:
        errors.append(
            f"Unsupported reset_reason '{reset_reason}'; expected one of {sorted(VALID_RESET_REASONS)}"
        )

    archive_res = build_archive_proof(
        prev_manifest,
        prev_snapshot,
        allow_localnet=allow_localnet,
        expected_idl_sha256=expected_idl_sha256,
        require_frozen=True,
    )
    if not archive_res["ok"]:
        errors.extend([f"prev: {e}" for e in archive_res["errors"]])

    next_man_res = validate_manifest(
        next_manifest,
        allow_localnet=allow_localnet,
        expected_idl_sha256=expected_idl_sha256,
    )
    if not next_man_res["ok"]:
        errors.extend([f"next_manifest: {e}" for e in next_man_res["errors"]])

    next_snap_res = validate_snapshot_against_manifest(next_snapshot, next_manifest)
    if not next_snap_res["ok"]:
        errors.extend([f"next_snapshot: {e}" for e in next_snap_res["errors"]])

    if archive_res["ok"] and next_man_res["ok"] and next_snap_res["ok"]:
        prev_sid = int(prev_manifest["season"]["season_id"])
        next_sid = int(next_manifest["season"]["season_id"])
        if next_sid <= prev_sid:
            errors.append(
                f"New season_id ({next_sid}) must be strictly greater than archived season_id ({prev_sid})"
            )

        if next_manifest["pdas"]["season"] == prev_manifest["pdas"]["season"]:
            errors.append("New season PDA must be distinct from archived season PDA")

        if reset_reason == "cluster_genesis_reset":
            if next_manifest["genesis_hash"] == prev_manifest["genesis_hash"]:
                errors.append(
                    "cluster_genesis_reset requires a new approved genesis_hash distinct from archived season"
                )
        elif reset_reason == "scheduled_rollover":
            if next_manifest["genesis_hash"] != prev_manifest["genesis_hash"]:
                errors.append(
                    "scheduled_rollover expects the same cluster genesis_hash; "
                    "use cluster_genesis_reset if Devnet reset"
                )
            if int(next_snapshot["slot"]) < int(prev_snapshot["slot"]):
                errors.append(
                    f"scheduled_rollover slot ({next_snapshot['slot']}) regressed below "
                    f"archived slot ({prev_snapshot['slot']})"
                )

        # Fresh season must never auto-remint or carry over balances, positions, reserves, or fees.
        if len(next_snapshot["positions"]) != 0:
            errors.append(
                f"Fresh season snapshot must have 0 carried-over positions, got {len(next_snapshot['positions'])}"
            )
        if next_snapshot["season"]["feeSink"] != "0":
            errors.append(
                f"Fresh season snapshot must start with feeSink=0, got {next_snapshot['season']['feeSink']}"
            )
        for market in next_snapshot["markets"]:
            if market["supply"] != "0" or market["reserve"] != "0" or market["fees"] != "0":
                errors.append(
                    f"Fresh season market {market['startupId']} must start with zero supply/reserve/fees"
                )
        for player in next_snapshot["players"]:
            if player["balance"] != str(INITIAL_GRANT) or player["sequence"] != "0":
                errors.append(
                    f"Fresh season player {player['signer']} must start at exact initial grant "
                    f"{INITIAL_GRANT} with sequence 0 (no carried-over or auto-reminted state)"
                )

    summary = None
    if len(errors) == 0:
        summary = {
            "reset_reason": reset_reason,
            "archived_season_id": prev_manifest["season"]["season_id"],
            "next_season_id": next_manifest["season"]["season_id"],
            "genesis_changed": prev_manifest["genesis_hash"] != next_manifest["genesis_hash"],
            "archived_snapshot_sha256": archive_res["archive"]["snapshot_sha256"],
            "archive_sha256": archive_res["archive"]["archive_sha256"],
            "next_snapshot_sha256": next_snap_res["snapshotSha256"],
            "next_manifest_sha256": next_man_res["manifest_sha256"],
        }

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "archive_proof": archive_res["archive"] if len(errors) == 0 else None,
        "transition_summary": summary,
    }


def verify_rollback_posture(
    manifest: dict[str, Any],
    snapshot: dict[str, Any],
    *,
    allow_localnet: bool = False,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
) -> dict[str, Any]:
    """Verify rollback posture: new enrollment and buys paused, conserved state preserved for exits."""
    man_res = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_idl_sha256=expected_idl_sha256,
    )
    snap_res = validate_snapshot_against_manifest(snapshot, manifest)
    errors = list(man_res["errors"]) + list(snap_res["errors"])

    if isinstance(manifest, dict) and isinstance(manifest.get("season"), dict):
        if manifest["season"].get("enrollment_paused") is not True:
            errors.append("Rollback posture requires manifest.season.enrollment_paused=true")
        if manifest["season"].get("buys_paused") is not True:
            errors.append("Rollback posture requires manifest.season.buys_paused=true")

    if isinstance(snapshot, dict) and isinstance(snapshot.get("season"), dict):
        if snapshot["season"].get("buysPaused") is not True:
            errors.append("Rollback posture requires snapshot.season.buysPaused=true")

    open_positions = 0
    if isinstance(snapshot, dict) and isinstance(snapshot.get("positions"), list):
        open_positions = sum(
            1 for p in snapshot["positions"] if isinstance(p, dict) and p.get("quantity") != "0"
        )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "open_positions_eligible_for_exit": open_positions if len(errors) == 0 else None,
        "snapshot_sha256": snap_res.get("snapshotSha256"),
    }
