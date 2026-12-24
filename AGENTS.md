# leash402 — agent/judge run instructions

Exact commands, in order. No step needs the owner's key except the
deploy/proof scripts, which generate fresh testnet identities locally.

## Verify without keys (5 minutes)

```bash
npm install
npm test                 # 30 JS tests, mocked RPC/Horizon, no network writes
npm run dashboard        # http://localhost:8403 (live RPC read, snapshot fallback)
npm run injection-demo   # layer 1 only without AGENT_SECRET; refuses injected payment
```

## Contract tests

```bash
cargo test               # 18 tests; needs Rust toolchain only
```

## Full testnet demo (writes to Stellar testnet)

Prerequisites: Node 22+, Rust, `stellar` CLI 30.x with `wasm32v1-none`
target, network access to testnet RPC + friendbot. Identities are
generated locally and friendbot-funded; secrets stay in the stellar CLI
config and gitignored `.env.local`, never printed.

```bash
bash scripts/deploy-and-proof.sh  # constructor deploy, proof run, demo mandate
bash scripts/demo.sh              # merchant + agent client 402 payment flow
```

This regenerates `TESTNET_PROOF.json`, `deployment.json` and
`dashboard/data.json` with fresh contract IDs. Do not run it against
mainnet: `STELLAR_NETWORK=mainnet` is for pointing the agent/merchant at
an existing mandate, and the proof scripts assume friendbot.

## Key files

- `contracts/leash402/src/lib.rs` — mandate contract + tests
- `app/merchant.mjs` — paid API, challenge store, Horizon data
- `app/agent.mjs` — scripted agent client, pinned-challenge checks
- `app/verify.mjs` — Payment event verification
- `app/network.mjs` — testnet/mainnet config
- `TESTNET_PROOF.json` — machine-readable proof record

## MCP + SDK

```bash
node mcp/demo-client.mjs   # tools/list, status, injection attack simulation
```
Merchant SDK: `sdk/index.mjs` (`createPaywall`, `expressPaywall`),
example in `sdk/README.md`. Hosted routes: `docs/HOSTING.md`.
