# Validation guide

Choose checks for the changed boundary. Record failures and unavailable tools;
do not claim an on-chain trade or production deployment from mocked tests.
Commands below are POSIX shell examples unless stated otherwise. Install locked
dependencies (`npm ci` in each JS project) before running its checks.

## Fast checks

| Boundary | Directory | Commands |
| --- | --- | --- |
| Docs and local Markdown links | root | `python3 scripts/check-docs.py` |
| Frontend | `web/` | `npm run lint`, `npm run build`, `npm run test:devnet` |
| Formatting | `web/` | `npm run format:check` |
| Rust service | `service/` | `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, `cargo test --locked` |
| Backup/devnet preparation | root | `python3 -m unittest discover -s deploy -p 'test_*.py'` |
| Deploy JS syntax | root | `node --check deploy/devnet-register.mjs` |
| Shell syntax | root | `for script in deploy/*.sh; do sh -n "$script"; done`; `bash -n staging/run.sh` |
| Staging UI | `staging/` | `npm run build` |

Use `python` instead of `python3` on Windows if that is the installed interpreter.
The devnet Python permission tests require a POSIX filesystem: run them in a Linux
container or inside WSL's Linux filesystem, not a Windows-mounted directory.
The permission guard intentionally rejects key files with group/other access;
do not weaken it to make a Windows test run pass.
JS/JSX is checked by ESLint and Vite; no application TypeScript type-check command
exists. The `@types/*` packages do not imply a separate type-checking pipeline.

Service tests create temporary databases and cover settlement conservation,
concurrency, rollback, exact-body retries, ownership, social persistence, legacy
migrations, cost basis, audit tampering/export and CLI verification. Devnet Node
tests use mocks for RPC/signers and check identities, exact BigInt amounts, bounded
ABI, message/signature persistence and ambiguous outcomes. Python devnet tests mock
the CLIs; backup tests verify archive validation and accounting independently.

For the running development containers, equivalent checks can use:

```sh
docker compose -f compose.dev.yaml exec -T web sh -c 'npm run lint && npm run build && npm run test:devnet'
docker compose -f compose.dev.yaml exec -T api sh -c 'cargo fmt --check --manifest-path service/Cargo.toml && cargo clippy --locked --manifest-path service/Cargo.toml --all-targets -- -D warnings && cargo test --locked --manifest-path service/Cargo.toml'
```

Add your local override file to both commands if used during startup. Cargo tests
use temporary files, not `/data/mtl.sqlite3`. Avoid a login shell that replaces PATH.

## PostgreSQL regression checks

Start the opt-in local database described in
[configuration](CONFIGURATION.md#rust-service-runtime), then run from `service/`:

```sh
MTL_TEST_DATABASE_URL='host=127.0.0.1 port=55432 user=mtl_dev password=local-development-only sslmode=disable' cargo test --locked
```

The test role must be able to create and drop databases. Each test uses a uniquely
named throwaway database; never point this variable at a shared or production
cluster. Without `MTL_TEST_DATABASE_URL`, database-dependent cases return early,
so a successful default Cargo run alone does not prove PostgreSQL behavior. CI
provides a PostgreSQL 18 service and sets this variable.

The PostgreSQL suites cover:

- Startup verification while a valid receipt and audit entry commit concurrently,
  audit tampering, append-only guards and frozen export checkpoints.
- Serialization and deadlock retries during mutation response reads and at commit,
  retry exhaustion, nonretryable failures and complete rollback.
- Real concurrent orders against one account, mismatched requests racing on one
  idempotency key, and a final outbox failure rolling back all settlement writes.
- Artist ownership and atomic validation, registration/release replay, release
  limits, profile isolation, and portfolio accounting beyond the latest 100 orders.
- Pool saturation and recovery, retry counters, checkout latency and scrapes that
  retain diagnostics when database aggregates cannot be read.

The separate TLS check runs only when all three variables are set:
`MTL_TEST_TLS_DATABASE_URL`, `MTL_TEST_TLS_CA_FILE`, and
`MTL_TEST_TLS_WRONG_HOST_URL`. Use a disposable server with a valid certificate
for the first URL and an uncovered hostname in the second. It verifies that the
valid connection succeeds and the hostname mismatch fails; ordinary plaintext
CI database tests do not exercise this check.

## PostgreSQL recovery tooling

The root deployment unit tests include upload failure, manifest/checksum, restore
isolation and metric-state cases. With PostgreSQL binaries plus the matching
`mtl-service` and `mtl-audit` on `PATH`, run
`python3 deploy/database/verify_local.py`. It creates and removes two temporary
local clusters, exercises role restrictions, writes a real trade and verifies a
dump/restore. The object store is a local adapter: this does not prove R2 access,
production TLS, container limits or provider PITR. See the
[recovery runbook](../deploy/database/README.md) for live acceptance.

## Browser/API integration: disposable state only

`web/scripts/browser-smoke.mjs` creates accounts, trades, artist markets, follows
and releases. It is intentionally stateful. Never aim it at production, a shared
demo, or the development database you want to keep.

Native example in separate terminals (adjust ports together if occupied):

```sh
# Terminal 1, from root: a new unique temporary directory for this test run
test_dir=$(mktemp -d)
cd service
MTL_DATABASE="$test_dir/paper.sqlite3" MTL_BIND=127.0.0.1:18082 cargo run --locked
```

```sh
# Terminal 2
cd web
npm ci
MTL_API_PROXY=http://127.0.0.1:18082 npm run dev -- --host 127.0.0.1 --port 4173 --strictPort
```

```sh
# Terminal 3
cd web
npx playwright install chromium
MTL_TEST_URL=http://127.0.0.1:4173 npm run test:e2e
```

Linux browser runners may need `npx playwright install --with-deps chromium`.
For Windows, set environment variables with `$env:NAME='value'` before commands.
Stop the processes when done. Keep failure artifacts private: screenshots/body
captures can contain test account data. The script writes failures to
`web/test-results/`, which is ignored.
Use a localhost URL (or HTTPS). A plain HTTP container hostname is not a secure
browser context and can disable Web Crypto APIs used to create idempotency keys.

For mocked devnet browser checks start a **separate** Vite process with
`VITE_TRADING_MODE=devnet` and a free port, then set `MTL_TEST_URL` to that URL and
run `npm run test:devnet:browser`. These checks mock manifest/RPC data and cover
disabled-connect behavior and responsive rendering. They do not approve wallet
transactions or prove live devnet execution.

## Engine and staging

Load the [engine-e2e skill](../.agents/skills/engine-e2e/SKILL.md) for engine work.
Run `cargo test --locked` in `engine/`, then `npm ci` and
`npm run e2e -- --trades 100` in `staging/`. The runner builds Anchor, starts a fresh
local validator, runs seeded trades plus adversarial checks and exits with the
scenario's result. It refuses a validator already on port 8899. Inspect
`engine/.anchor/validator.log` on failure. `npm run up` starts the manual dashboard
at port 5174 and keeps its validator alive until Ctrl-C.

Prerequisites and exact pins are in [development](DEVELOPMENT.md). Local-validator
coverage proves local contract behavior only. [Devnet preparation](REAL_TRADING.md)
and actual wallet acceptance are separate, explicitly authorized operator actions.

## Container and CI acceptance

The [CI workflow](../.github/workflows/ci.yml) runs service, web, engine and container
jobs. Container checks build a release-style image, run browser flows, create and
restore an online backup, and validate Nginx/Caddy configurations. The
[image workflow](../.github/workflows/container-image.yml) additionally controls
publication; running tests is not permission to publish an image.

Use an isolated Compose project for container acceptance so existing volumes and
containers remain untouched; supply a local port override if development is running.
Backup scripts target the release-style `mtl` service; pass `COMPOSE_PROJECT_NAME`
consistently when using those scripts on a test stack. Follow
[deployment](DEPLOYMENT.md) for the full backup/restore acceptance procedure.
