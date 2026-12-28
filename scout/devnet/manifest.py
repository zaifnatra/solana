"""Offline Devnet manifest, IDL/ABI, and cluster/authority binding validation (#98).

Fails closed on mainnet, unsupported genesis hashes, custom non-devnet RPC URLs,
program/IDL/PDA/authority/binary mismatches, legacy program ID reuse, or leaked secret fields.
Never submits RPC transactions or deploys programs.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
from typing import Any

from .constants import (
    ABI_VERSION,
    ALLOWED_CLUSTERS,
    CANONICAL_U64_RE,
    DEFAULT_PUBKEY,
    DEVNET_CLUSTER,
    DEVNET_GENESIS_HASH,
    DEVNET_RPC,
    FORBIDDEN_CLUSTERS,
    FORBIDDEN_GENESIS_HASHES,
    FORBIDDEN_INSTRUCTION_SUBSTRINGS,
    FROZEN_IDL_SHA256_V1,
    FROZEN_PROGRAM_ID_V1,
    HEX_SHA256_RE,
    INITIAL_GRANT,
    LOCALNET_CLUSTER,
    LOOPBACK_RPC_RE,
    MAINNET_GENESIS_HASH,
    MANIFEST_SCHEMA_VERSION,
    MAX_BUY_AMOUNT,
    MAX_MARKET_SUPPLY,
    MAX_ORDER_LIFETIME_SECS,
    REQUIRED_ACCOUNTS_V1,
    REQUIRED_EVENTS_V1,
    REQUIRED_INSTRUCTIONS_V1,
    RETIRED_DEVNET_GENESIS_HASHES,
    U64_MAX,
)
from .pda import b58decode_32, derive_config_pda, derive_season_pda, is_valid_32_byte_base58

ROOT = Path(__file__).resolve().parents[2]

REQUIRED_MANIFEST_KEYS = frozenset(
    {
        "schema_version",
        "abi_version",
        "cluster",
        "rpc_url",
        "genesis_hash",
        "program_id",
        "idl_sha256",
        "binary_sha256",
        "authorities",
        "pdas",
        "season",
        "limits",
    }
)

OPTIONAL_MANIFEST_KEYS = frozenset({"program_commit", "notes"})

REQUIRED_AUTHORITY_KEYS = frozenset(
    {
        "upgrade_authority",
        "admin",
        "approver",
        "enroller",
        "fee_sponsor",
    }
)

OPTIONAL_AUTHORITY_KEYS = frozenset({"pending_admin"})

REQUIRED_PDA_KEYS = frozenset({"config", "season"})

REQUIRED_SEASON_KEYS = frozenset(
    {
        "season_id",
        "starts_at",
        "ends_at",
        "slot_high_water_mark",
        "enrollment_paused",
        "buys_paused",
    }
)

REQUIRED_LIMIT_KEYS = frozenset(
    {
        "initial_grant",
        "max_buy",
        "max_supply",
        "max_order_lifetime_secs",
    }
)

# Forbidden secret-like keys that must never appear in a public manifest.
SECRET_KEY_SUBSTRINGS = (
    "secret",
    "private",
    "keypair",
    "mnemonic",
    "seed_phrase",
    "password",
    "token",
)


def _is_non_bool_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _parse_canonical_u64(value: Any, label: str, errors: list[str]) -> int | None:
    if not isinstance(value, str) or not CANONICAL_U64_RE.fullmatch(value):
        errors.append(f"{label} must be a canonical u64 decimal string")
        return None
    parsed = int(value)
    if parsed < 0 or parsed > U64_MAX:
        errors.append(f"{label} out of u64 range: {value}")
        return None
    return parsed


def _check_pubkey_or_hash(value: Any, label: str, errors: list[str]) -> str | None:
    if not isinstance(value, str):
        errors.append(f"{label} must be a valid 32-byte base58 public key or hash")
        return None
    try:
        b58decode_32(value)
    except ValueError as exc:
        errors.append(f"{label} is not a valid 32-byte base58 public key or hash: {exc}")
        return None
    return value


def _check_sha256(value: Any, label: str, errors: list[str]) -> str | None:
    if not isinstance(value, str) or not HEX_SHA256_RE.fullmatch(value):
        errors.append(f"{label} must be a 64-character lowercase hex SHA-256")
        return None
    return value


def _normalize_optional_pubkey(value: Any) -> str | None:
    """Normalize an on-chain unset default pubkey (all-1s) to None for pending_admin comparisons."""
    if value is None or value == DEFAULT_PUBKEY:
        return None
    return value


def _scan_for_leaked_secrets(obj: Any, path: str, errors: list[str]) -> None:
    if isinstance(obj, dict):
        for key, value in obj.items():
            lowered = str(key).lower()
            if any(sub in lowered for sub in SECRET_KEY_SUBSTRINGS):
                errors.append(f"Forbidden secret-like key in public manifest: {path}.{key}")
            _scan_for_leaked_secrets(value, f"{path}.{key}", errors)
    elif isinstance(obj, list):
        if len(obj) == 64 and all(_is_non_bool_int(x) and 0 <= x <= 255 for x in obj):
            errors.append(f"Raw 64-byte keypair array detected in public manifest at {path}")
        for idx, item in enumerate(obj):
            _scan_for_leaked_secrets(item, f"{path}[{idx}]", errors)


def read_legacy_program_id(repo_root: Path = ROOT) -> str | None:
    """Return the legacy artist engine program ID if present, so scout_game never reuses it."""
    lib_rs = repo_root / "engine/programs/sol_proj/src/lib.rs"
    if not lib_rs.is_file():
        return None
    match = re.search(r'declare_id!\("([^"]+)"\)', lib_rs.read_text(encoding="utf-8"))
    return match.group(1) if match else None


def compute_manifest_sha256(manifest: dict[str, Any]) -> str:
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def validate_idl_document(
    idl: dict[str, Any],
    *,
    expected_program_id: str | None = None,
    raw_bytes: bytes | None = None,
    expected_idl_sha256: str | None = None,
) -> dict[str, Any]:
    """Validate a scout_game v1 Anchor IDL document offline."""
    errors: list[str] = []
    if not isinstance(idl, dict):
        return {"ok": False, "errors": ["IDL must be a JSON object"], "idl_sha256": None}

    actual_sha256: str | None = None
    if raw_bytes is not None:
        actual_sha256 = hashlib.sha256(raw_bytes).hexdigest()
        if expected_idl_sha256 is not None and actual_sha256 != expected_idl_sha256:
            errors.append(
                f"IDL sha256 mismatch: expected {expected_idl_sha256}, got {actual_sha256}"
            )

    address = idl.get("address")
    if not is_valid_32_byte_base58(address):
        errors.append("IDL missing valid 32-byte base58 'address'")
    elif expected_program_id is not None and address != expected_program_id:
        errors.append(
            f"IDL program address mismatch: expected {expected_program_id}, got {address}"
        )

    instructions = idl.get("instructions")
    if not isinstance(instructions, list):
        errors.append("IDL missing 'instructions' list")
        instruction_names: set[str] = set()
    else:
        instruction_names = {
            str(item.get("name"))
            for item in instructions
            if isinstance(item, dict) and isinstance(item.get("name"), str)
        }
        missing_ix = sorted(REQUIRED_INSTRUCTIONS_V1 - instruction_names)
        if missing_ix:
            errors.append(f"IDL missing required v1 instructions: {', '.join(missing_ix)}")
        for name in sorted(instruction_names):
            lowered = name.lower()
            if any(sub in lowered for sub in FORBIDDEN_INSTRUCTION_SUBSTRINGS):
                errors.append(f"IDL contains forbidden instruction for free game ABI: {name}")

    accounts = idl.get("accounts")
    if not isinstance(accounts, list):
        errors.append("IDL missing 'accounts' list")
    else:
        account_names = {
            str(item.get("name"))
            for item in accounts
            if isinstance(item, dict) and isinstance(item.get("name"), str)
        }
        missing_acct = sorted(REQUIRED_ACCOUNTS_V1 - account_names)
        if missing_acct:
            errors.append(f"IDL missing required v1 accounts: {', '.join(missing_acct)}")

    events = idl.get("events")
    if not isinstance(events, list):
        errors.append("IDL missing 'events' list")
    else:
        event_names = {
            str(item.get("name"))
            for item in events
            if isinstance(item, dict) and isinstance(item.get("name"), str)
        }
        missing_evt = sorted(REQUIRED_EVENTS_V1 - event_names)
        if missing_evt:
            errors.append(f"IDL missing required v1 events: {', '.join(missing_evt)}")

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "idl_sha256": actual_sha256,
        "address": address if isinstance(address, str) else None,
    }


def validate_manifest(
    manifest: dict[str, Any],
    *,
    allow_localnet: bool = False,
    expected_program_id: str | None = FROZEN_PROGRAM_ID_V1,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
    idl_path: Path | None = None,
    binary_path: Path | None = None,
    legacy_program_id: str | None = None,
    allowed_retired_devnet_genesis_hashes: frozenset[str] | set[str] | None = None,
) -> dict[str, Any]:
    """Strictly validate a scout_game release manifest offline.

    Fail-closed rules:
    - Rejects mainnet / mainnet-beta / testnet clusters and genesis hashes.
    - For devnet: requires exact public devnet RPC and devnet genesis hash.
    - For localnet (only when allow_localnet=True): requires loopback HTTP RPC and
      a non-mainnet, non-devnet, non-testnet canonical 32-byte base58 genesis hash.
    - Pins program_id and idl_sha256 against the frozen v1 contract by default.
    - Rejects season_id == 0 and cryptographically derives and verifies config & season PDAs.
    - Rejects unknown fields, leaked secret/keypair material, authority collisions,
      and legacy artist program ID reuse.
    """
    errors: list[str] = []

    if not isinstance(manifest, dict):
        return {
            "ok": False,
            "errors": ["Manifest must be a JSON object"],
            "manifest_sha256": None,
        }

    _scan_for_leaked_secrets(manifest, "manifest", errors)

    keys = set(manifest.keys())
    missing = sorted(REQUIRED_MANIFEST_KEYS - keys)
    extra = sorted(keys - (REQUIRED_MANIFEST_KEYS | OPTIONAL_MANIFEST_KEYS))
    if missing:
        errors.append(f"Missing required manifest fields: {', '.join(missing)}")
    if extra:
        errors.append(f"Unexpected manifest fields: {', '.join(extra)}")

    schema_version = manifest.get("schema_version")
    if not _is_non_bool_int(schema_version) or schema_version != MANIFEST_SCHEMA_VERSION:
        errors.append(
            f"Unsupported manifest schema_version: expected {MANIFEST_SCHEMA_VERSION}, got {schema_version!r}"
        )

    abi_version = manifest.get("abi_version")
    if not _is_non_bool_int(abi_version) or abi_version != ABI_VERSION:
        errors.append(
            f"Unsupported abi_version: expected {ABI_VERSION}, got {abi_version!r}"
        )

    cluster = manifest.get("cluster")
    rpc_url = manifest.get("rpc_url")
    genesis_hash = manifest.get("genesis_hash")

    if not isinstance(cluster, str) or not cluster:
        errors.append("cluster must be a non-empty string")
    elif cluster.lower() in FORBIDDEN_CLUSTERS or "mainnet" in cluster.lower():
        errors.append(f"Forbidden cluster '{cluster}': mainnet and testnet are unconditionally rejected")
    elif cluster not in ALLOWED_CLUSTERS:
        errors.append(f"Unsupported cluster '{cluster}'")
    elif cluster == LOCALNET_CLUSTER and not allow_localnet:
        errors.append(
            "localnet manifest is only accepted for local rehearsal (pass allow_localnet=True)"
        )

    if isinstance(rpc_url, str) and "mainnet" in rpc_url.lower():
        errors.append(f"Forbidden mainnet RPC URL: {rpc_url}")

    valid_genesis = _check_pubkey_or_hash(genesis_hash, "genesis_hash", errors)
    if valid_genesis in FORBIDDEN_GENESIS_HASHES:
        errors.append(
            f"Forbidden genesis_hash '{valid_genesis}': mainnet and testnet genesis hashes are rejected"
        )

    if cluster == DEVNET_CLUSTER:
        if rpc_url != DEVNET_RPC:
            errors.append(
                f"Devnet manifest must use exact RPC URL '{DEVNET_RPC}', got {rpc_url!r}"
            )
        if valid_genesis is not None and valid_genesis != DEVNET_GENESIS_HASH:
            retired = allowed_retired_devnet_genesis_hashes or frozenset()
            if valid_genesis not in retired or valid_genesis in FORBIDDEN_GENESIS_HASHES:
                errors.append(
                    f"Devnet genesis_hash mismatch: expected '{DEVNET_GENESIS_HASH}', got '{valid_genesis}'"
                )
    elif cluster == LOCALNET_CLUSTER and allow_localnet:
        if not isinstance(rpc_url, str) or not LOOPBACK_RPC_RE.fullmatch(rpc_url):
            errors.append(
                f"Localnet manifest must use a loopback http://127.0.0.1:<port> or http://localhost:<port> RPC URL, got {rpc_url!r}"
            )
        retired_devnet = RETIRED_DEVNET_GENESIS_HASHES | set(
            allowed_retired_devnet_genesis_hashes or ()
        )
        if valid_genesis == DEVNET_GENESIS_HASH or valid_genesis in retired_devnet:
            errors.append(
                "Localnet manifest must not reuse a current or retired public devnet genesis hash"
            )

    program_id = _check_pubkey_or_hash(manifest.get("program_id"), "program_id", errors)
    if (
        expected_program_id is not None
        and program_id is not None
        and program_id != expected_program_id
    ):
        errors.append(
            f"program_id mismatch against pinned v1 program: expected {expected_program_id}, got {program_id}"
        )

    effective_legacy_id = (
        legacy_program_id if legacy_program_id is not None else read_legacy_program_id()
    )
    if program_id is not None and effective_legacy_id is not None and program_id == effective_legacy_id:
        errors.append(
            f"program_id '{program_id}' reuses the legacy artist engine program ID; scout_game must be isolated"
        )

    idl_sha256 = _check_sha256(manifest.get("idl_sha256"), "idl_sha256", errors)
    if expected_idl_sha256 is not None and idl_sha256 is not None and idl_sha256 != expected_idl_sha256:
        errors.append(
            f"idl_sha256 mismatch against pinned v1 IDL: expected {expected_idl_sha256}, got {idl_sha256}"
        )

    binary_sha256 = _check_sha256(manifest.get("binary_sha256"), "binary_sha256", errors)

    # Authorities: strict separation of upgrade_authority, admin, approver, enroller, fee_sponsor.
    authorities = manifest.get("authorities")
    if not isinstance(authorities, dict):
        errors.append("authorities must be a JSON object")
    else:
        auth_keys = set(authorities.keys())
        missing_auth = sorted(REQUIRED_AUTHORITY_KEYS - auth_keys)
        extra_auth = sorted(auth_keys - (REQUIRED_AUTHORITY_KEYS | OPTIONAL_AUTHORITY_KEYS))
        if missing_auth:
            errors.append(f"Missing required authorities: {', '.join(missing_auth)}")
        if extra_auth:
            errors.append(f"Unexpected authority fields: {', '.join(extra_auth)}")

        role_values: dict[str, str] = {}
        for role in sorted(REQUIRED_AUTHORITY_KEYS):
            val = _check_pubkey_or_hash(authorities.get(role), f"authorities.{role}", errors)
            if val is not None:
                if val == DEFAULT_PUBKEY:
                    errors.append(f"authorities.{role} must not be the all-zero default pubkey")
                else:
                    role_values[role] = val

        pending_admin = authorities.get("pending_admin")
        if pending_admin is not None:
            p_val = _check_pubkey_or_hash(pending_admin, "authorities.pending_admin", errors)
            if p_val is not None:
                if p_val == DEFAULT_PUBKEY:
                    errors.append(
                        "authorities.pending_admin should be null in manifest when unset, not the default pubkey"
                    )
                elif program_id is not None and p_val == program_id:
                    errors.append("authorities.pending_admin must not equal program_id")

        if program_id is not None:
            for role, val in role_values.items():
                if val == program_id:
                    errors.append(f"program_id must be distinct from authorities.{role}")

        seen_roles: dict[str, str] = {}
        for role, val in role_values.items():
            if val in seen_roles:
                errors.append(
                    f"Authority separation violation: authorities.{role} duplicates authorities.{seen_roles[val]}"
                )
            else:
                seen_roles[val] = role

    # Season metadata (parse before PDAs so we can derive the exact season PDA).
    season = manifest.get("season")
    season_id_int: int | None = None
    if not isinstance(season, dict):
        errors.append("season must be a JSON object")
    else:
        season_keys = set(season.keys())
        missing_season = sorted(REQUIRED_SEASON_KEYS - season_keys)
        extra_season = sorted(season_keys - REQUIRED_SEASON_KEYS)
        if missing_season:
            errors.append(f"Missing required season fields: {', '.join(missing_season)}")
        if extra_season:
            errors.append(f"Unexpected season fields: {', '.join(extra_season)}")
        season_id_int = _parse_canonical_u64(season.get("season_id"), "season.season_id", errors)
        if season_id_int is not None and season_id_int == 0:
            errors.append("season.season_id must be >= 1 (season 0 is rejected by scout_game)")
        _parse_canonical_u64(season.get("slot_high_water_mark"), "season.slot_high_water_mark", errors)
        starts_at = season.get("starts_at")
        ends_at = season.get("ends_at")
        if not _is_non_bool_int(starts_at):
            errors.append("season.starts_at must be an integer unix timestamp")
        if not _is_non_bool_int(ends_at):
            errors.append("season.ends_at must be an integer unix timestamp")
        if _is_non_bool_int(starts_at) and _is_non_bool_int(ends_at) and ends_at <= starts_at:
            errors.append("season.ends_at must be strictly greater than season.starts_at")
        if not isinstance(season.get("enrollment_paused"), bool):
            errors.append("season.enrollment_paused must be a boolean")
        if not isinstance(season.get("buys_paused"), bool):
            errors.append("season.buys_paused must be a boolean")

    # PDAs: canonical 32-byte base58 AND cryptographically derived from program_id and season_id.
    pdas = manifest.get("pdas")
    if not isinstance(pdas, dict):
        errors.append("pdas must be a JSON object")
    else:
        pda_keys = set(pdas.keys())
        missing_pdas = sorted(REQUIRED_PDA_KEYS - pda_keys)
        extra_pdas = sorted(pda_keys - REQUIRED_PDA_KEYS)
        if missing_pdas:
            errors.append(f"Missing required pdas: {', '.join(missing_pdas)}")
        if extra_pdas:
            errors.append(f"Unexpected pda fields: {', '.join(extra_pdas)}")
        config_pda = _check_pubkey_or_hash(pdas.get("config"), "pdas.config", errors)
        season_pda = _check_pubkey_or_hash(pdas.get("season"), "pdas.season", errors)
        if config_pda is not None and season_pda is not None and config_pda == season_pda:
            errors.append("pdas.config and pdas.season must be distinct")
        if program_id is not None and config_pda is not None:
            expected_config_pda, _ = derive_config_pda(program_id)
            if config_pda != expected_config_pda:
                errors.append(
                    f"pdas.config mismatch: derived {expected_config_pda} for program {program_id}, got {config_pda}"
                )
        if (
            program_id is not None
            and season_pda is not None
            and season_id_int is not None
            and season_id_int >= 1
        ):
            expected_season_pda, _ = derive_season_pda(program_id, season_id_int)
            if season_pda != expected_season_pda:
                errors.append(
                    f"pdas.season mismatch: derived {expected_season_pda} for season {season_id_int}, got {season_pda}"
                )

    # Limits.
    limits = manifest.get("limits")
    if not isinstance(limits, dict):
        errors.append("limits must be a JSON object")
    else:
        limit_keys = set(limits.keys())
        missing_limits = sorted(REQUIRED_LIMIT_KEYS - limit_keys)
        extra_limits = sorted(limit_keys - REQUIRED_LIMIT_KEYS)
        if missing_limits:
            errors.append(f"Missing required limits fields: {', '.join(missing_limits)}")
        if extra_limits:
            errors.append(f"Unexpected limits fields: {', '.join(extra_limits)}")
        grant = _parse_canonical_u64(limits.get("initial_grant"), "limits.initial_grant", errors)
        if grant is not None and grant != INITIAL_GRANT:
            errors.append(
                f"limits.initial_grant must equal {INITIAL_GRANT} microcredits, got {grant}"
            )
        max_buy = _parse_canonical_u64(limits.get("max_buy"), "limits.max_buy", errors)
        if max_buy is not None and max_buy != MAX_BUY_AMOUNT:
            errors.append(f"limits.max_buy must equal {MAX_BUY_AMOUNT}, got {max_buy}")
        max_supply = _parse_canonical_u64(limits.get("max_supply"), "limits.max_supply", errors)
        if max_supply is not None and max_supply != MAX_MARKET_SUPPLY:
            errors.append(f"limits.max_supply must equal {MAX_MARKET_SUPPLY}, got {max_supply}")
        lifetime = _parse_canonical_u64(
            limits.get("max_order_lifetime_secs"), "limits.max_order_lifetime_secs", errors
        )
        if lifetime is not None and lifetime != MAX_ORDER_LIFETIME_SECS:
            errors.append(
                f"limits.max_order_lifetime_secs must equal {MAX_ORDER_LIFETIME_SECS}, got {lifetime}"
            )

    # Optional on-disk IDL verification.
    if idl_path is not None:
        if not idl_path.is_file():
            errors.append(f"IDL file not found: {idl_path}")
        else:
            raw_idl = idl_path.read_bytes()
            try:
                parsed_idl = json.loads(raw_idl.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                errors.append(f"Failed to parse IDL JSON: {exc}")
            else:
                idl_result = validate_idl_document(
                    parsed_idl,
                    expected_program_id=program_id,
                    raw_bytes=raw_idl,
                    expected_idl_sha256=idl_sha256,
                )
                errors.extend(idl_result["errors"])

    # Optional on-disk binary digest verification.
    if binary_path is not None:
        if not binary_path.is_file() or binary_path.stat().st_size == 0:
            errors.append(f"Program binary file missing or empty: {binary_path}")
        else:
            actual_bin_sha = hashlib.sha256(binary_path.read_bytes()).hexdigest()
            if binary_sha256 is not None and actual_bin_sha != binary_sha256:
                errors.append(
                    f"Program binary sha256 mismatch: expected {binary_sha256}, got {actual_bin_sha}"
                )

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "manifest_sha256": compute_manifest_sha256(manifest),
    }


def verify_observed_cluster_state(
    manifest: dict[str, Any],
    observed: dict[str, Any],
    *,
    allow_localnet: bool = False,
    expected_program_id: str | None = FROZEN_PROGRAM_ID_V1,
    expected_idl_sha256: str | None = FROZEN_IDL_SHA256_V1,
    require_season: bool = True,
) -> dict[str, Any]:
    """Compare a validated manifest against observed cluster/program/config/season state.

    Fails closed on missing/non-finalized commitment, missing/stale slot, missing/mismatched
    IDL SHA-256, genesis/program/binary/upgrade-authority/Config-owner/role mismatch, and
    (unless `require_season=False` for explicit pre-season setup) missing/mismatched Season PDA.
    Accepts on-chain all-ones default pubkey for unset `pending_admin`.
    """
    manifest_check = validate_manifest(
        manifest,
        allow_localnet=allow_localnet,
        expected_program_id=expected_program_id,
        expected_idl_sha256=expected_idl_sha256,
    )
    errors = list(manifest_check["errors"])

    if not isinstance(manifest, dict):
        return {"ok": False, "errors": errors}

    if not isinstance(observed, dict):
        errors.append("Observed cluster state must be a JSON object")
        return {"ok": False, "errors": errors}

    commitment = observed.get("commitment")
    if commitment != "finalized":
        errors.append(
            f"Observed state must specify commitment='finalized', got {commitment!r}"
        )

    hwm_str = (
        (manifest.get("season") or {}).get("slot_high_water_mark")
        if isinstance(manifest, dict)
        else None
    )
    obs_slot = observed.get("slot")
    if not isinstance(obs_slot, str) or not CANONICAL_U64_RE.fullmatch(obs_slot):
        errors.append("Observed state must include canonical u64 string 'slot'")
    elif (
        isinstance(hwm_str, str)
        and CANONICAL_U64_RE.fullmatch(hwm_str)
        and int(obs_slot) < int(hwm_str)
    ):
        errors.append(
            f"Stale observed state: slot {obs_slot} is below manifest slot_high_water_mark {hwm_str}"
        )

    obs_genesis = observed.get("genesis_hash")
    if not is_valid_32_byte_base58(obs_genesis):
        errors.append(f"Observed genesis_hash is not a valid 32-byte base58 hash: {obs_genesis!r}")
    elif obs_genesis == MAINNET_GENESIS_HASH or obs_genesis in FORBIDDEN_GENESIS_HASHES:
        errors.append(f"Observed cluster genesis_hash '{obs_genesis}' is forbidden (mainnet/testnet)")
    elif obs_genesis != manifest.get("genesis_hash"):
        errors.append(
            f"Observed genesis_hash mismatch: manifest={manifest.get('genesis_hash')!r}, observed={obs_genesis!r}"
        )

    if observed.get("program_id") != manifest.get("program_id"):
        errors.append(
            f"Observed program_id mismatch: manifest={manifest.get('program_id')!r}, observed={observed.get('program_id')!r}"
        )

    if observed.get("program_executable") is not True:
        errors.append("Observed program account is not marked executable")

    obs_bin_sha = observed.get("program_binary_sha256")
    if not isinstance(obs_bin_sha, str) or not HEX_SHA256_RE.fullmatch(obs_bin_sha):
        errors.append("Observed program_binary_sha256 is missing or not a valid SHA-256 hex digest")
    elif obs_bin_sha != manifest.get("binary_sha256"):
        errors.append(
            f"Observed program_binary_sha256 mismatch: manifest={manifest.get('binary_sha256')!r}, "
            f"observed={obs_bin_sha!r}"
        )

    obs_idl_sha = observed.get("idl_sha256")
    if not isinstance(obs_idl_sha, str) or not HEX_SHA256_RE.fullmatch(obs_idl_sha):
        errors.append("Observed idl_sha256 is missing or not a valid SHA-256 hex digest")
    elif obs_idl_sha != manifest.get("idl_sha256"):
        errors.append(
            f"Observed idl_sha256 mismatch: manifest={manifest.get('idl_sha256')!r}, "
            f"observed={obs_idl_sha!r}"
        )

    expected_auth = manifest.get("authorities") or {}
    if observed.get("upgrade_authority") != expected_auth.get("upgrade_authority"):
        errors.append(
            f"Observed upgrade_authority mismatch: manifest={expected_auth.get('upgrade_authority')!r}, "
            f"observed={observed.get('upgrade_authority')!r}"
        )

    obs_config = observed.get("config")
    if not isinstance(obs_config, dict):
        errors.append("Observed on-chain config state is missing")
    else:
        if obs_config.get("owner") != manifest.get("program_id"):
            errors.append(
                f"Observed config account owner mismatch: expected program {manifest.get('program_id')!r}, "
                f"got {obs_config.get('owner')!r}"
            )
        if obs_config.get("address") != (manifest.get("pdas") or {}).get("config"):
            errors.append("Observed config PDA address does not match manifest.pdas.config")
        if obs_config.get("genesis_hash") != manifest.get("genesis_hash"):
            errors.append("Observed on-chain Config.genesis_hash does not match manifest.genesis_hash")
        for role in ("admin", "approver", "enroller"):
            if obs_config.get(role) != expected_auth.get(role):
                errors.append(
                    f"Observed Config.{role} mismatch: manifest={expected_auth.get(role)!r}, "
                    f"observed={obs_config.get(role)!r}"
                )
        expected_pending = _normalize_optional_pubkey(expected_auth.get("pending_admin"))
        observed_pending = _normalize_optional_pubkey(obs_config.get("pending_admin"))
        if observed_pending != expected_pending:
            errors.append(
                f"Observed Config.pending_admin mismatch: manifest={expected_auth.get('pending_admin')!r}, "
                f"observed={obs_config.get('pending_admin')!r}"
            )

    obs_season = observed.get("season")
    if obs_season is None:
        if require_season:
            errors.append("Observed on-chain season state is missing")
    elif not isinstance(obs_season, dict):
        errors.append("Observed season state must be a JSON object")
    else:
        if obs_season.get("owner") != manifest.get("program_id"):
            errors.append(
                f"Observed season account owner mismatch: expected {manifest.get('program_id')!r}, "
                f"got {obs_season.get('owner')!r}"
            )
        if obs_season.get("address") != (manifest.get("pdas") or {}).get("season"):
            errors.append("Observed season PDA address does not match manifest.pdas.season")
        if obs_season.get("season_id") != (manifest.get("season") or {}).get("season_id"):
            errors.append("Observed season_id does not match manifest.season.season_id")
        if not isinstance(obs_season.get("enrollment_paused"), bool):
            errors.append("Observed season.enrollment_paused must be a boolean")
        if not isinstance(obs_season.get("buys_paused"), bool):
            errors.append("Observed season.buys_paused must be a boolean")

    return {"ok": len(errors) == 0, "errors": errors}
