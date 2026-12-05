#!/bin/sh
# One database and one login role per service (ADR-002). A role can connect only to its own database,
# so "no service reads another's database" is enforced by Postgres, not by convention.
# Passwords are local demo values; a real deployment injects them from its secret store.
#
# Idempotent: runs on the first start of an empty volume (docker-entrypoint-initdb.d) and again on
# every `pnpm run up` (the postgres-init service), so a service added later gets its database
# without wiping the volume.
set -eu

SERVICES="gateway application catalog payment allocation admitcard scanning evaluation results notification public_read history echo"

for s in $SERVICES; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', 'ph_${s}', 'ph_${s}_local_only')
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ph_${s}')\gexec
SELECT format('CREATE DATABASE %I OWNER %I', 'ph_${s}', 'ph_${s}')
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'ph_${s}')\gexec
REVOKE CONNECT ON DATABASE ph_${s} FROM PUBLIC;
GRANT CONNECT ON DATABASE ph_${s} TO ph_${s};
SQL
done
