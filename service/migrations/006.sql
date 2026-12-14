CREATE INDEX trades_symbol_time ON trades(symbol, created_at);
PRAGMA user_version = 6;
