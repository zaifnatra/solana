# PostgreSQL backup and recovery

Opt-in tooling for [issue #46](https://github.com/zaifnatra/solana/issues/46).
The existing SQLite deployment remains active until the separate import and
cutover. This tooling does not provision cloud resources or run on installation.

## Operator setup

Use the private database hostname recorded by the owner in #42. Keep the provider
administrator credentials with the operator. In a dedicated MTL database:

Use `PGSSLMODE=verify-full` and `PGSSLROOTCERT` pointing to the provider CA for
every operator connection below. Supply administrator passwords interactively or
through a private mode-0600 pgpass file, never in a command-line connection URL.

1. Run `roles.sql` as the provider administrator with `psql -X -v ON_ERROR_STOP=1`.
   It creates the owner, application, audit and monitoring roles without passwords.
   Set each password with interactive `\password ROLE`, never a shell argument.
   Existing roles must not have inherited privileged memberships. Inspect them
   with `\du` before applying this file; it does not remove unrelated memberships.
2. Initialize a disposable trial database with the matching `mtl-migrate` as
   `mtl_owner`, then apply `grants.sql` as `mtl_owner`. For a production SQLite
   import, leave the target schema empty: phase 5's importer creates its baseline
   and copies data in one transaction. Run that importer instead of `mtl-migrate`,
   then apply `grants.sql`. Never erase a seeded or populated target to force import.
   Apply `grants.sql` after future schema migrations as well. The application can
   read schema metadata but cannot change it, create tables, rewrite receipts or
   delete audit/outbox history. The audit role can read tables and sequences only.
3. Confirm the provider's connection budget (22 in the #42 record): application
   pool 8, audit/dump 2, exporter 2, and headroom for the owner and operator. Optional
   `GRANT pg_monitor TO mtl_monitor` enables broader observation if the provider
   permits it; the shipped exporter query only needs ordinary settings and counts.
4. Append the non-secret settings in `database.env.example` to the operator's
   `/etc/mtl/production.env`. Keep the existing production and Grafana settings.
   Use the actual R2 account endpoint and private bucket; no public bucket policy.

Prepare these files outside the checkout:

- `ca.crt`: provider CA, readable by the containers (0444 is sufficient).
- `pgpass`: one exact `host:port:database:mtl_audit:password` entry. Escape colons
  and backslashes as described by PostgreSQL. The worker copies it to mode 0600
  before use; the mounted source must be readable by the image's `postgres` user.
- `r2_credentials`: an AWS shared credentials file with a `[default]` profile,
  `aws_access_key_id` and `aws_secret_access_key`. Use the bucket-scoped R2 key.
- `monitor_password`: password only, readable by the exporter's uid 65534.

Protect the containing host directory (0700). Arrange file ownership for the
container users; Compose bind-mounted secrets do not reliably apply `uid`, `gid`
or `mode`. Do not make credential files world-readable. The worker uses the
`postgres` user in the pinned image; check its numeric uid before installing files.

## Build and run

From the repository root, after the operator has published a verified app image
containing `mtl-audit`, define the shell helper below. `MTL_IMAGE` in the environment
file must be that immutable image digest. Build the worker on the target host:

```sh
dbcompose() {
  docker compose --env-file /etc/mtl/production.env \
    -f compose.production.yaml -f compose.monitoring-agents.yaml \
    -f deploy/database/compose.yaml "$@"
}
dbcompose build backup
dbcompose config --quiet
```

Run the first dump and restore manually before enabling timers:

```sh
dbcompose run --rm --no-deps backup dump
dbcompose run --rm --no-deps backup restore
dbcompose up -d --no-deps database-job-metrics postgres-exporter alloy
```

The existing Alloy service requires the production domain and alerting setup.
With no domain chosen yet, prepare and test the files but leave live activation
pending. No metrics port is published on the host. The override does not change
application storage. Backup jobs have their own egress for private PostgreSQL and
R2; restore starts PostgreSQL on a private Unix socket inside the disposable job
container, with a 512 MiB memory cap and no Docker socket or host port.

A dump uses `pg_dump -Fc` with verified TLS and the read-only role. Its timestamped
object and SHA-256 manifest upload before `latest.json` is replaced. Upload failure
preserves the previous commit marker. A restore downloads the latest committed
object, rejects stale dumps (over 26 hours), checks size and SHA-256, restores into
an empty temporary cluster, and runs `mtl-audit check-db`. It never restores into
the managed cluster. R2's bucket lifecycle retains objects for 30 days; these jobs
do not delete remote backups. Checksums detect corruption, not malicious rewriting
by someone who controls both the dump and its manifest.

The work volume needs enough free disk for the compressed dump plus the restored
database. `MTL_BACKUP_MAX_BYTES` bounds the accepted compressed dump (default 10 GiB)
but is not a disk quota. Run only one job at a time; a persistent advisory file lock
rejects overlaps. Successful and failed runs update atomic numeric state; errors
never echo subprocess output, connection strings, SQL rows or credentials.

## Scheduling

Install the three supplied systemd units under `/etc/systemd/system/`. Adjust
`WorkingDirectory=/opt/mtl` if the checkout is elsewhere. The systemd service uses
`/etc/mtl/production.env` and launches a fresh `--rm` container for each job.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now mtl-database-dump.timer mtl-database-restore.timer
systemctl list-timers 'mtl-database-*'
```

Dump: 03:00 UTC nightly. Restore: Sunday 04:00 UTC. Both have up to five minutes
of jitter and catch up after downtime. Change these to the agreed low-traffic
window. Each command has a bounded timeout; the host job has a two-hour ceiling.
The persistent state volume records last attempt, last success, duration, outcome
and the verified backup timestamp. Failed runs retain the previous success time.

## Alerts

The database Compose override enables Alloy's PostgreSQL and job-state targets.
Without it, the targets are empty and the new alerts remain inactive. Sync the
updated rules through the existing monitoring runbook after enabling the targets.

- **DatabaseUnavailable:** check the exporter, provider health, VPC trusted source,
  CA and role configuration. Never disable certificate validation to clear it.
- **DatabaseConnectionsHigh:** compare ordinary connection capacity with the
  provider's lower limit, check long transactions and pool pressure before resizing.
- **DatabaseDumpStale:** last successful dump is older than 26 hours or none exists.
  Check timer activation, disk space and the bucket-scoped credential, then rerun.
- **DatabaseRestoreStale:** no successful restore for eight days. Investigate the
  last attempt and rerun the restore. A green dump alone is insufficient.
- **DatabaseJobFailed:** a run remains unsuccessful for 35 minutes. Inspect the
  host job status and resource use; commands intentionally suppress sensitive output.
- **DatabaseJobMetricsMissing:** the private state endpoint cannot be scraped.
  Repair it before trusting the age of the last displayed success.

The first manual dump and restore must succeed before enabling monitoring to avoid
expected first-run stale alerts. Local verification is not evidence of a provider
PITR restore or a successful R2 upload.

## Quarterly PITR drill

1. Record the source cluster, PostgreSQL major, actual PITR retention, UTC target
   minute, latest dump time and start time in a private operator record. Record
   only sanitized timing and pass/fail evidence in #46.
2. In the provider console restore **to a new cluster**, never over the source.
   Restrict its trusted sources, use its private endpoint and verified CA.
3. Run the matching `mtl-audit check-db` with a read-only role against the restored
   cluster, and verify accounting and representative retained checkpoints.
4. Record time to a verified usable database and compare with the four-hour RTO.
   Verify the selected target meets the five-minute RPO using provider evidence.
5. Delete only the explicitly identified drill cluster after verification. Retain
   the source cluster, production data and independent backups.

Nightly independent dumps alone provide roughly a day's recovery point. The
five-minute RPO relies on the provider's PITR guarantees and a successful drill;
this repository does not claim that those guarantees have been verified.

## Validation

```sh
python3 -m unittest discover -s deploy -p 'test_*.py'
python3 scripts/check-docs.py
# From deploy/monitoring/prometheus/tests, with promtool installed:
promtool test rules mtl.test.yml
```

Tests cover interrupted uploads, commit-marker ordering, corrupt/stale dumps,
manifest confinement, failed audit verification, cleanup, job overlap, private
credentials and preservation of last-success metrics. A real disposable database
restore and a live R2/PITR drill must be recorded separately.

When Docker is available, the deployment suite also builds the worker's `verify`
target and runs a real PostgreSQL 18 dump/restore with the application's audit
binary, no external network, and the 512 MiB container limit. On hosts without
Docker these two container checks are explicitly skipped. For a native local
check, put PostgreSQL tools, `mtl-service` and `mtl-audit` on `PATH` and run
`python3 deploy/database/verify_local.py`; it uses temporary clusters and a local
object-store adapter, never the managed database or R2.

Sources: [PostgreSQL dump](https://www.postgresql.org/docs/18/app-pgdump.html),
[restore](https://www.postgresql.org/docs/18/app-pgrestore.html),
[R2 AWS CLI](https://developers.cloudflare.com/r2/examples/aws/aws-cli/), and
[exporter v0.21.1](https://github.com/prometheus-community/postgres_exporter/tree/v0.21.1).
