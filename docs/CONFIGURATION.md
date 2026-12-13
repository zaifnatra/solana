# Configuration reference

Defaults below come from the source and checked-in Compose files. Paths in native
Rust settings resolve relative to the process's working directory. Rust does not
load dotenv files. Export variables in the shell that starts Cargo, for example
`MTL_BIND=127.0.0.1:18080 cargo run --locked` on POSIX, or set
`$env:MTL_BIND='127.0.0.1:18080'` before `cargo run --locked` on PowerShell.

## Rust service runtime

Source: `service/src/main.rs`, `lib.rs`; example: `service/.env.example`.

| Variable | Native default | Meaning |
| --- | --- | --- |
| `MTL_BIND` | `127.0.0.1:8080` | Listener; container images use `0.0.0.0:8080` |
| `MTL_DATABASE` | `mtl.sqlite3` | SQLite file; containers use `/data/mtl.sqlite3`; parent must be writable |
| `MTL_DATABASE_URL` | unset | When set, serve from PostgreSQL instead of SQLite. Use the private cluster hostname, `sslmode=require`, and the `mtl_app` role. Startup verifies schema version 5 and the audit journal; it does not run migrations |
| `MTL_DATABASE_CA_FILE` | unset | Required with PostgreSQL: path to the provider CA PEM, mounted read-only into the container. The driver verifies both the CA and hostname |
| `MTL_DATABASE_POOL_SIZE` | `8` | PostgreSQL connections; integer 1–16 |
| `MTL_ALLOW_INSECURE_LOCAL_DB` | unset | Set to `1` only with a disposable local Unix socket or loopback PostgreSQL test server; allows `sslmode=disable` there |
| `MTL_WEB_DIR` | `../web/dist` | Static SPA directory; runtime image uses `/app/web`; Vite handles development assets |
| `MTL_MAX_ACCOUNTS` | `10000` | Durable account ceiling, integer 1–10,000; invalid values prevent startup |
| `MTL_METRICS_BIND` | unset (off) | Optional second listener serving only `/metrics`, for a private Prometheus scrape (for example `0.0.0.0:9464` in a container, published only on a private address). A bind failure prevents startup. Its own scrapes are not counted as traffic |
| `RUST_LOG` | `mtl_service=info,tower_http=info` | tracing filter; dev Compose enables debug logging |

Dev Compose explicitly sets the log filter and gets listener/path settings from the
image. Release/production Compose pass the account cap and log filter. Exporting
an arbitrary service variable on the host does not automatically forward it into
a container: change an explicit local Compose override when needed.

Apply the PostgreSQL baseline with the dedicated schema owner before starting the
PostgreSQL service: `cargo run --locked --bin mtl-migrate`. The migrator uses
`MTL_DATABASE_URL` and `MTL_DATABASE_CA_FILE`, and exits if the schema is newer
than this build. The service role must not have DDL privileges. Do not set the
PostgreSQL variables in production Compose until the import and cutover rehearsal
are complete.

For an isolated local PostgreSQL trial, start the opt-in database with
`docker compose -f compose.dev.yaml --profile postgres up -d postgres`. From
`service/`, set `MTL_DATABASE_URL='host=127.0.0.1 port=55432 user=mtl_dev password=local-development-only dbname=mtl_dev sslmode=disable'`
and `MTL_ALLOW_INSECURE_LOCAL_DB=1`, then run `cargo run --locked --bin mtl-migrate`
followed by `cargo run --locked --bin mtl-service`. These credentials and plaintext
exception are only for the loopback development server. The ordinary dev Compose
API still uses its separate SQLite volume.

Initial PostgreSQL pool creation waits up to 30 seconds for a connection, including
TLS negotiation. Once initialized, each pool checkout waits at most one second;
pool saturation still returns promptly instead of holding requests for startup's
longer deadline.

Startup and `mtl-audit check-db` verify PostgreSQL receipts and audit entries in a
single repeatable-read, read-only snapshot. Trades committed during verification
cannot make the counts disagree. Mutations retry the complete transaction on
serialization failures or deadlocks, including failures while reading the response
after an update. Three unsuccessful attempts return `503 Service busy`.

The PostgreSQL `/metrics` endpoint also exposes:

| Metric | Meaning |
| --- | --- |
| `mtl_db_pool_connections{state="idle\|in_use"}` | Current pooled connections, sampled without checking out a connection |
| `mtl_db_pool_wait_seconds` | Checkout latency histogram, including failed checkouts |
| `mtl_db_tx_retries_total{reason="serialization\|deadlock"}` | Actual transaction retries; three failed attempts count as two retries |
| `mtl_db_aggregate_scrape_success` | `1` when the database aggregate queries succeed, otherwise `0` |

If the aggregate queries fail or pool checkout times out, the scrape still returns
process and pool metrics. Unavailable account, market, trade and reserve aggregates
are omitted rather than reported as zero. `/readyz` continues to report database
availability separately. Database metric labels never contain tokens, account IDs,
connection strings or user-supplied symbols.

