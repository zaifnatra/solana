# PostgreSQL cutover preparation

**Draft; not deployment-ready.** This prepares [issue #48](https://github.com/zaifnatra/solana/issues/48)
and [plan sections 6 and 9](POSTGRES_MONITORING_PLAN.md#9-cutover).
There is no production hostname, live recovery/PITR evidence, production-backup
import rehearsal, or seven-day monitoring baseline supplied by this change.
Passing CI or merging preparation code does not satisfy those gates. No command
here authorizes a production change; the operator must approve the recorded window.

## Files and boundaries

- [compose.postgres.yaml](../compose.postgres.yaml) is an **opt-in** overlay for
  [production Compose](../compose.production.yaml). Default SQLite deployment stays
  unchanged. Only the PostgreSQL service loses its `/data` mount; the named SQLite
  volume remains declared in the base file and retained on disk. Compose may omit
  this unused volume from normalized overlay output; that does not delete it.
  Never use `down -v` or volume pruning.
- [Maintenance overlay](../deploy/cutover/compose.maintenance.yaml) serves a static
  Caddy 503 and independently rejects every gateway method except GET/HEAD. It
  applies to either backend and preserves Caddy certificate storage.
- [Environment template](../deploy/cutover/postgres.env.example) forwards the private
  URL, reviewed pool size (1–8, matching #46's app-role connection budget), CA mount,
  and private metrics listener explicitly. It
  cannot enable insecure-local mode. A minimal opt-in entrypoint rejects pool sizes
  outside 1–8 before starting the service. Nothing publishes port 9464.
- [Preflight](../deploy/cutover/preflight.py) checks nonsecret evidence offline. It
  never reads credentials, contacts a server, provisions resources or deploys.

Docker Compose **2.24.4 or newer** is required for `!override`. Use the production
file first so bind paths resolve from the repository root. Do not merge overlays
by hand, apply the PostgreSQL file alone, or remove the old volume declaration.
Use a dedicated production project; the fixed bridge is for that single project.

## Evidence gate

Copy [the deliberately incomplete example](../deploy/cutover/evidence.example.json)
to a protected operator directory outside Git. Replace pending/null values with
reviewed evidence, not proposed results. Keep all reports relative to that bundle;
include each report's SHA-256. The validator rejects missing, empty, oversized,
changed, and outside-directory reports. Hashes bind files, **not their truth**:
a human must verify the underlying CI, provider, restore, and monitoring records.
Reports must contain sanitized summaries only: no passwords, tokens, DSNs, account
identities, audit exports, raw databases, or signed object-storage URLs.

```sh
python3 deploy/cutover/preflight.py /etc/mtl/cutover-evidence/evidence.json
```

The gate requires every section, rejects unknown/duplicate JSON keys, and checks:

| Evidence | Required result and binding | Freshness/budget |
| --- | --- | --- |
| `candidate`, `build` | Full commit, immutable image digest, packaged importer SHA-256; build report proves both artifacts came from that commit | Build ≤30 days |
| `network` | Same cluster/private host/IP/port; provider CA digest; private DNS, TLS hostname, trusted sources, egress allowlist, host isolation, unpublished metrics verified | ≤24 hours |
| `backup` | Successful independent dump from the candidate cluster, dump SHA-256 | ≤26 hours |
| `restore` | Restore **that same dump** into a disposable target, successful audit, elapsed recovery ≤4 hours | ≤7 days, after dump |
| `pitr` | Provider PITR drill from candidate cluster into a disposable cluster, audit passes, demonstrated RPO ≤300 seconds and recovery ≤4 hours | ≤90 days |
| `import_rehearsal` | Actual production SQLite backup copy, its SHA-256, same commit/image/importer, both audits pass | ≤7 days; import ≤20 minutes |
| `smoke` | Browser tests pass against a separate disposable database using the same candidate artifacts | ≤24 hours |
| `monitoring` | Same public hostname; uninterrupted seven-day baseline and successful alert drill | Baseline/report end ≤1 hour |
| `maintenance` | Named operator, approved change record, already announced 30-minute UTC window | Not expired or more than seven days away; import time plus 10 minutes remain |

Use RFC3339 UTC timestamps ending in `Z`. Durations are integer seconds. Ten minutes
of the window are reserved for the write barrier, final backup, validation, and the
rollback decision; confirm the **whole procedure** fits during rehearsal. If it
does not, do not shorten checks to fit. Replan with the maintainer.

A preflight pass means only that the evidence meets this contract. It does not
inspect live settings or certify readiness. Re-run it immediately before the window
and compare the actual image/commit/importer, CA digest, cluster, DNS, pool size,
and firewall with the record. The evidence gate and container entrypoint enforce
the same 1–8 pool budget; the actual setting must match the evidence. Any changed candidate invalidates its rehearsal and
smoke evidence. A missing hostname or unmet #46/#47/#44 gate is a **no-go**.

## Private networking and TLS gate

The overlay adds an IPv4 bridge `mtl-database` (`172.30.252.0/24`) with the app at
`172.30.252.10`. `backend` stays internal. First check that this subnet does not
conflict with the host, VPC, VPN, Docker networks, or database endpoint. If it does,
review a different subnet in both configuration and this procedure, then re-test.
The PostgreSQL URL must use the **private provider DNS hostname**, not an IP or
public endpoint, with `sslmode=require`. The Rust driver verifies certificates and
hostnames using the mounted provider CA. `sslmode=verify-full` is a libpq setting;
the Rust driver uses `require` plus verification and does not parse `verify-full`.
The provider CA is public material, readable by container UID 10001. The containing
host directory and real environment files remain operator-controlled; credentials
must be mode 0600 and never printed through `docker compose config` or logs.
Use `config --quiet` for real configuration.

The new bridge permits egress by default: **do not start the app on it until the
host firewall is installed and tested**. On a host using Docker's iptables backend,
review an isolated `MTL-PG-EGRESS` chain with these semantics:

```text
DOCKER-USER first rule: source 172.30.252.0/24 -> MTL-PG-EGRESS
MTL-PG-EGRESS: allow TCP only to <current-private-DB-IPv4>/32:<database-port>
MTL-PG-EGRESS: drop all other forwarded traffic from that source subnet
INPUT: drop traffic from the database subnet to services on the Docker host
INPUT: also block app traffic from the internal backend bridge to host services
```

Place the source-subnet jump **before** existing broad ACCEPT/ESTABLISHED rules.
Do not flush shared host chains. Keep established database traffic allowed only
to that database destination/port. Scope host INPUT rules to the app/backend bridge
without breaking required monitoring flows; review all app interfaces, not just its
new database interface. No IPv6 egress or alternate default route may bypass the
policy. Docker's embedded DNS still requires resolution: use the reviewed host/VPC
resolver and verify it resolves only the expected private address(es). If provider
failover changes addresses, fail closed until the narrow allowlist is refreshed
and verified. Do not broaden it to all private networks or the public endpoint.

For nftables or a host without `DOCKER-USER`, stop and supply equivalent reviewed
forward/input rules; these instructions are not a portable firewall installer.
Persist rules and verify them after Docker/host restarts. Backups may have a
separate R2 egress network; **the app must never join that network**. Compose #46's
backup overlay only after checking the merged networks and roles.

Record a same-network disposable probe before activation: correct CA/hostname
connects to the approved private DB; wrong CA/hostname fails; public internet,
other VPC destinations/ports, and host services are blocked; the public gateway
returns 404 for `/metrics`; port 9464 is reachable only by private monitoring.
Verify the database allows only the intended Droplet trusted source and keeps
`synchronous_commit=on`. Review rules/counters again after recreating the app.

## Before the window

1. Finish #42 provisioning, #44 live monitoring/baseline, and #46 roles, independent
   backup/restore, and PITR drills. #46 drills use separate disposable targets.
   Obtain the real hostname and approved 30-minute announcement. Keep working SSH
   and a second operator channel available; record who makes the go/no-go decision.
2. Finish #47's rehearsal using a copy of a production backup. Bind the tested
   importer and runtime image to the candidate commit. The candidate must include
   #47's `mtl-import-sqlite` packaging; older images may not contain it. Verify the
   packaged binary's SHA-256 using that exact digest with a network-disabled
   `--entrypoint sha256sum` utility invocation, and record build provenance. Do not
   substitute a local binary or assume a different image contains the same importer.
3. Pin the previous SQLite image by digest and retain its exact configuration,
   volume name, and last verified backup. Pin the candidate image separately in
   `/etc/mtl/postgres.env` along with the new values. Leave the previous production
   environment intact. Verify both images are available locally before maintenance.
4. Configure/test TLS, firewall, Compose merge, backup schedules and monitoring.
   Run browser smoke tests on a separate disposable database, never production.
   Verify the empty production target is the intended cluster/database. Apply
   #46 `roles.sql` as instructed by that change; **do not run `mtl-migrate`** on the
   import target. The importer creates schema and data in one verified transaction.
5. Complete and run preflight. Keep private final-backup/audit artifacts separately
   from its sanitized evidence reports. Schedule the first nightly dump and restore
   verification before opening traffic; rehearse rollback too.

For commands below, from the repository root, define these helpers using the
reviewed old environment and the candidate overlay. Include the reviewed monitoring
and backup overlays in the operator's real command set consistently if deployed;
the abbreviated commands here show only the services affected by the cutover.

```sh
sqlite() { docker compose --env-file deploy/production.env -f compose.production.yaml "$@"; }
pg() { docker compose --env-file deploy/production.env --env-file /etc/mtl/postgres.env \
  -f compose.production.yaml -f compose.postgres.yaml "$@"; }
hold_sqlite() { sqlite -f deploy/cutover/compose.maintenance.yaml "$@"; }
hold_pg() { pg -f deploy/cutover/compose.maintenance.yaml "$@"; }
```

Do not export candidate `MTL_IMAGE`/database values globally: shell variables take
precedence over both env files and can silently replace the old rollback image.
Check the selected digests privately. Keep the same Compose project and volume name.

## The 30-minute maintenance window

1. Record start and run preflight again. Install both barriers while SQLite is
   still healthy: `hold_sqlite up -d --no-deps gateway caddy`. Verify public requests
   return the static 503 with `Retry-After`, and an internal POST to an inert,
   nonexistent probe path also returns 503. Do not probe a real write endpoint.
   Pause all non-HTTP writers, jobs and admin tools. Direct app access is not covered
   by nginx; restrict it and confirm no independent writer exists.
2. `sqlite stop -t 30 mtl`. Confirm it is stopped, all requests drained, and no other
   process owns the SQLite volume. Never take a final snapshot while writes can
   continue. Record the final audit head and exact stopped container/image/volume.
3. Take the **final offline snapshot** from the stopped container. Existing
   `deploy/backup.sh` uses `exec` and cannot run after stopping. Copy the complete
   `/data` directory (including any WAL/SHM) with `docker cp` to a protected scratch
   directory, then run the old image's `sqlite3 .backup` against that **copy** into
   `snapshot.sqlite3`. Run `mtl-audit check-db snapshot.sqlite3`, archive only that
   regular file as `snapshot.sqlite3`, and run `python3 deploy/verify_backup.py
   FINAL.tgz`. Hash/store the archive and snapshot; retain the untouched original
   volume. Never delete journal files to force a read. Use a one-off utility
   container with network disabled, the copied source and output paths explicitly
   mounted, and no access to the live volume. Record actual elapsed time.
4. With the app stopped, run the candidate image with
   `--entrypoint mtl-import-sqlite` and the exact final snapshot as its argument.
   Use a one-off container on the reviewed database network at reserved address
   `172.30.252.11` (app remains at `.10`), read-only root filesystem, all capabilities
   dropped, no-new-privileges, and read-only snapshot and provider-CA mounts. Supply
   the **mtl_owner** private URL and CA container path via a protected `--env-file`,
   not raw command arguments/history or the app's mtl_app credentials. The egress
   policy covers this address too. Do not use `compose run` with the app's fixed IP.
   It must verify before committing. The destination
   must be empty/unmigrated. A failure or unknown outcome is a no-go: inspect/audit
   that target; never erase it or blindly retry into it. Do not migrate first.
5. Apply #46 `grants.sql` now that tables exist. Verify app DML-only, audit read-only,
   monitor permissions and `synchronous_commit=on`. Run `mtl-audit check-db` against
   PostgreSQL with the audit role. Keep import counts/sums/heads and final snapshot
   hash with the private cutover record; sanitize public summaries.
6. `hold_pg up -d --no-deps mtl`. Wait for the container's `/readyz` health check,
   PostgreSQL startup verification, and private metrics. Keep both barriers installed.
   Check `/readyz` and selected **read-only** endpoints internally, compare balances,
   holdings and one known account's audit export/checkpoint against the final SQLite
   snapshot. Use the operator's existing account; do not create one or trade.
   Audit exports are private, not attachments to public issue comments.
7. **Pre-write go/no-go:** confirm imported counts/sums/heads, healthy app/monitoring,
   zero post-import application writes, tested network rules, available rollback,
   and remaining window budget. Record the operator decision and timestamp before
   changing either barrier. Any unknown write status means rollback is unsafe.
8. Only on explicit go, `pg up -d --no-deps gateway caddy` removes both maintenance
   overrides. This is the point of no simple rollback. Record the opening time and
   first observed application write. Watch dashboards and alerts for one hour.
   Re-run public `/readyz`, read endpoints and `/metrics` isolation checks.

## Rollback and completion

**Before any post-import application write:** retain/reapply the maintenance overlay,
stop PostgreSQL `mtl`, verify no other writer exists and preserve the PostgreSQL
state for investigation. Run `hold_sqlite up -d --no-deps mtl` using the previous
pinned image and untouched SQLite volume. Check health, final audit head and reads
internally. Record the rollback decision, then `sqlite up -d --no-deps gateway caddy`
to reopen only after validation. Do not restore over the retained volume or delete
PostgreSQL data. Do not run both application backends concurrently.

**After the first write, or if write status is uncertain:** keep/reinstall maintenance,
stop writers and preserve both databases. Restarting old SQLite would lose accepted
writes; it is not an allowed automatic rollback. Escalate to the operator for a
forward fix or an explicitly reconciled recovery from PostgreSQL. Never infer
"no writes" only from an unchanged trade count: sessions, profiles, follows, and
other social changes also count.

That night, record a successful independent PostgreSQL dump **and restoration of
that dump with a passing audit**, monitoring/heartbeat results and elapsed time.
Only then record the actual cutover outcome on #48. Keep the SQLite volume, final
backup, prior image/config and recovery record for **30 days**. Keep Droplet backups
through that retention period; #49 owns later removal. No cleanup is implicit in
this preparation PR. List failed or missing gates honestly; do not mark #48 complete
with synthetic tests, unexecuted commands, or a template evidence file.

## Validation of these preparation files

Run `python3 -m unittest discover -s deploy -p 'test_*.py'` and
`python3 scripts/check-docs.py`. Unit tests exercise incomplete/stale/mismatched
records, budgets, window checks, path escapes, secret-safe errors and rejected
examples. When Docker is available, tests render base/overlays, prove the default
volume remains, verify required configuration and private metrics, and validate
both proxy configurations. Docker tests skip explicitly on hosts without Docker;
CI executes them. None of these tests establishes live readiness.
