#!/bin/sh
# Creates every bucket in data-model.md §13 that does not exist yet. Idempotent; run on every start.
set -eu
MASTER="${SEAWEED_MASTER:-objectstore:9333}"
BUCKETS="ph-application ph-cards ph-scanning ph-allocation ph-evaluation ph-results ph-notification"

existing=$(echo "s3.bucket.list" | weed shell -master="$MASTER" 2>/dev/null || true)
for b in $BUCKETS; do
  if echo "$existing" | grep -q "^  $b\b"; then
    echo "bucket $b exists"
  else
    echo "s3.bucket.create -name $b" | weed shell -master="$MASTER"
    echo "bucket $b created"
  fi
done
