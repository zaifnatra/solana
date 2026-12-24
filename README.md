# MTL Minted

[![CI](https://github.com/zaifnatra/solana/actions/workflows/ci.yml/badge.svg)](https://github.com/zaifnatra/solana/actions/workflows/ci.yml)

An open-source artist discovery and token experiment. The web app connects to a Rust paper-trading service: discover artists, trade with practice funds, follow releases, and create an artist profile. The separate Solana Anchor engine is available for local-validator development.

**The hosted app is paper trading.** Connecting a wallet does not send transactions or move real SOL. Paper account access is saved in the browser; clearing its storage loses access.

## Open source and hosted

The repository includes the web frontend, Rust service and configuration for a
[hosted demo](https://mtl-minted.duckdns.org/). You can contribute locally, build your
own Docker image, or self-host a separate instance with its own data. This README
describes the source; it does not certify which revision a remote host is running.

| What you want to do | From a checkout of this repository |
|---|---|
| Work on the frontend and API with hot reload | `make dev` → http://localhost:5173 |
| Build and run the complete app locally | `make up` → http://localhost:8080 |
| Build your own image | `make image` → `mtl-minted:local` |
| Host a public instance | Build or pull an image, then supply your own TLS, gateway and environment configuration |

The Dockerfile, local Compose files and CI workflows are public alongside the
application source. The production runtime bundle that serves
`puul.fund` — its Compose file, gateway configuration, environment
template and monitoring stack — is maintained privately and is not required to
develop, build or self-host this application. Local development uses your own database and
runs on your machine. Each hosted instance keeps its environment configuration,
credentials, database and backups private; example configuration is included in
the repository. See [Contributing](CONTRIBUTING.md) for the development workflow.

We built the first version at McHacks 13, and it won the MLH Solana challenge. We wanted a way for fans to back artists without turning art into a pump-and-dump. This repo is the cleaned-up version, maintained as a side project.

Start with the [documentation map](docs/README.md) for setup, configuration,
architecture, schema, API and testing guides. Coding agents should read [AGENTS.md](AGENTS.md).

The [blockchain coverage map](docs/BLOCKCHAIN_COVERAGE.md) explains what the Anchor
engine implements, what Solana supplies, and how the paper service exposes
verifiable receipt history without claiming on-chain settlement.

## Wallet-signed devnet trading

An optional `/devnet` page prepares wallet-signed artist-token buys and sells using
**test funds only**. Paper mode remains the default. The devnet path uses a separate
verified market manifest and bounded contract instructions; it never converts paper
balances into on-chain assets. See [devnet setup and architecture](docs/REAL_TRADING.md).

The repository includes the client and deployment workflow. Local-validator and
mocked checks are distinct from live devnet acceptance; no deployed devnet manifest
or verified live wallet trade is supplied. See the [testing guide](docs/TESTING.md)
for the scope of each check. The [toolchain review](docs/TOOLCHAIN_INSTALL_REVIEW.md)
is dated historical context, not a current installation requirement.

## How the engine works

The engine is an Anchor program in `engine/`. Each artist has a profile account (a PDA) that holds the token supply and a SOL reserve, and controls the artist's token mint.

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
  `0.0005 SOL`. The API's `next_token_lamports` reports this whole-token cost.
- Buying `n` tokens costs the area under that line: `0.001 × ((s + n)² − s²) / 2` SOL. The cost goes into the reserve.
- Selling refunds the same area, so the reserve always covers every token in circulation.
- A 5% fee on each trade goes to a fixed platform wallet. The program rejects any other fee address.
- Bounded buy/sell instructions enforce the signed fee-inclusive maximum/minimum and expiry on-chain. The old unbounded instruction names are not supported by this revision.

The curve math is in `engine/programs/sol_proj/src/curve.rs`. It is plain Rust with unit tests, so you can change it without a validator.

## Repository layout

| Folder | What it is |
| --- | --- |
| `engine/` | The Anchor program (Rust). |
| `staging/` | A test dashboard and a scenario runner. They run the real engine on a local validator. |
| `web/` | React app with persistent paper trades, portfolios, profiles, artist pages, follows, and release feeds. API calls live in `web/src/engine/index.js`. |
| `service/` | Rust/Axum API and SQLite persistence, reusing the engine’s integer curve math. |
| `deploy/` | TLS gateway, backup/restore tools, and operational checks. |

## Run it

With Docker Engine or Docker Desktop and the Compose plugin:

```bash
# Development: Vite + Rust rebuild watcher, isolated persistent data
make dev
# Open http://localhost:5173

# Production-style local build, served at http://localhost:8080
make up
```

Make is a convenience wrapper. For PowerShell and direct Compose commands, fresh
checkout mount directories, port overrides and troubleshooting, use the
[development guide](docs/DEVELOPMENT.md). All commands above run from the root.

Without Docker, use Node 24 and Rust 1.100.0. In separate terminals:

```bash
# Rust API at http://127.0.0.1:8080
cd service && cargo run --locked

# Vite proxies the API to the Rust service
cd web && npm ci && npm run dev
```

Rustup selects the service toolchain from `service/rust-toolchain.toml`. No Supabase
project or account credentials are required. Rust does not load `.env` files;
see [configuration](docs/CONFIGURATION.md) for native defaults and Vite variables.

Try Buy on an artist card to create a practice account. Orders have a preview,
explicit confirmation, and persistent receipts. Wallet shows actual paper
holdings. Me lets you edit your profile, create a paper artist market, and publish
releases; follow artists to see their updates in Friends.
From your artist page, use **Edit artist page** to update your image URL, name,
genre, biography and links, or feature one of your published releases. Featured
releases are visible to all visitors; editing requires the owning paper account.

The on-chain engine is a separate development flow requiring Solana CLI 2.3.x
and Anchor 0.32.1:

```bash
cd engine && cargo test
cd staging && npm ci && npm run e2e
# Or open the local-validator dashboard:
cd staging && npm run up
```

The engine scenario runs seeded trades and checks that the reserve returns to its
rent minimum after everyone sells. Run each `cd` example from the repository root,
in a POSIX shell (WSL on Windows). It loads the declared program ID directly into a
fresh validator; no `anchor keys sync` is needed. See [testing](docs/TESTING.md).

## Deploy

Use a single persistent host for SQLite. See [deployment, upgrades, and recovery](docs/DEPLOYMENT.md).
The [DigitalOcean plan](docs/DIGITALOCEAN_PLAN.md) is historical deployment planning,
not a live infrastructure inventory or current price quote.

CI prepares multiarchitecture GHCR images with build provenance and SBOMs.
Publishing is a deliberate release/manual action. A deployment pulls a pinned
image digest and keeps its database on durable storage. Configure a domain, TLS,
backups and monitoring before public use; this repository ships none of those for
a specific host. No cloud resources are created by this repo.

See the [API reference](docs/API.md) and [architecture](docs/ARCHITECTURE.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). CI checks Rust, the web build, container health, browser flows, backup recovery, and the separate engine scenario.

## What's next

- Verify the optional wallet-signed devnet flow against an explicit deployment;
  the current client encodes its bounded ABI manually and has mocked client tests.
- Add price history and shareable collections for listeners.
- Tune the curve and lower compute units, using `staging/` to measure.
- Partner with Montreal artists.

## Credits

- Background video (`web/public/images/background.mp4`) by xtalcalx.
- Artist names and photos in `web/` are demo placeholders. They belong to their owners.

## License

[MIT](LICENSE). The background video and the artist photos are not covered. See Credits.

Production operators use the private [mtl-ops repository](https://github.com/zaifnatra/mtl-ops). See [production ownership](docs/OPERATIONS.md) before changing deployment or monitoring configuration.
