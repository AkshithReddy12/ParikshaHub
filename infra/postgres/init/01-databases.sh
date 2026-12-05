#!/bin/sh
# One database and one login role per service (ADR-002). A role can connect only to its own database,
# so "no service reads another's database" is enforced by Postgres, not by convention.
# Passwords are local demo values; a real deployment injects them from its secret store.
set -eu

SERVICES="gateway application catalog payment allocation admitcard scanning evaluation results notification public_read history"

for s in $SERVICES; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres <<SQL
CREATE ROLE ph_${s} LOGIN PASSWORD 'ph_${s}_local_only';
CREATE DATABASE ph_${s} OWNER ph_${s};
REVOKE CONNECT ON DATABASE ph_${s} FROM PUBLIC;
GRANT CONNECT ON DATABASE ph_${s} TO ph_${s};
SQL
done
