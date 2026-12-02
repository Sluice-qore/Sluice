#!/bin/bash
# The operators' keys arrive as SLUICE_KEYS, a base64 tar.gz of their .keys/*.json files, and the
# services' state lives on the volume at /data, so it outlives a restart.
set -euo pipefail

mkdir -p -m 700 /app/.keys
printf '%s' "$SLUICE_KEYS" | base64 -d | tar -xz -C /app/.keys
unset SLUICE_KEYS
mkdir -p /data/state
ln -sfn /data/state /app/.state

cd /app/packages/services
npx tsx src/cli.ts gateway 8080 ../web/dist &
npx tsx src/cli.ts up &
wait -n
exit 1
