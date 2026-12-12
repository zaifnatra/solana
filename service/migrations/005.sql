-- Broker delivery is asynchronous; the payload and receipt commit together.
CREATE TABLE analytics_outbox (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE REFERENCES trades(id),
    schema_version INTEGER NOT NULL CHECK(schema_version = 1),
    event_type TEXT NOT NULL CHECK(event_type = 'trade.executed'),
    occurred_at_ms INTEGER NOT NULL CHECK(occurred_at_ms >= 0),
    payload_json TEXT NOT NULL,
    published_at_ms INTEGER,
    publish_attempts INTEGER NOT NULL DEFAULT 0 CHECK(publish_attempts >= 0)
);
CREATE INDEX analytics_outbox_pending ON analytics_outbox(sequence)
    WHERE published_at_ms IS NULL;
CREATE TRIGGER analytics_outbox_payload_immutable BEFORE UPDATE ON analytics_outbox
WHEN NEW.sequence != OLD.sequence OR NEW.event_id != OLD.event_id
    OR NEW.schema_version != OLD.schema_version
    OR NEW.event_type != OLD.event_type OR NEW.occurred_at_ms != OLD.occurred_at_ms
    OR NEW.payload_json != OLD.payload_json
BEGIN SELECT RAISE(ABORT, 'analytics event payload is immutable'); END;
PRAGMA user_version = 5;
