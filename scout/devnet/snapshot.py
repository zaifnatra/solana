"""Strict Snapshot Schema v2 validator and badge invariant checker.

Produces byte-for-byte identical canonical JSON and `snapshotSha256` digests as
`scout/validator/src/snapshot.js`.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from .constants import (
    ALLOWED_CLUSTERS,
    CANONICAL_I64_RE,
    CANONICAL_U64_RE,
    FORBIDDEN_CLUSTERS,
    FORBIDDEN_GENESIS_HASHES,
    HEX_SHA256_RE,
    I64_MAX,
    I64_MIN,
    SNAPSHOT_SCHEMA_VERSION,
    U64_MAX,
)


def _require_non_empty_string(value: Any, label: str) -> str:
    if not isinstance(value, str) or len(value.strip()) == 0:
        raise ValueError(f"Missing or invalid required string for {label}")
    return value


def _require_boolean(value: Any, label: str) -> bool:
    if not isinstance(value, bool):
        raise ValueError(f"Missing or invalid required boolean for {label}")
    return value


def _require_hex_sha256(value: Any, label: str) -> str:
    if not isinstance(value, str) or not HEX_SHA256_RE.fullmatch(value):
        raise ValueError(f"Invalid SHA-256 hex string for {label}")
    return value


def _parse_u64(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Invalid canonical u64 integer for {label}: {value!r}")
    if isinstance(value, int):
        n = value
    elif isinstance(value, str) and CANONICAL_U64_RE.fullmatch(value):
        n = int(value)
    else:
        raise ValueError(f"Invalid canonical u64 integer for {label}: {value!r}")
    if n < 0 or n > U64_MAX:
        raise ValueError(f"u64 out of range for {label}: {n}")
    return n


def _parse_i64(value: Any, label: str) -> int:
    if isinstance(value, bool):
        raise ValueError(f"Invalid canonical i64 integer for {label}: {value!r}")
    if isinstance(value, int):
        n = value
    elif isinstance(value, str) and CANONICAL_I64_RE.fullmatch(value):
        n = int(value)
    else:
        raise ValueError(f"Invalid canonical i64 integer for {label}: {value!r}")
    if n < I64_MIN or n > I64_MAX:
        raise ValueError(f"i64 out of range for {label}: {n}")
    return n


def _require_badge_kind(value: Any, label: str) -> str:
    if value not in ("free", "bought"):
        raise ValueError(f"Invalid badge kind for {label}: expected 'free' or 'bought', got {value!r}")
    return value


def verify_badge_invariants(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Verify uniqueness, orphan, contiguous numbering, free limit, and season/startup badge totals."""
    errors: list[str] = []

    if not isinstance(snapshot, dict):
        return {"ok": False, "errors": ["Snapshot must be an object"], "totals": None}

    season_id_str = ""
    free_badge_limit = 0
    season_players = 0
    season_free_badges = 0
    season_extra_badges = 0
    try:
        _require_non_empty_string(snapshot.get("cluster"), "cluster")
        _require_non_empty_string(snapshot.get("genesisHash"), "genesisHash")
        _parse_u64(snapshot.get("slot"), "slot")
        _require_non_empty_string(snapshot.get("programId"), "programId")
        _require_hex_sha256(snapshot.get("idlSha256"), "idlSha256")
        season = snapshot.get("season")
        if not isinstance(season, dict):
            raise ValueError("Missing required object for season")
        season_id_str = str(_parse_u64(season.get("seasonId"), "season.seasonId"))
        _require_non_empty_string(season.get("address"), "season.address")
        free_badge_limit = _parse_u64(season.get("freeBadgeLimit"), "season.freeBadgeLimit")
        if free_badge_limit == 0:
            errors.append("season.freeBadgeLimit must be >= 1")
        _require_boolean(season.get("enrollmentPaused"), "season.enrollmentPaused")
        _require_boolean(season.get("backingPaused"), "season.backingPaused")
        _require_boolean(season.get("extraBadgesEnabled"), "season.extraBadgesEnabled")
        season_players = _parse_u64(season.get("players"), "season.players")
        season_free_badges = _parse_u64(season.get("freeBadges"), "season.freeBadges")
        season_extra_badges = _parse_u64(season.get("extraBadges"), "season.extraBadges")
    except ValueError as exc:
        errors.append(str(exc))

    raw_startups = snapshot.get("startups")
    raw_players = snapshot.get("players")
    raw_badges = snapshot.get("badges")
    if not isinstance(raw_startups, list):
        errors.append("Missing required array for startups")
    if not isinstance(raw_players, list):
        errors.append("Missing required array for players")
    if not isinstance(raw_badges, list):
        errors.append("Missing required array for badges")

    startups = raw_startups if isinstance(raw_startups, list) else []
    players = raw_players if isinstance(raw_players, list) else []
    badges = raw_badges if isinstance(raw_badges, list) else []

    startup_map: dict[str, tuple[int, int, int]] = {}
    startup_addresses: set[str] = set()
    for st in startups:
        try:
            if not isinstance(st, dict):
                raise ValueError("Startup entry must be an object")
            st_id = _require_non_empty_string(st.get("startupId"), "startup.startupId")
            st_addr = _require_non_empty_string(st.get("address"), f"startup({st_id}).address")
            if st_id in startup_map:
                errors.append(f"Duplicate startup startupId: {st_id}")
            if st_addr in startup_addresses:
                errors.append(f"Duplicate startup address: {st_addr}")
            startup_addresses.add(st_addr)
            _require_boolean(st.get("backingEnabled"), f"startup({st_id}).backingEnabled")
            badge_count = _parse_u64(st.get("badgeCount"), f"startup({st_id}).badgeCount")
            free_b = _parse_u64(st.get("freeBadges"), f"startup({st_id}).freeBadges")
            extra_b = _parse_u64(st.get("extraBadges"), f"startup({st_id}).extraBadges")
            if free_b + extra_b != badge_count:
                errors.append(
                    f"Startup {st_id} count mismatch: freeBadges({free_b}) + extraBadges({extra_b}) !== badgeCount({badge_count})"
                )
            startup_map[st_id] = (badge_count, free_b, extra_b)
        except ValueError as exc:
            errors.append(str(exc))

    player_map: dict[str, tuple[int, int]] = {}
    player_addresses: set[str] = set()
    sum_player_free = 0
    sum_player_extra = 0
    for p in players:
        try:
            if not isinstance(p, dict):
                raise ValueError("Player entry must be an object")
            signer = _require_non_empty_string(p.get("signer"), "player.signer")
            p_addr = _require_non_empty_string(p.get("address"), f"player({signer}).address")
            if signer in player_map:
                errors.append(f"Duplicate player signer: {signer}")
            if p_addr in player_addresses:
                errors.append(f"Duplicate player address: {p_addr}")
            player_addresses.add(p_addr)
            free_used = _parse_u64(p.get("freeBadgesUsed"), f"player({signer}).freeBadgesUsed")
            extra_used = _parse_u64(p.get("extraBadgesUsed"), f"player({signer}).extraBadgesUsed")
            if free_badge_limit > 0 and free_used > free_badge_limit:
                errors.append(
                    f"Player {signer} exceeded freeBadgeLimit: used={free_used} > limit={free_badge_limit}"
                )
            sum_player_free += free_used
            sum_player_extra += extra_used
            player_map[signer] = (free_used, extra_used)
        except ValueError as exc:
            errors.append(str(exc))

    badge_keys: set[tuple[str, str]] = set()
    badge_addresses: set[str] = set()
    startup_badge_numbers: dict[str, list[int]] = {}
    startup_kind_counts: dict[str, list[int]] = {}
    player_season_counts: dict[str, list[int]] = {}

    for b in badges:
        try:
            if not isinstance(b, dict):
                raise ValueError("Badge entry must be an object")
            st_id = _require_non_empty_string(b.get("startupId"), "badge.startupId")
            wallet = _require_non_empty_string(b.get("wallet"), "badge.wallet")
            b_addr = _require_non_empty_string(b.get("address"), f"badge({st_id},{wallet}).address")
            key = (st_id, wallet)
            if key in badge_keys:
                errors.append(f"Duplicate badge key: startupId={st_id} wallet={wallet}")
            if b_addr in badge_addresses:
                errors.append(f"Duplicate badge address: {b_addr}")
            badge_keys.add(key)
            badge_addresses.add(b_addr)

            b_season_id = str(_parse_u64(b.get("seasonId"), f"badge({st_id},{wallet}).seasonId"))
            number = _parse_u64(b.get("number"), f"badge({st_id},{wallet}).number")
            kind = _require_badge_kind(b.get("kind"), f"badge({st_id},{wallet}).kind")
            _parse_i64(b.get("backedAt"), f"badge({st_id},{wallet}).backedAt")
            _parse_u64(b.get("backedSlot"), f"badge({st_id},{wallet}).backedSlot")

            if st_id not in startup_map:
                errors.append(f"Orphan badge for unknown startup {st_id} (wallet={wallet})")
            if b_season_id == season_id_str:
                if wallet not in player_map:
                    errors.append(
                        f"Orphan badge in season {season_id_str} for unknown player {wallet}"
                    )
                else:
                    cur = player_season_counts.setdefault(wallet, [0, 0])
                    cur[0 if kind == "free" else 1] += 1

            startup_badge_numbers.setdefault(st_id, []).append(number)
            st_cur = startup_kind_counts.setdefault(st_id, [0, 0])
            st_cur[0 if kind == "free" else 1] += 1
        except ValueError as exc:
            errors.append(str(exc))

    for st_id, (badge_count, free_b, extra_b) in startup_map.items():
        nums = sorted(startup_badge_numbers.get(st_id, []))
        counts = startup_kind_counts.get(st_id, [0, 0])
        if len(nums) != badge_count:
            errors.append(f"Startup {st_id} badgeCount={badge_count} !== badges.length={len(nums)}")
        if counts[0] != free_b:
            errors.append(f"Startup {st_id} freeBadges={free_b} !== counted={counts[0]}")
        if counts[1] != extra_b:
            errors.append(f"Startup {st_id} extraBadges={extra_b} !== counted={counts[1]}")
        for idx, num in enumerate(nums):
            expected = idx + 1
            if num != expected:
                errors.append(
                    f"Startup {st_id} badge numbering gap/duplicate: expected {expected}, got {num}"
                )
                break

    for signer, (free_used, extra_used) in player_map.items():
        counted = player_season_counts.get(signer, [0, 0])
        if free_used != counted[0]:
            errors.append(f"Player {signer} freeBadgesUsed={free_used} !== counted={counted[0]}")
        if extra_used != counted[1]:
            errors.append(f"Player {signer} extraBadgesUsed={extra_used} !== counted={counted[1]}")

    if season_players != len(players):
        errors.append(
            f"Season players mismatch: season.players={season_players} !== players.length={len(players)}"
        )
    if season_free_badges != sum_player_free:
        errors.append(
            f"Season freeBadges mismatch: season.freeBadges={season_free_badges} !== sum(player.freeBadgesUsed)={sum_player_free}"
        )
    if season_extra_badges != sum_player_extra:
        errors.append(
            f"Season extraBadges mismatch: season.extraBadges={season_extra_badges} !== sum(player.extraBadgesUsed)={sum_player_extra}"
        )

    total_startup_badges = sum(v[0] for v in startup_map.values())

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "totals": {
            "players": len(players),
            "startups": len(startups),
            "badges": len(badges),
            "seasonFreeBadges": str(season_free_badges),
            "seasonExtraBadges": str(season_extra_badges),
            "totalStartupBadges": str(total_startup_badges),
        },
    }


