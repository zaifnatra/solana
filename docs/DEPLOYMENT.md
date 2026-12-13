# Develop and deploy MTL Minted

MTL is a single-instance paper-trading service: Rust serves the API and built React
frontend, with SQLite on durable local disk. The original frontend design is kept.
No container configuration enables real-money trading or submits Solana transactions.

## Choose the right setup

| Need | Command / configuration |
| --- | --- |
| Develop with Vite hot reload and Rust rebuilds | `make dev` (`compose.dev.yaml`) |
| Run the full release-style app from source | `make up` (`compose.yaml`) |
| Deploy a published image with TLS and rate limits | `compose.production.yaml` |
| Native development without Docker | [Development guide](DEVELOPMENT.md) |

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

## Production setup

Prerequisites: one Linux host with Docker/Compose, an SSH key, a domain pointing at
the host, and a published MTL image. On the host, allow SSH only from the operator's
addresses, and public TCP 80/443 (UDP 443 is optional HTTP/3). Never publish 8080.
Copy the Compose file and `deploy/` directory from the same release as the image.

```sh
cp deploy/production.env.example deploy/production.env
# Edit MTL_IMAGE, MTL_DOMAIN, ACME_EMAIL, and optional account/data-volume settings.
docker compose --env-file deploy/production.env -f compose.production.yaml config --quiet
docker compose --env-file deploy/production.env -f compose.production.yaml pull
docker compose --env-file deploy/production.env -f compose.production.yaml up -d --wait
curl --fail https://YOUR_DOMAIN/readyz
```

Set `MTL_IMAGE` to the workflow's `ghcr.io/...@sha256:...` value. Caddy handles TLS
issuance and renewal. Its certificate data lives in a persistent volume. Nginx is an
internal gateway; the application is on a separate internal network. Only Caddy
has published ports. No Docker socket is mounted into any service.

### Request limits and proxy trust

Nginx limits account creation to five requests/minute per client, with a burst of
five, and other API requests to ten/second, with a burst of thirty. Each client has
a thirty-connection ceiling. Exceeding a gateway limit returns 429. Request bodies
are capped at 16 KiB by the gateway; the service may impose stricter endpoint limits.
These are adjustable starting values, not protection against every form of abuse.

Caddy overwrites `X-MTL-Client-IP` from the immediate network peer. Nginx trusts
**only 172.30.251.10**, the configured Caddy address, to provide that value. It clears
proxy identity headers before forwarding to Rust. Client-supplied `X-Forwarded-For`
is never used for rate-limit identity. The backend also has its own global signup
limit and account ceiling.

The proxy network uses `172.30.251.0/24`. If it overlaps an existing host/VPN network,
change the network and both static addresses in Compose **and** the exact trusted
Caddy address in `deploy/nginx.conf` together. Do not expose the gateway directly.
When adding a CDN in front, the default limits apply to CDN edge addresses. Configure
a verified trusted-CDN chain deliberately; do not simply trust arbitrary forwarding
headers.

## Configuration and monitoring

The [configuration reference](CONFIGURATION.md) owns variable defaults, native vs
container scope, Vite build-time settings and test options. The production template
is `deploy/production.env.example`; never commit its populated copy.

The binary does not automatically read `.env` files. Compose receives production
values through `--env-file`. Do not commit the real environment file.

Monitor `/readyz` externally and track 5xx/429 responses, container restarts, disk
space, backup age, and database growth. `/healthz` checks liveness; `/readyz` checks
storage. `/metrics` provides aggregate Prometheus metrics and is deliberately
blocked by the public gateway. A local monitoring agent can fetch it privately:

```sh
docker compose --env-file deploy/production.env -f compose.production.yaml exec -T mtl \
  curl --fail --silent http://127.0.0.1:8080/metrics
```

Monitoring uses the Grafana Cloud free tier. Start production with
`-f compose.production.yaml -f compose.monitoring-agents.yaml` to add a Grafana Alloy
agent, which scrapes the service's private metrics port (`MTL_METRICS_BIND`), Caddy, the
host and the containers over the Docker networks, without publishing any port. Setup,
uploading rules and dashboards, alert routing, the alert drill and a runbook for each
alert are in [deploy/monitoring/README.md](../deploy/monitoring/README.md).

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

Production Compose (use these variables for all backup/restore scripts):

```sh
export MTL_COMPOSE_FILE=compose.production.yaml
export MTL_ENV_FILE=deploy/production.env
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

## PostgreSQL recovery preparation

The opt-in [PostgreSQL recovery runbook](../deploy/database/README.md) covers
owner/application/audit roles, nightly R2 dumps, weekly disposable restore checks,
private metrics and a quarterly PITR drill. Its Compose override does not switch
application storage. Complete the live R2 restore and timed provider PITR drill
before the import rehearsal and cutover. Live activation still requires the
production domain and operator setup recorded in issue #42.

The five-minute RPO relies on verified provider PITR, while independent nightly
dumps cover loss of provider backups. Record actual retention, restore duration
and pass/fail evidence in #46; a local test is not production recovery evidence.

## Validation status

The deployment scripts include local unit tests and CI runs configuration validation,
container startup, browser flows, an online backup, and an isolated restore check.
See [testing](TESTING.md) for reproducible acceptance commands and
[maintenance review](MAINTENANCE.md) for this review's actual results. A successful
local development stack does not verify a published image, TLS installation,
production host, or disaster recovery. Run the full container/restore acceptance
workflow for each release; do not infer current deployment status from old QA notes.

## Schema upgrades and audit migration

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
audit CLI accepts schemas 3–5; older service revisions reject schema 4, so a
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
