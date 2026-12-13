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
| `MTL_TEST_URL` | Paper browser smoke: `http://127.0.0.1:8080`; mocked devnet browser smoke: `http://127.0.0.1:18081` |
| `MTL_BROWSER_EXECUTABLE` | Optional Chromium-compatible executable path for browser scripts; otherwise Playwright's installed browser |
| `MTL_QA_OUTPUT` | Mocked devnet screenshots; `test-results/devnet` relative to `web/` |
| `RPC_URL` | Direct `staging/scenario.js` invocation; `http://127.0.0.1:8899` |

The staging `run.sh` runner always starts its own local validator at port 8899;
`RPC_URL` is read by the scenario, not the runner's startup/health logic. Leave it
unset for `npm run e2e`. The dashboard port is 5174. Never point its generated
identities, airdrops or random scenarios at devnet or mainnet.
