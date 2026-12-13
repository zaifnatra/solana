# Working in MTL Minted

MTL Minted is an artist-discovery app with persistent **paper trading**. An optional
devnet page uses wallet-signed test transactions. These are separate execution paths.
There is no Supabase dependency, password login, real-money mode, or Node API server.

## Start here

- [Development and troubleshooting](docs/DEVELOPMENT.md): prerequisites and commands.
- [Architecture](docs/ARCHITECTURE.md): boundaries, lifecycle, accounting, decisions.
- [Configuration](docs/CONFIGURATION.md), [API](docs/API.md), [database](docs/DATABASE.md).
- [Testing](docs/TESTING.md), [deployment](docs/DEPLOYMENT.md), [contributing](CONTRIBUTING.md).

## Taking on an issue

Several people and agents work in parallel. Before your first edit, follow the rules in
the pinned issue [#32](https://github.com/zaifnatra/solana/issues/32). Claim one issue
by assigning yourself and posting a `CLAIM` comment that gives the agent name, branch
and files. Push your own branch and open a draft PR with `Closes #<issue>` early, then
mark it ready for review when done. Edit only the files you claimed, comment `RELEASED`
when you stop early, and never push to `main` or merge any PR.

## Code map

| Path | Responsibility |
| --- | --- |
| `web/src/pages/`, `components/` | React screens and reusable UI; adjacent CSS |
| `web/src/state/` | Paper identity, refresh lifecycle, pending trade state |
| `web/src/engine/index.js` | Browser storage and the paper HTTP API boundary; not Anchor |
| `web/src/devnet/` | Devnet manifest, account validation, ABI, signing and recovery |
| `service/src/lib.rs` | Shared Axum state, startup migrations, middleware and router assembly |
| `service/src/accounts.rs` | Paper sessions, authentication and account access |
| `service/src/trading.rs` | Markets, quotes, receipts and atomic settlement |
| `service/src/{artists,portfolio,audit}.rs` | Social state, full-ledger valuation, receipt chains |
| `service/migrations/` | Ordered SQLite migrations applied by `AppState::open` |
| `engine/` | Separate Anchor workspace; pure curve source is also compiled by the service |
| `staging/` | Disposable local-validator dashboard and seeded/adversarial scenarios |
| `deploy/` | Runtime gateway, backup/recovery and explicitly invoked devnet preparation |

## Commands and checks

Run commands in the specified directory; there is no root npm or Cargo workspace.

- Docker development, root: `mkdir -p service/target web/node_modules`, then
  `docker compose -f compose.dev.yaml up --build` (PowerShell equivalent in development guide).
- Frontend, `web/`: `npm ci`, `npm run dev`; check `npm run lint`, `npm run build`,
  `npm run test:devnet`. Format with the existing Prettier configuration.
- Rust API, `service/`: `cargo run --locked`; check `cargo fmt --check`,
  `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked`.
- Docs, root: `python3 scripts/check-docs.py`.
- Deployment, root: `python3 -m unittest discover -s deploy -p 'test_*.py'`.
- Engine changes: load `.agents/skills/engine-e2e/SKILL.md` and run its validator checks.
  Load `engine-staging` for manual scenarios or benchmarks.
- UI changes: load `.agents/skills/mtl-design/SKILL.md`; preserve existing layouts and media.
- API/UI integration: run browser smoke tests against a **disposable database**, never a
  user's running instance. Full commands and test scope are in the testing guide.

## Constraints and pitfalls

- Preserve checked integer lamport math, fee-inclusive limits, transaction atomicity,
  account isolation and exact-body idempotency. Never replace integer pricing with floats.
- A lost response is not a failed trade. Keep the original pending order/signature until
  resolved; do not create a new economic intent to retry an unknown result.
- Paper tokens live in localStorage; pending paper orders are per-tab sessionStorage.
  Do not log credentials, include them in URLs, or copy them into docs/test evidence.
- Add a new ordered migration for schema changes; do not edit deployed migrations,
  decrement `user_version`, or remove audit checks to force startup.
- Keep paper balances and devnet assets separate. Do not run staging scenarios on devnet,
  deploy contracts, publish images or submit wallet transactions as routine validation.
- The Rust projects have **different pinned toolchains**. Run Cargo from the intended
  workspace; preserve both lockfiles and the service's shared curve source path.
- `*.sh` must retain LF endings. `.env` files are not automatically loaded by Rust.
  All `VITE_*` values are public client configuration.
- Keep existing uncommitted changes, generated identities, databases and backups intact.
  `docker compose down -v` destroys data. Use separate Compose project names for tests.
- Prefer small, verified changes over reorganizing established modules. No new features
  or dependencies are implied by a documentation or maintenance task.
- Agents may push their own feature branches and open or update PRs, but must never
  push to `main` or merge any PR. Only maintainers merge PRs.
