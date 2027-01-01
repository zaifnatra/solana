# Scout Local Validator Acceptance Harness (`scout_game` v2)

Isolated loopback validator runner, IDL-driven client, badge invariant checker,
and acceptance suite for the standalone `scout_game` v2 badge program.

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

## Commands

```bash
cd scout/validator
npm ci

# Offline unit tests (Snapshot Schema v2 invariants, PDA seeds, port guards, IDL checks)
npm test

# Preflight port availability (TCP + UDP)
./run.sh check-ports

# Full local-validator acceptance against the v2 badge program
npm run accept
```

## ABI & Snapshot Coordination

Consumes the v2 Anchor IDL (`scout_game`, `WwiZbMWAa1z1QRCy9nEEbTznxKV76XxHXzjAPJuog9v`,
SHA-256 `31725f1779391a751a2e5cca5137a267d6d58b9bd9207a212dfbc985181b0ae8`).
The runner also requires the beta `.so` SHA-256
`dc331e57fb17534f3382442b309e84adcc5678a4aab579f908ed8f011aa19839`
before starting a validator. Update these pins only with a reviewed program build.
Atomic single-slot snapshots (`src/snapshot.js`, `SNAPSHOT_SCHEMA_VERSION = 2`) use
canonical `u64`/`i64` decimal strings, stable ASCII sort order, contiguous per-startup
badge numbering (`1..=badgeCount`), free badge limit enforcement, and season/startup
total reconciliation.
