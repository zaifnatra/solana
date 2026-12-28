"""Offline season reset, archive proof, incident triage, and rollback rehearsal (#98)."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from .constants import (
    ARCHIVE_SCHEMA_VERSION,
    CANONICAL_U64_RE,
    FORBIDDEN_GENESIS_HASHES,
    FROZEN_IDL_SHA256_V1,
    FROZEN_PROGRAM_ID_V1,
    INITIAL_GRANT,
    INITIAL_PLAYER_SEQUENCE,
    RETIRED_DEVNET_GENESIS_HASHES,
)
from .manifest import (
    compute_manifest_sha256,
    validate_manifest,
    verify_observed_cluster_state,
)
from .pda import is_valid_32_byte_base58
from .snapshot import validate_snapshot, validate_snapshot_against_manifest

VALID_RESET_REASONS = frozenset({"scheduled_rollover", "cluster_genesis_reset"})
VALID_ARCHIVE_STATUSES = frozenset(
    {"archived_evidence", "archived_unplanned_reset_evidence"}
)

TRACKED_TRANSITION_FIELDS = (
    ("program_id",),
    ("idl_sha256",),
    ("binary_sha256",),
    ("genesis_hash",),
    ("authorities", "upgrade_authority"),
    ("authorities", "admin"),
    ("authorities", "approver"),
    ("authorities", "enroller"),
    ("authorities", "fee_sponsor"),
    ("authorities", "pending_admin"),
)


def _canonical_sha256(payload: dict[str, Any]) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _nested_get(obj: dict[str, Any], path: tuple[str, ...]) -> Any:
    cur: Any = obj
    for key in path:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(key)
    return cur


def diff_season_manifests(
    prev_manifest: dict[str, Any], next_manifest: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    """Return a deterministic map of program/IDL/binary/genesis/authority changes between seasons."""
    changes: dict[str, dict[str, Any]] = {}
    for path in TRACKED_TRANSITION_FIELDS:
        old_val = _nested_get(prev_manifest, path)
        new_val = _nested_get(next_manifest, path)
        if old_val != new_val:
            changes[".".join(path)] = {"from": old_val, "to": new_val}
    return changes


def classify_incident(
    manifest: dict[str, Any],
    observed: dict[str, Any],
    *,
    allow_localnet: bool = False,
    operator_confirmed_genesis: str | None = None,
    expected_program_id: str | None = FROZEN_PROGRAM_ID_V1,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
) -> dict[str, Any]:
    """Classify an observed cluster/account condition without ever permitting automatic reminting.

    - Missing accounts or RPC outages trigger freeze + investigation, never a reset or remint.
    - Non-32-byte / malformed genesis strings fail closed (`invalid_genesis`).
    - Mainnet or testnet genesis hashes fail closed immediately (`forbidden_genesis`).
    - A single observation of a valid distinct genesis hash does NOT confirm a reset;
      it requires explicit `operator_confirmed_genesis` matching the observed 32-byte hash.
    """
    if not isinstance(manifest, dict):
        return {
            "classification": "invalid_manifest",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": ["Manifest must be a JSON object"],
        }

    man_check = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
    )
    if not man_check["ok"]:
        return {
            "classification": "invalid_manifest",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": man_check["errors"],
        }

    if not isinstance(observed, dict):
        return {
            "classification": "invalid_observation",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": ["Observed state must be a JSON object"],
        }

    if observed.get("rpc_reachable") is False:
        return {
            "classification": "rpc_outage",
            "action": "freeze_and_investigate",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": [
                "RPC is unreachable; freeze new activity, preserve pending signatures, and investigate"
            ],
        }

    obs_genesis = observed.get("genesis_hash")
    if obs_genesis is not None:
        if not is_valid_32_byte_base58(obs_genesis):
            return {
                "classification": "invalid_genesis",
                "action": "abort_fail_closed",
                "auto_remint_allowed": False,
                "reset_confirmed": False,
                "operator_approval_required": True,
                "reasons": [
                    f"Observed genesis_hash is not a valid canonical 32-byte base58 hash: {obs_genesis!r}"
                ],
            }

        if obs_genesis in FORBIDDEN_GENESIS_HASHES:
            return {
                "classification": "forbidden_genesis",
                "action": "abort_fail_closed",
                "auto_remint_allowed": False,
                "reset_confirmed": False,
                "operator_approval_required": True,
                "reasons": [f"Forbidden mainnet/testnet genesis_hash detected: {obs_genesis}"],
            }

        if obs_genesis != manifest.get("genesis_hash"):
            if (
                operator_confirmed_genesis is not None
                and is_valid_32_byte_base58(operator_confirmed_genesis)
                and operator_confirmed_genesis == obs_genesis
            ):
                return {
                    "classification": "genesis_reset_confirmed",
                    "action": "archive_and_approve_new_season",
                    "auto_remint_allowed": False,
                    "reset_confirmed": True,
                    "operator_approval_required": False,
                    "reasons": [
                        f"Operator confirmed cluster genesis change from {manifest.get('genesis_hash')} "
                        f"to {obs_genesis}; archive prior season proof and start an approved new season"
                    ],
                }
            return {
                "classification": "genesis_changed_unconfirmed",
                "action": "freeze_and_investigate_genesis_change",
                "auto_remint_allowed": False,
                "reset_confirmed": False,
                "operator_approval_required": True,
                "reasons": [
                    f"Single observation of distinct genesis_hash {obs_genesis} (manifest expects "
                    f"{manifest.get('genesis_hash')}); freeze activity, verify independently, and "
                    "pass explicit operator_confirmed_genesis before treating as a confirmed reset"
                ],
            }

    if observed.get("account_missing") is True:
        return {
            "classification": "missing_account",
            "action": "freeze_and_investigate",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": [
                "Expected program or season account is missing on the same genesis; "
                "investigate before any action and never auto-remint"
            ],
        }

    check = verify_observed_cluster_state(
        manifest,
        observed,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
        require_season=True,
    )
    if not check["ok"]:
        return {
            "classification": "program_or_authority_mismatch",
            "action": "freeze_and_investigate",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": check["errors"],
        }

    return {
        "classification": "healthy",
        "action": "continue",
        "auto_remint_allowed": False,
        "reset_confirmed": False,
        "operator_approval_required": False,
        "reasons": [],
    }


def build_archive_proof(
    manifest: dict[str, Any],
    snapshot: dict[str, Any],
    *,
    allow_localnet: bool = False,
    expected_program_id: str | None = FROZEN_PROGRAM_ID_V1,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
    require_frozen: bool = True,
    unplanned_reset: bool = False,
    allow_retired_devnet_genesis: bool = False,
    retired_devnet_genesis_hashes: frozenset[str] | set[str] | None = None,
) -> dict[str, Any]:
    """Validate a season manifest + snapshot and emit a deterministic archived-evidence proof.

    For planned rollovers (`unplanned_reset=False`), requires `buysPaused=True` and emits
    `status="archived_evidence"` (`archive_kind="frozen_final"`).
    For unplanned cluster resets (`unplanned_reset=True`), permits archiving the last
    finalized running snapshot with `status="archived_unplanned_reset_evidence"`
    (`archive_kind="pre_reset_running_snapshot"`). Both set `live_on_chain=False`.
    """
    retired = (
        (
            retired_devnet_genesis_hashes
            if retired_devnet_genesis_hashes is not None
            else RETIRED_DEVNET_GENESIS_HASHES
        )
        if allow_retired_devnet_genesis
        else None
    )
    man_res = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
        allowed_retired_devnet_genesis_hashes=retired,
    )
    snap_res = validate_snapshot_against_manifest(snapshot, manifest)
    errors = list(man_res["errors"]) + list(snap_res["errors"])

    buys_paused = (
        snapshot["season"].get("buysPaused")
        if isinstance(snapshot, dict) and isinstance(snapshot.get("season"), dict)
        else None
    )
    if require_frozen and not unplanned_reset and buys_paused is not True:
        errors.append(
            "Season must have buysPaused=true before emitting a frozen final archive proof "
            "(use unplanned_reset=True only for an unplanned cluster reset)"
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

    if unplanned_reset and buys_paused is not True:
        status = "archived_unplanned_reset_evidence"
        archive_kind = "pre_reset_running_snapshot"
    else:
        status = "archived_evidence"
        archive_kind = "frozen_final"

    body = {
        "schema_version": ARCHIVE_SCHEMA_VERSION,
        "status": status,
        "archive_kind": archive_kind,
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
    if archive.get("status") not in VALID_ARCHIVE_STATUSES:
        errors.append(
            f"Archive status must be one of {sorted(VALID_ARCHIVE_STATUSES)}, got {archive.get('status')!r}"
        )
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
    expected_program_id: str | None = FROZEN_PROGRAM_ID_V1,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
    unplanned_reset: bool = False,
    approved_changes: set[str] | frozenset[str] | None = None,
    retired_devnet_genesis_hashes: frozenset[str] | set[str] | None = None,
) -> dict[str, Any]:
    """Rehearse archiving a season and transitioning to a fresh approved season offline.

    Enforces:
    - Prior season manifest + snapshot are valid, conserved, and frozen (unless `unplanned_reset=True`
      for `cluster_genesis_reset`).
    - Next season manifest + snapshot are valid, conserved, and fail closed on mainnet/ABI/authority drift.
    - Any change between seasons (program_id, idl_sha256, binary_sha256, genesis_hash, or authorities.*)
      is reported and rejected unless explicitly listed in `approved_changes`.
    - Season ID strictly increases and season PDA is distinct (no season ID reuse).
    - Freshly enrolled players in the new season start at exact `INITIAL_GRANT` with `next_sequence == 1`
      (matching scout_game's `enroll`), with zero carried-over positions, supply, reserve, or fees.
    """
    errors: list[str] = []
    approved = set(approved_changes or ())

    if reset_reason not in VALID_RESET_REASONS:
        errors.append(
            f"Unsupported reset_reason '{reset_reason}'; expected one of {sorted(VALID_RESET_REASONS)}"
        )

    if unplanned_reset and reset_reason != "cluster_genesis_reset":
        errors.append(
            "unplanned_reset=True is only permitted with reset_reason='cluster_genesis_reset'"
        )

    archive_res = build_archive_proof(
        prev_manifest,
        prev_snapshot,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
        require_frozen=True,
        unplanned_reset=unplanned_reset,
        allow_retired_devnet_genesis=(reset_reason == "cluster_genesis_reset"),
        retired_devnet_genesis_hashes=retired_devnet_genesis_hashes,
    )
    if not archive_res["ok"]:
        errors.extend([f"prev: {e}" for e in archive_res["errors"]])

    next_man_res = validate_manifest(
        next_manifest,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
    )
    if not next_man_res["ok"]:
        errors.extend([f"next_manifest: {e}" for e in next_man_res["errors"]])

    next_snap_res = validate_snapshot_against_manifest(next_snapshot, next_manifest)
    if not next_snap_res["ok"]:
        errors.extend([f"next_snapshot: {e}" for e in next_snap_res["errors"]])

    detected_changes: dict[str, dict[str, Any]] = {}
    if archive_res["ok"] and next_man_res["ok"] and next_snap_res["ok"]:
        prev_sid = int(prev_manifest["season"]["season_id"])
        next_sid = int(next_manifest["season"]["season_id"])
        if next_sid <= prev_sid:
            errors.append(
                f"New season_id ({next_sid}) must be strictly greater than archived season_id ({prev_sid})"
            )

        if next_manifest["pdas"]["season"] == prev_manifest["pdas"]["season"]:
            errors.append("New season PDA must be distinct from archived season PDA")

        detected_changes = diff_season_manifests(prev_manifest, next_manifest)
        unapproved = sorted(set(detected_changes.keys()) - approved)
        if unapproved:
            errors.append(
                "Unapproved cross-season changes detected (explicit operator approval required): "
                + ", ".join(unapproved)
            )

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
            if (
                player["balance"] != str(INITIAL_GRANT)
                or player["sequence"] != str(INITIAL_PLAYER_SEQUENCE)
            ):
                errors.append(
                    f"Fresh season player {player['signer']} must start at exact initial grant "
                    f"{INITIAL_GRANT} with next_sequence {INITIAL_PLAYER_SEQUENCE} "
                    "(no carried-over or auto-reminted state)"
                )

    summary = None
    if len(errors) == 0:
        summary = {
            "reset_reason": reset_reason,
            "unplanned_reset": unplanned_reset,
            "archived_season_id": prev_manifest["season"]["season_id"],
            "next_season_id": next_manifest["season"]["season_id"],
            "genesis_changed": prev_manifest["genesis_hash"] != next_manifest["genesis_hash"],
            "detected_changes": detected_changes,
            "approved_changes": sorted(approved & set(detected_changes.keys())),
            "archived_snapshot_sha256": archive_res["archive"]["snapshot_sha256"],
            "archive_status": archive_res["archive"]["status"],
            "archive_sha256": archive_res["archive"]["archive_sha256"],
            "next_snapshot_sha256": next_snap_res["snapshotSha256"],
            "next_manifest_sha256": next_man_res["manifest_sha256"],
        }

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "detected_changes": detected_changes,
        "archive_proof": archive_res["archive"] if len(errors) == 0 else None,
        "transition_summary": summary,
    }


def verify_rollback_posture(
    manifest: dict[str, Any],
    snapshot: dict[str, Any],
    observed: dict[str, Any] | None = None,
    *,
    allow_localnet: bool = False,
    expected_program_id: str | None = FROZEN_PROGRAM_ID_V1,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
) -> dict[str, Any]:
    """Verify rollback posture: finalized on-chain enrollment & buys paused, non-stale slot, exits intact."""
    man_res = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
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

    # Enforce non-stale snapshot slot against manifest slot_high_water_mark.
    hwm_str = (manifest.get("season") or {}).get("slot_high_water_mark") if isinstance(manifest, dict) else None
    snap_slot_str = snapshot.get("slot") if isinstance(snapshot, dict) else None
    if (
        isinstance(hwm_str, str)
        and CANONICAL_U64_RE.fullmatch(hwm_str)
        and isinstance(snap_slot_str, str)
        and CANONICAL_U64_RE.fullmatch(snap_slot_str)
        and int(snap_slot_str) < int(hwm_str)
    ):
        errors.append(
            f"Stale rollback snapshot: snapshot slot {snap_slot_str} is below "
            f"manifest slot_high_water_mark {hwm_str}"
        )

    # Prove on-chain enrollment_paused & buys_paused at finalized commitment (not just manifest intent).
    if not isinstance(manifest, dict):
        return {
            "classification": "invalid_manifest",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": ["Manifest must be a JSON object"],
        }

    man_check = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
    )
    if not man_check["ok"]:
        return {
            "classification": "invalid_manifest",
            "action": "abort_fail_closed",
            "auto_remint_allowed": False,
            "reset_confirmed": False,
            "operator_approval_required": True,
            "reasons": man_check["errors"],
        }

    if not isinstance(observed, dict):
        errors.append(
            "Rollback verification requires finalized observed on-chain season state proving enrollment_paused=true"
        )
    else:
        obs_res = verify_observed_cluster_state(
            manifest,
            observed,
            allow_localnet=allow_localnet,
            expected_program_id=expected_program_id,
            expected_idl_sha256=expected_idl_sha256,
        )
        errors.extend(obs_res["errors"])

        if observed.get("commitment") != "finalized":
            errors.append(
                f"Rollback verification requires commitment='finalized', got {observed.get('commitment')!r}"
            )

        obs_slot = observed.get("slot")
        if (
            isinstance(obs_slot, str)
            and CANONICAL_U64_RE.fullmatch(obs_slot)
            and isinstance(snap_slot_str, str)
            and CANONICAL_U64_RE.fullmatch(snap_slot_str)
            and obs_slot != snap_slot_str
        ):
            errors.append(
                f"Rollback snapshot slot ({snap_slot_str}) must match observed state slot ({obs_slot})"
            )

        obs_season = observed.get("season")
        if not isinstance(obs_season, dict):
            errors.append("Observed rollback state missing on-chain 'season' account")
        else:
            if obs_season.get("enrollment_paused") is not True:
                errors.append(
                    "On-chain observed season.enrollment_paused is not true; enrollment is still open"
                )
            if obs_season.get("buys_paused") is not True:
                errors.append(
                    "On-chain observed season.buys_paused is not true; buys are still open"
                )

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
