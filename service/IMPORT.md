# SQLite to PostgreSQL import

`mtl-import-sqlite SNAPSHOT.sqlite3` imports a consistent schema-5 SQLite backup
into an **empty, unmigrated PostgreSQL schema**. It performs no production
cutover, grants, service startup, cloud provisioning or source database writes.

**Operational status:** this is preparatory work for issue #47. The rehearsal
against a copy of a production backup, its recorded duration, and issue #46's
backup/PITR prerequisites remain pending. Passing synthetic tests does not satisfy
those gates. Keep the draft PR open until the required evidence is reviewed.

## Build and run a disposable rehearsal

From `service/`, build with the pinned toolchain:

```sh
cargo build --locked --release --bin mtl-import-sqlite --bin mtl-audit
```

Record the reviewed source commit and the SHA-256 of the resulting administrative
binaries. The runtime Dockerfile packages `mtl-import-sqlite`, `mtl-migrate`,
`mtl-audit` and `mtl-service` from the same build. For an image rehearsal, pin the
reviewed image digest and override its default service entrypoint with
`--entrypoint mtl-import-sqlite`, mounting the snapshot and CA read-only and passing
the existing secure operator environment. Do not start the application service
as part of the import. Standalone rehearsal binaries must likewise be commit-pinned.

1. Obtain a consistent backup through SQLite's backup API or the documented
   backup procedure. Copying a live `.sqlite3` file without its WAL is not a backup.
   Use a copy of the verified backup, retain its checksum, and make it read-only.
   The input must already be schema 5; the importer never upgrades it.
2. Provision a **disposable** PostgreSQL database/schema using the owner role.
   Inject `MTL_DATABASE_URL` and `MTL_DATABASE_CA_FILE` through the existing secure
   operator environment. Production-style connections require `sslmode=require`
   and a CA file; hostname/certificate verification is enabled by the connector.
   Never paste credentials into issue comments, shell transcripts or evidence.
3. Run `target/release/mtl-audit check-db /path/to/SNAPSHOT.sqlite3`, then
   `target/release/mtl-import-sqlite /path/to/SNAPSHOT.sqlite3`. The importer
   repeats source audit validation itself before connecting to PostgreSQL.
4. Require exit status 0 and the `Import committed` summary. Retain only its
   counts, aggregate lamport sums and elapsed milliseconds. Check the original
   snapshot checksum again. Run `target/release/mtl-audit check-db` against the
   imported target for an independent post-commit check.
5. Record PostgreSQL version, reviewed artifact identity, source checksum,
   sanitized results and duration in issue #47. Confirm runtime-role grants and
   run the disposable service smoke tests described in the testing guide. The
   production-copy rehearsal must be explicitly authorized and coordinated with
   #46; this document does not perform or approve it.

For a dedicated loopback test cluster only, set
`MTL_ALLOW_INSECURE_LOCAL_DB=1` and use `sslmode=disable` in the connection string.
The importer uses the connection's `current_schema()` and restricts its transaction
search path to that schema. A custom empty schema can therefore be rehearsed
without modifying existing objects in another schema. All tables, sequences and
trigger functions must be absent in the selected namespace.

The eventual operator ordering is **roles → import as owner → grants**. With
#46's role scripts this means `roles.sql`, then this importer, then `grants.sql`.
Do **not** run `mtl-migrate` before importing: its seeded baseline is intentionally
rejected, even when it has no accounts. A normal fresh-install migration and a
SQLite-data import are distinct initialization paths.

## What is verified and preserved

Before connecting to the target, the importer opens SQLite read-only and holds a
single read transaction. It requires exactly schema 5, all expected tables and
columns, successful SQLite integrity and foreign-key checks, valid receipt audit
chains and checked integer accounting. Extra tables or columns fail closed.

The target baseline, all data and identity restarts share one transaction. The
baseline's freshly inserted demo seeds are removed inside that transaction, then
all ten source tables are copied in foreign-key order with streaming binary COPY.
No pre-existing destination data is deleted. Concurrent importers are serialized
by a transaction advisory lock; constraint/DDL conflicts fail the import.

Trade and release SQLite `rowid` values become PostgreSQL `seq` values. Every
application value is preserved: receipt/request JSON bytes, token hashes,
registration JSON, profile text, nullable fields, timestamps, audit hashes, outbox
payloads, delivery state and explicit outbox sequence numbers. Artists are copied
with no featured release first; exact selections are restored after releases exist.
PostgreSQL's artist-ownership trigger rejects invalid selections.

Identity sequences restart above imported maxima using transactional `ALTER`
statements. The outbox also preserves SQLite's AUTOINCREMENT high-water mark after
deleted events, so those sequence numbers cannot be reused. Exhausted signed
64-bit identity ranges fail the entire transaction.

Before commit, the importer recomputes per-table counts and SHA-256 digests of
length-framed, typed row values in deterministic byte order. It verifies the
PostgreSQL audit chains and each account's source/destination audit head. Both
source and destination independently satisfy:

- Issued practice lamports equal account cash plus market reserves plus all
  recorded trade fees, with checked `i128` aggregates.
- Holdings summed by market equal the market's outstanding supply.
- Each reserve equals the shared integer curve's area at that supply.

No JSON is parsed and reserialized during copying. The digest is internal and is
not printed. Output contains only fixed table names, counts, aggregate sums,
timing and a sanitized failure phase; database errors and row values are suppressed.

## Failures and retries

A validation or load failure before commit rolls back schema creation and copied
data together. The source is never modified. Fix the cause and retry against an
empty target; never bypass audit/accounting validation or erase a populated target.
If the network fails **during commit**, the outcome may be unknown. Inspect the
destination and run audit checks before deciding what happened. The importer does
not retry automatically; a rerun refuses a committed or otherwise occupied schema.

The input must contain PostgreSQL-representable schema-5 values. For example,
SQLite text containing NUL bytes cannot be represented as PostgreSQL TEXT. Such a
load fails and rolls back; the importer never silently strips or rewrites bytes.

## Automated verification

With `MTL_TEST_DATABASE_URL` pointing to a dedicated loopback cluster whose role
can create disposable databases, run from `service/`:

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

`tests/postgres_import.rs` exercises exact values and input bytes, receipt/audit
continuity, rowids and outbox high-water marks, custom namespaces, empty snapshots,
multi-batch COPY, invalid schemas/integrity/accounting, target refusal and failures
after copying has begun. Every test database is uniquely named and dropped.
PostgreSQL-dependent cases skip when `MTL_TEST_DATABASE_URL` is absent; the CI
service job supplies it and runs PostgreSQL 18. Local validation uses PostgreSQL
17.9; this does not replace the production-copy rehearsal or version-specific CI.
