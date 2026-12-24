#!/usr/bin/env bash
# Demo after one-time setup: merchant up, agent client hits 402, pays
# via mandate, retries. Setup first (README): npm install +
# bash scripts/deploy-and-proof.sh
# One-time setup first (see README): stellar CLI + cargo + node, npm install,
# bash scripts/deploy-and-proof.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f deployment.json ] || { echo "deployment.json missing — run: bash scripts/deploy-and-proof.sh"; exit 1; }
[ -f .env.local ] || { echo ".env.local missing (agent key) — run: bash scripts/deploy-and-proof.sh"; exit 1; }
set -a; . ./.env.local; set +a

node app/merchant.mjs &
MERCHANT_PID=$!
trap 'kill $MERCHANT_PID 2>/dev/null || true' EXIT
for i in $(seq 1 30); do
  curl -sf http://localhost:8402/health >/dev/null && break
  sleep 0.5
done
node app/agent.mjs
node scripts/refresh-dashboard.mjs || true
