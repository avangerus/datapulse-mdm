#!/bin/sh
set -eu

if [ -z "${APP_DB_PASSWORD:-}" ]; then
  echo "APP_DB_PASSWORD is required" >&2
  exit 1
fi

# app_worker authenticates the least-privilege pool for the global cross-tenant pipeline
# functions. It gets its own secret when provided, otherwise it falls back to the app_runtime
# secret so a minimal deployment still boots (distinct secrets are the production posture).
APP_WORKER_PASSWORD="${APP_WORKER_DB_PASSWORD:-$APP_DB_PASSWORD}"

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=runtime_password="$APP_DB_PASSWORD" \
  --set=worker_password="$APP_WORKER_PASSWORD" <<'SQL'
SELECT format('ALTER ROLE app_runtime PASSWORD %L', :'runtime_password') \gexec
SELECT format('ALTER ROLE app_worker PASSWORD %L', :'worker_password') \gexec
SQL

# app_admin is used only by out-of-band role-binding provisioning (never the application),
# so its password is set only when a secret is supplied (e.g. e2e / CI probes).
if [ -n "${APP_ADMIN_DB_PASSWORD:-}" ]; then
  psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=admin_password="$APP_ADMIN_DB_PASSWORD" <<'SQL'
SELECT format('ALTER ROLE app_admin PASSWORD %L', :'admin_password') \gexec
SQL
fi
