# PostgreSQL on a DigitalOcean VM, with Prometheus and Grafana

**Status: plan.** Nothing here is built. It describes moving the paper service from
SQLite to PostgreSQL on its own DigitalOcean Droplet, and adding Prometheus and
Grafana monitoring. It was written against `main` at `6807054` (schema 5).

This reverses a documented decision: [DigitalOcean plan](DIGITALOCEAN_PLAN.md),
[database](DATABASE.md), the [profiles plan](PROFILES_PLAN.md) and
[analytics](ANALYTICS.md) all assume one SQLite file on one host. Moving off SQLite
was approved on 2026-12-12 ([#39](https://github.com/zaifnatra/solana/issues/39)).
The other decisions in [Before starting](#before-starting) are still open.

## 1. Goals and non-goals

Goals:
- The service keeps every current guarantee: integer lamports, fee-inclusive limits,
  atomic settlement, account isolation, exact-body idempotency, and hash-linked
  receipts. Every existing receipt and audit hash survives the move unchanged.
- PostgreSQL runs on a separate Droplet, reachable only over the private VPC network.
- Backups support point-in-time recovery and are verified automatically.
- Prometheus and Grafana show service, database, host and edge health, and alert a
  person when something is wrong.

Non-goals:
- More than one app instance, read replicas, or automatic database failover.
- Supporting SQLite and PostgreSQL side by side. SQLite stays only as the input to the
  one-time import tool.
- Log aggregation (Loki or similar). It can follow later.
- Changes to the engine, devnet path, or web app.

## 2. Target layout

```mermaid
flowchart LR
    U[Visitors] -- HTTPS --> C[Caddy]
    subgraph App["App Droplet"]
        C --> N[nginx gateway] --> S[mtl service]
        NE1[node_exporter]
        CA[cAdvisor]
    end
    subgraph DB["Database Droplet"]
        P[(PostgreSQL)]
        PE[postgres_exporter]
        NE2[node_exporter]
        B[pgBackRest]
    end
    subgraph Mon["Monitoring Droplet"]
        PR[Prometheus] --> AM[Alertmanager]
        G[Grafana] --> PR
        BB[blackbox_exporter]
    end
    S -- "VPC, TLS, 5432" --> P
    B -- "WAL + base backups" --> SP[(DO Spaces bucket)]
    PR -- "VPC scrapes" --> S & NE1 & CA & PE & NE2 & C
    BB -- "public HTTPS probe" --> C
    AM --> A[Email / chat alert]
```

- **Three Droplets in one VPC** in the same region. The database and monitoring
  Droplets have no public ports except SSH, and SSH is restricted by DigitalOcean
  Cloud Firewall to the operators' addresses.
- **Monitoring runs on its own small Droplet,** not on the app host. That way it still
  reports when the app host is overloaded or down, and it doesn't compete with the
  service's 512 MB container limit.
- If budget matters more than isolation, Prometheus and Grafana can share the
  database Droplet in phase 1. Move them before production traffic grows.

## 3. Service changes

### Driver and connection handling

The service runs synchronous `rusqlite` calls inside `AppState::run`, which wraps
`spawn_blocking` around one `Mutex<Connection>`. To keep that shape and limit
churn, use the synchronous `postgres` crate with an `r2d2_postgres` pool. `run`
checks out a pooled connection instead of locking the mutex, and handler closures
keep their structure. An async rewrite (`tokio-postgres`/`sqlx`) is out of scope.

- `MTL_DATABASE_URL` replaces `MTL_DATABASE`. TLS is required (`sslmode=verify-full`)
  with the database's CA mounted read-only into the container.
- `MTL_DATABASE_POOL_SIZE` (default 8). Keep the existing 64-permit semaphore as the
  admission limit in front of the pool.
- `/readyz` checks that a pooled connection answers `SELECT 1` within one second.

### Concurrency: the one real design change

SQLite serializes every writer (`BEGIN IMMEDIATE` on one connection), and the code
relies on that implicitly. A pool allows concurrent transactions, which would break:

| Code path | What SQLite's single writer protects today |
| --- | --- |
| `create_session` | `COUNT(*) FROM accounts` against `MTL_MAX_ACCOUNTS` |
| `execute` (orders) | cash/holdings/market checks, then the update |
| `audit::append` | reading an account's head hash, then writing `sequence + 1` |
| `outbox::append` | reading `supply` after the market update |
| release publishing | the 100-release limit count |

Plan: run every write transaction at `SERIALIZABLE` isolation and retry the whole
closure on serialization failure (`40001`) or deadlock (`40P01`), with a bounded
retry (3 attempts with jitter, then `503 Service busy`). This matches today's
semantics without hand-placed locks. Because nothing is committed before a retry,
re-running is safe, and exact-body idempotency still holds through the existing
unique constraints. Read-only handlers use `READ ONLY` transactions. Count retries
in metrics; if they become frequent, add targeted `SELECT … FOR UPDATE` locks
(account row, then market row, always in that order).

Tests must prove the semantics: concurrent signups never exceed the cap, concurrent
orders on one account never double-spend, and concurrent trades on one account
produce one gap-free audit chain.

### Schema translation

PostgreSQL gets a fresh migration series in `service/migrations/` (the SQLite files
move to `service/migrations-sqlite/` for the import tool only):

| SQLite today | PostgreSQL |
| --- | --- |
| `PRAGMA user_version` | `schema_migrations(version, applied_at)` table, same numbering rules ([#16](DATABASE.md#adding-a-migration)) |
| `INTEGER` amounts, `u64` in Rust | `BIGINT` with `CHECK (x >= 0)`; Rust converts `u64 ↔ i64` through one checked helper |
| Ordering by `rowid` (5 places, including audit backfill and portfolio replay) | Explicit `seq BIGINT GENERATED ALWAYS AS IDENTITY` on `trades` and `releases`, imported from each row's SQLite `rowid` |
| `AUTOINCREMENT` | `GENERATED ALWAYS AS IDENTITY` |
| `RAISE(ABORT, …)` triggers (audit journal, outbox payload, featured release) | PL/pgSQL trigger functions that `RAISE EXCEPTION` with the same messages |
| `?1` placeholders | `$1` placeholders |
| `ON CONFLICT … DO UPDATE` | Same syntax; check `excluded.` references |
| `is_demo INTEGER 0/1` | `BOOLEAN` |

The first PostgreSQL migration is a baseline equal to SQLite schema 5 plus the
`seq` columns. Later migrations continue from there.

The audit hash covers field values only (`audit::entry_hash`), not storage details,
so hashes carry over byte-for-byte as long as every value is copied exactly.

### Audit tool

`mtl-audit check-db` and `export` connect with `MTL_DATABASE_URL` using a read-only
role (`mtl_audit`) and a `REPEATABLE READ, READ ONLY` transaction, instead of
opening a file.

## 4. One-time data import

New binary `mtl-import-sqlite SNAPSHOT.sqlite3` (in `service/src/bin/`):

1. Open a **verified backup** read-only (never the live file). Require schema 5.
2. Run `mtl-audit check-db` on it first; refuse to import a database that fails.
3. In one PostgreSQL transaction, against an empty database: copy every table in
   foreign-key order, carrying `rowid` into `seq`, then reset identity sequences.
4. Before committing, verify:
   - row counts match per table;
   - every audit chain recomputes to the same hashes;
   - issued practice SOL = cash + reserves + recorded fees;
   - holdings per market = market supply;
   - each market's reserve = curve area at its supply.
5. Print a summary to keep with the cutover record (counts, sums, last audit head
   per account), but no tokens, account IDs or profile text.

Rehearse on a copy of a real production backup before cutover and record how long
it takes.

## 5. Database Droplet

- **Host:** Ubuntu LTS, Basic Droplet with 2 GiB RAM to start, plus a separate
  DigitalOcean Volume for the data directory, so the data survives rebuilding the
  Droplet and can be resized.
- **PostgreSQL:** a current supported major version from the PGDG apt repository,
  with the exact version pinned in the runbook.
- **Network:** listens only on the VPC address. Cloud Firewall allows 5432 only from
  the app Droplet (by tag) and 9187/9100 only from the monitoring Droplet.
- **Auth:** `pg_hba.conf` allows `scram-sha-256` from the app's VPC address only,
  over `hostssl`. There are three roles: `mtl_owner` (migrations), `mtl_app`
  (read/write, no DDL) and `mtl_audit` (read-only). No superuser access over the
  network.
- **TLS:** a private CA. The server certificate names the VPC hostname, and the
  service verifies it.
- **Tuning for 2 GiB:** `shared_buffers` about 512 MB, `max_connections` about 30,
  `synchronous_commit=on` (never turn this off: settlement durability depends on
  it), `wal_level=replica`, `archive_mode=on`.
- **Backups:** pgBackRest to a private DigitalOcean Spaces bucket. A nightly full
  backup and continuous WAL archiving give point-in-time recovery. Retention: 14
  days of WAL, 4 weekly full backups. Spaces keys stay on the database Droplet only.
- **Verification:** a weekly job restores the latest backup into a scratch cluster,
  runs `mtl-audit check-db`, and publishes success or failure as a metric. This
  replaces `deploy/verify_backup.py`; `restore-check.sh` and `restore-volume.sh` get
  PostgreSQL equivalents.
- Turn on DigitalOcean Droplet backups as a second, coarser layer. They are
  crash-consistent snapshots, so they are not a substitute for pgBackRest.

Provisioning is a reviewed shell script or cloud-init file in
`deploy/database/`, so the Droplet can be rebuilt. No credentials go in the repository.

## 6. App Droplet changes

- `compose.production.yaml`: the `mtl` service loses its `/data` volume and joins a
  new `database` network that allows egress. The `backend` network stays
  `internal`. On the host, a `DOCKER-USER` iptables rule allows container egress only
  to the database's VPC address on 5432, so the service still cannot reach the
  internet.
- New variables are forwarded explicitly and documented, as `AGENTS.md` requires:
  `MTL_DATABASE_URL`, `MTL_DATABASE_POOL_SIZE`, `MTL_METRICS_BIND`, and the CA file
  path. Update `deploy/production.env.example` and `docs/CONFIGURATION.md`.
- `deploy/backup.sh` no longer runs on the app host. It points operators to the
  pgBackRest commands on the database host.

## 7. Monitoring

### Exposing service metrics

`/metrics` stays `404` through nginx. The service gets a second listener,
`MTL_METRICS_BIND` (for example `0.0.0.0:9464` inside the container), and Compose
publishes it only on the app Droplet's VPC address. Cloud Firewall allows it only
from the monitoring Droplet.

### New service metrics

Today `/metrics` has four gauges (accounts, markets, trades, reserve), computed with
`COUNT(*)` on every scrape. Add:

| Metric | Type | Why |
| --- | --- | --- |
| `mtl_http_requests_total{route,method,status}` | counter | traffic and error rate, using route templates, not raw paths |
| `mtl_http_request_duration_seconds{route}` | histogram | latency percentiles |
| `mtl_orders_total{side,outcome}` | counter | filled, price moved, insufficient funds, replayed |
| `mtl_db_pool_connections{state}` | gauge | in use vs idle |
| `mtl_db_pool_wait_seconds` | histogram | pool pressure |
| `mtl_db_tx_retries_total{reason}` | counter | serialization or deadlock retries |
| `mtl_admission_rejected_total{reason}` | counter | signup window, capacity, busy semaphore |
| `mtl_build_info{version,revision}` | gauge | which image is running |

Replace the per-scrape `COUNT(*)` on `trades` with a cheaper source (a counter that
is updated in the settlement transaction, or `pg_class` estimates for dashboards),
because a full count grows with history. Labels never include account IDs,
tokens, symbols entered by users, or IP addresses.

### Exporters and scrape targets

| Target | Where | Port (VPC only) |
| --- | --- | --- |
| mtl service | app | 9464 |
| node_exporter | app, database, monitoring | 9100 |
| cAdvisor (container memory vs the 512 MB limit) | app | 8081 |
| Caddy built-in metrics (edge status codes and latency) | app | 2019 |
| postgres_exporter (connections, locks, deadlocks, size, checkpoints, WAL archiver) | database | 9187 |
| pgBackRest status via node_exporter's textfile collector | database | 9100 |
| blackbox_exporter: public `/readyz` over HTTPS, and TLS expiry | monitoring | none (it probes) |

Prometheus keeps 30 days of data on a DigitalOcean Volume and scrapes every 30 s
(the business gauges every 60 s).

### Alerts (Alertmanager)

| Alert | Condition |
| --- | --- |
| Site down | blackbox `/readyz` failing for 2 min |
| Error rate | 5xx above 2% of requests for 10 min |
| Slow orders | p95 `POST /orders` above 1 s for 10 min |
| Database unreachable | postgres_exporter `pg_up == 0` for 1 min |
| Connections high | above 80% of `max_connections` |
| Retries climbing | `mtl_db_tx_retries_total` rate above a baseline set in phase 1 |
| Disk | any volume above 80% |
| WAL archiving failing | archiver failures increasing, or last archive older than 15 min |
| Backup stale | last successful full backup older than 26 h, or weekly restore test failed |
| Container memory | `mtl` above 90% of its limit for 10 min |
| TLS expiry | certificate expires in under 14 days |
| Monitoring itself | a Prometheus target down for 5 min; a dead-man alert so silence is noticed |

### Grafana

- Dashboards and data sources are provisioned from files in `deploy/monitoring/`,
  so they are reviewed like code: Service overview, Orders and accounts,
  PostgreSQL, Hosts and containers, Edge, Backups.
- **Access:** to start, Grafana is reachable only through an SSH tunnel to the
  monitoring Droplet. If a web address is wanted later, serve it at
  `grafana.<domain>` through Caddy with Grafana login and an IP allowlist (or
  Cloudflare Access, if the profiles plan moves DNS to Cloudflare). Anonymous access
  stays off, and the admin password lives only in the Droplet's environment.

## 8. Development and CI

- `compose.dev.yaml` adds a `postgres` service with a named volume. The `api`
  service gets `MTL_DATABASE_URL`, and `make dev` keeps working with no other setup.
- Native development documents running a local PostgreSQL. Without Docker, use the
  official Windows installer or a package manager.
- Service tests create one throwaway database per test from
  `MTL_TEST_DATABASE_URL`, so tests stay isolated and parallel. CI's `service` and
  `container` jobs add a `postgres` service container. Tests that tamper with the
  SQLite file directly (`tests/audit.rs`, `tests/migrations.rs`) are rewritten
  against PostgreSQL.
- Browser smoke tests keep using a disposable database, now a fresh PostgreSQL
  database per run.
- A monitoring check in CI validates `prometheus.yml` and alert rules
  (`promtool check config` / `check rules`) and the Grafana JSON.

## 9. Cutover

Do it in an announced maintenance window, sized from the rehearsal (expected to be
minutes at today's volume).

1. Deploy the monitoring stack first (phase 1), so there is a before/after baseline.
2. Put the site in maintenance mode: Caddy serves a static notice, and nginx
   rejects `POST` requests.
3. Stop `mtl`. Take and verify a final SQLite backup.
4. Run `mtl-import-sqlite` into the empty production database. It verifies
   everything before committing.
5. Start the new image with `MTL_DATABASE_URL`. Run the browser smoke test against
   a **separate disposable** database, then check `/readyz`, a few real read
   endpoints, and an audit export for one known account.
6. Leave maintenance mode. Watch the dashboards for an hour.

**Rollback:** until the new version takes its first write, roll back by starting
the previous image on the untouched SQLite volume. After the first write, rolling
back would lose those writes, so the decision point is before step 6. Keep the
SQLite volume and the final backup for 30 days.

## 10. Phases

Each phase is its own issue and PR, following [#32](https://github.com/zaifnatra/solana/issues/32).

| Phase | Work | Depends on | Done when |
| --- | --- | --- | --- |
| 0. Decide and provision | Maintainer approval; budget; Droplets, VPC, firewalls, Volume, Spaces bucket | none | Three Droplets reachable over the VPC, nothing public but the app |
| 1. Monitoring on today's stack | Metrics listener and new service metrics; exporters; Prometheus, Alertmanager, Grafana; dashboards; alerts | phase 0 | Alerts fire in a drill (stop the service, fill a test disk); dashboards show a week of baseline |
| 2. Split `lib.rs` | Issue #17, unchanged | none | Merged |
| 3. PostgreSQL port | Driver, pool, `SERIALIZABLE` + retry, schema baseline, `seq` ordering, triggers, audit tool, tests in CI | #17 | All existing tests pass on PostgreSQL; the new concurrency tests pass |
| 4. Database host | PostgreSQL, TLS, roles, pgBackRest, verify job, exporters | phase 0 | A restore to a chosen minute succeeds and passes `mtl-audit check-db` |
| 5. Import and rehearsal | `mtl-import-sqlite`; rehearsal on a production backup copy | phases 3, 4 | Rehearsal verifies every invariant; duration recorded |
| 6. Cutover | Runbook above | phase 5 | Production on PostgreSQL; SQLite volume retained |
| 7. Clean up | Remove SQLite code and scripts; update `DATABASE.md`, `DEPLOYMENT.md`, `CONFIGURATION.md`, `ARCHITECTURE.md`, `DIGITALOCEAN_PLAN.md`, `AGENTS.md` | phase 6 | Docs describe the real system |

Phase 1 and phase 3 can run in parallel. Phase 1 doesn't touch storage code.

## 11. Coordination

- **Service files:** phase 3 rewrites storage in every service module. It collides
  with #24, profiles phase 3 (new tables and the next migration), and anything
  touching `service/src/`. Announce it on #32 and agree on a short freeze on new
  SQLite migrations while phase 3 is open. Work that lands first is ported in
  phase 3.
- **Profiles plan:** `PROFILES_PLAN.md` assumes one SQLite connection behind a
  mutex (publishing and media copying run "outside `AppState::run`" to avoid
  stalling trades). With a pool that constraint relaxes, but holding a pooled
  connection during network calls is still wrong. The plan should be updated, not
  dropped.
- **Analytics:** the outbox moves unchanged. It is written in the same transaction,
  which now runs at `SERIALIZABLE`.
- **Shared files** from #32's table: `service/src/lib.rs`, `service/migrations/`,
  `.github/workflows/*.yml`, `docs/ARCHITECTURE.md`, `docs/CONFIGURATION.md`,
  `AGENTS.md`.

## 12. Risks

| Risk | Mitigation |
| --- | --- |
| Concurrency bug that SQLite's single writer used to hide | `SERIALIZABLE` + retry everywhere; concurrency tests for every invariant |
| Audit hashes or ordering change during import | `seq` from `rowid`; the import recomputes every chain before committing |
| Network latency to the database slows orders | Same region and VPC; one round trip per statement; watch p95 and compare with phase 1's baseline |
| Database Droplet failure | pgBackRest PITR to Spaces; tested weekly restores; documented rebuild script. No automatic failover (out of scope) |
| Credentials leak | Secrets only in Droplet env files; separate roles; nothing in the repo; Spaces keys only on the database host |
| Monitoring exposes data | VPC-only scraping; no identifiers in labels; Grafana not public |
| Cost creep | Three small Droplets, a Volume and Spaces. Confirm against current pricing and the budget in phase 0 |

## Before starting

These need answers before phase 0. Discussion and proposed defaults are in
[#39](https://github.com/zaifnatra/solana/issues/39).

| # | Decision | Status |
| --- | --- | --- |
| 1 | Move off SQLite, reversing the documented design | **Approved** by Derick12345678, 2026-12-12 |
| 2 | Self-managed PostgreSQL or Managed PostgreSQL | Open; a default is proposed in #39 |
| 3 | Budget, RPO and RTO | Open; a default is proposed in #39 |
| 4 | Where alerts go and who receives them | Open; a default is proposed in #39 |

Details:

1. Moving off SQLite reverses the documented design. Approved.
2. Self-managed PostgreSQL on a Droplet (this plan) or DigitalOcean Managed
   PostgreSQL, which includes backups and PITR and costs more per month.
3. Monthly budget, and acceptable data loss and downtime targets (RPO/RTO).
4. Where alerts go and who receives them.
