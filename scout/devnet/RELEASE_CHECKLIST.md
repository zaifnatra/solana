# Scout Game Devnet Release, Reset & Rollback Checklist (`#98`)

This checklist governs Devnet preparation, cluster/authority verification, season reset drills, and rollback for the standalone `scout_game` v1 program. Deployment to Devnet is an explicit operator action — nothing in `scout/devnet/` deploys or submits public RPC transactions.

## 1. Pre-Deployment Gates (Fail Closed)

- [ ] **Cluster & Genesis**: Target is explicitly `devnet` with RPC `https://api.devnet.solana.com` and genesis hash `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. Mainnet (`5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`) and testnet are unconditionally rejected.
- [ ] **Program Isolation**: `program_id` is a dedicated keypair distinct from the legacy artist engine program ID (`engine/programs/sol_proj/src/lib.rs`) and distinct from all authority wallets.
- [ ] **Frozen ABI / IDL Binding (`#96`)**:
  - Rebuilt IDL matches pinned SHA-256 `c807636e78bff8ef31317fe5e8602a46371e7429f6ffb8ac1b498330a4ceaa6e`.
  - IDL `address` equals `manifest.program_id`.
  - All 11 v1 instructions, 6 account types, and 5 events are present; no transfer, withdrawal, redemption, payout, or unbounded trade instructions exist.
  - Compiled `.so` binary SHA-256 matches `manifest.binary_sha256`.
- [ ] **Authority Separation**: `upgrade_authority`, `admin`, `approver`, `enroller`, and `fee_sponsor` are five distinct base58 public keys. No private keys, keypair paths, or secret fields appear in any manifest.
- [ ] **Limits & Economics**: `initial_grant = 10000000000` (10,000 whole virtual credits in microcredits), `max_buy = 10000`, `max_supply = 100000`, `max_order_lifetime_secs = 60`, `starts_at < ends_at`.
- [ ] **Offline Validation**: `python3 -m scout.devnet.cli validate-manifest --manifest <file> --idl <idl> --binary <so>` returns `ok: true` (exit `0`).
- [ ] **On-Chain Config Verification**: After explicit operator deployment and `initialize_config`, `verify-observed` confirms executable program, `upgrade_authority`, `Config` PDA address, `Config.genesis_hash`, `admin`, `approver`, `enroller`, and `pending_admin`.

## 2. Incident Triage (Outage vs. Genuine Reset)

Track `genesis_hash`, `program_id`, `season_id`, `pdas.config`, `pdas.season`, and `slot_high_water_mark` continuously.

| Observed Condition | Triage Classification | Mandatory Operator Action | Auto-Remint Allowed? |
|---|---|---|---|
| RPC timeout / unreachable | `rpc_outage` | Freeze new activity, preserve pending signatures, investigate RPC | **NO** |
| Program or Season account missing on same genesis | `missing_account` | Freeze new activity, reconcile pending intents, investigate | **NO** |
| Mainnet or testnet genesis observed | `forbidden_genesis` | Abort immediately (fail closed) | **NO** |
| Program, upgrade authority, or `Config` role drift | `program_or_authority_mismatch` | Freeze new activity and audit authority state | **NO** |
| New valid Devnet genesis hash confirmed | `genesis_changed` | Freeze, emit verified Archive Proof, approve new season | **NO** |

**Rule**: A missing account or RPC outage NEVER triggers automatic reminting or silent season creation.

## 3. Season Reset Rehearsal Procedure

1. **Freeze Prior Season**: Pause enrollment and buys (`set_season_pauses(enrollment_paused=true, buys_paused=true)`). Existing holders retain the ability to sell whenever the cluster is available.
2. **Capture & Verify Snapshot v1 (`#97`)**: Export canonical Snapshot Schema v1 and verify conservation (`sum(balances) + sum(reserves) + feeSink == totalGrants == players * 10_000_000_000`, per-market `supply == sum(positions)`, `reserve == buy_cost(0, supply)`, `sum(market.fees) == feeSink`) and `snapshotSha256`.
3. **Emit Immutable Archive Proof**: Run `rehearse-reset` with `--out-archive <path>`. Verify `status == "archived_evidence"` and `live_on_chain == false`. Never represent archived evidence as live chain state.
4. **Approve Fresh Season**:
   - Assign a strictly higher `season_id` (`next_season_id > prev_season_id`) and distinct `pdas.season`.
   - For a genuine Devnet reset (`--reason cluster_genesis_reset`), record the new approved `genesis_hash`.
   - Confirm the fresh season starts with zero carried-over positions, zero market supply/reserve/fees, and no auto-reminted balances; players enroll explicitly into the new season.

## 4. Rollback Procedure

1. Execute `set_season_pauses(enrollment_paused=true, buys_paused=true)` so no new players enroll and no new buys land.
2. Verify rollback posture with `python3 -m scout.devnet.cli check-rollback --manifest <file> --snapshot <file>`.
3. Retain read-only access to archived season proofs and preserve the on-chain `sell` exit path for any remaining positions while the cluster remains available.
4. Do not modify legacy artist program state, legacy balances, or legacy deployment workflows.
