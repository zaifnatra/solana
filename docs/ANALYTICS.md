# Analytics with Kafka and Flink

This is the implementation plan for a read-only analytics section. It does not
change the settlement path or claim that paper trades are on-chain trades. The
service has SQLite receipts, audit entries, follows, and releases. Schema 5
also stores a paper-trade outbox; a Kafka relay, broker, Flink job, and analytics
read model are still planned.

## Product contract

The first page should show market trade count, gross volume, fees, buy/sell
counts, current paper supply and reserve, and the time the data was last
updated. Use integer lamports in storage and convert only for display. Show
paper and finalized devnet data in separate views with explicit labels. Do not
add an aggregate that combines their volumes. A blank or stale chart must say
so rather than imply that trading stopped.

The initial route is `/analytics`; it is read-only and may be hidden until the
pipeline and API pass the gates below. Public output is market-level only. Do
not expose account IDs, raw credentials, idempotency keys, order request JSON,
profile biographies, or private artist metadata in Kafka or the public API.
Unique-trader counts need a separate privacy design and are out of the first
release. Follow and release events can support artist engagement later; a
current `follows` row is not historical follow activity.

## Proposed data flow

```mermaid
flowchart LR
    Order[Paper order transaction] --> DB[(SQLite receipts + outbox)]
    DB --> Relay[Outbox relay]
    Relay --> Paper[Kafka paper events]
    Chain[Finalized Solana RPC] --> Indexer[Devnet indexer]
    Indexer --> Devnet[Kafka devnet events]
    Paper --> Flink[Flink window jobs]
    Devnet --> Flink
    Flink --> Aggregates[Kafka aggregate upserts]
    Aggregates --> Materializer[Read-model materializer]
    Materializer --> ReadModel[(Analytics store)]
    ReadModel --> API[Read-only analytics API]
    API --> Page[Analytics page]
```

The service's SQLite transaction remains the authority for paper settlement.
Write one immutable outbox payload in the **same** `IMMEDIATE` transaction as a
new trade receipt and audit entry. A replay of an existing exact-body
idempotency key must return the old receipt without a second event. The relay
runs outside the request path and publishes committed rows to Kafka; Kafka or
Flink outages must never stop orders. Relay acknowledgement happens only after
the broker confirms the write. A crash between publish and acknowledgement can
republish the event, so downstream consumers deduplicate by `event_id`.

The devnet source starts only after a deployed program and manifest have been
verified. It scans **finalized** transactions for this program, decodes the
existing `TradeExecuted` event, and stores a durable signature/slot cursor.
Historical catch-up must page through signatures, fetch transactions, detect
gaps, and replay from the last safe cursor. The event identity is
`cluster + program_id + signature + event_index`; an RPC retry must not count a
trade twice. An archive-capable RPC is required for backfill beyond ordinary
provider history. The chain stays authoritative; paper receipts never become
chain receipts.

## Event and aggregate contracts

Use versioned JSON initially; validate payloads before the relay publishes and
before Flink consumes them. Reject unknown major versions to a monitored dead
letter topic, without discarding source rows. Schema fields below are required:

| Field | Meaning |
| --- | --- |
| `event_id` | Stable UUID from a committed paper outbox row, or deterministic chain identity |
| `schema_version` | Integer, starting at `1` |
| `source` | `paper` or `solana_devnet` |
| `type` | `trade.executed` initially; add social events only with their own schema |
| `market` | Paper symbol or verified mint address, with a separate display mapping |
| `occurred_at_ms` | Settlement time recorded with the paper transaction, finalized block time when available for devnet |
| `quantity`, `gross_lamports`, `fee_lamports`, `total_lamports` | Decimal strings for lossless cross-language integer handling |
| `side` | `buy` or `sell` |
| `supply_after` | Whole-token count as a decimal string |

Paper `event_id` should derive from the receipt ID, so an old receipt can be
backfilled without generating a new identity. Devnet payloads additionally
carry `cluster`, `program_id`, `signature`, `slot`, and `event_index`.
`occurred_at_ms` can be null for a devnet transaction without block time; use
an explicit ingestion-time fallback and label that window. Include no signer
key in public aggregates. Keep topic keys as `source + market` for per-market
ordering; deduplication still uses the event identity.

