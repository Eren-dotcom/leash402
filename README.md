# Leash402

**A capped, revocable payment mandate that lets an AI agent pay for APIs on
Stellar — without ever holding the owner's key or full wallet.**

The owner pre-funds ONE Soroban mandate contract. The named agent can pay
only allowlisted merchants, within a per-call cap and a total cap, until
expiry or revoke. A paid API demonstrates it end to end: HTTP 402 → agent
pays through the mandate → retries with the transaction hash → merchant
verifies the on-chain `Payment` event → data + receipt.

Built for Stellar Hacks: Full Orbit. Testnet only, unaudited.

## Who it is for

Indie agent builders and API sellers who want bounded autonomous payments:
the agent gets a leash (allowlist + caps + expiry + revoke), not a wallet.
Maximum loss is the amount pre-funded, further bounded by the caps.

## Custody model

- Owner funds the mandate contract once (`deposit`). That balance is the
  most the agent can ever spend; the caps usually bind first.
- `pay(merchant, amount, request_id)` is agent-only and enforces, on-chain:
  not revoked, not expired, merchant allowlisted, `amount ≤ per_call_cap`,
  `spent + amount ≤ total_cap`, `request_id` never used before (replay
  protection), sufficient contract balance. Each failure reverts with a
  distinct contract error.
- Every successful payment transfers from the contract, stores a receipt
  keyed by `request_id`, and emits
  `Payment` event — topics `("Payment", merchant)`,
  data `(token, amount, request_id, spent_total)`.
- Owner can `revoke()` at any time (later payments revert `Revoked`) and
  `withdraw()` the unspent balance.
- The agent key alone is worthless outside the mandate: it cannot move
  funds anywhere else, raise caps, or pay a non-allowlisted address.

## Architecture

```
owner ──init+deposit──▶ Mandate contract (Soroban, native XLM SAC)
agent ──GET /paid/report──▶ merchant API
agent ◀──402 {token, price, merchant, mandate_contract, request_id}──
agent ──pay(merchant, price, request_id)──▶ mandate ──▶ merchant paid
agent ──GET + x-request-id + x-payment-tx──▶ merchant
merchant ──getTransaction(tx) via Stellar RPC, verify Payment event──▶ data + receipt
```

- `contracts/leash402/` — Soroban contract (Rust, soroban-sdk 30.1.0).
  API: `init(owner, agent, token, per_call_cap, total_cap, allowlist, expiry)`,
  `deposit(amount)`, `pay(merchant, amount, request_id)`, `revoke()`,
  `withdraw()`, views `config()`, `spent()`, `status()`, `receipt(request_id)`.
- `app/merchant.mjs` — x402-style paid API. Issues a unique `request_id`
  per 402, persists issued/redeemed challenges, verifies the Payment
  event (contract, merchant, token, amount, request_id) against Stellar
  RPC before serving. Same request+tx retry is idempotent; a tx replayed
  for a different request, an unknown request, or a forged hash is rejected.
- `app/agent.mjs` — agent client: 402 → pay via mandate → retry → receipt.
- `app/verify.mjs` — merchant-side Payment-event verification.
- `dashboard/` — static page (no build step) showing the live demo
  mandate, spent vs caps, proof tx links, and how revoke works. It reads
  a generated `data.json` snapshot and says so; it does not fake live data.
- `scripts/` — deploy + proof + demo automation.

## How to run

One-time setup: Node 20+, Rust + `stellar` CLI 30.x
(`stellar contract build` needs the `wasm32v1-none` target), then:

```bash
npm install
bash scripts/deploy-and-proof.sh   # fresh testnet identities, deploy, full proof, live demo mandate
```

Then the one-command demo (merchant up, agent pays 1 XLM through the
mandate, merchant verifies and serves data):

```bash
bash scripts/demo.sh
```

Dashboard: `npx serve dashboard` (or any static server) and open it.

Tests:

```bash
cargo test    # 15 contract tests: happy path + every revert
npm test      # 11 JS tests: 402 shape, verification accept/reject, replay/idempotency, agent flow
```

## Testnet proof (2026-12-24)

Token: native XLM via the Stellar Asset Contract
`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`.
Caps: per-call 2 XLM, total 5 XLM, deposit 10 XLM, price 1 XLM/call.
Full machine-readable record: [TESTNET_PROOF.json](TESTNET_PROOF.json).