## PostgreSQL recovery jobs

For the opt-in backup/exporter stack, see
[database.env.example](../deploy/database/database.env.example) and its
[runbook](../deploy/database/README.md). `MTL_PGHOST`, `MTL_PGPORT`, and
`MTL_PGDATABASE` identify the private endpoint; CA, pgpass, monitor password and
R2 credentials are mounted files. `MTL_R2_ENDPOINT`, `MTL_R2_BUCKET`,
`MTL_BACKUP_PREFIX`, and `MTL_BACKUP_MAX_BYTES` control the independent backup.
`MTL_POSTGRES_MONITORING_ENABLED=1` is set only by the database Compose override.
Job-internal `MTL_BACKUP_STATE_DIR` and `MTL_BACKUP_WORK_DIR` default to `/state`
and `/work`; normal operators should use the supplied volumes and defaults.

## Vite development and browser build

Source: `web/vite.config.js`, `web/src/main.jsx`, `web/src/devnet/config.js`.
Copy `web/.env.example` to `web/.env.local` for native development and restart Vite.
`MTL_API_PROXY` is a Node/Vite-process variable; all `VITE_*` values are public in
the client bundle. Never put private keys or private RPC credentials in them.

| Variable | Default | When read / purpose |
| --- | --- | --- |
| `MTL_API_PROXY` | `http://127.0.0.1:8080` | Vite dev-server startup; proxies `/api`, `/healthz`, `/readyz` |
| `VITE_RPC_URL` | `http://127.0.0.1:8899` | Vite build/dev transform; wallet connection endpoint in paper mode, not paper settlement |
| `VITE_TRADING_MODE` | paper unless exactly `devnet` | Enables the additional `/devnet` route; paper pages remain available |
| `VITE_SOLANA_RPC_URL` | `https://api.devnet.solana.com` | Devnet wallet/client endpoint; network identity is verified before signing |
| `VITE_DEVNET_MANIFEST_URL` | `/devnet-markets.json` | Public verified-market manifest; no example markets are silently substituted |

The dev Compose proxy is `http://api:8080` inside its network. It passes the three
devnet variables from the host/Compose environment. Its bind-mounted `web/.env.local`
may also supply Vite values, but explicitly passed environment wins.

The release Dockerfile exposes build arguments for the three devnet variables.
Changing runtime environment cannot change an already compiled browser bundle.
`VITE_RPC_URL` is not exposed as a Docker build argument. Copy only the generated
public devnet manifest into `web/public/`; keep keypairs and private configuration
out of the image. See [devnet](REAL_TRADING.md) for that explicit operator workflow.

## Production and backup scripts

Use `deploy/production.env.example` with
`docker compose --env-file deploy/production.env -f compose.production.yaml ...`.
The actual environment file is ignored. These values configure infrastructure,
not browser identity or paper account recovery.

| Variable | Default / requirement |
| --- | --- |
| `MTL_IMAGE` | Required production image; pin its immutable digest |
| `MTL_DOMAIN` | Required public hostname for Caddy |
| `ACME_EMAIL` | Required certificate contact |
| `MTL_DATA_VOLUME` | `mtl-production-data`; select a new restored volume deliberately |
| `MTL_COMPOSE_FILE` | Backup/recovery scripts default to `compose.yaml` |
| `MTL_ENV_FILE` | Unset; optional environment-file path passed by backup/recovery scripts |

Backup scripts target a service named `mtl` (release/production), not the development
service `api`. Production operational steps are in [deployment](DEPLOYMENT.md).

## Tests and staging

| Variable | Consumer / default |
| --- | --- |
| `MTL_TEST_DATABASE_URL` | PostgreSQL integration tests; unset skips database cases. Use only a disposable local server with permission to create and drop test databases |
| `MTL_TEST_TLS_DATABASE_URL` | Optional TLS integration test connection using a hostname covered by the server certificate |
| `MTL_TEST_TLS_CA_FILE` | CA PEM for the optional TLS test |
| `MTL_TEST_TLS_WRONG_HOST_URL` | Same TLS test server reached through a hostname not covered by its certificate; must be rejected |
| `MTL_TEST_URL` | Paper browser smoke: `http://127.0.0.1:8080`; mocked devnet browser smoke: `http://127.0.0.1:18081` |
| `MTL_BROWSER_EXECUTABLE` | Optional Chromium-compatible executable path for browser scripts; otherwise Playwright's installed browser |
| `MTL_QA_OUTPUT` | Mocked devnet screenshots; `test-results/devnet` relative to `web/` |
| `RPC_URL` | Direct `staging/scenario.js` invocation; `http://127.0.0.1:8899` |

The staging `run.sh` runner always starts its own local validator at port 8899;
`RPC_URL` is read by the scenario, not the runner's startup/health logic. Leave it
unset for `npm run e2e`. The dashboard port is 5174. Never point its generated
identities, airdrops or random scenarios at devnet or mainnet.
