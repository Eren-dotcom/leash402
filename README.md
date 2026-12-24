# leash402

[![CI](https://github.com/Eren-dotcom/leash402/actions/workflows/ci.yml/badge.svg)](https://github.com/Eren-dotcom/leash402/actions/workflows/ci.yml)

**An agent can pay. It cannot spend freely.**

An owner pre-funds one Soroban mandate contract. A scripted agent client
(not an LLM) can pay only allowlisted merchants, within per-call, epoch
and total caps, until expiry or revoke. A paid API demonstrates the flow:
HTTP 402 → agent client pays through the mandate → retries with the
transaction hash → merchant verifies the on-chain `Payment` event →
live Horizon ledger/fee stats + receipt.

Built for Stellar Hacks: Full Orbit. Testnet only, unaudited. The agent
client's own wallet is funded for transaction fees and is bounded by
the mandate: it cannot move mandate funds outside the mandate rules and
never holds the owner's key.

Live dashboard: https://eren-dotcom.github.io/leash402/ — reads demo
mandate state live via Stellar RPC in the browser, with a labelled
snapshot fallback if RPC is unreachable.

## Judge quick path

**60 seconds — verify the proof.** Open the agent-pay transaction:
[`6bdb4fbc…`](https://stellar.expert/explorer/testnet/tx/6bdb4fbce3c20b46d430aedc2476051ecd8a86e04b99c01a251aa5c78ed3abc0)
on the v2 proof mandate (constructor init + epoch cap)
[`CAKFCIM3…`](https://stellar.expert/explorer/testnet/contract/CAKFCIM3LDT453PCDCVMSGWAJ5O6FCG2J6WTZQUGLCWNPU2KCNPXKEGH).
Full proof table below; machine-readable record in
[TESTNET_PROOF.json](TESTNET_PROOF.json), with the earlier
pre-constructor v1 proof archived in
[TESTNET_PROOF_V1.json](TESTNET_PROOF_V1.json).

**5 minutes — run the tests and dashboard (no keys, no chain writes).**

```bash
npm install
npm test          # 30 JS tests
npm run dashboard # http://localhost:8403
```

**Full demo — prerequisites first.** Node 22+ (`@x402/*` requires it), Rust, `stellar` CLI 30.x
with the `wasm32v1-none` target, network access to Stellar testnet RPC
and friendbot. The demo spends testnet XLM from freshly generated,
friendbot-funded identities; it does not touch the proof mandate above.

```bash
npm install
bash scripts/deploy-and-proof.sh  # deploy proof + demo mandates, run proof
bash scripts/demo.sh              # merchant up, agent client pays, data served
npm run injection-demo            # injected over-cap payment is refused
cargo test                        # 18 contract tests
```

## Who it is for, and who should not use it

For: indie builders whose agent needs to pay per-call APIs, and API
sellers who want per-call payment without accounts or API keys. The
wedge is a small, auditable mandate contract plus a merchant-verified
receipt and rejection proof — not a smart-account platform.

Not for: anyone who needs passkeys, session keys, multi-signer policies,
account recovery, or production custody. OpenZeppelin smart accounts on
Stellar are the better tool for that; leash402 is one mandate, one agent,
one token, deliberately. Do not put real funds in this unaudited testnet
build.

## How it compares

| Approach | What the agent holds | Spend limit enforced by | Receipt |
|---|---|---|---|
| Hand the agent a wallet | Full wallet key | Nothing on-chain; prompt/policy only | Whatever the agent reports |
| Plain x402 facilitator (`exact`) | Signing key for auth entries | Facilitator + signed amount per payment | Facilitator settlement response |
| Smart-account session keys | Scoped session signer | Account contract policy | Account/chain events |
| leash402 | Fee wallet only; mandate pays | Mandate contract: allowlist, per-call/epoch/total caps, expiry, revoke | `Payment` event + stored receipt keyed by `request_id`, verified by merchant |

Other agent-spending-limit projects exist, including smart-account
context-rule systems. leash402 does not try to out-platform them. The
wedge is the smallest auditable surface that still proves the whole
loop: one policy mandate contract, a merchant-verified receipt,
rejection and prompt-injection proof, standard x402 v2 transport with a
custom mandate scheme, MCP tools for agent hosts, and a merchant SDK.
If you need passkeys, recovery, multi-signer policies or account
abstraction, use OpenZeppelin smart accounts instead — that is a
different, larger product and the right tool for those jobs.

## Custody model

- The constructor sets owner, agent, token, per-call/total/epoch caps,
  epoch window, allowlist and expiry atomically at deploy. There is no
  separate `init` step to front-run.
- Owner funds the mandate with `deposit`. That balance is the most the
  agent client can ever spend; the caps usually bind first. Deposit
  after revoke or expiry is rejected.
- `pay(merchant, amount, request_id)` is agent-only and enforces
  on-chain: not revoked, not expired, merchant allowlisted,
  `amount ≤ per_call_cap`, `spent + amount ≤ total_cap`, epoch window
  spend `≤ epoch_cap`, `request_id` never used before, sufficient
  balance. Each failure reverts with a distinct contract error. State
  (spent, epoch spend, receipt) is written before the token transfer.
- Every successful payment emits a `Payment` event — topics
  `("Payment", merchant)`, data `(token, amount, request_id,
  spent_total)` — and stores a receipt keyed by `request_id`. Receipt
  TTL is clamped to mandate expiry (estimated at ~5s per ledger).
- Owner can `revoke()` at any time and `withdraw()` the unspent balance,
  including before expiry. That is a deliberate owner right: the funds
  are the owner's; the mandate bounds the agent, not the owner.
- The agent client pins expected mandate, merchant, token and maximum
  price from local config and rejects a mismatched 402 challenge before
  signing. `scripts/prompt-injection-demo.mjs` shows an injected
  over-cap stranger payment being refused at that layer and, with keys
  present, reverting in on-chain simulation (labelled, no tx hash).

## Architecture

```
owner ──deploy (constructor) + deposit──▶ Mandate contract (Soroban, native XLM SAC)
agent client ──GET /paid/report──▶ merchant API
agent client ◀──402 {token, price, merchant, mandate_contract, request_id}──
agent client ──pay(merchant, price, request_id)──▶ mandate ──▶ merchant paid
agent client ──GET + x-request-id + x-payment-tx──▶ merchant
merchant ──verify Payment event via RPC, fetch Horizon stats──▶ data + receipt
```

- `contracts/leash402/` — Soroban contract (Rust, soroban-sdk 30.1.0).
  Constructor: `(owner, agent, token, per_call_cap, total_cap,
  epoch_cap, epoch_seconds, allowlist, expiry)`. Functions:
  `deposit(amount)`, `pay(merchant, amount, request_id)`, `revoke()`,
  `withdraw()`, views `config()`, `spent()`, `status()`,
  `receipt(request_id)`.
- `app/merchant.mjs` — paid API speaking x402 v2 headers with the
  custom mandate scheme (see exact gap below), plus legacy custom
  headers.
  Challenges expire after 10 minutes, outstanding challenges are capped,
  redemption is reserved before RPC verification so concurrent retries
  cannot both be served, and the paid data is live Horizon ledger/fee
  stats fetched at serve time. Same request+tx retry is idempotent;
  replayed tx, unknown request, expired challenge and forged hash are
  rejected.
- `app/agent.mjs` — scripted agent client with pinned-challenge checks.
- `app/verify.mjs` — merchant-side `Payment` event verification.
- `app/network.mjs` — network config. Default testnet;
  `STELLAR_NETWORK=mainnet` plus `STELLAR_RPC_URL` points the agent,
  merchant and scripts at mainnet. Proof/deploy scripts remain
  testnet-oriented (friendbot identities).
- `app/x402.mjs` — x402 v2 transport (`PAYMENT-REQUIRED` /
  `PAYMENT-SIGNATURE` / `PAYMENT-RESPONSE` via `@x402/core`) with the
  custom `leash402-mandate` scheme and self-facilitator verification.
- `mcp/` — MCP server (`get_mandate_status`, `pay_for_api`,
  `simulate_attack`) plus a scripted demo client. No LLM is bundled.
- `sdk/` — merchant paywall middleware for Node http and Express.
- `api/paid-report.mjs` — Vercel serverless merchant route; see
  [docs/HOSTING.md](docs/HOSTING.md).
- `dashboard/` — static page, live RPC state with snapshot fallback,
  attack-simulation buttons (simulation only, no keys).
- `scripts/` — deploy, proof, demo, dashboard server, injection demo.

## x402: what is standard, what is custom

Standard: x402 v2 HTTP transport from `@x402/core` 2.35.0 —
`PAYMENT-REQUIRED`, `PAYMENT-SIGNATURE` and `PAYMENT-RESPONSE` headers
carrying base64 JSON `PaymentRequired` / `PaymentPayload` /
`SettleResponse`, CAIP-2 network `stellar:testnet`, and the
`x402Client` spend-controls layer capped at the pinned max price. The
v2 proof payment below went through this flow end to end on testnet.

Custom: the scheme, named `leash402-mandate`. The stock
`@x402/stellar` `exact` scheme has the client sign a Soroban auth entry
for a token transfer from the client's own wallet, settled by a
facilitator. That bypasses the mandate, so leash402's scheme payload
instead carries the mandate `pay()` transaction hash and `request_id`;
settlement already happened on-chain through the mandate, and the
merchant verifies the `Payment` event itself — a self-facilitator,
labelled `facilitator: "self"` in the settlement response. Asset is the
native XLM SAC on testnet, not USDC. So: standard x402 v2 transport,
custom scheme, self-facilitator. Not `exact`-scheme compliance, and no
claim otherwise. Roadmap: an `exact`-compatible path where the mandate
is the authorized spender, if Soroban auth allows it cleanly.

## Proof versions

v2 (current): constructor initialization, epoch cap, x402 v2 header
flow, live Horizon data. Proof mandate and transactions below, record
in [TESTNET_PROOF.json](TESTNET_PROOF.json).

v1 (archived): separate `init` step, no epoch cap, custom headers only.
Record in [TESTNET_PROOF_V1.json](TESTNET_PROOF_V1.json); its proof
mandate was `CCKQOJAXHPM65IK46CI3LVH6B7F4VDQ34D5II4KH6AMGM5ZCPZA63FPZ`
with agent-pay tx `9de7867d…`. Re-running
`bash scripts/deploy-and-proof.sh` redeploys both mandates with current
code and regenerates the v2 record.

## Testnet proof v2 (2026-12-24, constructor + epoch + x402 v2 flow)

Token: native XLM via the Stellar Asset Contract
`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`.
Caps: per-call 2 XLM, epoch 3 XLM/day, total 5 XLM, deposit 10 XLM, price 1 XLM/call.

**Proof mandate** (ends revoked + withdrawn):
[`CAKFCIM3LDT453PCDCVMSGWAJ5O6FCG2J6WTZQUGLCWNPU2KCNPXKEGH`](https://stellar.expert/explorer/testnet/contract/CAKFCIM3LDT453PCDCVMSGWAJ5O6FCG2J6WTZQUGLCWNPU2KCNPXKEGH)

| Step | Transaction | What it proves |
|---|---|---|
| create + constructor init | [`fa7129d2…`](https://stellar.expert/explorer/testnet/tx/fa7129d228b6f51f796ee1ca84aaca248433d906a4f4ed4d9449b3baa44dafb7) | Mandate created atomically: agent bound, merchant allowlisted, per-call/epoch/total caps + expiry set |
| deposit | [`14a613ec…`](https://stellar.expert/explorer/testnet/tx/14a613ec00b25b5013fd6d0901670edab9914b2c16c03388b27ae91c6a62de9f) | Owner pre-funded 10 XLM — the maximum possible spend |
| agent pay via x402 v2 | [`6bdb4fbc…`](https://stellar.expert/explorer/testnet/tx/6bdb4fbce3c20b46d430aedc2476051ecd8a86e04b99c01a251aa5c78ed3abc0) | Agent client paid 1 XLM after `PAYMENT-REQUIRED`; merchant verified the Payment event, served live Horizon stats, returned `PAYMENT-RESPONSE` |
| revoke | [`09b9f7a8…`](https://stellar.expert/explorer/testnet/tx/09b9f7a89acb4ac145b0d5319543985ec8856e0249dbf9b9983327a9e5ea75e0) | Owner revoked the mandate |
| withdraw | [`ba198d8c…`](https://stellar.expert/explorer/testnet/tx/ba198d8c9ad11bda396469dbd4b2fa8f08fc76fcb3e4b0d3bafb1936038519bb) | Owner withdrew the unspent 9 XLM |

Rejected attempts revert in simulation before submission, so no
transaction hash exists for them; each is reproducible with the command
recorded in TESTNET_PROOF.json:

| Attempt | Result |
|---|---|
| Pay 3 XLM (over per-call cap) | `Error(Contract, #10)` PerCallCapExceeded |
| Pay non-allowlisted merchant | `Error(Contract, #9)` NotAllowlisted |
| Reuse a paid `request_id` | `Error(Contract, #12)` ReplayRequest |
| Pay after revoke | `Error(Contract, #7)` Revoked |

Merchant checks in the same run: idempotent retry → HTTP 200, same tx
replayed for a new request → HTTP 409, forged tx hash → HTTP 402.

**Demo mandate** (backs `deployment.json` and the dashboard; not
revoked):
[`CASA6IUVMZIBSG3LJ4T63MG6YXLFBWOPH7U2Q2HGSP3IG3SWRX3YURKI`](https://stellar.expert/explorer/testnet/contract/CASA6IUVMZIBSG3LJ4T63MG6YXLFBWOPH7U2Q2HGSP3IG3SWRX3YURKI)
— create [`de39aede…`](https://stellar.expert/explorer/testnet/tx/de39aede8f2d9fb933d96ddbf2d49562e2a9af43e229031fc77143f32eb92e34),
deposit [`8c386c24…`](https://stellar.expert/explorer/testnet/tx/8c386c242f517c1d110fbfe56c8b32afd53cc52e21345f07275d8985e28f1628),
demo pay [`0d9ba46c…`](https://stellar.expert/explorer/testnet/tx/0d9ba46cd77c0afdbfde45db8c703f57f3472128f82556d803a93ce32c0e5468).

## Tests

```bash
cargo test  # 18 contract tests: caps incl. epoch, every revert, auth, event shape
npm test    # 30 JS tests: pinning, merchant race/expiry/cap, x402 headers, MCP tools, SDK middleware
```

CI runs both on every push and pull request.

## Honest limits

- Unaudited, testnet only. Do not put real funds in this.
- x402 v2 transport with a custom mandate scheme and self-facilitator;
  not `exact`-scheme compliance. Exact boundary above.
- Delivery is not atomic with payment. The agent client pays first,
  then the merchant serves; a merchant could take payment and not
  deliver. The on-chain receipt is evidence, not escrow.
- One token, one agent, one mandate per contract instance. No
  passkey/session-key or multi-signer support; use smart accounts for
  that.
- Merchant challenge store is a local JSON file with atomic writes; a
  production merchant needs a real database and TLS.
- Merchant verification trusts a single Stellar RPC endpoint
  (`STELLAR_RPC_URL`). It matches contract, merchant, token, exact
  amount and `request_id` in the `Payment` event; it does not check the
  paying transaction's source account.
- Constructor validation does not check that the token address is a
  real token contract, that owner differs from agent, or that expiry is
  near-term. Those are owner choices; a wrong token simply cannot be
  paid out.
- Rejected payments revert in simulation and never land on-chain, so
  rejection evidence is a reproducible command plus error, not a hash.
- The dashboard live read loads the Stellar SDK from a CDN; if that or
  RPC is unreachable it shows the labelled snapshot instead.

## License

MIT — see [LICENSE](LICENSE).
