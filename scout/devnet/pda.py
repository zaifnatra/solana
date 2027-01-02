"""Pure-Python canonical Solana 32-byte Base58 and ed25519 PDA derivation (v2)."""

from __future__ import annotations

import hashlib

BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
BASE58_INDEX = {char: idx for idx, char in enumerate(BASE58_ALPHABET)}

_ED25519_P = (1 << 255) - 19
_ED25519_D = (-121665 * pow(121666, _ED25519_P - 2, _ED25519_P)) % _ED25519_P
_PDA_MARKER = b"ProgramDerivedAddress"


def b58encode(data: bytes) -> str:
    n = int.from_bytes(data, "big")
    chars: list[str] = []
    while n > 0:
        n, rem = divmod(n, 58)
        chars.append(BASE58_ALPHABET[rem])
    leading_zeros = 0
    for byte in data:
        if byte == 0:
            leading_zeros += 1
        else:
            break
    return ("1" * leading_zeros) + "".join(reversed(chars))


def b58decode_32(value: str) -> bytes:
    """Decode a canonical Solana base58 string and enforce exact 32-byte length."""
    if not isinstance(value, str) or not value:
        raise ValueError("Base58 value must be a non-empty string")
    n = 0
    for ch in value:
        digit = BASE58_INDEX.get(ch)
        if digit is None:
            raise ValueError(f"Invalid base58 character {ch!r}")
        n = n * 58 + digit
    leading_ones = 0
    for ch in value:
        if ch == "1":
            leading_ones += 1
        else:
            break
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    decoded = (b"\x00" * leading_ones) + raw
    if len(decoded) != 32:
        raise ValueError(f"Base58 value must decode to exactly 32 bytes, got {len(decoded)}")
    return decoded


def is_valid_32_byte_base58(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        b58decode_32(value)
        return True
    except ValueError:
        return False


def _is_on_ed25519_curve(point_bytes: bytes) -> bool:
    y = int.from_bytes(point_bytes, "little") & ((1 << 255) - 1)
    if y >= _ED25519_P:
        return False
    y2 = (y * y) % _ED25519_P
    u = (y2 - 1) % _ED25519_P
    v = (_ED25519_D * y2 + 1) % _ED25519_P
    v3 = (v * v * v) % _ED25519_P
    v7 = (v3 * v3 * v) % _ED25519_P
    x = (u * v3 * pow((u * v7) % _ED25519_P, (_ED25519_P - 5) // 8, _ED25519_P)) % _ED25519_P
    check = (v * x * x) % _ED25519_P
    return check == u or check == (-u) % _ED25519_P


def find_program_address(seeds: list[bytes], program_id: str) -> tuple[str, int]:
    """Derive a canonical Solana PDA (address, bump) matching PublicKey.findProgramAddressSync."""
    program_bytes = b58decode_32(program_id)
    seed_prefix = b"".join(seeds)
    for bump in range(255, -1, -1):
        digest = hashlib.sha256(
            seed_prefix + bytes([bump]) + program_bytes + _PDA_MARKER
        ).digest()
        if not _is_on_ed25519_curve(digest):
            return b58encode(digest), bump
    raise ValueError("Unable to find a valid off-curve program derived address")


def derive_config_pda(program_id: str) -> tuple[str, int]:
    return find_program_address([b"config-v2"], program_id)


def derive_season_pda(program_id: str, season_id: int) -> tuple[str, int]:
    if season_id < 1 or season_id >= (1 << 64):
        raise ValueError(f"season_id must be in 1..u64::MAX, got {season_id}")
    return find_program_address([b"season-v2", season_id.to_bytes(8, "little")], program_id)


def derive_startup_pda(program_id: str, startup_id: bytes) -> tuple[str, int]:
    if len(startup_id) != 32:
        raise ValueError(f"startup_id must be 32 bytes, got {len(startup_id)}")
    return find_program_address([b"startup-v2", startup_id], program_id)


def derive_player_pda(program_id: str, season_pda: str, wallet: str) -> tuple[str, int]:
    return find_program_address(
        [b"player-v2", b58decode_32(season_pda), b58decode_32(wallet)], program_id
    )


def derive_badge_pda(program_id: str, startup_pda: str, wallet: str) -> tuple[str, int]:
    return find_program_address(
        [b"badge-v2", b58decode_32(startup_pda), b58decode_32(wallet)], program_id
    )
