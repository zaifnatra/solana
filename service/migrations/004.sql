-- Featuring a release changes presentation only, never market identity or balances.
ALTER TABLE artists ADD COLUMN featured_release_id TEXT REFERENCES releases(id);
CREATE TRIGGER artist_feature_belongs_to_artist BEFORE UPDATE OF featured_release_id ON artists
WHEN NEW.featured_release_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM releases WHERE id=NEW.featured_release_id AND symbol=NEW.symbol
)
BEGIN SELECT RAISE(ABORT, 'featured release must belong to this artist'); END;
PRAGMA user_version = 4;
