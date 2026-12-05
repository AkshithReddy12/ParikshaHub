#!/bin/sh
# ParikshaHub on Amazon RDS: one database, one schema and one login role per service (ADR-002).
# Run once from the EC2 instance as the RDS master user:
#   RDS_ADMIN_URL=postgres://master:...@host:5432/postgres ./rds-init.sh
# Each service password is read from SSM Parameter Store (/parikshahub/db/<service>); none is stored in the repo.
set -eu

SERVICES="gateway application catalog payment allocation admitcard scanning evaluation results notification public_read history"
DB_URL_APP=$(printf '%s' "$RDS_ADMIN_URL" | sed 's#/[^/]*$#/parikshahub#')

psql "$RDS_ADMIN_URL" -v ON_ERROR_STOP=1 -tc "SELECT 1 FROM pg_database WHERE datname = 'parikshahub'" | grep -q 1 \
  || psql "$RDS_ADMIN_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE parikshahub"

psql "$DB_URL_APP" -v ON_ERROR_STOP=1 -c "REVOKE ALL ON SCHEMA public FROM PUBLIC; REVOKE ALL ON DATABASE parikshahub FROM PUBLIC;"

for s in $SERVICES; do
  pw=$(aws ssm get-parameter --with-decryption --name "/parikshahub/db/$s" --query Parameter.Value --output text)
  psql "$DB_URL_APP" -v ON_ERROR_STOP=1 -v role="ph_$s" -v schema="$s" -v pw="$pw" <<'SQL'
SELECT NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role') AS create_role \gset
\if :create_role
  CREATE ROLE :"role" LOGIN PASSWORD :'pw';
\else
  ALTER ROLE :"role" PASSWORD :'pw';
\endif
GRANT CONNECT ON DATABASE parikshahub TO :"role";
CREATE SCHEMA IF NOT EXISTS :"schema" AUTHORIZATION :"role";
ALTER ROLE :"role" SET search_path = :"schema";
SQL
done
echo "RDS initialised: one schema and role per service."