Proposed topics: `mtl.paper.events.v1`, `mtl.devnet.events.v1`,
`mtl.analytics.market_1m.v1`, `mtl.analytics.market_1h.v1`, and a monitored
`mtl.analytics.dead_letter.v1`. Aggregate records are keyed by
`source + market + UTC window start` and carry revision/upsert semantics, not
append-only totals. Retention must cover the maximum outage and replay window;
document an explicit rebuild from SQLite receipts and finalized chain history.

Flink should deduplicate by `event_id`, use event time and watermarks, and emit
one-minute and one-hour per-market aggregates. Define allowed lateness and
correction behavior before exposing a window as final. Retain deduplication
state for at least the bounded replay horizon; a full historical rebuild starts
from empty Flink state and replays source events from the beginning. Checkpoint state and
source offsets to durable storage. If aggregate output uses a Kafka
exactly-once sink, enable checkpointing, a transactional ID prefix, and
`read_committed` on the materializer. The materializer must upsert by the
aggregate key and revision so duplicate delivery cannot increase totals.
Avoid claiming end-to-end exactly-once while the SQLite-to-Kafka relay is
at-least-once; the observable guarantee is idempotent final aggregates.

## Implementation PRs

| Slice | Change | Acceptance gate |
| --- | --- | --- |
| 1. Paper event source | Add a numbered SQLite migration, same-transaction outbox writes for new trades, a bounded relay, replay CLI, and event schema fixtures. | Old databases migrate without changing receipts or audit hashes; failed Kafka publishes retry; exact-body order retries publish once logically; a broker outage leaves order latency and success unchanged. |
| 2. Local stream stack | Pin compatible Kafka, Flink, and connector versions; add an **optional** Docker Compose profile, topic initialization, durable checkpoint storage, and a deterministic Flink job. | Restart broker/job mid-stream, replay duplicate events, and compare every window with a direct SQL oracle over committed receipts. |
| 3. Read model and page | Materialize aggregate upserts in a separate analytics store, add bounded read-only API queries and `/analytics` with freshness/error states. | No credentials in responses; UTC windows and lamport formatting match fixtures; stale stream is visible; disabled pipeline does not affect `/readyz` or trading. |
| 4. Finalized devnet source | Add program/manifest-bound indexer, durable cursor, gap alarms, and historical backfill. | Replayed finalized signatures produce the same aggregates; a simulated RPC outage and duplicate page do not lose or double-count trades; paper and devnet remain separate. |
| 5. Social metrics | Add event capture for follows, unfollows, and releases only after privacy and backfill rules are settled. | Current follow count and activity count have distinct definitions; no profile text enters public topics. |

Each slice should be a separate PR so schema, stream processing, UI, and chain
indexing can be reviewed and rolled back independently. Do not run Kafka and
Flink in the existing production service container or make them required for
the present single-host paper deployment. Confirm CPU, memory, disk, topic
retention, backup, TLS/authentication, and connector compatibility with the
actual deployment environment before enabling the optional stack.

## Operations and release gate

- Monitor outbox oldest unpublished age and count, Kafka publish errors and
  consumer lag, Flink checkpoint age/failures, dead-letter count, read-model
  freshness, and devnet cursor gap/lag.
- Keep outbox rows until the published event is safely outside the replay and
  backup window. The payload must be immutable even if delivery state changes.
- Run a backfill rehearsal and compare market totals with SQLite receipts before
  showing paper metrics to users. Compare devnet counts with finalized
  transaction scans before enabling the devnet view.
- Rehearse restoring Kafka topics, Flink state, and the read model without
  changing the authoritative SQLite database or the chain.
- Freeze and test a compatibility matrix for the exact Flink runtime, Kafka
  connector artifact, broker, and sink versions before implementation. Do not
  infer compatibility from a generic `latest` image tag.

References: [Flink connector guarantees](https://nightlies.apache.org/flink/flink-docs-stable/docs/connectors/table/overview/),
[Flink Kafka sink and watermarks](https://nightlies.apache.org/flink/flink-docs-stable/docs/connectors/table/kafka/),
[Flink checkpoint storage](https://nightlies.apache.org/flink/flink-docs-stable/docs/dev/datastream/fault-tolerance/checkpointing/),
[Kafka producer idempotence](https://kafka.apache.org/43/configuration/producer-configs/),
[Solana signature pagination](https://solana.com/developers/docs/rpc/http/getsignaturesforaddress).