**Proof mandate** (ends revoked + withdrawn):
[`CCKQOJAXHPM65IK46CI3LVH6B7F4VDQ34D5II4KH6AMGM5ZCPZA63FPZ`](https://stellar.expert/explorer/testnet/contract/CCKQOJAXHPM65IK46CI3LVH6B7F4VDQ34D5II4KH6AMGM5ZCPZA63FPZ)

| Step | Transaction | What it proves |
|---|---|---|
| init | [`1975bfa3…`](https://stellar.expert/explorer/testnet/tx/1975bfa355079e1b8366e761bdb37324488a08932ace775335d9aa85fcbcd1c1) | Agent bound, merchant allowlisted, caps + 7-day expiry set |
| deposit | [`7a36fa6a…`](https://stellar.expert/explorer/testnet/tx/7a36fa6a93fe0b089745becb27f48fca6d2edf2bfa1e6d61dc7824525b0badc0) | Owner pre-funded 10 XLM — the agent's maximum possible spend |
| agent pay via 402 | [`9de7867d…`](https://stellar.expert/explorer/testnet/tx/9de7867d7ec79b392bb33a608c5e7ee5b6e241b4ab0464615505164306d2b84e) | Agent paid 1 XLM after HTTP 402; merchant verified the Payment event before serving data |
| revoke | [`0716f154…`](https://stellar.expert/explorer/testnet/tx/0716f154457e0fe1f8801d55f0a45b780512edefb643c2f7d4b3a4477e37366b) | Owner revoked the mandate |
| withdraw | [`a7c49794…`](https://stellar.expert/explorer/testnet/tx/a7c497942d5df596c67407f3711ce9edda965d358483951b6c5940e3721c660c) | Owner withdrew the unspent 9 XLM |

Rejected attempts are rejected in simulation before submission, so no
transaction hash exists for them; each is reproducible with the command
recorded in TESTNET_PROOF.json and reverts with a distinct contract error:

| Attempt | Result |
|---|---|
| Pay 3 XLM (over per-call cap) | `Error(Contract, #10)` PerCallCapExceeded |
| Pay non-allowlisted merchant | `Error(Contract, #9)` NotAllowlisted |
| Reuse a paid `request_id` | `Error(Contract, #12)` ReplayRequest |
| Pay after revoke | `Error(Contract, #7)` Revoked |

Merchant-side checks in the same run: idempotent retry → HTTP 200,
same tx replayed for a new request → HTTP 409, forged tx hash → HTTP 402.

**Live demo mandate** (backs `deployment.json`, the dashboard and
`scripts/demo.sh`; not revoked):
[`CBDBBXCOAYDTNSSNQTSH5TE6BSIJQGLRJPICQEPQOMAWFA3HQZIRKD2D`](https://stellar.expert/explorer/testnet/contract/CBDBBXCOAYDTNSSNQTSH5TE6BSIJQGLRJPICQEPQOMAWFA3HQZIRKD2D)
— init [`a3a7756a…`](https://stellar.expert/explorer/testnet/tx/a3a7756a3c33870e198b6fa39328be4a7d4d66367bd8375a1e89951c7893c1f0),
deposit [`259f5e1b…`](https://stellar.expert/explorer/testnet/tx/259f5e1b6cda08b2cb1083c55ade99b4b4359726e7ccb1f909f830ca8d733835),
demo pay [`7865f1b0…`](https://stellar.expert/explorer/testnet/tx/7865f1b0aad50561a5fb06db3e6ed46d8e6c9d236e96507ada636abe9b50360b).

## Honest limits

- **Unaudited, testnet only.** Do not put real funds in this.
- **x402-style, not x402 facilitator-compliant.** Same 402 → pay → retry
  shape, but settlement is a Soroban mandate payment verified directly
  against Stellar RPC with custom headers; there is no facilitator.
- **Delivery is not atomic with payment.** The agent pays first, then the
  merchant serves; a merchant could take payment and not deliver. The
  on-chain receipt is evidence, not escrow.
- One token, one agent, one mandate per contract instance; no multi-user
  or smart-account (passkey/session-key) support.
- Merchant challenge store is a local JSON file; a production merchant
  needs a real database and TLS.
- Rejected payments revert in simulation and never land on-chain, so
  rejection evidence is a reproducible command + error, not a tx hash.

## Judging map

- **Working** — contract, merchant, agent and dashboard run end to end on
  Stellar testnet today; every claim above links to a transaction or a
  reproducible rejection, and `scripts/demo.sh` repeats the flow in one
  command.
- **Innovation** — the mandate is the product: allowlist + per-call/total
  caps + expiry + revoke enforced in one small Soroban contract, with
  `request_id` receipts that make merchant verification and replay
  protection the same mechanism.
- **Market** — agent builders who cannot hand an LLM a wallet, and API
  sellers who want per-call payment without accounts or API keys.
- **Code** — 15 contract tests covering every revert, 11 JS tests with
  mocked RPC responses, distinct contract errors, input validation at
  init, no secret keys in the repo (testnet identities live in the
  stellar CLI config and a gitignored `.env.local`).

## License

MIT — see [LICENSE](LICENSE).
