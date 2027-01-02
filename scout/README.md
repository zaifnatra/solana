# Supporter badge program (`scout_game` v2)

`scout_game` is a standalone Anchor program for non-transferable supporter badges on
Solana test networks. Enrolled wallets back registered startups and receive permanent,
sequentially numbered badges (`Free` or `Bought`) stamped with the chain's timestamp
and slot.

There is no token mint, credit balance, price curve, fee, reserve, or payout. No
instruction can sell, transfer, edit, close, or delete a badge.

## Build and test

The pinned artifacts use Rust 1.89.0 for host tests, `anchor-lang` 0.32.3,
Anchor CLI 0.32.1 for the IDL, and `cargo-build-sbf` 4.5.0 with platform-tools
v1.57 for the binary. The binary uses SBPF v3: Devnet no longer accepts new programs
in v0, v1 or v2. The local acceptance validator uses Agave 4.4.2. Keep
the SBF compiler on `PATH` and use an offline Cargo cache. Run from `scout/`:

```sh
cargo test --workspace --locked --offline
cargo-build-sbf --arch v3 --manifest-path programs/scout_game/Cargo.toml
anchor idl build -p scout_game -o target/idl/scout_game.json -- --offline --locked
cmp target/idl/scout_game.json programs/scout_game/idl/scout_game.json
(cd programs/scout_game/program-tests && cargo test --locked --offline)
```

`anchor build` may write an untracked `target/deploy/scout_game-keypair.json`. Load the
program at its declared ID locally with:
`solana-test-validator --upgradeable-program WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v target/deploy/scout_game.so <authority>`.
Do not run `anchor keys sync`.

## Interface (v2)

- **Program ID:** `WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v`
- **Checked-in IDL:** [scout_game.json](programs/scout_game/idl/scout_game.json)
- **IDL SHA-256:** `d58a1b3814b949368c9bcca44697de7d437ab451338c344a1cc7c5491145b89b`
- **SBF binary SHA-256:** `1f8af497432aeb2f659ad7dc6a0b6b3f35a6751a67682ddabeadb19e48da4d4d`

CI fails if `anchor build` produces an IDL that differs from the checked-in file.
Append new error codes at the end only; account layout changes require new versioned seeds.

### Accounts and PDA seeds

All seeds use the `-v2` suffix. No account is ever closed.

| Account | Seeds | Bytes | Rent-exempt lamports |
| --- | --- | --- | --- |
| `Config` | `b"config-v2"` | 201 | 2,289,840 |
| `Season` | `b"season-v2"`, `season_id` (`u64` LE) | 68 | 1,364,160 |
| `Startup` | `b"startup-v2"`, `startup_id` (`[u8; 32]`) | 74 | 1,405,920 |
| `Player` | `b"player-v2"`, `season`, `wallet` | 129 | 1,788,720 |
| `Enrollment` | `b"enrollment-v2"`, `season`, `enrollment_id` (`[u8; 32]`) | 105 | 1,621,680 |
| `Badge` | `b"badge-v2"`, `startup`, `wallet` | 106 | 1,628,640 |

`BadgeKind` is a 1-byte enum: `Free` (`0`) or `Bought` (`1`).

### Instructions

| Instruction | Signers | Args | Effect |
| --- | --- | --- | --- |
| `initialize_config` | `upgrade_authority` | `genesis_hash`, `admin`, `approver`, `enroller`, `extra_approver` | Creates `Config` once; refuses zero or mainnet genesis hash and requires four distinct nonzero role keys. |
| `set_roles` | `admin` | `approver`, `enroller`, `extra_approver` | Rotates the non-admin roles; all four roles remain distinct and nonzero. |
| `propose_admin` | `admin` | `next` | Sets `pending_admin` (`Pubkey::default()` cancels). |
| `accept_admin` | `pending_admin` | *(none)* | Completes admin handover. |
| `create_season` | `payer`, `admin` | `season_id`, `starts_at`, `ends_at`, `free_badge_limit` | Creates a season (`season_id != 0`, `free_badge_limit == 2`, `ends_at > starts_at`, `ends_at > now`). `extra_badges_enabled` starts `false`. Dates and `free_badge_limit` are immutable. |
| `set_season_pauses` | `admin` | `enrollment_paused`, `backing_paused` | Pauses or resumes enrollment and backing. |
| `set_season_extra_badges` | `admin` | `extra_badges_enabled` | Switches `back_extra` on or off for the season. |
| `register_startup` | `payer`, `approver` | `startup_id` | Registers a startup once across all seasons, initially closed (`backing_enabled = false`). |
| `set_startup` | `approver` | `backing_enabled` | Opens or closes a startup for new badges. |
| `enroll` | `payer`, `wallet`, `enroller` | `enrollment_id` | Enrolls `wallet` once per season and consumes `enrollment_id` once per season. |
| `back` | `payer`, `wallet` | *(none)* | Mints one `Free` badge if `free_badges_used < free_badge_limit`, startup is open, season is active and unpaused. Program sets `number`, `kind`, `backed_at`, `backed_slot`. |
| `back_extra` | `payer`, `wallet`, `extra_approver` | *(none)* | Mints one `Bought` badge when `extra_badges_enabled` is `true`, `free_badges_used >= free_badge_limit`, and `extra_approver` signs. |

