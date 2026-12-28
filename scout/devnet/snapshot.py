"""Strict Snapshot Schema v1 validator and integer curve conservation checker.

Produces byte-for-byte identical canonical JSON and `snapshotSha256` digests as
`scout/validator/src/snapshot.js` (#97).
"""

from __future__ import annotations

import hashlib
import json
from typing import Any

from .constants import (
    CANONICAL_U64_RE,
    FEE_BPS,
    FORBIDDEN_CLUSTERS,
    FORBIDDEN_GENESIS_HASHES,
    HEX_SHA256_RE,
    INITIAL_GRANT,
    SLOPE_MICROCREDITS,
    SNAPSHOT_SCHEMA_VERSION,
    U64_MAX,
)


def _area(lo: int, hi: int) -> int | None:
    if lo < 0 or hi < lo or hi > U64_MAX:
        return None
    diff = hi * hi - lo * lo
    value = (SLOPE_MICROCREDITS * diff) // 2
    if value < 0 or value > U64_MAX:
        return None
    return value


def buy_cost(supply: int, amount: int) -> int | None:
    if supply < 0 or amount < 0 or supply + amount > U64_MAX:
        return None
    return _area(supply, supply + amount)


def sell_refund(supply: int, amount: int) -> int | None:
    if supply < 0 or amount < 0 or amount > supply:
        return None
    return _area(supply - amount, supply)


def fee(microcredits: int) -> int:
    if microcredits < 0:
        raise ValueError("fee input must be non-negative")
    return (microcredits * FEE_BPS) // 10_000


def reserve_for_supply(supply: int) -> int | None:
    return buy_cost(0, supply)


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


