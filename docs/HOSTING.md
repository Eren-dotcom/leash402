# Hosting leash402

## Dashboard (GitHub Pages)

`.github/workflows/pages.yml` deploys `dashboard/` on push. One-time
repo setting: Settings → Pages → Source = "GitHub Actions". URL:
https://eren-dotcom.github.io/leash402/ — live RPC state in the
browser, labelled snapshot fallback, attack-simulation buttons
(simulation only, no keys).

## Merchant API (Vercel serverless)

`api/paid-report.mjs` wraps the merchant logic as a serverless route.

```bash
vercel deploy
vercel env add MANDATE_CONTRACT   # demo mandate contract ID
vercel env add MERCHANT_ADDRESS
vercel env add TOKEN_ADDRESS      # native XLM SAC on testnet
vercel env add PRICE_STROOPS      # optional, default 10000000
```

No secrets are required: the merchant verifies `Payment` events via
RPC and serves live Horizon ledger/fee stats. Caveat: the challenge
store is in-memory per serverless instance, so replay protection
across instances needs a shared store before production use. For a
single long-lived process, run `node app/merchant.mjs` with
`MERCHANT_STORE` set to a persistent path instead.

## MCP server

```bash
AGENT_SECRET=S... node mcp/server.mjs        # stdio transport
node mcp/demo-client.mjs                     # scripted demo client
PAY=1 MERCHANT_URL=http://localhost:8402/paid/report node mcp/demo-client.mjs
```
