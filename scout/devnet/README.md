# Scout Game Devnet Preparation & Reset Rehearsal (`#98`)

Offline manifest validation, cluster/program/IDL/authority binding checks, strict Snapshot Schema v1 verification, and season reset/rollback rehearsal for the standalone `scout_game` v1 program.

**Scope guardrails:**
- Pure Python standard library — no third-party dependencies, no public RPC transactions, no automatic deployment.
- Fails closed on `mainnet`, `mainnet-beta`, `testnet`, unsupported genesis hashes, custom non-devnet RPC URLs, legacy program ID reuse, secret/keypair leakage, and any program/IDL/authority/snapshot mismatch.
- Coordinates program/IDL/authority binding with `#96` and strict Snapshot Schema v1 with `#97`.

## Pinned v1 Protocol Contract

| Artifact | Value | Source |
|---|---|---|
| Program ID (v1 reference) | `HSup5GSJHCYXYDNjhNKVzLUmmSLwtpp4vn8k7rtsibQU` | `#96` (PR `#100` @ `998f4a187d043f26a31a0163669566b95abd8448`) |
| Frozen IDL SHA-256 | `c807636e78bff8ef31317fe5e8602a46371e7429f6ffb8ac1b498330a4ceaa6e` | `#96` |
| Snapshot Schema Version | `1` | `#97` (PR `#99` @ `944a7f30aa7ec66d16e52e3f2374822fde739fd8`) |
| Devnet RPC URL | `https://api.devnet.solana.com` | Explicit public Devnet only |
| Devnet Genesis Hash | `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` | Solana Devnet |
| Rejected Mainnet Genesis | `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` | Unconditionally blocked |

## Commands (Offline)

Run all commands from the repository root:

```sh
# 1. Run full offline unit & rehearsal suite
python3 -m unittest discover -s scout/devnet -p 'test_*.py' -v

# 2. Validate a Devnet release manifest offline
python3 -m scout.devnet.cli validate-manifest \
  --manifest scout/devnet/fixtures/season-1-manifest.v1.json

# 3. Validate a strict Snapshot Schema v1 file and bind it to its manifest
python3 -m scout.devnet.cli validate-snapshot \
  --snapshot scout/devnet/fixtures/season-1-snapshot.v1.json \
  --manifest scout/devnet/fixtures/season-1-manifest.v1.json

# 4. Verify observed cluster/program/Config PDA state against manifest
python3 -m scout.devnet.cli verify-observed \
  --manifest scout/devnet/fixtures/season-1-manifest.v1.json \
  --observed scout/devnet/fixtures/season-1-observed.v1.json

# 5. Rehearse archiving a frozen season and transitioning to a fresh season
python3 -m scout.devnet.cli rehearse-reset \
  --prev-manifest scout/devnet/fixtures/season-1-manifest.v1.json \
  --prev-snapshot scout/devnet/fixtures/season-1-snapshot.v1.json \
  --next-manifest scout/devnet/fixtures/season-2-manifest.v1.json \
  --next-snapshot scout/devnet/fixtures/season-2-fresh-snapshot.v1.json \
  --reason scheduled_rollover

# 6. Verify finalized on-chain rollback freeze posture
python3 -m scout.devnet.cli check-rollback \
  --manifest scout/devnet/fixtures/season-1-manifest.v1.json \
  --snapshot scout/devnet/fixtures/season-1-snapshot.v1.json \
  --observed scout/devnet/fixtures/season-1-observed.v1.json
```

When an owned local validator is running on loopback (`http://127.0.0.1:<port>`), `check-local-rpc` performs a read-only `getGenesisHash` check against a localnet manifest and refuses any non-loopback URL.

## Files

- `constants.py` — pinned protocol constants, cluster/genesis allow/deny lists, and required v1 ABI surface.
- `pda.py` — pure-Python canonical 32-byte Base58 decoder/encoder and Solana ed25519 PDA derivation (`config-v1`, `season-v1`).
- `manifest.py` — offline manifest, IDL/ABI, authority separation, and observed-state validators.
- `snapshot.py` — strict Snapshot Schema v1 canonicalizer, integer curve conservation checker, and manifest binder matching `scout/validator/src/snapshot.js`.
- `rehearsal.py` — incident triage (`rpc_outage`, `missing_account`, `genesis_changed`, `forbidden_genesis`), immutable archive proof generation/verification, season reset rehearsal, and rollback posture check.
- `cli.py` — offline CLI entrypoint returning structured JSON and fail-closed exit codes.
- `fixtures/` — deterministic Season 1 / Season 2 manifests, observed cluster fixture, and conserved Snapshot v1 fixtures (clearly non-live rehearsal data).
- `RELEASE_CHECKLIST.md` — operator pre-deployment, reset, and rollback checklist.
- `test_devnet.py` — offline unit and CLI rehearsal test suite.