def verify_conservation(
    snapshot: dict[str, Any], *, initial_grant: int = INITIAL_GRANT
) -> dict[str, Any]:
    """Verify structural, uniqueness, orphan, curve reserve, fee sink, and grant conservation invariants."""
    errors: list[str] = []

    if not isinstance(snapshot, dict):
        return {"ok": False, "errors": ["Snapshot must be an object"], "totals": None}

    season_players = 0
    season_available = 0
    season_reserve = 0
    fee_sink = 0
    total_grants = 0
    try:
        _require_non_empty_string(snapshot.get("cluster"), "cluster")
        _require_non_empty_string(snapshot.get("genesisHash"), "genesisHash")
        _parse_u64(snapshot.get("slot"), "slot")
        _require_non_empty_string(snapshot.get("programId"), "programId")
        _require_hex_sha256(snapshot.get("idlSha256"), "idlSha256")
        season = snapshot.get("season")
        if not isinstance(season, dict):
            raise ValueError("Missing required object for season")
        _require_non_empty_string(season.get("seasonId"), "season.seasonId")
        _parse_u64(season.get("seasonId"), "season.seasonId")
        _require_non_empty_string(season.get("address"), "season.address")
        _require_boolean(season.get("buysPaused"), "season.buysPaused")
        season_players = _parse_u64(season.get("players"), "season.players")
        season_available = _parse_u64(season.get("available"), "season.available")
        season_reserve = _parse_u64(season.get("reserve"), "season.reserve")
        fee_sink = _parse_u64(season.get("feeSink"), "season.feeSink")
        total_grants = _parse_u64(season.get("totalGrants"), "season.totalGrants")
    except ValueError as exc:
        errors.append(str(exc))

    raw_markets = snapshot.get("markets")
    raw_players = snapshot.get("players")
    raw_positions = snapshot.get("positions")
    if not isinstance(raw_markets, list):
        errors.append("Missing required array for markets")
    if not isinstance(raw_players, list):
        errors.append("Missing required array for players")
    if not isinstance(raw_positions, list):
        errors.append("Missing required array for positions")

    markets = raw_markets if isinstance(raw_markets, list) else []
    players = raw_players if isinstance(raw_players, list) else []
    positions = raw_positions if isinstance(raw_positions, list) else []

    market_ids: set[str] = set()
    market_addresses: set[str] = set()
    for m in markets:
        try:
            if not isinstance(m, dict):
                raise ValueError("Market entry must be an object")
            m_id = _require_non_empty_string(m.get("startupId"), "market.startupId")
            m_addr = _require_non_empty_string(m.get("address"), f"market({m_id}).address")
            if m_id in market_ids:
                errors.append(f"Duplicate market startupId: {m_id}")
            if m_addr in market_addresses:
                errors.append(f"Duplicate market address: {m_addr}")
            market_ids.add(m_id)
            market_addresses.add(m_addr)
        except ValueError as exc:
            errors.append(str(exc))

    player_signers: set[str] = set()
    player_addresses: set[str] = set()
    total_balances = 0
    for p in players:
        try:
            if not isinstance(p, dict):
                raise ValueError("Player entry must be an object")
            signer = _require_non_empty_string(p.get("signer"), "player.signer")
            p_addr = _require_non_empty_string(p.get("address"), f"player({signer}).address")
            if signer in player_signers:
                errors.append(f"Duplicate player signer: {signer}")
            if p_addr in player_addresses:
                errors.append(f"Duplicate player address: {p_addr}")
            player_signers.add(signer)
            player_addresses.add(p_addr)
            bal = _parse_u64(p.get("balance"), f"player({signer}).balance")
            _parse_u64(p.get("sequence"), f"player({signer}).sequence")
            total_balances += bal
        except ValueError as exc:
            errors.append(str(exc))

    position_keys: set[tuple[str, str]] = set()
    position_addresses: set[str] = set()
    position_sums_by_market: dict[str, int] = {}
    for pos in positions:
        try:
            if not isinstance(pos, dict):
                raise ValueError("Position entry must be an object")
            m_id = _require_non_empty_string(pos.get("market"), "position.market")
            p_signer = _require_non_empty_string(pos.get("player"), "position.player")
            pos_addr = _require_non_empty_string(
                pos.get("address"), f"position({m_id},{p_signer}).address"
            )
            key = (m_id, p_signer)
            if key in position_keys:
                errors.append(f"Duplicate position key: market={m_id} player={p_signer}")
            if pos_addr in position_addresses:
                errors.append(f"Duplicate position address: {pos_addr}")
            position_keys.add(key)
            position_addresses.add(pos_addr)

            qty = _parse_u64(pos.get("quantity"), f"position({m_id},{p_signer}).quantity")
            if m_id not in market_ids:
                errors.append(
                    f"Orphan position for unknown market {m_id} (player={p_signer}, quantity={qty})"
                )
            if p_signer not in player_signers:
                errors.append(
                    f"Orphan position for unknown player {p_signer} (market={m_id}, quantity={qty})"
                )
            position_sums_by_market[m_id] = position_sums_by_market.get(m_id, 0) + qty
        except ValueError as exc:
            errors.append(str(exc))

    total_reserves = 0
    total_market_fees = 0
    for m in markets:
        try:
            if not isinstance(m, dict):
                continue
            m_id = _require_non_empty_string(m.get("startupId"), "market.startupId")
            supply = _parse_u64(m.get("supply"), f"market({m_id}).supply")
            reserve = _parse_u64(m.get("reserve"), f"market({m_id}).reserve")
            market_fees = _parse_u64(m.get("fees"), f"market({m_id}).fees")
            if "maxSupply" in m and m["maxSupply"] is not None:
                _parse_u64(m["maxSupply"], f"market({m_id}).maxSupply")
            if "active" in m and m["active"] is not None:
                _require_boolean(m["active"], f"market({m_id}).active")

            expected_reserve = reserve_for_supply(supply)
            if expected_reserve is None or reserve != expected_reserve:
                errors.append(
                    f"Market {m_id} reserve mismatch: on-chain={reserve}, expected={expected_reserve} for supply={supply}"
                )

            summed_positions = position_sums_by_market.get(m_id, 0)
            if supply != summed_positions:
                errors.append(
                    f"Market {m_id} supply mismatch: market.supply={supply}, sum(positions)={summed_positions}"
                )
            total_reserves += reserve
            total_market_fees += market_fees
        except ValueError as exc:
            errors.append(str(exc))

    if season_players != len(players):
        errors.append(
            f"Season players count mismatch: season.players={season_players} !== players.length={len(players)}"
        )

    if season_available != total_balances:
        errors.append(
            f"Season available mismatch: season.available={season_available} !== sum(player.balance)={total_balances}"
        )

    if season_reserve != total_reserves:
        errors.append(
            f"Season reserve mismatch: season.reserve={season_reserve} !== sum(market.reserve)={total_reserves}"
        )

    if total_market_fees != fee_sink:
        errors.append(
            f"Fee sink mismatch: sum(market.fees)={total_market_fees} !== season.feeSink={fee_sink}"
        )

    expected_total_grants = len(players) * _parse_u64(initial_grant, "initialGrant")
    if total_grants != expected_total_grants:
        errors.append(
            f"Total grants mismatch: season.totalGrants={total_grants}, players({len(players)})*grant={expected_total_grants}"
        )

    accounted = total_balances + total_reserves + fee_sink
    if accounted != total_grants:
        errors.append(
            f"Season conservation violation: balances({total_balances}) + reserves({total_reserves}) + "
            f"feeSink({fee_sink}) = {accounted} !== totalGrants({total_grants})"
        )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "totals": {
            "players": len(players),
            "markets": len(markets),
            "positions": len(positions),
            "totalBalances": str(total_balances),
            "totalReserves": str(total_reserves),
            "totalMarketFees": str(total_market_fees),
            "feeSink": str(fee_sink),
            "totalGrants": str(total_grants),
            "accounted": str(accounted),
        },
    }