def build_canonical_body(raw: dict[str, Any]) -> dict[str, Any]:
    """Build canonical Snapshot v2 body matching scout/validator/src/snapshot.js field order."""
    if not isinstance(raw, dict):
        raise ValueError("Snapshot input must be an object")

    cluster = _require_non_empty_string(raw.get("cluster"), "cluster")
    genesis_hash = _require_non_empty_string(raw.get("genesisHash"), "genesisHash")
    slot = str(_parse_u64(raw.get("slot"), "slot"))
    program_id = _require_non_empty_string(raw.get("programId"), "programId")
    idl_sha256 = _require_hex_sha256(raw.get("idlSha256"), "idlSha256")

    raw_season = raw.get("season")
    if not isinstance(raw_season, dict):
        raise ValueError("Missing required object for season")
    season = {
        "seasonId": str(_parse_u64(raw_season.get("seasonId"), "season.seasonId")),
        "address": _require_non_empty_string(raw_season.get("address"), "season.address"),
        "freeBadgeLimit": str(_parse_u64(raw_season.get("freeBadgeLimit"), "season.freeBadgeLimit")),
        "enrollmentPaused": _require_boolean(raw_season.get("enrollmentPaused"), "season.enrollmentPaused"),
        "backingPaused": _require_boolean(raw_season.get("backingPaused"), "season.backingPaused"),
        "extraBadgesEnabled": _require_boolean(
            raw_season.get("extraBadgesEnabled"), "season.extraBadgesEnabled"
        ),
        "players": str(_parse_u64(raw_season.get("players"), "season.players")),
        "freeBadges": str(_parse_u64(raw_season.get("freeBadges"), "season.freeBadges")),
        "extraBadges": str(_parse_u64(raw_season.get("extraBadges"), "season.extraBadges")),
    }

    if not isinstance(raw.get("startups"), list):
        raise ValueError("Missing required array for startups")
    if not isinstance(raw.get("players"), list):
        raise ValueError("Missing required array for players")
    if not isinstance(raw.get("badges"), list):
        raise ValueError("Missing required array for badges")

    startups = []
    for st in raw["startups"]:
        if not isinstance(st, dict):
            raise ValueError("Startup entry must be an object")
        st_id = _require_non_empty_string(st.get("startupId"), "startup.startupId")
        startups.append(
            {
                "startupId": st_id,
                "address": _require_non_empty_string(st.get("address"), f"startup({st_id}).address"),
                "backingEnabled": _require_boolean(
                    st.get("backingEnabled"), f"startup({st_id}).backingEnabled"
                ),
                "badgeCount": str(_parse_u64(st.get("badgeCount"), f"startup({st_id}).badgeCount")),
                "freeBadges": str(_parse_u64(st.get("freeBadges"), f"startup({st_id}).freeBadges")),
                "extraBadges": str(_parse_u64(st.get("extraBadges"), f"startup({st_id}).extraBadges")),
            }
        )
    startups.sort(key=lambda item: item["startupId"])

    players = []
    for p in raw["players"]:
        if not isinstance(p, dict):
            raise ValueError("Player entry must be an object")
        signer = _require_non_empty_string(p.get("signer"), "player.signer")
        players.append(
            {
                "signer": signer,
                "address": _require_non_empty_string(p.get("address"), f"player({signer}).address"),
                "freeBadgesUsed": str(
                    _parse_u64(p.get("freeBadgesUsed"), f"player({signer}).freeBadgesUsed")
                ),
                "extraBadgesUsed": str(
                    _parse_u64(p.get("extraBadgesUsed"), f"player({signer}).extraBadgesUsed")
                ),
            }
        )
    players.sort(key=lambda item: item["signer"])

    badges = []
    for b in raw["badges"]:
        if not isinstance(b, dict):
            raise ValueError("Badge entry must be an object")
        st_id = _require_non_empty_string(b.get("startupId"), "badge.startupId")
        wallet = _require_non_empty_string(b.get("wallet"), "badge.wallet")
        badges.append(
            {
                "startupId": st_id,
                "wallet": wallet,
                "address": _require_non_empty_string(
                    b.get("address"), f"badge({st_id},{wallet}).address"
                ),
                "seasonId": str(_parse_u64(b.get("seasonId"), f"badge({st_id},{wallet}).seasonId")),
                "number": str(_parse_u64(b.get("number"), f"badge({st_id},{wallet}).number")),
                "kind": _require_badge_kind(b.get("kind"), f"badge({st_id},{wallet}).kind"),
                "backedAt": str(_parse_i64(b.get("backedAt"), f"badge({st_id},{wallet}).backedAt")),
                "backedSlot": str(
                    _parse_u64(b.get("backedSlot"), f"badge({st_id},{wallet}).backedSlot")
                ),
            }
        )
    badges.sort(key=lambda item: (item["startupId"], item["wallet"]))

    return {
        "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
        "cluster": cluster,
        "genesisHash": genesis_hash,
        "slot": slot,
        "programId": program_id,
        "idlSha256": idl_sha256,
        "season": season,
        "startups": startups,
        "players": players,
        "badges": badges,
    }


