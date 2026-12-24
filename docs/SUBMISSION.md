# leash402 — BUIDL copy (Stellar Hacks: Full Orbit)

Title: leash402

Brief: A capped, revocable Soroban payment mandate that lets a scripted
agent client pay x402-style APIs on Stellar testnet without holding the
owner's key. Allowlist, per-call/epoch/total caps, expiry and revoke are
enforced on-chain; the merchant verifies the Payment event before
serving live Horizon ledger/fee stats.

Links:
- Repo: https://github.com/Eren-dotcom/leash402
- Dashboard: https://eren-dotcom.github.io/leash402/ (live RPC state,
  labelled snapshot fallback)
- Proof mandate: https://stellar.expert/explorer/testnet/contract/CAKFCIM3LDT453PCDCVMSGWAJ5O6FCG2J6WTZQUGLCWNPU2KCNPXKEGH
- Agent pay tx: https://stellar.expert/explorer/testnet/tx/6bdb4fbce3c20b46d430aedc2476051ecd8a86e04b99c01a251aa5c78ed3abc0

Description points (keep plain, no overclaims):
- Owner pre-funds one mandate; agent client pays only allowlisted
  merchants within caps until expiry/revoke; owner can revoke and
  withdraw unspent funds.
- Paid API flow: HTTP 402, mandate payment, retry with tx hash, merchant
  verifies Payment event via RPC, serves live Horizon data + receipt.
- Agent client pins mandate/merchant/token/max price locally and refuses
  mismatched challenges; prompt-injection demo included.
- x402 v2 standard headers with custom leash402-mandate scheme and
  self-facilitator (not exact-scheme compliance; boundary in README).
- MCP tools (status/pay/simulate_attack), merchant SDK middleware,
  hosted dashboard with live RPC + attack simulation.
- Tests: 18 contract, 30 JS; CI on push/PR.
- Honest limits: testnet only, unaudited, delivery not atomic with
  payment, one token/agent/mandate. v2 proof (constructor + epoch +
  x402 flow) in TESTNET_PROOF.json; v1 archived separately.
