# SQLite storage

The paper service owns one SQLite database. Schema source is
`service/migrations/001.sql` through `005.sql`; migrations are embedded at compile
time. There is no Prisma, Supabase, ORM migration CLI or external database server.

## Tables and relationships

| Table | Identity and relationships | Responsibility |
| --- | --- | --- |
| `accounts` | UUID `id`; unique SHA-256 `token_hash` | Cash and account creation time; raw bearer tokens are never stored |
| `markets` | `symbol` primary key | Name, genre, curve supply and reserve |
| `holdings` | `(account_id, symbol)` primary key; references accounts/markets | Whole-token balances, including possible zero-quantity rows |
| `trades` | UUID `id`; references accounts/markets; unique `(account_id, idempotency_key)` | Committed receipt, normalized serialized request, fees and time |
| `profiles` | `account_id` primary/foreign key | Display name and supporter biography |
| `artists` | `symbol` primary/foreign key to markets; unique nullable `owner_id` to accounts | Creator metadata; username unique; normalized registration JSON supports retry recovery |
| `follows` | `(account_id, symbol)` primary key to accounts/artists | Current follow set, not an activity log |
| `releases` | UUID `id`; artist symbol foreign key; unique `(symbol, idempotency_key)` | Creator-authored release updates and their retry payloads |
| `trade_audit` | `(account_id, sequence)` primary key; unique trade foreign key | Ordered per-account receipt hashes and predecessors |
| `analytics_outbox` | Monotonic sequence; unique `event_id` references trades | Private, market-level paper event payloads and future broker delivery state |

An account has one profile, many holdings/trades/follows and at most one owned
artist. Each artist has one market, many followers and releases. Markets need not
have an artist row: legacy ECHO/MUSE/NOVA markets remain valid traded assets.
Seeded showcase artists have `owner_id = NULL` and cannot be claimed through the API.
Foreign keys have no cascading delete behavior. There is no account deletion API.

## Migration and startup lifecycle

`AppState::open` opens the file, enables WAL, foreign keys, FULL synchronous writes
and a five-second busy timeout, then takes one `IMMEDIATE` transaction:

1. Read `PRAGMA user_version`; reject versions newer than 6.
2. Apply missing migrations in order: v1 trading tables and legacy markets; v2
   profiles/social tables and separately named showcase markets; v3 audit journal.
3. Backfill v3 receipt chains in trade insertion order when upgrading older data.
4. Add v4 artist featuring and v5 analytics outbox. Backfill one v5 event per
   historical receipt in insertion order, without modifying the receipt or hash.
   Add the v6 `trades_symbol_time` index on `trades(symbol, created_at)`.
5. Verify audit consistency, then commit and allow the HTTP listener to start.

A failed migration/check rolls back the transaction and prevents startup. Existing
cash, holdings, asset identities and receipts are preserved; v3 only baselines
historical receipts, and cannot authenticate modifications predating that baseline.
See [audit limits](BLOCKCHAIN_COVERAGE.md) and [rollback](DEPLOYMENT.md#upgrade-and-rollback).

### Adding a migration

A schema change is a new file, `service/migrations/NNN.sql`, using the next free
number. Several places name the schema version, and all of them must move together:

1. The file ends with exactly one `PRAGMA user_version = NNN;`.
2. `AppState::open` (`service/src/lib.rs`) applies it in a new `if version < NNN`
   step, and its newer-schema guard rejects anything above `NNN`.
3. `audit::check_database` (`service/src/audit.rs`) and `mtl-audit export`
   (`service/src/bin/mtl-audit.rs`) accept `NNN`.

`service/tests/migrations.rs` reads the migrations folder and fails if a number is
skipped or repeated, a file sets the wrong version, any step above is missing, or
an older database no longer upgrades. It does not replace a feature's own upgrade
test, which should show that existing data survives the new migration.

Several branches can add a schema change at once. Pick the next free number when
you open the PR, and recheck it after every rebase. If another migration with that
number merged first, renumber yours, including its `user_version` and every step
above. Do not edit a deployed migration or lower `user_version` to bypass
incompatibility.

## Invariants and derived data

All amounts are integer lamports or whole tokens. Checked Rust arithmetic and SQL
constraints protect nonnegative cash/reserves/holdings and market supply bounds.
Settlement updates account cash, holdings, market supply/reserve, receipt, audit
entry and outbox event in one transaction. Trades use account-scoped exact-body
idempotency; a retry returns the existing receipt without a second event.

- Each market's reserve is the shared curve's area from zero to supply.
- Aggregate holdings equal market supply.
- Issued practice SOL equals account cash + reserves + recorded fees.
- Each trade has one hash-linked audit entry. Triggers reject journal updates/deletes.
- Each trade has one private outbox event. Updates cannot change its payload;
  only delivery metadata may change. Kafka delivery is not part of this schema
  change.

The audit startup check verifies receipt chains; it is not a substitute for all
accounting checks performed by tests and backup verification. A database owner can
remove SQL triggers and rewrite history; retain external checkpoints to detect
recomputed chains.

Portfolio cost basis is derived from **all** receipts in SQLite `rowid` order,
not the latest-100 history response. Same-second trades retain insertion order.
Partial sells allocate floor-rounded average cost; a full exit consumes the
remaining basis. Incomplete legacy history yields null basis/returns rather than
inventing profit. See [portfolio API](API.md#portfolio-performance).

## Storage operations

Keep one application instance on local durable storage. A mutex serializes access
to one connection; WAL does not make this a multi-replica service. Back up using
SQLite's online backup API and the supplied [recovery tools](DEPLOYMENT.md#backup-and-recovery).
Copying only a live `.sqlite3` file can omit WAL contents. Keep databases and backups
private even though the server stores bearer-token hashes rather than raw tokens.