def build_canonical_body(raw: dict[str, Any]) -> dict[str, Any]:
    """Build the canonical Snapshot v1 body matching scout/validator/src/snapshot.js field order."""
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
        "buysPaused": _require_boolean(raw_season.get("buysPaused"), "season.buysPaused"),
        "players": str(_parse_u64(raw_season.get("players"), "season.players")),
        "available": str(_parse_u64(raw_season.get("available"), "season.available")),
        "reserve": str(_parse_u64(raw_season.get("reserve"), "season.reserve")),
        "feeSink": str(_parse_u64(raw_season.get("feeSink"), "season.feeSink")),
        "totalGrants": str(_parse_u64(raw_season.get("totalGrants"), "season.totalGrants")),
    }

    if not isinstance(raw.get("markets"), list):
        raise ValueError("Missing required array for markets")
    if not isinstance(raw.get("players"), list):
        raise ValueError("Missing required array for players")
    if not isinstance(raw.get("positions"), list):
        raise ValueError("Missing required array for positions")

    markets = []
    for m in raw["markets"]:
        if not isinstance(m, dict):
            raise ValueError("Market entry must be an object")
        startup_id = _require_non_empty_string(m.get("startupId"), "market.startupId")
        entry: dict[str, Any] = {
            "startupId": startup_id,
            "address": _require_non_empty_string(m.get("address"), f"market({startup_id}).address"),
            "supply": str(_parse_u64(m.get("supply"), f"market({startup_id}).supply")),
            "reserve": str(_parse_u64(m.get("reserve"), f"market({startup_id}).reserve")),
            "fees": str(_parse_u64(m.get("fees"), f"market({startup_id}).fees")),
        }
        if "maxSupply" in m and m["maxSupply"] is not None:
            entry["maxSupply"] = str(
                _parse_u64(m["maxSupply"], f"market({startup_id}).maxSupply")
            )
        if "active" in m and m["active"] is not None:
            entry["active"] = _require_boolean(m["active"], f"market({startup_id}).active")
        markets.append(entry)
    markets.sort(key=lambda item: item["startupId"])

    players = []
    for p in raw["players"]:
        if not isinstance(p, dict):
            raise ValueError("Player entry must be an object")
        signer = _require_non_empty_string(p.get("signer"), "player.signer")
        players.append(
            {
                "signer": signer,
                "address": _require_non_empty_string(p.get("address"), f"player({signer}).address"),
                "balance": str(_parse_u64(p.get("balance"), f"player({signer}).balance")),
                "sequence": str(_parse_u64(p.get("sequence"), f"player({signer}).sequence")),
            }
        )
    players.sort(key=lambda item: item["signer"])

    positions = []
    for pos in raw["positions"]:
        if not isinstance(pos, dict):
            raise ValueError("Position entry must be an object")
        market = _require_non_empty_string(pos.get("market"), "position.market")
        player = _require_non_empty_string(pos.get("player"), "position.player")
        positions.append(
            {
                "market": market,
                "player": player,
                "address": _require_non_empty_string(
                    pos.get("address"), f"position({market},{player}).address"
                ),
                "quantity": str(
                    _parse_u64(pos.get("quantity"), f"position({market},{player}).quantity")
                ),
            }
        )
    positions.sort(key=lambda item: (item["market"], item["player"]))

    return {
        "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
        "cluster": cluster,
        "genesisHash": genesis_hash,
        "slot": slot,
        "programId": program_id,
        "idlSha256": idl_sha256,
        "season": season,
        "markets": markets,
        "players": players,
        "positions": positions,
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
        "markets",
        "players",
        "positions",
        "conservation",
        "snapshotSha256",
    }
)
_ALLOWED_SEASON_KEYS = frozenset(
    {
        "seasonId",
        "address",
        "buysPaused",
        "players",
        "available",
        "reserve",
        "feeSink",
        "totalGrants",
    }
)
_ALLOWED_MARKET_KEYS = frozenset(
    {"startupId", "address", "supply", "reserve", "fees", "maxSupply", "active"}
)
_ALLOWED_PLAYER_KEYS = frozenset({"signer", "address", "balance", "sequence"})
_ALLOWED_POSITION_KEYS = frozenset({"market", "player", "address", "quantity"})


