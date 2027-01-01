# Scout Badge Program Devnet Release, Reset & Rollback Checklist (v2)

This checklist governs Devnet preparation, cluster/authority verification, season
reset drills, and rollback for the standalone `scout_game` v2 badge program.
Deployment to Devnet is an explicit operator action — nothing in `scout/devnet/`
deploys or submits public RPC transactions.

## 1. Pre-Deployment Gates (Fail Closed)

- [ ] **Cluster & Genesis**: Target is explicitly `devnet` with RPC
  `https://api.devnet.solana.com` and genesis hash
  `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. Mainnet
  (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`), testnet, and unknown networks
  are unconditionally rejected.
- [ ] **Pinned Program & Derived PDAs**:
  - `program_id` matches pinned `3twj2ejqYzbrptSskqLmEg4LwbZTVs7ZKteJXQgoeFYM`
    (distinct from legacy programs and all authority wallets).
  - `pdas.config` and `pdas.season` are cryptographically derived from `program_id`
    (`"config-v2"` and `["season-v2", u64_le(season_id)]`), and `season_id >= 1`.
  - `--no-pin-idl` and `--no-pin-program` are refused for Devnet manifests.
- [ ] **Frozen ABI / IDL & Binary Binding**:
  - Rebuilt IDL matches pinned SHA-256
    `7cd1d333e5676e7f91b8245ab786e42eed2639c4a176cce2dc5a4b310a297b53` and
    `idl.address == manifest.program_id`.
  - All 12 v2 instructions, 6 account types, and 5 events are present; no sell,
    transfer, edit, close, withdraw, redeem, or payout instructions exist.
  - Compiled `.so` binary SHA-256 matches `manifest.binary_sha256`.
- [ ] **Authority Separation**: `upgrade_authority`, `admin`, `approver`,
  `enroller`, `extra_approver`, and `fee_sponsor` are six distinct canonical
  32-byte base58 public keys (none equal to the all-zero default pubkey). No
  private keys, keypair paths, or secret fields appear in any manifest.
- [ ] **Season Parameters**: `free_badge_limit` matches `limits.free_badge_limit`
  (default `2`), `starts_at < ends_at`, and `extra_badges_enabled` starts `false`.
- [ ] **Offline Validation**: `python3 -m scout.devnet.cli validate-manifest`
  returns `ok: true` (exit `0`).
- [ ] **Finalized On-Chain Verification**: After explicit operator deployment,
  read-only `finalized` state passes `verify-observed` confirming executable
  program, binary/IDL hashes, `upgrade_authority`, `Config` owner and roles
  (including `extra_approver`), and `Season` account fields.

## 2. Incident Triage (Outage vs. Genuine Reset)

Track `genesis_hash`, `program_id`, `season_id`, `pdas.config`, `pdas.season`, and
`slot_high_water_mark`. `scout.devnet.cli triage` returns `ok: true` (exit `0`)
**only** for `healthy`; every incident exits `1`.

- A missing account, RPC outage, or single unconfirmed genesis observation **never**
  triggers automatic badge reissuance or silent season creation.
- Only an operator-confirmed genesis change (`--operator-confirmed-genesis`)
  classifies as `genesis_reset_confirmed`.

## 3. Season Reset Procedure

1. **Planned Season Rollover (`--reason scheduled_rollover`)**:
   - `admin` signs `set_season_pauses(enrollment_paused=true, backing_paused=true)`
     and waits for `finalized` commitment. Existing badges remain readable and
     immutable on chain.
   - Collect the finalized Snapshot Schema v2 and verify invariants and `snapshotSha256`.
   - Run `rehearse-reset --reason scheduled_rollover --out-archive <path>`.
2. **Unplanned Devnet Genesis Reset (`--reason cluster_genesis_reset --unplanned-reset`)**:
   - Move the retired Devnet genesis into `RETIRED_DEVNET_GENESIS_HASHES` and update
     `DEVNET_GENESIS_HASH` via a reviewed change.
   - Pass `--unplanned-reset` and `--approve-change genesis_hash` to archive the last
     known finalized running snapshot with `live_on_chain: false`.
3. **Approve Fresh Season**:
   - Assign a strictly higher `season_id` (`next_season_id > prev_season_id >= 1`)
     and its derived `pdas.season`.
   - Freshly enrolled players in the new season start with `freeBadgesUsed = "0"`
     and `extraBadgesUsed = "0"`, and zero badges issued in the new season.

## 4. Rollback Procedure

1. `admin` signs `set_season_pauses(enrollment_paused=true, backing_paused=true)`
   and waits for `finalized` commitment.
2. Optionally, `approver` closes affected startups via `set_startup(backing_enabled=false)`.
3. Reconcile any pending transaction signatures against `finalized` RPC state.
4. Run `python3 -m scout.devnet.cli check-rollback --manifest <file> --snapshot <file> --observed <file>`
   to confirm `commitment == "finalized"`, non-stale slots, both pauses enabled,
   and all existing badges intact.
