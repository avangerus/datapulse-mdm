#!/bin/sh
set -eu

if [ -z "${APP_DB_PASSWORD:-}" ]; then
  echo "APP_DB_PASSWORD is required" >&2
  exit 1
fi

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set=runtime_password="$APP_DB_PASSWORD" <<'SQL'
SELECT format('ALTER ROLE app_runtime PASSWORD %L', :'runtime_password') \gexec
SQL

