#!/usr/bin/env bash
# Creates the production stack's two databases, their owners and identity-api's login, and sets their
# passwords (docs/go-live.md, step 4). Safe to run again: it creates what is missing and sets the
# passwords it is given. The four vendor logins come later, from `vendor_api.cli db-logins`.
# Runs as the Postgres superuser: PGHOST (default postgres) and POSTGRES_PASSWORD.
set -euo pipefail

fail() {
  echo "db-setup: $*" >&2
  exit 1
}

# Every database password of the stack is checked here, before anything is changed: they all go into
# URLs, and a shared one would let one process sign in as another.
declare -A seen=()
for name in POSTGRES_PASSWORD IDENTITY_OWNER_DB_PASSWORD IDENTITY_APP_DB_PASSWORD \
  VENDOR_OWNER_DB_PASSWORD VENDOR_SELLER_DB_PASSWORD VENDOR_ADMIN_DB_PASSWORD \
  VENDOR_WORKER_DB_PASSWORD VENDOR_RECEIVER_DB_PASSWORD; do
  value="${!name-}"
  [[ ${#value} -ge 16 ]] || fail "$name must be at least 16 characters (openssl rand -hex 24)"
  [[ $value =~ ^[A-Za-z0-9._~-]+$ ]] || fail "$name may only hold letters, digits and - . _ ~ (it goes into a database URL)"
  [[ -z ${seen[$value]-} ]] || fail "$name is the same as ${seen[$value]}: give each its own password"
  seen[$value]=$name
done

PGPASSWORD="$POSTGRES_PASSWORD" psql --no-password -X -q -v ON_ERROR_STOP=1 \
  -h "${PGHOST:-postgres}" -U "${PGUSER:-postgres}" -d postgres <<'SQL'
-- A statement that fails is written to the server's log with its text: not here, it holds passwords.
SET log_statement = 'none';
SET log_min_error_statement = 'panic';
\getenv identity_owner_password IDENTITY_OWNER_DB_PASSWORD
\getenv identity_app_password IDENTITY_APP_DB_PASSWORD
\getenv vendor_owner_password VENDOR_OWNER_DB_PASSWORD

SELECT format('CREATE ROLE %I LOGIN', name)
FROM unnest(ARRAY['identity_owner', 'identity_app', 'vendor_owner']) AS name
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = name)
\gexec

ALTER ROLE identity_owner WITH LOGIN PASSWORD :'identity_owner_password';
ALTER ROLE identity_app WITH LOGIN PASSWORD :'identity_app_password';
-- The vendor migrations make the apps' group roles, and db-logins their logins (ADR 0011).
ALTER ROLE vendor_owner WITH LOGIN CREATEROLE PASSWORD :'vendor_owner_password';

SELECT format('CREATE DATABASE %I OWNER %I', db, owner)
FROM (VALUES ('identity', 'identity_owner'), ('vendor', 'vendor_owner')) AS wanted (db, owner)
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = db)
\gexec

-- Only identity-api's own logins may connect to the admin accounts.
REVOKE CONNECT, TEMPORARY ON DATABASE identity FROM PUBLIC;
GRANT CONNECT ON DATABASE identity TO identity_app;
SQL

echo "db-setup: the identity and vendor databases and their logins are ready."
