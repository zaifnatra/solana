-- Run as mtl_owner after mtl-migrate, in the dedicated MTL database.
\set ON_ERROR_STOP on
BEGIN;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO mtl_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mtl_audit;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO mtl_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON SEQUENCES TO mtl_audit;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO mtl_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO mtl_audit;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO mtl_app;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO mtl_audit;
-- The application checks schema metadata but must never edit it. Audit and
-- outbox history are append-only at the role boundary as well as via triggers.
REVOKE INSERT, UPDATE, DELETE ON schema_migrations FROM mtl_app;
REVOKE UPDATE, DELETE ON trade_audit FROM mtl_app;
REVOKE UPDATE, DELETE ON trades FROM mtl_app;
REVOKE DELETE ON analytics_outbox FROM mtl_app;
COMMIT;
