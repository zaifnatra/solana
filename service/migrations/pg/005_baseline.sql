-- PostgreSQL baseline equivalent to SQLite schema 5. A new PostgreSQL database
-- starts at version 5; the importer preserves legacy rowids in the seq columns.
CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY CHECK (version > 0),
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    cash BIGINT NOT NULL CHECK (cash >= 0),
    created_at BIGINT NOT NULL
);
CREATE TABLE markets (
    symbol TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    genre TEXT NOT NULL,
    supply BIGINT NOT NULL DEFAULT 0 CHECK (supply BETWEEN 0 AND 100000),
    reserve BIGINT NOT NULL DEFAULT 0 CHECK (reserve >= 0)
);
CREATE TABLE holdings (
    account_id TEXT NOT NULL REFERENCES accounts(id),
    symbol TEXT NOT NULL REFERENCES markets(symbol),
    quantity BIGINT NOT NULL CHECK (quantity >= 0),
    PRIMARY KEY (account_id, symbol)
);
CREATE TABLE trades (
    id TEXT PRIMARY KEY,
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    idempotency_key TEXT NOT NULL,
    request_json TEXT NOT NULL,
    symbol TEXT NOT NULL REFERENCES markets(symbol),
    side TEXT NOT NULL CHECK (side IN ('buy', 'sell')),
    quantity BIGINT NOT NULL CHECK (quantity > 0),
    gross_lamports BIGINT NOT NULL CHECK (gross_lamports > 0),
    fee_lamports BIGINT NOT NULL CHECK (fee_lamports >= 0),
    total_lamports BIGINT NOT NULL CHECK (total_lamports > 0),
    created_at BIGINT NOT NULL,
    UNIQUE (account_id, idempotency_key)
);
CREATE INDEX trades_account_time ON trades(account_id, created_at DESC);

CREATE TABLE profiles (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id),
    display_name TEXT NOT NULL DEFAULT 'New supporter' CHECK (length(display_name) BETWEEN 1 AND 80),
    bio TEXT NOT NULL DEFAULT '' CHECK (length(bio) <= 500)
);
CREATE TABLE artists (
    symbol TEXT PRIMARY KEY REFERENCES markets(symbol),
    owner_id TEXT UNIQUE REFERENCES accounts(id),
    username TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    bio TEXT NOT NULL DEFAULT '',
    image_url TEXT NOT NULL,
    website_url TEXT NOT NULL DEFAULT '',
    music_url TEXT NOT NULL DEFAULT '',
    is_demo BOOLEAN NOT NULL DEFAULT FALSE,
    registration_json TEXT,
    created_at BIGINT NOT NULL
);
CREATE TABLE follows (
    account_id TEXT NOT NULL REFERENCES accounts(id),
    symbol TEXT NOT NULL REFERENCES artists(symbol),
    created_at BIGINT NOT NULL,
    PRIMARY KEY (account_id, symbol)
);
CREATE INDEX follows_symbol ON follows(symbol);
CREATE TABLE releases (
    id TEXT PRIMARY KEY,
    seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    symbol TEXT NOT NULL REFERENCES artists(symbol),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
    description TEXT NOT NULL CHECK (length(description) <= 1200),
    preview_url TEXT NOT NULL DEFAULT '',
    created_at BIGINT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_json TEXT NOT NULL,
    UNIQUE (symbol, idempotency_key)
);
CREATE INDEX releases_symbol_time ON releases(symbol, created_at DESC);
ALTER TABLE artists ADD COLUMN featured_release_id TEXT REFERENCES releases(id);

CREATE TABLE trade_audit (
    account_id TEXT NOT NULL REFERENCES accounts(id),
    sequence BIGINT NOT NULL CHECK (sequence > 0),
    trade_id TEXT NOT NULL UNIQUE REFERENCES trades(id),
    previous_hash TEXT NOT NULL CHECK (length(previous_hash) = 64),
    entry_hash TEXT NOT NULL CHECK (length(entry_hash) = 64),
    PRIMARY KEY (account_id, sequence)
);
CREATE FUNCTION reject_trade_audit_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit entries are append-only';
END;
$$;
CREATE TRIGGER trade_audit_no_update BEFORE UPDATE ON trade_audit
    FOR EACH ROW EXECUTE FUNCTION reject_trade_audit_mutation();
