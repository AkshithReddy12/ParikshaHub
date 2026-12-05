#!/bin/sh
# Nightly logical backup of every service database on the demo instance (ADR-010).
# Cron (as root, in the repo directory):  15 2 * * *  ./deploy/aws/backup-db.sh >> /var/log/ph-backup.log 2>&1
# Dumps go to ./backups/<date>/ph_<service>.sql.gz; the last 7 days are kept. Daily EBS snapshots cover the rest.
set -eu

KEEP_DAYS=7
DIR="backups/$(date -u +%Y-%m-%d)"
SERVICES="gateway application catalog payment allocation admitcard scanning evaluation results notification public_read history"

mkdir -p "$DIR"
chmod 700 backups
for s in $SERVICES; do
  docker compose exec -T postgres sh -c "pg_dump -U \"\$POSTGRES_USER\" --no-owner --format=plain ph_$s" | gzip > "$DIR/ph_$s.sql.gz"
done
find backups -mindepth 1 -maxdepth 1 -type d -mtime +"$KEEP_DAYS" -exec rm -rf {} +
echo "$(date -u +%FT%TZ) backup ok: $DIR"
