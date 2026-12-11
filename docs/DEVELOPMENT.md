# Local development

Run these commands from the repository root unless a directory is specified. There
is no root `package.json`; `web/` and `staging/` are independent npm projects, and
`service/` and `engine/` are independent Cargo workspaces. Supabase is not used.

## Docker development (recommended)

Requirements: Git, Docker Engine or Docker Desktop running Linux containers, and
Docker Compose v2. No host Rust, Node, Anchor or Solana install is needed for paper
mode. The first build downloads dependencies; allow time and registry access.

On a POSIX shell, `make dev` creates mount directories and starts the stack.
Without Make, including on PowerShell:

```powershell
New-Item -ItemType Directory -Force service/target, web/node_modules | Out-Null
docker compose -f compose.dev.yaml up --build
```

POSIX equivalent:

```sh
mkdir -p service/target web/node_modules
docker compose -f compose.dev.yaml up --build
```

Open http://localhost:5173. Rust may still be compiling when Vite becomes ready.
Verify the complete path with `curl --fail http://localhost:5173/readyz` (PowerShell:
`Invoke-RestMethod http://localhost:5173/readyz`). Expect `status: ready`, `mode: paper`.
Try Buy to create a paper account; there is no email/password login or wallet funding.

The `mtl-dev` project uses separate volumes for SQLite data, npm dependencies, Cargo
cache and build output. Rust recompiles when watched service/curve sources change.
The API host port is 8080; the browser uses Vite's same-origin proxy to `api:8080`.

```sh
docker compose -f compose.dev.yaml logs -f --tail=50
docker compose -f compose.dev.yaml down
```

`down` preserves data. Do not add `-v` unless you intend to erase that project's data.
After changing `web/package*.json`, stop the web service, refresh its dependency
volume with `docker compose -f compose.dev.yaml run --rm web npm ci`, then restart
with `up --build`. The Rust watcher does not rebuild for environment changes;
recreate containers after changing their environment.

## Native development

Use Node 24 for the supported local/Docker baseline. Web and engine CI also run
Node 22. Rustup reads `service/rust-toolchain.toml` (1.100.0) and
`engine/rust-toolchain.toml` (1.89.0); do not replace one with the other.
The service bundles SQLite through rusqlite but still needs the platform's Rust/C
build prerequisites. POSIX shell scripts require Linux/macOS or WSL on Windows.

In terminal one:

```sh
cd service
cargo run --locked
```

In terminal two:

```sh
cd web
npm ci
npm run dev
```

Rust listens on 127.0.0.1:8080; Vite proxies API and readiness requests there.
The native database defaults to `service/mtl.sqlite3` when launched in `service/`.
Use [configuration](CONFIGURATION.md) to change paths or ports. Rust does **not**
load `service/.env.example` or `.env` automatically. Vite does load `web/.env.local`.
`npm run preview` serves static build output without the development API proxy;
use `npm run dev` or the Rust/static runtime for a working API-backed app.

## Release-style local run

Stop the development stack first: both configurations publish API port 8080.
Run `docker compose up --build -d --wait`, then open http://localhost:8080.
Rust serves `web/dist` from the image. See [deployment](DEPLOYMENT.md) for persistent
volumes, image publishing and backup procedures. Development and release-style
Compose use different data volumes; accounts do not transfer automatically.

## Optional on-chain development

Paper mode requires no validator. For the separate local engine use the pinned
engine Rust version, Anchor 0.32.1, Solana CLI 2.3.x, Node and a POSIX shell:

```sh
cd staging
npm ci
npm run e2e -- --trades 100
# Or: npm run up  (dashboard on port 5174; Ctrl-C stops the validator)
```

The runner builds Anchor and loads the program at its declared address into a fresh
local validator. It does not require `anchor keys sync`. It refuses an existing
validator on port 8899 and resets only its staging ledger. See [testing](TESTING.md)
and [devnet preparation](REAL_TRADING.md); staging random trades are local-only.

## Troubleshooting

| Symptom | Check or correction |
| --- | --- |
| `docker` cannot connect | Start Docker Desktop/Engine and select Linux containers. |
| Vite works, but discovery fails or `/readyz` returns 502 | Check API compilation/logs; native `MTL_API_PROXY` must point at the Rust listener, not Vite. |
| Bind on port 8080 is forbidden/in use | Check host processes and Windows reserved ports; use the override below. Do not stop unrelated processes. |
| Read-only error mounting `service/target` | Create `service/target` on the host before starting Compose; its parent source mount is read-only. |
| `exec mtl-dev ... No such file` with the script present | Check LF endings in `deploy/dev-rust.sh`; rebuild the API image. `.gitattributes` enforces LF for shell scripts. |
| New dependency is missing | Refresh the named npm dependency volume; rebuilding an image alone does not replace an existing volume. |
| Account disappears after changing URL/browser | Tokens are origin-specific localStorage; `localhost` and `127.0.0.1` are different origins. Clearing storage loses account access. |
| Pending order after a timeout | Use its existing recovery action. Do not clear pending state or submit a new order to resolve uncertainty. |
| Schema or audit error on startup | Keep the database intact, inspect private logs and use a verified compatible backup; never decrement its version or remove audit records. |
| `npm ci` reports Windows file locks | Stop that project's Vite process before reinstalling dependencies. |
| Prettier flags every file after a Windows checkout | Check `git ls-files --eol`; repository text uses LF. `.gitattributes` applies on checkout; existing working files may still need LF normalization. |
| `cargo` disappears in `docker exec ... sh -lc` | Use `sh -c` or execute Cargo directly; a login shell can replace the image's PATH. |

For a blocked host port, create ignored `.env.compose-local.yaml`:

```yaml
services:
  api:
    ports: !override
      - "127.0.0.1:18080:8080"
```

Use a Compose version supporting `!override`, and apply both files to every
command, e.g. `docker compose -f compose.dev.yaml -f .env.compose-local.yaml up --build`.
The web URL stays http://localhost:5173; internal proxy routing remains `api:8080`.
Do not change production ports or expose the API publicly to fix a local bind issue.