def _check_no_unknown_snapshot_keys(snapshot: dict[str, Any], errors: list[str]) -> None:
    extra_top = sorted(set(snapshot.keys()) - _ALLOWED_SNAPSHOT_KEYS)
    if extra_top:
        errors.append(f"Unexpected snapshot top-level fields: {', '.join(extra_top)}")
    season = snapshot.get("season")
    if isinstance(season, dict):
        extra_season = sorted(set(season.keys()) - _ALLOWED_SEASON_KEYS)
        if extra_season:
            errors.append(f"Unexpected snapshot season fields: {', '.join(extra_season)}")
    for idx, m in enumerate(snapshot.get("markets") or []):
        if isinstance(m, dict):
            extra_m = sorted(set(m.keys()) - _ALLOWED_MARKET_KEYS)
            if extra_m:
                errors.append(f"Unexpected market[{idx}] fields: {', '.join(extra_m)}")
    for idx, p in enumerate(snapshot.get("players") or []):
        if isinstance(p, dict):
            extra_p = sorted(set(p.keys()) - _ALLOWED_PLAYER_KEYS)
            if extra_p:
                errors.append(f"Unexpected player[{idx}] fields: {', '.join(extra_p)}")
    for idx, pos in enumerate(snapshot.get("positions") or []):
        if isinstance(pos, dict):
            extra_pos = sorted(set(pos.keys()) - _ALLOWED_POSITION_KEYS)
            if extra_pos:
                errors.append(f"Unexpected position[{idx}] fields: {', '.join(extra_pos)}")


def canonicalize_snapshot(
    raw: dict[str, Any], *, initial_grant: int = INITIAL_GRANT
) -> dict[str, Any]:
    """Produce canonical Snapshot v1 JSON object with conservation check and SHA-256 digest."""
    body = build_canonical_body(raw)
    conservation = verify_conservation(body, initial_grant=initial_grant)
    canonical_json = json.dumps(body, separators=(",", ":"), ensure_ascii=False)
    snapshot_sha256 = hashlib.sha256(canonical_json.encode("utf-8")).hexdigest()
    return {
        **body,
        "conservation": conservation,
        "snapshotSha256": snapshot_sha256,
    }


def validate_snapshot(
    snapshot: dict[str, Any], *, initial_grant: int = INITIAL_GRANT
) -> dict[str, Any]:
    """Fail-closed consumer validator for Snapshot Schema v1."""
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
    if isinstance(cluster, str) and (
        cluster.lower() in FORBIDDEN_CLUSTERS or "mainnet" in cluster.lower()
    ):
        errors.append(f"Forbidden snapshot cluster: {cluster}")

    genesis_hash = snapshot.get("genesisHash")
    if isinstance(genesis_hash, str) and genesis_hash in FORBIDDEN_GENESIS_HASHES:
        errors.append(f"Forbidden snapshot genesisHash (mainnet/testnet): {genesis_hash}")

    try:
        recomputed = canonicalize_snapshot(snapshot, initial_grant=initial_grant)
    except ValueError as exc:
        errors.append(str(exc))
        return {"ok": False, "errors": errors}

    if not recomputed["conservation"]["ok"]:
        errors.extend(recomputed["conservation"]["errors"])

    if snapshot.get("snapshotSha256") != recomputed["snapshotSha256"]:
        errors.append(
            f"snapshotSha256 mismatch: expected {recomputed['snapshotSha256']}, "
            f"got {snapshot.get('snapshotSha256')!r}"
        )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "snapshotSha256": recomputed["snapshotSha256"],
        "totals": recomputed["conservation"]["totals"],
    }


def validate_snapshot_against_manifest(
    snapshot: dict[str, Any],
    manifest: dict[str, Any],
    *,
    initial_grant: int = INITIAL_GRANT,
) -> dict[str, Any]:
    """Validate a Snapshot v1 and bind its cluster, genesis, program, IDL, and season to a manifest."""
    result = validate_snapshot(snapshot, initial_grant=initial_grant)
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