_ALLOWED_SNAPSHOT_KEYS = frozenset(
    {
        "schemaVersion",
        "cluster",
        "genesisHash",
        "slot",
        "programId",
        "idlSha256",
        "season",
        "startups",
        "players",
        "badges",
        "invariants",
        "snapshotSha256",
    }
)
_ALLOWED_SEASON_KEYS = frozenset(
    {
        "seasonId",
        "address",
        "freeBadgeLimit",
        "enrollmentPaused",
        "backingPaused",
        "extraBadgesEnabled",
        "players",
        "freeBadges",
        "extraBadges",
    }
)
_ALLOWED_STARTUP_KEYS = frozenset(
    {"startupId", "address", "backingEnabled", "badgeCount", "freeBadges", "extraBadges"}
)
_ALLOWED_PLAYER_KEYS = frozenset({"signer", "address", "freeBadgesUsed", "extraBadgesUsed"})
_ALLOWED_BADGE_KEYS = frozenset(
    {"startupId", "wallet", "address", "seasonId", "number", "kind", "backedAt", "backedSlot"}
)


def _check_no_unknown_snapshot_keys(snapshot: dict[str, Any], errors: list[str]) -> None:
    extra_top = sorted(set(snapshot.keys()) - _ALLOWED_SNAPSHOT_KEYS)
    if extra_top:
        errors.append(f"Unexpected snapshot top-level fields: {', '.join(extra_top)}")
    season = snapshot.get("season")
    if isinstance(season, dict):
        extra_season = sorted(set(season.keys()) - _ALLOWED_SEASON_KEYS)
        if extra_season:
            errors.append(f"Unexpected snapshot season fields: {', '.join(extra_season)}")
    for idx, st in enumerate(snapshot.get("startups") or []):
        if isinstance(st, dict):
            extra_st = sorted(set(st.keys()) - _ALLOWED_STARTUP_KEYS)
            if extra_st:
                errors.append(f"Unexpected startup[{idx}] fields: {', '.join(extra_st)}")
    for idx, p in enumerate(snapshot.get("players") or []):
        if isinstance(p, dict):
            extra_p = sorted(set(p.keys()) - _ALLOWED_PLAYER_KEYS)
            if extra_p:
                errors.append(f"Unexpected player[{idx}] fields: {', '.join(extra_p)}")
    for idx, b in enumerate(snapshot.get("badges") or []):
        if isinstance(b, dict):
            extra_b = sorted(set(b.keys()) - _ALLOWED_BADGE_KEYS)
            if extra_b:
                errors.append(f"Unexpected badge[{idx}] fields: {', '.join(extra_b)}")


