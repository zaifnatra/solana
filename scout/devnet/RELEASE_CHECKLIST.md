# Scout Game Devnet Release, Reset & Rollback Checklist (`#98`)

This checklist governs Devnet preparation, cluster/authority verification, season reset drills, and rollback for the standalone `scout_game` v1 program. Deployment to Devnet is an explicit operator action — nothing in `scout/devnet/` deploys or submits public RPC transactions.

## 1. Pre-Deployment Gates (Fail Closed)

- [ ] **Cluster & Genesis**: Target is explicitly `devnet` with RPC `https://api.devnet.solana.com` and genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. Mainnet (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`) and testnet are unconditionally rejected.
- [ ] **Pinned Program & Derived PDAs (`#96`)**:
  - `program_id` matches pinned `HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU` (distinct from legacy `engine/programs/sol_proj/src/lib.rs` and all authority wallets).
  - `pdas.config` and `pdas.season` are cryptographically derived from `program_id` (`"config-v1"` and `["season-v1", u64_le(season_id)]`), and `season_id >= 1`.
  - `--no-pin-idl` and `--no-pin-program` are refused for Devnet manifests (localnet rehearsal only).
- [ ] **Frozen ABI / IDL & Binary Binding (`#96`)**:
  - Rebuilt IDL matches pinned SHA-256 `c807636e78bff8ef31317fe5e8602a46371e7429f6ffb8ac1b498330a4ceaa6e` and `idl.address == manifest.program_id`.
  - All 11 v1 instructions, 6 account types, and 5 events are present; no transfer, withdrawal, redemption, payout, or unbounded trade instructions exist.
  - Compiled `.so` binary SHA-256 matches `manifest.binary_sha256`.
- [ ] **Authority Separation**: `upgrade_authority`, `admin`, `approver`, `enroller`, and `fee_sponsor` are five distinct canonical 32-byte base58 public keys (none equal to the all-zero default pubkey). No private keys, keypair paths, or secret fields appear in any manifest.
- [ ] **Limits & Economics**: `initial_grant = 10000000000` (10,000 whole virtual credits in microcredits), `max_buy = 10000`, `max_supply = 100000`, `max_order_lifetime_secs = 60`, `starts_at < ends_at`.
- [ ] **Offline Validation**: `python3 -m scout.devnet.cli validate-manifest --manifest <file> --idl <idl> --binary <so>` returns `ok: true` (exit `0`).
- [ ] **Finalized On-Chain Verification**: After explicit operator deployment and `initialize_config`, an operator-run read-only collector (see Section 3) reads `finalized` state and runs `verify-observed --pre-season` (immediately after `initialize_config`, before `create_season` exists) to confirm `commitment == "finalized"`, non-stale `slot`, executable program, `program_binary_sha256`, `idl_sha256`, `upgrade_authority`, `Config` account owner (`== program_id`), `Config` PDA address, `Config.genesis_hash`, `admin`, `approver`, `enroller`, and `pending_admin` (on-chain all-ones default key maps cleanly to `null`). Once `create_season` has finalized, normal observation (`verify-observed` without `--pre-season`, `triage`, and `check-rollback`) **requires** the on-chain `season` account and fails closed if it is missing.

## 2. Incident Triage (Outage vs. Genuine Reset)

Track `genesis_hash`, `program_id`, `season_id`, `pdas.config`, `pdas.season`, and `slot_high_water_mark` continuously. `scout.devnet.cli triage` returns `ok: true` (exit `0`) **only** for `healthy`; every incident exits `1`.

| Observed Condition | Triage Classification | Mandatory Operator Action | Auto-Remint? | Reset Confirmed? |
|---|---|---|---|---|
| RPC timeout / unreachable | `rpc_outage` | Freeze new activity, preserve pending signatures, investigate RPC | **NO** | **NO** |
| Program or Season account missing on same genesis | `missing_account` | Freeze new activity, reconcile pending intents, investigate | **NO** | **NO** |
| Non-32-byte / malformed genesis string | `invalid_genesis` | Abort immediately (fail closed) | **NO** | **NO** |
| Mainnet or testnet genesis observed | `forbidden_genesis` | Abort immediately (fail closed) | **NO** | **NO** |
| Program, binary hash, owner, or `Config` role drift | `program_or_authority_mismatch` | Freeze new activity and audit authority/binary state | **NO** | **NO** |
| Single observation of valid distinct genesis hash | `genesis_changed_unconfirmed` | Freeze activity and independently verify with operator confirmation | **NO** | **NO** |
| Valid distinct genesis confirmed by operator (`--operator-confirmed-genesis`) | `genesis_reset_confirmed` | Archive prior season proof and approve new season | **NO** | **YES** |

**Rule**: A missing account, RPC outage, or single unconfirmed genesis observation NEVER triggers automatic reminting or silent season creation.

## 3. Data Collection & Season Reset Procedure

### Devnet Snapshot & Observed-State Collection
`#97`'s local acceptance harness (`scout/validator/`) refuses Devnet by design and uses `confirmed` commitment for localnet tests. For Devnet operations, the **operator** collects both inputs using a read-only RPC query at **`finalized` commitment** (taken strictly *after* any `set_season_pauses` transaction reaches `finalized`):
1. **Observed Cluster/Account JSON** (`verify-observed` / `check-rollback` input): `commitment: "finalized"`, `slot`, `genesis_hash`, `program_id`, `program_executable`, `program_binary_sha256`, `upgrade_authority`, `idl_sha256`, `config` (including `owner == program_id`), and `season` (including `owner == program_id`, `enrollment_paused`, `buys_paused`).
2. **Snapshot Schema v1 JSON** (`validate-snapshot` input): canonical Snapshot v1 exported at the same `finalized` slot with `season.players`, `season.available`, `season.reserve`, `season.feeSink`, `season.totalGrants`, markets, players, positions, and `snapshotSha256`.
   - **Snapshot-only vs. manifest-bound verification**: `validate-snapshot --snapshot <file>` verifies Snapshot Schema v1 structure, unknown-field rejection, integer curve conservation, and `snapshotSha256` integrity (and rejects mainnet/testnet), while `validate-snapshot --snapshot <file> --manifest <manifest>` additionally binds `cluster`, `genesisHash`, `programId`, `idlSha256`, `seasonId`, and `season` PDA against the pinned release manifest. Always pass `--manifest` for Devnet operational gates.

### Planned Rollover vs. Unplanned Devnet Reset
1. **Planned Season Rollover (`--reason scheduled_rollover`)**:
   - `admin` signs `set_season_pauses(enrollment_paused=true, buys_paused=true)` and waits for `finalized` commitment. Existing holders retain the ability to sell.
   - Collect the finalized Snapshot v1 and verify conservation + `snapshotSha256`.
   - Run `rehearse-reset --reason scheduled_rollover --out-archive <path>`. Emits `status: "archived_evidence"`, `archive_kind: "frozen_final"`, `live_on_chain: false`.
2. **Unplanned Devnet Genesis Reset (`--reason cluster_genesis_reset --unplanned-reset`)**:
   - Because `DEVNET_GENESIS_HASH` is pinned in code (`scout/devnet/constants.py`), a genuine Devnet reset requires a **reviewed code change** moving the old Devnet genesis into `RETIRED_DEVNET_GENESIS_HASHES` (accepted narrowly for prior-season archive/reset only) and updating `DEVNET_GENESIS_HASH` to the new approved Devnet genesis (never bypass genesis pinning via CLI flags).
   - Because the old cluster can no longer be paused after an unplanned reset, pass `--unplanned-reset` and `--approve-change genesis_hash` to archive the last known finalized running snapshot with explicit `status: "archived_unplanned_reset_evidence"`, `archive_kind: "pre_reset_running_snapshot"`, `live_on_chain: false`. Never represent archived evidence as live chain state.
3. **Approve Fresh Season & Cross-Season Changes**:
   - Assign a strictly higher `season_id` (`next_season_id > prev_season_id >= 1`) and its derived `pdas.season`.
   - Any change between `prev_manifest` and `next_manifest` (`genesis_hash`, `program_id`, `idl_sha256`, `binary_sha256`, or any `authorities.*` field) is reported in `detected_changes` and fails closed unless explicitly approved via `--approve-change <field>`.
   - Freshly enrolled players in the new season start at exact `10000000000` microcredits with `next_sequence = 1`, zero carried-over positions, and zero market supply/reserve/fees.

## 4. Rollback Procedure

1. **Halt New Activity (Who Signs)**:
   - `admin` signs `set_season_pauses(enrollment_paused=true, buys_paused=true)`.
   - Optionally, `approver` signs `set_market(buys_enabled=false, max_supply=<current>)` on affected markets.
   - Wait for `finalized` commitment.
2. **Reconcile Pending Orders**:
   - Wait at least `max_order_lifetime_secs` (`60s`) so all unlanded signed intents expire on chain.
   - Reconcile pending transaction signatures and each player's finalized `next_sequence` against `finalized` RPC state; never silently retry ambiguous intents.
3. **Verify Rollback Posture (Proves Live Enrollment Disabled)**:
   - Collect finalized `observed` state and Snapshot v1 at `slot >= manifest.season.slot_high_water_mark`.
   - Run `python3 -m scout.devnet.cli check-rollback --manifest <file> --snapshot <file> --observed <file>`. Confirms `commitment == "finalized"`, non-stale slots, on-chain `season.enrollment_paused == true` and `season.buys_paused == true`, and conserved exit-eligible positions.
4. **Restore Earlier Program Binary (If Code Rollback Needed)**:
   - `upgrade_authority` redeploys the previously verified `.so` binary to `program_id` (explicit operator action).
   - Re-collect finalized `observed` state and run `verify-observed` to confirm `program_binary_sha256` and `idl_sha256` match the rollback manifest before resuming any activity.
5. **Admin Key Unavailable (Emergency Backstop)**:
   - `set_season_pauses` and `propose_admin` both require the `admin` signature. If the `admin` key is lost or compromised, treat as a Sev-1 halt: disable off-chain submission/sponsorship immediately, preserve the on-chain exit path where safe, and use `upgrade_authority` (the separate emergency backstop) to deploy a reviewed recovery/pause build or freeze upgrades per operator incident policy.
6. **Legacy Isolation**: Do not modify legacy artist program state, legacy balances, or legacy deployment workflows.
