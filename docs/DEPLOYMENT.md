# Develop and deploy MTL Minted

MTL is a single-instance paper-trading service: Rust serves the API and built React
frontend, with SQLite on durable local disk. The original frontend design is kept.
No container configuration enables real-money trading or submits Solana transactions.

## Choose the right setup

| Need | Command / configuration |
| --- | --- |
| Develop with Vite hot reload and Rust rebuilds | `make dev` (`compose.dev.yaml`) |
| Run the full release-style app from source | `make up` (`compose.yaml`) |
| Native development without Docker | [Development guide](DEVELOPMENT.md) |

Deploying a published image behind TLS needs a gateway, environment file and
monitoring that this repository does not ship; see
[hosting a deployment](#hosting-a-deployment).

Docker Engine / Docker Desktop with the Compose plugin is required for the container
commands. Development and local release-style Compose both use port 8080; stop one
before starting the other. `docker compose down` keeps data; **adding `-v` deletes
volumes**. All examples below run from the repository root.

## Local development

```sh
make dev
```

Open http://localhost:5173. The frontend proxies API calls to `api:8080` inside the
Compose network. Source changes update Vite immediately. A small polling watcher
rebuilds Rust when service sources, migrations, Cargo manifests, or shared curve
math change. A compiler error stops the API until the source is fixed. Cargo and
Node dependencies, Rust build output, and paper data use separate named volumes.

The initial build needs network access for package registries. After changing
frontend dependencies, refresh the dependency volume:

```sh
docker compose -f compose.dev.yaml run --rm web npm ci
```

Use `make dev-down` to stop. Restarting keeps paper accounts and positions.
This container path needs no host Rust, Node, Solana CLI, or Anchor installation.
The separate on-chain staging project still uses its own documented tools.
For Windows/Linux-container mount preparation, shell line endings and reserved
host ports, follow [local troubleshooting](DEVELOPMENT.md#troubleshooting).

## Local release-style image

```sh
make up
curl --fail http://127.0.0.1:8080/readyz
```

Open http://localhost:8080. `Dockerfile` builds the UI and Rust binary separately,
then runs the result as UID/GID 10001. The runtime has a read-only root filesystem,
a writable `/data` volume, readiness health check, dropped capabilities, resource
limits, rotating logs, and graceful shutdown. No Node server runs in production.

`make image` builds `mtl-minted:local` without starting it. Build arguments
`NODE_IMAGE` and `RUST_IMAGE` can be pinned to verified upstream digests for your
release process. Cargo and npm use their checked-in lockfiles.

## Public images for open-source users

The **Container image** GitHub workflow builds images with SBOM and provenance
attestations. Pull requests build `linux/amd64`. Manual runs default to
`linux/amd64` for x86 Droplets and offer a combined `linux/amd64,linux/arm64`
option; GitHub Releases build both. ARM64 emulation makes the first combined
build substantially slower. It publishes only on a GitHub Release
or an explicit manual run with **publish=true**. Pull requests build and test without
publishing. The workflow verifies the application and a restored backup before
publication. It uses the repository-scoped `GITHUB_TOKEN`, not a stored registry
password.

Published names follow `ghcr.io/<owner>/<repository>`, lowercased. Release tags
produce version tags; every image receives a full Git SHA tag. Stable releases also
update `latest`. Use the **immutable digest printed in the workflow summary** for
deployment and rollback, rather than a moving `latest` tag.

When publishing from a fork, its maintainer must
make the GHCR package **public** in its package settings if anonymous pulls are
wanted; repository visibility alone does not guarantee package visibility. Public
GHCR images support anonymous pulls. Private packages require registry authentication.
See [GitHub package permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages)
and [Docker attestations](https://docs.docker.com/build/ci/github-actions/attestations/).

The source license does not automatically license the original demo artist media.
Review the repository's media credits and substitute authorized media in public
release images as appropriate.

## DigitalOcean recommendation

Use a **Droplet with Docker Compose and durable local storage** for this SQLite
version. Pull prebuilt images on the VM; do not compile the full stack on a small
production machine. A Docker Marketplace Droplet includes Docker tooling;
[DigitalOcean's Docker image](https://docs.digitalocean.com/products/marketplace/catalog/docker/)
is one installation option.

DigitalOcean App Platform's local filesystem is ephemeral and does not support the
persistent volume semantics this SQLite installation needs. Moving there later
requires a supported external database and corresponding application changes.
See [App Platform storage](https://docs.digitalocean.com/products/app-platform/how-to/store-data/).

GHCR is a good default for publicly pullable open-source images. DigitalOcean
Container Registry is an alternative for private images; it is not required simply
because the service runs on a Droplet. See the
[DOCR quickstart](https://docs.digitalocean.com/products/container-registry/getting-started/quickstart/).

No Droplet, domain, cloud account, image publication, or paid resource is created by
these files. Provision only after choosing the account, region, domain, and budget.

## Hosting a deployment

This repository builds and tests the application; it does not define a hosted
environment. The runtime bundle that serves `puul.fund` — its Compose
file, Caddy and Nginx gateway configuration, environment template and Grafana
Alloy monitoring — is maintained privately, because it encodes one specific host,
domain, network layout and alert routing rather than anything a contributor needs.

To host your own instance you need, beyond a published image:

- a Linux host with Docker and Compose, SSH restricted to operator addresses, and
  public TCP 80/443 only (UDP 443 is optional HTTP/3). Never publish 8080;
- a TLS terminator that obtains and renews certificates, keeping its certificate
  data on a persistent volume;
- an internal gateway enforcing request limits, with the application on a separate
  internal network so only the terminator publishes ports, and no Docker socket
  mounted into any service;
- an environment file supplying the pinned image digest, public hostname and
  certificate contact. Never commit the populated copy.

Two rate-limiting details are worth repeating, because getting them wrong is a
security problem rather than a configuration preference. The terminator must
**overwrite** the client-address header it passes inward from the immediate network
peer, and the gateway must trust that header from the terminator's address alone.
A client-supplied `X-Forwarded-For` must never become rate-limit identity. If you
put a CDN in front, the limits then apply to CDN edge addresses; configure a
verified trusted-CDN chain deliberately. The service additionally enforces its own
global signup limit and account ceiling, so a gateway misconfiguration is not the
only line of defence.

## Configuration and monitoring

The [configuration reference](CONFIGURATION.md) owns variable defaults, native vs
container scope, Vite build-time settings and test options.

The binary does not automatically read `.env` files. Compose receives deployment
values through `--env-file`. Do not commit the real environment file.

Monitor `/readyz` externally and track 5xx/429 responses, container restarts, disk
space, backup age, and database growth. `/healthz` checks liveness; `/readyz` checks
storage. `/metrics` provides aggregate Prometheus metrics and is deliberately
blocked by a correctly configured public gateway. A local monitoring agent can
fetch it privately from inside the deployment:

```sh
docker compose --env-file YOUR_ENV_FILE -f YOUR_COMPOSE_FILE exec -T mtl \
  curl --fail --silent http://127.0.0.1:8080/metrics
```

Bind that port with `MTL_METRICS_BIND` and scrape it over an internal Docker
network rather than publishing it. The alert rules, dashboards, routing and
per-alert runbooks for the maintained deployment are private and are not needed to
run or develop the application.

Gateway logs exclude query strings and authorization headers. The service uses
structured logs. TLS headers allow HTTPS image/audio previews and wallet/RPC
connections; tighten their allowlists if you restrict the accepted media providers.

## Backup and recovery

Use the SQLite online backup API, not a raw copy of a live database/WAL file. The
script creates a consistent archive, checks SQLite integrity/foreign keys, and
reconciles account cash, market reserves, holdings, and fees. Schema-3 images also
run the Rust audit verifier against the completed SQLite snapshot before archiving it. It does not stop the
service. The host needs Python 3 for verification; sqlite3 is included in the image.

Local Compose:

```sh
./deploy/backup.sh
./deploy/restore-check.sh backups/mtl-TIMESTAMP-PID.tgz
```

A hosted deployment (use these variables for all backup/restore scripts, pointing
them at that deployment's own Compose and environment files):

```sh
export MTL_COMPOSE_FILE=/path/to/your/compose.production.yaml
export MTL_ENV_FILE=/path/to/your/production.env
./deploy/backup.sh /path/to/private/backups
./deploy/restore-check.sh /path/to/private/backups/mtl-TIMESTAMP-PID.tgz
```

`restore-check.sh` verifies the archive, restores into a new temporary Docker volume,
starts the configured image with **no network exposure**, checks readiness, market
reads, and audit consistency, then removes only its temporary container/volume. This proves that the backup
can start the service; it does not replace a full disaster-recovery exercise.

To check archive structure and accounting without Docker (this Python check does
not verify SHA-256 chains; use `mtl-audit check-db` on the extracted snapshot for that):

```sh
python3 deploy/verify_backup.py /path/to/backup.tgz
```

To recover production, restore into a **new named volume**:

```sh
./deploy/restore-volume.sh /path/to/verified-backup.tgz mtl-recovered-2026-11-26
```

The script refuses an existing volume. Run `restore-check.sh` first, stop production,
set `MTL_DATA_VOLUME` in the production environment to the new volume, then start
with the matching image. Keep the old volume intact until recovery is verified.
Never overlay an old database onto active WAL files.

Schedule backups with the host's scheduler once the destination and retention are
chosen. Keep them private, encrypted off-host, and periodically restore-test them.
The archive contains account credentials in hashed form and private profile data.
The scripts do not automatically upload or delete backups. VM snapshots are useful
in addition to, not a replacement for, tested database backups.

## Upgrade and rollback

1. Take and verify a backup. Record the running image digest and data-volume name.
2. Change `MTL_IMAGE` to the tested new digest; pull and run `up -d --wait`.
3. Check public readiness, a paper buy/sell flow, and the logs.
4. If rolling back across a schema change, restore the compatible backup into a new
   volume and run the older image against that volume. A newer database may be
   deliberately rejected by an older binary.

Keep one application replica with local disk. Horizontal scaling requires a different
storage and execution design. After a backup, commands such as `down -v`, destructive
volume pruning, or removing the Droplet can still erase live state; they are not
part of these upgrade commands.

## Validation status

The deployment scripts include local unit tests and CI runs configuration validation,
container startup, browser flows, an online backup, and an isolated restore check.
See [testing](TESTING.md) for reproducible acceptance commands and
[maintenance review](MAINTENANCE.md) for this review's actual results. A successful
local development stack does not verify a published image, TLS installation,
production host, or disaster recovery. Run the full container/restore acceptance
workflow for each release; do not infer current deployment status from old QA notes.

## Schema upgrades and audit migration

Schema 6 indexes trades by market with `trades_symbol_time` on
`trades(symbol, created_at)`. It changes no rows, so receipts, audit hashes and
balances stay as they were. Building the index adds startup work proportional to
historical trade count; take and verify a backup before the upgrade. An older
service rejects schema 6, so rollback requires a compatible pre-upgrade backup in
a new volume. The matching audit CLI accepts schemas 3–6. PostgreSQL does not
migrate at startup: run this revision's `mtl-migrate` before starting it, because
startup requires schema 6.

Schema 5 adds a private paper-trade analytics outbox and backfills one event per
existing receipt in insertion order. It leaves receipts, audit hashes and balances
unchanged. The event payload contains market-level data only. No Kafka connection
or background relay is enabled by this revision. Backfill adds storage and startup
work proportional to historical trade count; take and verify a backup before the
upgrade. An older service rejects schema 5, so rollback requires a compatible
pre-upgrade backup in a new volume. The matching audit CLI accepts schemas 3–5.

Schema 4 adds a nullable featured-release reference and artist-page editing. It
preserves existing artists, releases, trading balances and audit hashes; no release
is featured automatically. Take a verified backup before upgrading. The current
audit CLI accepts schemas 3–6; older service revisions reject schema 4, so a
rollback requires the compatible pre-upgrade backup in a new volume.

Use the deployment scripts from the same revision as the image. The new runtime
includes both `mtl-service` and the read-only `mtl-audit` CLI. Backup/restore scripts
in this revision require that CLI; they are not compatible with older images.
Take a verified backup using the currently deployed revision **before** upgrading.
Startup migrates versions 1/2 to 3 in one transaction, baselines old receipts, and
checks all receipt chains. Historical discrepancies before this baseline cannot
be authenticated. Existing paper balances, holdings, and receipt IDs are preserved.

An older service rejects schema 3. To roll back, use the earlier image and its
compatible pre-upgrade backup in a new volume. Do not decrement `user_version` or
remove audit tables to force a downgrade. An integrity failure prevents startup;
restore a verified backup and compare independently retained checkpoints rather
than rewriting the chain to silence the failure.

The Docker image definition includes the audit CLI. Run container/restore acceptance
before rollout. Local Rust tests exercise the CLI directly; they do not verify
which image or schema is running on a remote host.