def canonicalize_snapshot(raw: dict[str, Any]) -> dict[str, Any]:
    """Produce canonical Snapshot v2 JSON object with invariant check and SHA-256 digest."""
    body = build_canonical_body(raw)
    invariants = verify_badge_invariants(body)
    canonical_json = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
    snapshot_sha256 = hashlib.sha256(canonical_json.encode("utf-8")).hexdigest()
    return {
        **body,
        "invariants": invariants,
        "snapshotSha256": snapshot_sha256,
    }


def validate_snapshot(snapshot: dict[str, Any]) -> dict[str, Any]:
    """Fail-closed consumer validator for Snapshot Schema v2."""
    errors: list[str] = []
    if not isinstance(snapshot, dict):
        return {"ok": False, "errors": ["Snapshot must be a JSON object"]}

    _check_no_unknown_snapshot_keys(snapshot, errors)

    if snapshot.get("schemaVersion") != SNAPSHOT_SCHEMA_VERSION or isinstance(
        snapshot.get("schemaVersion"), bool
    ):
        errors.append(
            f"Unsupported schemaVersion: expected {SNAPSHOT_SCHEMA_VERSION}, got {snapshot.get('schemaVersion')!r}"
        )

    slot = snapshot.get("slot")
    if not isinstance(slot, str) or not CANONICAL_U64_RE.fullmatch(slot):
        errors.append(f"slot must be a canonical u64 decimal string, got {type(slot).__name__}")

    cluster = snapshot.get("cluster")
    if isinstance(cluster, str):
        if cluster.lower() in FORBIDDEN_CLUSTERS or "mainnet" in cluster.lower():
            errors.append(f"Forbidden snapshot cluster: {cluster}")
        elif cluster not in ALLOWED_CLUSTERS:
            errors.append(f"Unsupported snapshot cluster: {cluster}")

    genesis_hash = snapshot.get("genesisHash")
    if isinstance(genesis_hash, str) and genesis_hash in FORBIDDEN_GENESIS_HASHES:
        errors.append(f"Forbidden snapshot genesisHash (mainnet/testnet): {genesis_hash}")

    try:
        recomputed = canonicalize_snapshot(snapshot)
    except ValueError as exc:
        errors.append(str(exc))
        return {"ok": False, "errors": errors}

    if not recomputed["invariants"]["ok"]:
        errors.extend(recomputed["invariants"]["errors"])

    if snapshot.get("snapshotSha256") != recomputed["snapshotSha256"]:
        errors.append(
            f"snapshotSha256 mismatch: expected {recomputed['snapshotSha256']}, "
            f"got {snapshot.get('snapshotSha256')!r}"
        )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "snapshotSha256": recomputed["snapshotSha256"],
        "totals": recomputed["invariants"]["totals"],
    }


