# Puul engine

[![CI](https://github.com/zaifnatra/solana/actions/workflows/ci.yml/badge.svg)](https://github.com/zaifnatra/solana/actions/workflows/ci.yml)

The Solana toolchain behind [Puul](https://puul.fund/): an Anchor program
implementing a bonding-curve market for artist tokens, a local-validator
simulator for exercising it, and the devnet preparation CLI.

The Puul application — its web frontend, API service and production runtime — is
maintained privately and is not in this repository. What is here is the on-chain
program and the tools to develop against it, which run entirely on your own
machine against a local validator.

We built the first version at McHacks 13, where it won the MLH Solana challenge.
The idea was to let fans back artists without turning art into a pump-and-dump.

## Layout

| Path | What it is |
|---|---|
| `engine/` | The Anchor program (Rust), including the pure-Rust curve math and its unit tests |
| `staging/` | A local-validator dashboard and scenario runner that exercise the real program |
| `deploy/` | Devnet preparation CLI and its tests |
| `.agents/skills/` | Agent skills for the engine end-to-end and staging workflows |

## Run it

The curve is plain Rust, so you can work on the pricing without a validator:

```sh
cd engine && cargo test
```

The full scenario needs Solana CLI 2.3.x and Anchor 0.32.1:

```sh
cd staging && npm ci && npm run e2e
# Or open the local-validator dashboard:
cd staging && npm run up
```

The scenario runs seeded trades and checks that the reserve returns to its
expected value. `staging/run.sh` builds the program and starts a fresh validator;
no `anchor keys sync` is needed.

## How the engine works

Each artist has a profile account (a PDA) that holds the token supply and a SOL
reserve, and controls the artist's token mint.

```mermaid
flowchart LR
    A[Artist] -- register_artist --> P[("Artist profile PDA<br/>supply + SOL reserve")]
    P -. mint authority .-> M[Artist token mint]
    S[Supporter] -- "buy_token_bounded(n, max, expiry): cost + 5% fee" --> P
    P -- "mint n tokens" --> S
    S -- "sell_token_bounded(n, min, expiry): burn n tokens" --> P
    P -- "refund − 5% fee" --> S
    P -- "5% fee" --> F[Platform wallet]
```

- The continuous marginal price at supply `s` is `0.001 SOL × s`.
- A whole next token costs `0.001 SOL × (s + 0.5)` before fees: at zero supply,
  `0.0005 SOL`.
- Buying `n` tokens costs the area under that line:
  `0.001 × ((s + n)² − s²) / 2` SOL. The cost goes into the reserve.
- Selling refunds the same area, so the reserve always covers every token in
  circulation.
- A 5% fee on each trade goes to a fixed platform wallet. The program rejects any
  other fee address.
- Bounded buy/sell instructions enforce the signed fee-inclusive maximum/minimum
  and expiry on-chain. The old unbounded instruction names are not supported by
  this revision.

The curve math is in `engine/programs/sol_proj/src/curve.rs`. It is plain Rust
with unit tests, so you can change it without a validator.

**That file is shared.** The private service compiles it directly to price paper
trades, so the on-chain program and the service agree by construction. A private
CI check fails if its copy ever differs from this one. Treat a change to the
curve as a change to both, and never replace its integer math with floats.

## Devnet

`deploy/devnet.py` prepares a devnet deployment of the program. Devnet uses test
funds only. Deploying a program and submitting transactions are explicit
operator actions, not routine validation; nothing here deploys automatically.

## Documentation

- [Documentation map](docs/README.md)
- [Local development](docs/DEVELOPMENT.md)
- [Blockchain coverage](docs/BLOCKCHAIN_COVERAGE.md) — what the Anchor engine
  implements and what Solana supplies
- [Toolchain installation review](docs/TOOLCHAIN_INSTALL_REVIEW.md)
- [Production ownership](docs/OPERATIONS.md)

Coding agents should read [AGENTS.md](AGENTS.md). Contributions are welcome; see
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE).
