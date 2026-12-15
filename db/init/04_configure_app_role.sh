#!/bin/sh
set -eu

# Runs inside the official pgvector/pgvector:pg16 entrypoint AFTER 001, 002, 003 SQL migrations.
# Configures the non-superuser NOBYPASSRLS runtime role `meridian_app` with the password supplied
# via POSTGRES_APP_PASSWORD (never hardcoded in SQL or docker-compose.yml).

if [ -z "${POSTGRES_APP_PASSWORD:-}" ]; then
  echo "ERROR: POSTGRES_APP_PASSWORD must be set in .env before initializing PostgreSQL." >&2
  exit 1
fi

ESCAPED_PWD=$(printf "%s" "$POSTGRES_APP_PASSWORD" | sed "s/'/''/g")

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-EOSQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meridian_app') THEN
      CREATE ROLE meridian_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
  END
  \$\$;
  ALTER ROLE meridian_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD '${ESCAPED_PWD}';
  GRANT USAGE ON SCHEMA public TO meridian_app;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO meridian_app;
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO meridian_app;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO meridian_app;
EOSQL

echo "Configured non-superuser NOBYPASSRLS role 'meridian_app' cleanly."