def validate_snapshot_against_manifest(
    snapshot: dict[str, Any],
    manifest: dict[str, Any],
) -> dict[str, Any]:
    """Validate a Snapshot v2 and bind its cluster, genesis, program, IDL, and season to a manifest."""
    result = validate_snapshot(snapshot)
    errors = list(result["errors"])

    if isinstance(snapshot, dict) and isinstance(manifest, dict):
        if snapshot.get("cluster") != manifest.get("cluster"):
            errors.append(
                f"Snapshot cluster mismatch: manifest={manifest.get('cluster')!r}, "
                f"snapshot={snapshot.get('cluster')!r}"
            )
        if snapshot.get("genesisHash") != manifest.get("genesis_hash"):
            errors.append(
                f"Snapshot genesisHash mismatch: manifest={manifest.get('genesis_hash')!r}, "
                f"snapshot={snapshot.get('genesisHash')!r}"
            )
        if snapshot.get("programId") != manifest.get("program_id"):
            errors.append(
                f"Snapshot programId mismatch: manifest={manifest.get('program_id')!r}, "
                f"snapshot={snapshot.get('programId')!r}"
            )
        if snapshot.get("idlSha256") != manifest.get("idl_sha256"):
            errors.append(
                f"Snapshot idlSha256 mismatch: manifest={manifest.get('idl_sha256')!r}, "
                f"snapshot={snapshot.get('idlSha256')!r}"
            )
        snap_season = snapshot.get("season") or {}
        man_season = manifest.get("season") or {}
        if snap_season.get("seasonId") != man_season.get("season_id"):
            errors.append(
                f"Snapshot seasonId mismatch: manifest={man_season.get('season_id')!r}, "
                f"snapshot={snap_season.get('seasonId')!r}"
            )
        if snap_season.get("freeBadgeLimit") != man_season.get("free_badge_limit"):
            errors.append(
                f"Snapshot freeBadgeLimit mismatch: manifest={man_season.get('free_badge_limit')!r}, "
                f"snapshot={snap_season.get('freeBadgeLimit')!r}"
            )
        man_pdas = manifest.get("pdas") or {}
        if snap_season.get("address") != man_pdas.get("season"):
            errors.append(
                f"Snapshot season PDA mismatch: manifest={man_pdas.get('season')!r}, "
                f"snapshot={snap_season.get('address')!r}"
            )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "snapshotSha256": result.get("snapshotSha256"),
        "totals": result.get("totals"),
    }