CREATE TRIGGER trade_audit_no_delete BEFORE DELETE ON trade_audit
    FOR EACH ROW EXECUTE FUNCTION reject_trade_audit_mutation();

CREATE FUNCTION check_featured_release() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.featured_release_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM releases WHERE id = NEW.featured_release_id AND symbol = NEW.symbol
    ) THEN
        RAISE EXCEPTION 'featured release must belong to this artist';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER artist_feature_belongs_to_artist
    BEFORE INSERT OR UPDATE OF featured_release_id ON artists
    FOR EACH ROW EXECUTE FUNCTION check_featured_release();

CREATE TABLE analytics_outbox (
    sequence BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE REFERENCES trades(id),
    schema_version INTEGER NOT NULL CHECK (schema_version = 1),
    event_type TEXT NOT NULL CHECK (event_type = 'trade.executed'),
    occurred_at_ms BIGINT NOT NULL CHECK (occurred_at_ms >= 0),
    payload_json TEXT NOT NULL,
    published_at_ms BIGINT,
    publish_attempts INTEGER NOT NULL DEFAULT 0 CHECK (publish_attempts >= 0)
);
CREATE INDEX analytics_outbox_pending ON analytics_outbox(sequence)
    WHERE published_at_ms IS NULL;
CREATE FUNCTION check_analytics_payload_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.sequence, NEW.event_id, NEW.schema_version, NEW.event_type,
        NEW.occurred_at_ms, NEW.payload_json)
       IS DISTINCT FROM
       (OLD.sequence, OLD.event_id, OLD.schema_version, OLD.event_type,
        OLD.occurred_at_ms, OLD.payload_json) THEN
        RAISE EXCEPTION 'analytics event payload is immutable';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER analytics_outbox_payload_immutable BEFORE UPDATE ON analytics_outbox
    FOR EACH ROW EXECUTE FUNCTION check_analytics_payload_immutable();

INSERT INTO markets(symbol, name, genre) VALUES
    ('ECHO', 'Echo District', 'Electronic'),
    ('NOVA', 'Nova Collective', 'Alternative'),
    ('MUSE', 'Midnight Muse', 'Jazz'),
    ('KINJI', 'Kinji', 'Rap'),
    ('KAYTRA', 'Kaytranada', 'House'),
    ('LEAN', 'Yung Lean', 'Hip Hop'),
    ('TECCA', 'lil tecca', 'Hip Hop'),
    ('BLUE', 'Blue Note', 'Jazz');
INSERT INTO artists(symbol, username, description, bio, image_url, is_demo, created_at) VALUES
    ('KINJI', '@neo_beat', 'Montreal rapper blending bilingual energy', 'Demo artist profile from the original MTL showcase. This paper market is not issued or endorsed by the featured artist.', '/images/artist_1.webp', TRUE, 0),
    ('KAYTRA', '@velvet_soul', 'Montreal producer blending house, hip-hop, soul', 'Demo artist profile from the original MTL showcase. This paper market is not issued or endorsed by the featured artist.', '/images/artist_2.webp', TRUE, 0),
    ('LEAN', '@city_flow', 'Cloud rap pioneer, melancholic internet aesthetics', 'Demo artist profile from the original MTL showcase. This paper market is not issued or endorsed by the featured artist.', '/images/artist_3.webp', TRUE, 0),
    ('TECCA', '@vibe_queen', 'Melodic hitmaker with youthful, catchy hooks', 'Demo artist profile from the original MTL showcase. This paper market is not issued or endorsed by the featured artist.', '/images/artist_4.webp', TRUE, 0),
    ('BLUE', '@blue_sax', 'Smooth jazz fusion in a smoky atmosphere.', 'Fictional demo artist from the original MTL showcase. All trades use practice funds.', '/images/artist_5.webp', TRUE, 0);

INSERT INTO schema_migrations(version) VALUES (5);
