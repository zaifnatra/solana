# Scout Local Validator Acceptance Harness

Isolated local-validator runner, IDL-driven client, conservation checker, and
acceptance suite for the standalone Scout virtual startup discovery game program
(`zaifnatra/solana#97`).

## Isolation Guarantees

- **Localhost only**: refuses non-local RPC URLs and known public cluster genesis
  hashes (`mainnet-beta`, `devnet`, `testnet`) before any airdrop or transaction.
- **TCP + UDP occupied-port & overlap refusal**: preflights RPC, WebSocket
  (`RPC + 1`), and faucet on TCP (including `127.0.0.1`, `0.0.0.0`, and `::`
  wildcard listeners), plus gossip and the entire dynamic port range on both TCP
  and UDP. Fails closed with exit code `2` on any occupied or self-overlapping
  port; never stops unrelated processes.
- **Process & identity ownership**: tracks only its own child
  `solana-test-validator` PID, verifies `<owned ledger>/validator-keypair.json`
  matches RPC `getIdentity` while the owned PID is alive before accepting health,
  and stops only that PID on exit.
- **Ephemeral state & keys**: stores ledger, logs, throwaway `--mint`, and
  throwaway upgrade authority keypairs in a per-run `mktemp -d` directory removed
  on exit. Never uses the operator's wallet.

## Configuration & Artifact Pinning

All ports default to a non-overlapping range outside `8000-10000` so concurrent
validators do not collide:

| Variable | Default | Purpose |
| --- | --- | --- |
| `SCOUT_RPC_PORT` | `18899` | Local JSON-RPC port (WebSocket uses `SCOUT_RPC_PORT + 1`) |
| `SCOUT_FAUCET_PORT` | `SCOUT_RPC_PORT + 1001` (`19900`) | Local faucet port (TCP) |
| `SCOUT_GOSSIP_PORT` | `SCOUT_RPC_PORT + 201` (`19100`) | Validator gossip port (TCP + UDP) |
| `SCOUT_DYNAMIC_PORT_RANGE` | `GOSSIP+1..GOSSIP+65` (`19101-19165`) | Validator dynamic port range `[MIN, MAX)` (TCP + UDP, ≥25 ports) |
| `SCOUT_PROGRAM_DIR` | `../` (`scout/`) | Standalone Anchor workspace for `anchor build` and companion IDL/vectors |
| `SCOUT_SO` | `<SCOUT_PROGRAM_DIR>/target/deploy/scout_game.so` | Compiled program binary |
| `SCOUT_IDL` | `<SCOUT_PROGRAM_DIR>/target/idl/scout_game.json` | Generated or frozen Anchor IDL JSON |
| `SCOUT_VECTORS` | `<SCOUT_PROGRAM_DIR>/programs/scout_game/vectors/v1.json` | Frozen v1 golden vectors (20 quotes + 6 history steps verified by default when present) |
| `SCOUT_NO_BUILD` | `0` | Set to `1` to reuse prebuilt `.so` and IDL without running `anchor build` |
| `SCOUT_EXPECTED_SO_SHA256` | *(required if `SCOUT_NO_BUILD=1`)* | Expected SHA-256 of `SCOUT_SO`; fails closed (exit `2` if missing, `1` if mismatched) |
| `SCOUT_EXPECTED_IDL_SHA256` | *(required if `SCOUT_NO_BUILD=1`)* | Expected SHA-256 of `SCOUT_IDL`; fails closed (exit `2` if missing, `1` if mismatched) |

When building locally (`SCOUT_NO_BUILD=0`), `run.sh` prints the `.so` and IDL
SHA-256 digests and verifies the generated IDL matches the checked-in companion
`programs/scout_game/idl/scout_game.json` when present.

## Commands

```bash
cd scout/validator
npm ci

# Offline unit tests (curve math, conservation invariants, snapshot hashing,
# TCP/UDP wildcard port guard, IDL validation, frozen v1 vector counts).
# Note: offline unit tests do NOT substitute for real local-validator acceptance.
npm test

# Preflight port availability (TCP + UDP)
./run.sh check-ports

# Full local-validator acceptance (builds scout/ workspace and runs 41 on-chain checks)
npm run accept

# Full local-validator acceptance against pinned prebuilt artifacts on custom concurrent ports
SCOUT_RPC_PORT=18589 \
SCOUT_FAUCET_PORT=18699 \
SCOUT_NO_BUILD=1 \
SCOUT_SO=/path/to/scout_game.so \
SCOUT_IDL=/path/to/scout_game.json \
SCOUT_EXPECTED_SO_SHA256=<so-sha256> \
SCOUT_EXPECTED_IDL_SHA256=<idl-sha256> \
SCOUT_VECTORS=/path/to/v1.json \
./run.sh accept
```

## ABI & Snapshot Coordination

This harness consumes the frozen v1 Anchor IDL produced by `zaifnatra/solana#96`
(`scout_game`, `HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU`). Atomic single-slot
snapshots (`src/snapshot.js`, `SNAPSHOT_SCHEMA_VERSION = 1`) use canonical `u64`
decimal strings (including `slot`), on-chain 32-byte hex `startupId`, stable ASCII
sort order, full season aggregate reconciliation (`players`, `available`,
`reserve`, `feeSink === sum(market.fees)`, `totalGrants`), and reject duplicate
keys, orphan positions (including zero quantity), and earlier draft formats.
