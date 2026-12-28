"""Pinned protocol constants and cluster guardrails for scout_game Devnet prep (#98)."""

import re

MANIFEST_SCHEMA_VERSION = 1
ABI_VERSION = 1
SNAPSHOT_SCHEMA_VERSION = 1
ARCHIVE_SCHEMA_VERSION = 1

# Explicit Devnet identity. Mainnet and testnet are unconditionally rejected.
DEVNET_CLUSTER = "devnet"
LOCALNET_CLUSTER = "localnet"
ALLOWED_CLUSTERS = frozenset({DEVNET_CLUSTER, LOCALNET_CLUSTER})

DEVNET_RPC = "https://api.devnet.solana.com"
DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
# Reviewed retired Devnet genesis hashes accepted ONLY for prior-season archive/reset validation,
# never for active/target Devnet manifests. Updated via reviewed code change after a genuine Devnet reset.
RETIRED_DEVNET_GENESIS_HASHES: frozenset[str] = frozenset()

MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
TESTNET_GENESIS_HASH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"

FORBIDDEN_CLUSTERS = frozenset({"mainnet", "mainnet-beta", "testnet"})
FORBIDDEN_GENESIS_HASHES = frozenset({MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH})

# Frozen v1 program contract pinned from #96 (PR #100 @ 998f4a187d043f26a31a0163669566b95abd8448).
FROZEN_PROGRAM_COMMIT_V1 = "998f4a187d043f26a31a0163669566b95abd8448"
FROZEN_PROGRAM_ID_V1 = "HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU"
FROZEN_IDL_SHA256_V1 = "c807636e78bff8ef31317fe5e8602a46371e7429f6ffb8ac1b498330a4ceaa6e"

# Shared integer curve and game constants (matches engine/programs/sol_proj/src/curve.rs and #96).
SLOPE_MICROCREDITS = 1_000_000
FEE_BPS = 500
INITIAL_GRANT = 10_000_000_000
INITIAL_PLAYER_SEQUENCE = 1
MAX_BUY_AMOUNT = 10_000
MAX_MARKET_SUPPLY = 100_000
MAX_ORDER_LIFETIME_SECS = 60
U64_MAX = (1 << 64) - 1

# On-chain default pubkey (32 zero bytes) representing an unset Option/pending_admin key.
DEFAULT_PUBKEY = "11111111111111111111111111111111"

# Required scout_game v1 ABI surface (#96).
REQUIRED_INSTRUCTIONS_V1 = frozenset(
    {
        "initialize_config",
        "set_roles",
        "propose_admin",
        "accept_admin",
        "create_season",
        "set_season_pauses",
        "register_market",
        "set_market",
        "enroll",
        "buy",
        "sell",
    }
)

REQUIRED_ACCOUNTS_V1 = frozenset(
    {
        "Config",
        "Season",
        "Market",
        "Player",
        "Enrollment",
        "Position",
    }
)

REQUIRED_EVENTS_V1 = frozenset(
    {
        "ConfigChanged",
        "SeasonChanged",
        "MarketChanged",
        "PlayerEnrolled",
        "TradeExecuted",
    }
)

# Instructions that must never exist in the nontransferable free-game ABI.
FORBIDDEN_INSTRUCTION_SUBSTRINGS = (
    "transfer",
    "withdraw",
    "redeem",
    "payout",
    "mint_to",
    "buy_token",
    "sell_token",
)

BASE58_RE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")
HEX_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
CANONICAL_U64_RE = re.compile(r"^(0|[1-9][0-9]*)$")
LOOPBACK_RPC_RE = re.compile(r"^http://(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})/?$")
