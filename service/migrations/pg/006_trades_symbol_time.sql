CREATE INDEX trades_symbol_time ON trades(symbol, created_at);
INSERT INTO schema_migrations(version) VALUES (6);
