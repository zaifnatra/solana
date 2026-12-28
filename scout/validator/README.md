# Scout Local Validator Acceptance Harness

Isolated local-validator runner, IDL-driven client, conservation checker, and
acceptance suite for the standalone Scout virtual startup discovery game program
(`zaifnatra/solana#97`).

## Isolation Guarantees

- **Localhost only**: refuses non-local RPC URLs (mainnet, devnet, testnet).
- **Occupied-port refusal**: checks RPC (`18899`), WebSocket (`18900`), and faucet
  (`19900`) ports before launching and exits with code `2` if any are occupied.
- **Process ownership**: tracks only its own child `solana-test-validator` PID and
  stops only that process on exit.
- **Ephemeral state**: stores ledger, logs, and throwaway keypairs in a per-run
  temporary directory removed on exit.

## Commands

```bash
cd scout/validator
npm ci

# Offline unit tests (curve math, conservation invariants, snapshot hashing, port guard, IDL validation)
# Note: unit tests do NOT substitute for real local-validator acceptance.
npm test

# Full local-validator acceptance against the built scout/ Anchor program and generated IDL
npm run accept
```

## ABI Coordination

This harness consumes the generated Anchor IDL produced by the standalone game
program (`zaifnatra/solana#96`). Client instruction/account/event bindings are
pinned to `#96`'s frozen v1 ABI.
