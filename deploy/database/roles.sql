-- Run as the provider administrator in the dedicated MTL database, before the
-- owner applies schema 5. Passwords are set interactively with psql \password.
-- No passwords, database names or credentials are embedded in this file.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mtl_owner') THEN
        CREATE ROLE mtl_owner LOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mtl_app') THEN
        CREATE ROLE mtl_app LOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mtl_audit') THEN
        CREATE ROLE mtl_audit LOGIN;
    END IF;
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='mtl_monitor') THEN
        CREATE ROLE mtl_monitor LOGIN;
    END IF;
    IF EXISTS (SELECT FROM pg_roles WHERE rolname IN ('mtl_owner','mtl_app','mtl_audit','mtl_monitor')
               AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) THEN
        RAISE EXCEPTION 'existing MTL role has elevated privileges; operator review required';
    END IF;
END $$;
-- Managed administrators are not superusers. New roles already default to no
-- elevated attributes; validate existing roles rather than attempting ALTER of
-- replication/bypass-RLS flags that only a superuser can change.
ALTER ROLE mtl_app CONNECTION LIMIT 8;
ALTER ROLE mtl_audit CONNECTION LIMIT 2;
ALTER ROLE mtl_monitor CONNECTION LIMIT 2;
ALTER ROLE mtl_audit SET default_transaction_read_only=on;
ALTER ROLE mtl_monitor SET default_transaction_read_only=on;
ALTER ROLE mtl_app SET synchronous_commit=on;
ALTER ROLE mtl_owner SET search_path=public;
ALTER ROLE mtl_app SET search_path=public;
ALTER ROLE mtl_audit SET search_path=public;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO mtl_owner;
GRANT USAGE ON SCHEMA public TO mtl_app, mtl_audit;
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database()) \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO mtl_owner,mtl_app,mtl_audit,mtl_monitor', current_database()) \gexec
COMMIT;

-- Optional: run GRANT pg_monitor TO mtl_monitor if the provider permits it.
-- The bounded exporter query shipped here only reads counts and settings visible
-- to ordinary login roles, so a rejected pg_monitor grant does not block it.
