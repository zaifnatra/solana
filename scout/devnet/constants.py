"""Pinned protocol constants and cluster guardrails for scout_game v2 Devnet prep."""

import re

MANIFEST_SCHEMA_VERSION = 2
ABI_VERSION = 2
SNAPSHOT_SCHEMA_VERSION = 2
ARCHIVE_SCHEMA_VERSION = 2

DEVNET_CLUSTER = "devnet"
LOCALNET_CLUSTER = "localnet"
ALLOWED_CLUSTERS = frozenset({DEVNET_CLUSTER, LOCALNET_CLUSTER})

DEVNET_RPC = "https://api.devnet.solana.com"
DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
RETIRED_DEVNET_GENESIS_HASHES: frozenset[str] = frozenset()

MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
TESTNET_GENESIS_HASH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"

FORBIDDEN_CLUSTERS = frozenset({"mainnet", "mainnet-beta", "testnet"})
FORBIDDEN_GENESIS_HASHES = frozenset({MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH})

FROZEN_PROGRAM_ID_V2 = "3twj2ejqYzbrptSskqLmEg4LwbZTVs7ZKteJXQgoeFYM"
FROZEN_IDL_SHA256_V2 = "7cd1d333e5676e7f91b8245ab786e42eed2639c4a176cce2dc5a4b310a297b53"

DEFAULT_FREE_BADGE_LIMIT = 2
U64_MAX = (1 << 64) - 1
I64_MIN = -(1 << 63)
I64_MAX = (1 << 63) - 1

DEFAULT_PUBKEY = "11111111111111111111111111111111"

REQUIRED_INSTRUCTIONS_V2 = frozenset(
    {
        "initialize_config",
        "set_roles",
        "propose_admin",
        "accept_admin",
        "create_season",
        "set_season_pauses",
        "set_season_extra_badges",
        "register_startup",
        "set_startup",
        "enroll",
        "back",
        "back_extra",
    }
)

REQUIRED_ACCOUNTS_V2 = frozenset(
    {
        "Config",
        "Season",
        "Startup",
        "Player",
        "Enrollment",
        "Badge",
    }
)

REQUIRED_EVENTS_V2 = frozenset(
    {
        "ConfigChanged",
        "SeasonChanged",
        "StartupChanged",
        "PlayerEnrolled",
        "BadgeMinted",
    }
)

FORBIDDEN_INSTRUCTION_SUBSTRINGS = (
    "sell",
    "transfer",
    "edit",
    "close",
    "withdraw",
    "redeem",
    "payout",
    "mint_to",
    "buy_token",
)

BASE58_RE = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")
HEX_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
CANONICAL_U64_RE = re.compile(r"^(0|[1-9][0-9]*)$")
CANONICAL_I64_RE = re.compile(r"^-?(0|[1-9][0-9]*)$")
LOOPBACK_RPC_RE = re.compile(r"^http://(127\.0\.0\.1|localhost):([1-9][0-9]{0,4})/?$")