### Events

- `ConfigChanged`: `genesis_hash`, `admin`, `pending_admin`, `approver`, `enroller`, `extra_approver`
- `SeasonChanged`: `season`, `season_id`, `starts_at`, `ends_at`, `free_badge_limit`, `enrollment_paused`, `backing_paused`, `extra_badges_enabled`
- `StartupChanged`: `startup`, `startup_id`, `backing_enabled`, `badge_count`
- `PlayerEnrolled`: `season`, `season_id`, `player`, `wallet`, `enrollment_id`, `timestamp`
- `BadgeMinted`: `season`, `season_id`, `startup`, `startup_id`, `player`, `wallet`, `badge`, `number`, `kind`, `free_badges_used`, `extra_badges_used`, `timestamp`, `slot`

### Error codes

Codes start at `6000` in enum order:

| Code | Name | Meaning |
| --- | --- | --- |
| 6000 | `MathOverflow` | Integer overflow in counter arithmetic. |
| 6001 | `InvalidCluster` | `genesis_hash` is all zeros or matches mainnet-beta (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`). |
| 6002 | `InvalidRoles` | `admin`, `approver`, `enroller`, and `extra_approver` are not four distinct nonzero keys. |
| 6003 | `Unauthorized` | Signer does not match the required role or authority. |
| 6004 | `AccountMismatch` | Accounts do not belong to the same season or expected relation. |
| 6005 | `InvalidIdentifier` | `startup_id` or `enrollment_id` is all zeros. |
| 6006 | `InvalidSeason` | `season_id == 0`, `free_badge_limit != 2`, `ends_at <= starts_at`, or `ends_at <= now`. |
| 6007 | `SeasonNotActive` | Chain timestamp is outside `[starts_at, ends_at)`. |
| 6008 | `EnrollmentPaused` | Enrollment is paused for this season. |
| 6009 | `BackingPaused` | Backing is paused for this season. |
| 6010 | `StartupNotOpen` | Startup `backing_enabled` is `false`. |
| 6011 | `FreeBadgeLimitReached` | Player has already used `season.free_badge_limit` free badges. |
| 6012 | `ExtraBadgesDisabled` | `season.extra_badges_enabled` is `false`. |
| 6013 | `FreeBadgesRemaining` | Player still has unused free badges in this season. |
| 6014 | `InvariantViolated` | Account counters failed post-mutation invariant checks. |

## Roles and invariants

- **Role separation:** `admin`, `approver`, `enroller`, and `extra_approver` must be four distinct nonzero keys. `payer` pays rent and network fees only.
- **One badge per wallet and startup:** `Badge` is seeded by `(startup, wallet)` across all seasons, so backing the same startup again fails in every season for both free and extra badges.
- **Contiguous numbering:** Every accepted `back` or `back_extra` increments `startup.badge_count` by 1 and assigns that value to `badge.number`, keeping `startup.free_badges + startup.extra_badges == startup.badge_count`.
- **Immutability:** Pausing a season, closing a startup, or ending a season stops new badges only; existing badges are never modified or closed.
- **Opaque identifiers:** `startup_id` and `enrollment_id` must be opaque 32-byte values (never names, emails, or URLs).
- **Cluster check:** Because a program cannot read its cluster's genesis hash directly, clients must compare `Config.genesis_hash` with RPC `getGenesisHash` and reject mainnet or unknown networks.
