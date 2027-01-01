# Scout Badge Program Devnet Preparation & Reset Rehearsal (v2)

Offline manifest validation, cluster/program/IDL/authority binding checks, strict
Snapshot Schema v2 verification, and season reset/rollback rehearsal for the
standalone `scout_game` v2 badge program.

**Scope guardrails:**
- Pure Python standard library — no third-party dependencies, no public RPC transactions,
  no automatic deployment.
- Fails closed on `mainnet`, `mainnet-beta`, `testnet`, unknown clusters, unsupported
  genesis hashes, custom non-devnet RPC URLs, legacy program ID reuse, secret/keypair
  leakage, and any program/IDL/authority/snapshot mismatch.
- Produces byte-for-byte identical canonical Snapshot Schema v2 JSON and `snapshotSha256`
  digests as `scout/validator/src/snapshot.js`.

## Pinned v2 Protocol Contract

| Artifact | Value |
|---|---|
| Program ID (v2) | `3twj2ejqYzbrptSskqLmEg4LwbZTVs7ZKteJXQgoeFYM` |
| Frozen IDL SHA-256 | `7cd1d333e5676e7f91b8245ab786e42eed2639c4a176cce2dc5a4b310a297b53` |
| Snapshot Schema Version | `2` |
| Default Free Badge Limit | `2` |
| Devnet RPC URL | `https://api.devnet.solana.com` |
| Devnet Genesis Hash | `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` |
| Rejected Mainnet Genesis | `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d` |

## Commands (Offline)

Run all commands from the repository root:

```sh
# 1. Run full offline unit & rehearsal suite
python3 -m unittest discover -s scout/devnet -p 'test_*.py' -v

# 2. Validate a Devnet release manifest offline
python3 -m scout.devnet.cli validate-manifest \
  --manifest scout/devnet/fixtures/season-1-manifest.v2.json \
  --idl scout/programs/scout_game/idl/scout_game.json

# 3. Validate a strict Snapshot Schema v2 file and bind it to its manifest
python3 -m scout.devnet.cli validate-snapshot \
  --snapshot scout/devnet/fixtures/season-1-snapshot.v2.json \
  --manifest scout/devnet/fixtures/season-1-manifest.v2.json

# 4. Verify observed cluster/program/Config PDA state against manifest
python3 -m scout.devnet.cli verify-observed \
  --manifest scout/devnet/fixtures/season-1-manifest.v2.json \
  --observed scout/devnet/fixtures/season-1-observed.v2.json

# 5. Rehearse archiving a frozen season and transitioning to a fresh season
python3 -m scout.devnet.cli rehearse-reset \
  --prev-manifest scout/devnet/fixtures/season-1-manifest.v2.json \
  --prev-snapshot scout/devnet/fixtures/season-1-snapshot.v2.json \
  --next-manifest scout/devnet/fixtures/season-2-manifest.v2.json \
  --next-snapshot scout/devnet/fixtures/season-2-fresh-snapshot.v2.json \
  --reason scheduled_rollover

# 6. Verify finalized on-chain rollback freeze posture
python3 -m scout.devnet.cli check-rollback \
  --manifest scout/devnet/fixtures/season-1-manifest.v2.json \
  --snapshot scout/devnet/fixtures/season-1-snapshot.v2.json \
  --observed scout/devnet/fixtures/season-1-observed.v2.json
```

When an owned local validator is running on loopback (`http://127.0.0.1:<port>`),
`check-local-rpc` performs a read-only `getGenesisHash` check against a localnet
manifest and refuses any non-loopback URL.
