#!/usr/bin/env bash
# Deploy Leash402 to Stellar testnet, run the full proof flow, then set up
# a second live demo mandate. Testnet only: identities are generated
# locally and friendbot-funded; secrets stay in the stellar CLI config
# and a gitignored .env.local, never printed.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
NET=testnet

for who in leash-owner leash-agent leash-merchant leash-stranger; do
  stellar keys generate "$who" --network $NET --overwrite >/dev/null 2>&1
  addr=$(stellar keys address "$who")
  # Friendbot via curl (CLI --fund can fail silently behind proxies).
  curl -sf -m 30 "https://friendbot.stellar.org/?addr=$addr" >/dev/null || true
  echo "$who: $addr"
done
sleep 5
export OWNER_ADDR=$(stellar keys address leash-owner)
export AGENT_ADDR=$(stellar keys address leash-agent)
export MERCHANT_ADDR=$(stellar keys address leash-merchant)
export STRANGER_ADDR=$(stellar keys address leash-stranger)
OWNER_SECRET=$(stellar keys secret leash-owner); export OWNER_SECRET
AGENT_SECRET=$(stellar keys secret leash-agent); export AGENT_SECRET

stellar contract build --package leash402
WASM=target/wasm32v1-none/release/leash402.wasm

# Deploy via the JS SDK: the stellar CLI's HTTP client cannot reach RPC
# through some proxies (client error (Connect)); Node can.
deploy() {
  WASM_PATH="$WASM" node scripts/deploy.mjs
}

echo "== deploying proof mandate (constructor init, 7-day expiry) =="
export EXPIRY_UNIX=$(( $(date +%s) + 7 * 24 * 3600 ))
export DEPLOY_JSON=/tmp/leash402-proof-deploy.json
export CONTRACT_ID=$(deploy)
echo "proof mandate: $CONTRACT_ID"
node scripts/proof.mjs

echo "== deploying live demo mandate (constructor init, 30-day expiry) =="
export EXPIRY_UNIX=$(( $(date +%s) + 30 * 24 * 3600 ))
export DEPLOY_JSON=/tmp/leash402-demo-deploy.json
export CONTRACT_ID=$(deploy)
echo "demo mandate: $CONTRACT_ID"
node scripts/setup-demo.mjs

# Agent key for scripts/demo.sh (testnet only, gitignored).
umask 077
printf 'AGENT_SECRET=%s\n' "$AGENT_SECRET" > .env.local
echo "done. deployment.json + TESTNET_PROOF.json + dashboard/data.json written."
