# Managed PostgreSQL on DigitalOcean, with Prometheus and Grafana

**Status: approved plan.** Nothing here is built yet. It describes moving the paper
service from SQLite to DigitalOcean Managed PostgreSQL, and adding Prometheus and
Grafana monitoring. It was written against `main` at `6807054` (schema 5).

> **Scope note.** This document is kept as the plan of record and still names paths
> such as `compose.production.yaml` and `deploy/monitoring/` as they stood when it
> was written. Those production and monitoring files are now maintained privately
> and no longer exist in this repository. The service-side phases described here
> are public; the deployment and monitoring phases are not.

This reverses a documented decision: [DigitalOcean plan](DIGITALOCEAN_PLAN.md),
[database](DATABASE.md), the [profiles plan](PROFILES_PLAN.md) and
[analytics](ANALYTICS.md) all assume one SQLite file on one host. All four decisions
were approved on 2026-12-12 ([#39](https://github.com/zaifnatra/solana/issues/39)),
and the budget was then lowered to about $27/month by using free tiers for everything
except the database; see [Decisions](#decisions).

## 1. Goals and non-goals

Goals:
- The service keeps every current guarantee: integer lamports, fee-inclusive limits,
  atomic settlement, account isolation, exact-body idempotency, and hash-linked
  receipts. Every existing receipt and audit hash survives the move unchanged.
- PostgreSQL is a DigitalOcean Managed PostgreSQL cluster, reachable only over the
  private VPC network from trusted sources.
- At most 5 minutes of data loss (RPO) and at most 4 hours to recover (RTO).
  Backups are verified automatically.
- Prometheus and Grafana show service, database, host and edge health, and alert a
  person when something is wrong.
- The total stays within about $30 a month. Managed PostgreSQL is the only new paid
  service; monitoring, alerting and off-provider dumps use free tiers.

Non-goals:
- More than one app instance, read replicas, standby nodes, or automatic failover.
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
        AL[Grafana Alloy agent]
        BK[Backup job: nightly dump + weekly restore test]
    end
    subgraph DB["Managed PostgreSQL (single node)"]
        P[(PostgreSQL)]
        MB[Provider backups + PITR]
    end
    subgraph GC["Grafana Cloud (free tier)"]
        M[(Metrics store)] --> R[Alert rules] --> AM[Alertmanager]
        G[Grafana dashboards] --> M
    end
    S -- "VPC, TLS" --> P
    BK -- "VPC, TLS, read-only" --> P
    BK -- "HTTPS" --> R2[(Cloudflare R2, free tier: dumps)]
    AL -- "scrapes on the Docker networks" --> S & C
    AL -- "remote write, HTTPS" --> M
    AM --> A[Chat + email]
    AM -. "watchdog heartbeat" .-> HC[healthchecks.io]
    UR[UptimeRobot] -- "public HTTPS check" --> C
```

- **One Droplet and one managed cluster in one VPC,** in the same region. The cluster
  accepts connections only from the app Droplet (its trusted source).
- **Monitoring is hosted on the Grafana Cloud free tier,** not on our own Droplet. A
  Grafana Alloy agent on the app Droplet scrapes the service, Caddy, the host and the
  containers over the Docker networks, and sends the metrics out over HTTPS. Nothing
  new is published on the host. Alert rules and Alertmanager run in Grafana Cloud, so
  alerts still fire when the app Droplet is down: missing metrics are an alert of
  their own.
- **Independent dumps go to Cloudflare R2's free tier,** outside both the database
  provider and DigitalOcean.
- **Two outside checks** watch the watchers: UptimeRobot (free) probes the public
  site, and healthchecks.io (free) expects the watchdog heartbeat.

## 3. Service changes

### Driver and connection handling

The service runs synchronous `rusqlite` calls inside `AppState::run`, which wraps
`spawn_blocking` around one `Mutex<Connection>`. To keep that shape and limit
churn, use the synchronous `postgres` crate with an `r2d2_postgres` pool. `run`
checks out a pooled connection instead of locking the mutex, and handler closures
keep their structure. An async rewrite (`tokio-postgres`/`sqlx`) is out of scope.

- `MTL_DATABASE_URL` replaces `MTL_DATABASE`. TLS is required
  (`sslmode=verify-full`), using the CA certificate that DigitalOcean provides for
  the cluster, mounted read-only into the container.
- Connect directly to the cluster's private (VPC) hostname. Don't use the provider's
  PgBouncer connection pool: the service keeps its own pool, and transaction-mode
  pooling adds nothing here.
- `MTL_DATABASE_POOL_SIZE` (default 8). The smallest managed plan allows only a few
  dozen connections (confirm the exact limit in phase 0). Budget them: service 8,
  postgres_exporter 2, dump and restore jobs 2, migrations and operator 2. Keep the
  existing 64-permit semaphore as the admission limit in front of the pool.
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
`seq` columns. Later migrations continue from there. Migrations run as `mtl_owner`,
never as the provider's admin user.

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

## 5. Managed PostgreSQL cluster

- **Plan:** the smallest single-node Managed PostgreSQL plan, in the same region and
  VPC as the app Droplet. Pin the PostgreSQL major version the provider offers, and
  record it in the runbook. Resize later if the metrics call for it.
- **Network:** the only trusted source is the app Droplet (by tag). Clients use the
  private hostname; the public endpoint isn't used.
- **TLS:** required. Clients verify the server with the provider's CA certificate.
- **Roles,** created by an operator with the provider's admin user, whose password
  stays with the operator:
  - `mtl_owner` owns the schema and runs migrations;
  - `mtl_app` reads and writes data, with no DDL;
  - `mtl_audit` is read-only, used by `mtl-audit` and the nightly dump;
  - `mtl_monitor` is used by postgres_exporter, granted `pg_monitor` if the provider
    allows it. Otherwise use a limited set of queries; confirm in phase 0.
- **Maintenance window:** a weekly low-traffic hour, so provider updates happen
  when they hurt least.
- **Durability:** `synchronous_commit` stays on. Settlement durability depends on it.

### Backups and recovery

| Layer | What | Covers |
| --- | --- | --- |
| Provider backups | Daily backups plus point-in-time recovery (about 7 days; confirm retention in phase 0). Restoring creates a new cluster at a chosen moment | RPO ≤ 5 min for most failures |
| Independent dump | Nightly `pg_dump -Fc` as `mtl_audit` from a backup container on the app Droplet, uploaded to a private Cloudflare R2 bucket (free tier, about 10 GB). An R2 lifecycle rule deletes dumps after 30 days | Loss of the cluster or of the provider account's backups; a copy outside DigitalOcean |
| Restore test | Weekly, at night: download the latest dump, restore it into a throwaway, memory-limited PostgreSQL container on the app Droplet, run `mtl-audit check-db`, then delete the container | Proves the dumps are usable |
| Manual drill | Quarterly: restore the cluster to a chosen minute as a new cluster, run `mtl-audit check-db`, record the time taken, delete the copy | Proves RTO ≤ 4 h is real |

The dump and restore jobs push their last success time and result as metrics through
the Alloy agent, so they get alerts. This replaces `deploy/backup.sh` and
`deploy/verify_backup.py`; `restore-check.sh` and `restore-volume.sh` get
PostgreSQL equivalents. The R2 key is scoped to the one bucket, with write and read
only, and lives in a secret file on the app Droplet.

The backup container's scripts and Compose file live in `deploy/database/`. No
credentials go in the repository.

## 6. App Droplet changes

- `compose.production.yaml`: the `mtl` service loses its `/data` volume and joins a
  new `database` network that allows egress. The `backend` network stays
  `internal`. On the host, a `DOCKER-USER` iptables rule allows container egress only
  to the cluster's private address and port, so the service still cannot reach the
  internet.
- New variables are forwarded explicitly and documented, as `AGENTS.md` requires:
  `MTL_DATABASE_URL`, `MTL_DATABASE_POOL_SIZE`, `MTL_METRICS_BIND`, and the CA file
  path. Update `deploy/production.env.example` and `docs/CONFIGURATION.md`.
- A `backup` container (phase 4) on the `database` network plus an egress network
  for R2 runs the nightly dump and weekly restore test. `mtl` itself keeps no
  internet egress.
- The Alloy agent (phase 1b) joins the internal `backend` network to scrape `mtl`
  and an egress network to reach Grafana Cloud. It doesn't publish any port.
- After cutover, the Droplet holds no data, so **turn off DigitalOcean Droplet
  backups** (saves about $3.60/month). Keep them until the SQLite volume's 30-day
  retention ends.

## 7. Monitoring

### Exposing service metrics

`/metrics` stays `404` through nginx. The service has a second listener,
`MTL_METRICS_BIND` (`0.0.0.0:9464` inside the container), reachable only on the
internal `backend` network, where the Alloy agent scrapes it. No metrics port is
published on the host.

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

Everything is collected by one Grafana Alloy container on the app Droplet:

| Source | How |
| --- | --- |
| mtl service | scrape `mtl:9464` on the `backend` network |
| Caddy (edge status codes and latency) | scrape `caddy:9180` on the `proxy` network |
| Host CPU, memory and disk | Alloy's built-in node exporter, reading the host's `/proc`, `/sys` and `/` read-only |
| Containers (memory vs the 512 MB limit, CPU) | a cAdvisor container on the `proxy` network |
| Public `/readyz` over HTTPS, and TLS expiry | Alloy's built-in blackbox exporter |
| postgres_exporter (connections, locks, database size, transaction rates) | phase 4, connecting as `mtl_monitor` |
| Dump and restore-test results | phase 4, pushed by the backup job |

The cluster's own CPU, memory and disk metrics come from DigitalOcean's built-in
monitoring, with its alert policies turned on (see [routing](#alert-routing)).

**Free-tier limits** (confirm in phase 0): about 10,000 active series and 14 days of
retention. Alloy keeps only the metrics the rules and dashboards use (an allowlist
for node and container metrics), which should stay well under 2,000 series. Scrape
every 60 s. If we outgrow the free tier, the same agent can write to a self-hosted
Prometheus instead.

### Alerts (Alertmanager)

| Alert | Condition | Level |
| --- | --- | --- |
| Site down | blackbox `/readyz` failing for 2 min (and UptimeRobot emails on its own) | critical |
| App metrics missing | no `mtl` metrics in Grafana Cloud for 5 min: the Droplet, Docker or Alloy is down | critical |
| Database unreachable | postgres_exporter `pg_up == 0` for 1 min | critical |
| Dump stale | last successful nightly dump older than 26 h | critical |
| Restore test failed | the weekly restore test failed, or hasn't succeeded in 8 days | critical |
| Disk full soon | the Droplet's disk or the cluster's disk above 90% | critical |
| Error rate | 5xx above 2% of requests for 10 min | warning |
| Slow orders | p95 `POST /orders` above 1 s for 10 min | warning |
| Connections high | above 80% of the plan's connection limit | warning |
| Retries climbing | `mtl_db_tx_retries_total` rate above a baseline set in phase 1 | warning |
| Container memory | `mtl` above 90% of its limit for 10 min | warning |
| Disk filling | the Droplet's disk or the cluster's disk above 80% | warning |
| TLS expiry | certificate expires in under 14 days | warning |
| Target down | a Prometheus target down for 5 min | warning |
| Watchdog | always firing; its heartbeat stopping means monitoring is down | watchdog |

### Alert routing

Alert rules and Alertmanager run in Grafana Cloud. The rules are the
Prometheus-format files in `deploy/monitoring/`, tested with `promtool` in CI and
uploaded with `mimirtool` by a sync script. The Alertmanager configuration is
rendered from a template at upload time.

- **Critical:** sent right away to the alerts chat channel and by email to the
  maintainers and the plan owner. Repeats every 4 hours until resolved. Email goes
  through a free SMTP relay tier (for example Brevo or Resend).
- **Warning:** sent to the chat channel only, grouped (`group_wait` 30 s,
  `group_interval` 5 min). Repeats every 24 hours.
- **Watchdog:** the always-firing watchdog goes to healthchecks.io (free) every
  minute. It emails the same people if the heartbeat stops, so a broken alert
  pipeline doesn't look like "no problems".
- **Outside checks:** UptimeRobot (free) checks the public `/readyz` every 5
  minutes and emails on its own. DigitalOcean's alert policies (Droplet and cluster
  CPU, memory and disk) and the billing alert email the account owner.
- No on-call rotation. Whoever sees an alert first acknowledges it in the channel.
- Webhook URLs, SMTP credentials, the heartbeat URL and Grafana Cloud tokens are
  never in the repository: the agent's token is a secret file on the app Droplet,
  and the sync script reads the rest from the operator's environment.

### Grafana

- Dashboards live as JSON in `deploy/monitoring/` and are uploaded by the sync
  script, so they are reviewed like code: Service overview, Hosts and containers,
  Edge, and later PostgreSQL and Backups.
- **Access:** Grafana Cloud's own login. The free tier allows a few users (3 when
  last checked): the two maintainers and the plan owner. Nothing is public.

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
- A monitoring check in CI validates the alert rules (`promtool` rule tests), the
  rendered Alertmanager configuration (`amtool`), the Alloy configuration and the
  Grafana JSON.

## 9. Cutover

Do it in one announced 30-minute maintenance window. The rehearsal will show the
real time, likely a few minutes at today's volume.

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
7. That night, confirm the first nightly dump and restore test succeed.

**Rollback:** until the new version takes its first write, roll back by starting
the previous image on the untouched SQLite volume. After the first write, rolling
back would lose those writes, so the decision point is before step 6. Keep the
SQLite volume and the final backup for 30 days.

## 10. Phases

Each phase is its own issue and PR, following [#32](https://github.com/zaifnatra/solana/issues/32).
Progress is tracked in [#50](https://github.com/zaifnatra/solana/issues/50).

| Phase | Work | Depends on | Done when |
| --- | --- | --- | --- |
| 0. Provision (#42) | Managed PostgreSQL cluster in the app's VPC with the app as its only trusted source; billing alert; free accounts for Grafana Cloud, Cloudflare R2, healthchecks.io, UptimeRobot and an SMTP relay; alerts chat channel. Done by the account owner | none | The cluster exists in the VPC; accounts and the alert channel exist; billing alert set |
| 1a. Service metrics (#43) | Metrics listener and the new service metrics | none (coordinate with #17 on `lib.rs`) | Metrics visible on the private port; nothing new on the public port |
| 1b. Monitoring (#44, revised in #55) | Alloy agent on the app Droplet sending to Grafana Cloud; rules, routing and dashboards synced from `deploy/monitoring/`; CI validation | phase 0 to deploy (the files can be written earlier) | Alerts fire in a drill (stop the service, fill a test disk, stop the heartbeat); dashboards show a week of baseline |
| 2. Split `lib.rs` (#17) | Unchanged | none | Merged |
| 3. PostgreSQL port (#45) | Driver, pool, `SERIALIZABLE` + retry, schema baseline, `seq` ordering, triggers, audit tool, tests in CI | #17 | All existing tests pass on PostgreSQL; the new concurrency tests pass |
| 4. Cluster setup and backups (#46) | Roles, TLS, nightly dump to R2, weekly restore test on the app Droplet, postgres_exporter, first manual PITR drill | phases 0, 1b | A PITR restore to a chosen minute and a dump restore both pass `mtl-audit check-db` |
| 5. Import and rehearsal (#47) | `mtl-import-sqlite`; rehearsal on a production backup copy | phases 3, 4 | Rehearsal verifies every invariant; duration recorded |
| 6. Cutover (#48) | Runbook above | phase 5 | Production on PostgreSQL; SQLite volume retained |
| 7. Clean up (#49) | Turn off Droplet backups once the SQLite volume's retention ends; remove SQLite code and scripts; update `DATABASE.md`, `DEPLOYMENT.md`, `CONFIGURATION.md`, `ARCHITECTURE.md`, `DIGITALOCEAN_PLAN.md`, `AGENTS.md` | phase 6 | Docs describe the real system |

Phases 1a, 1b and 3 can run in parallel. Phase 1b doesn't touch service code.

## 11. Coordination

- **Service files:** phase 3 rewrites storage in every service module. It collides
  with #24, profiles phase 3 (new tables and the next migration), and anything
  touching `service/src/`. Announce it on #32 and agree on a short freeze on new
  SQLite migrations while phase 3 is open. Work that lands first is ported in
  phase 3.
- **Phase 1a** adds a listener in `service/src/main.rs` and request middleware in
  `router()`. Land it before or after #17, not during, and say which on #17.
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
| Cluster failure or provider-side data loss | Provider PITR, plus independent nightly dumps in Cloudflare R2; weekly automated and quarterly manual restore drills. No automatic failover (out of scope) |
| Connection limit of the smallest plan | Fixed connection budget per client; a `Connections high` alert; resize the plan if needed |
| Credentials leak | Secrets only in secret files on the Droplet or the operator's environment; separate roles; a bucket-scoped R2 key; nothing in the repo; the provider admin password stays with the operator |
| Monitoring exposes data | Metrics go to a third party (Grafana Cloud), so labels never include identifiers; nothing is published on the host; Grafana needs a login |
| Free-tier limits or terms change | Stay well under the series limit with allowlists; the agent can switch to a self-hosted Prometheus, and R2 dumps can move to Spaces (about $5) |
| Restore test competes with the service for memory | Runs weekly at night with a memory limit; move it to a CI runner or a temporary Droplet if it ever causes pressure |
| Cost creep | A ceiling of about $30/month, with a billing alert at $30 |

## Decisions

All approved by Derick12345678 on 2026-12-12, from the defaults proposed in
[#39](https://github.com/zaifnatra/solana/issues/39). Decision 3's budget was revised
the same day, from about $45 to about $30, by replacing the monitoring Droplet with
free tiers ([#54](https://github.com/zaifnatra/solana/issues/54)).

| # | Decision | Outcome |
| --- | --- | --- |
| 1 | Move off SQLite, reversing the documented design | Approved |
| 2 | Self-managed PostgreSQL or Managed PostgreSQL | **Managed PostgreSQL**, smallest single-node plan, same region and VPC |
| 3 | Budget, RPO and RTO | **Ceiling about $30/month** (expected about $27), billing alert at $30. Free tiers for monitoring, alerting and off-provider dumps. **RPO ≤ 5 min, RTO ≤ 4 h**, one announced 30-minute cutover window, weekly automated and quarterly manual restore drills |
| 4 | Where alerts go | **Critical** to chat and email, repeating every 4 h. **Warnings** to chat, grouped, repeating every 24 h. An external watchdog heartbeat, an external uptime check, and DigitalOcean's own alert policies as a backup layer ([routing](#alert-routing)) |

### Expected monthly cost

Approximate, from last-known list prices and free-tier terms. Confirm in phase 0.

| Item | About |
| --- | --- |
| App Droplet, 2 GiB (existing) | $12 |
| Managed PostgreSQL, smallest single node | $15 |
| Grafana Cloud, Cloudflare R2, healthchecks.io, UptimeRobot, SMTP relay (free tiers) | $0 |
| **Total** | **about $27** |

Droplet backups (about $3.60) continue until the SQLite volume's 30-day retention
after cutover ends, so the total is briefly about $31.

The cheapest alternative considered was a free hosted PostgreSQL tier instead of
Managed PostgreSQL (about $12 total). It was not chosen: free tiers have small storage
caps, may pause an idle database, and offer short or no point-in-time recovery, which
misses the 5-minute RPO.
