# Puul engine

[![CI](https://github.com/zaifnatra/solana/actions/workflows/ci.yml/badge.svg)](https://github.com/zaifnatra/solana/actions/workflows/ci.yml)

A Solana program that prices artist tokens on a bonding curve, so fans can back artists.
Winner of the MLH Solana challenge at McHacks 13.

This is the on-chain engine behind [Puul](https://puul.fund/). The hosted app is paper
trading with practice funds; its code is [kept privately](docs/OPERATIONS.md). The
engine is experimental and unaudited, so use it on a local validator or devnet only.

## Where Puul is going

Puul is moving from coins to badges. People mint badges of the artists and startups they
believe in, so they can flex that they were in the know before a creator blew up. Every
badge records how early someone came in.

Ratings and rankings are percentiles: the earlier someone is to different startups and
artists, the higher they stand. Someone who was 7th of 1,400 came in before more than 99%
of the others. People with a high rating can show that they were tapped in before others.
Charts show people's ratings and rankings, so everyone can see how niche they are compared
with others.

There will be no coins to buy or sell. For tax reasons, badges can't be resold either.

The badge program is built: see [`scout/`](scout/README.md). It runs on Solana devnet, and the
free beta is at [puul.fund/scout](https://puul.fund/scout). Each supporter gets two free badges
per season.

The hosted app keeps practice trading for now. The engine in this repository still uses coins
and a price curve. It gets fixes, but no new trading features.

## Run it

The curve is plain Rust and needs no Solana tools:

```sh
cd engine && cargo test
```

The full scenario needs Node 24, Solana CLI 4.4.x, Anchor 0.32.3 and a POSIX shell
(WSL on Windows). From `staging/`:

```sh
npm ci
npm run e2e   # seeded trades on a fresh validator, then a solvency check
npm run up    # dashboard at http://localhost:5174
```

See [development](docs/DEVELOPMENT.md) for troubleshooting, or [devnet](docs/DEVNET.md)
to deploy your own copy with test funds.

## How it works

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
    P -. "earned fees, withdrawn separately" .-> F[Platform and startup]
    C[Platform config<br/>admin, guardian, fee split] -. "approves, pauses buys" .-> P
```

- The marginal price at supply `s` is `0.001 SOL × s`.
- Buying `n` tokens costs the area under that line,
  `0.001 × ((s + n)² − s²) / 2` SOL, which goes into the reserve.
- Selling refunds the same area, so the reserve always covers every token in circulation.
- Each trade pays a 5% fee, split between the platform and the startup (artist) by a
  configured share. The market account holds fees on top of the reserve until each side
  withdraws its part, so no outside wallet can block a trade.
- Anyone can register, but buying opens only when the platform admin approves the market
  and sets its supply cap. The admin or a guardian can pause buying. Selling cannot be
  paused.
- Each order carries a signed price limit and expiry, enforced on-chain.

The math is in [`curve.rs`](engine/programs/sol_proj/src/curve.rs). The private app
compiles the same file, so a change there must be made in both repositories.

## Layout

| Path | What it is |
| --- | --- |
| `engine/` | Anchor program and curve math |
| `staging/` | Local-validator dashboard and scenario runner |
| `deploy/` | Devnet deployment tool |
| `docs/` | [Guides](docs/README.md) |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md) to report a
vulnerability.

## License

[MIT](LICENSE)
