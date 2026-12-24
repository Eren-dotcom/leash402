# leash402 demo video script (90 seconds)

Only real transactions and the real demo flow. Simulation rejections are
labelled on screen as simulation with no tx hash. Do not show a revoke
button; revoke is an owner CLI command.

| Time | Visual | Narration / on-screen text |
|---|---|---|
| 0–7s | Dashboard hero, TESTNET pill, live/snapshot badge | "An agent can pay. It cannot spend freely." |
| 7–16s | Per-call / total / spent / remaining cards, epoch bar | "One pre-funded mandate. Per-call, epoch and total caps, an allowlist, expiry, revoke." |
| 16–25s | Terminal: agent client GET, real HTTP 402 challenge JSON | "The paid API answers 402 with a price, merchant and request ID. The agent client checks them against pinned config before signing." |
| 25–37s | Terminal: pay through mandate, tx hash printed | "It pays 1 XLM through the mandate — not from a wallet it controls." |
| 37–48s | Retry with tx hash, merchant verifies Payment event, Horizon ledger stats + receipt JSON | "The merchant verifies the on-chain Payment event, then serves live Horizon ledger and fee stats." |
| 48–57s | Explorer page for the actual pay tx `6bdb4fbc…` (v2 proof mandate `CAKFCIM3…XKEGH`) | "That payment is a real testnet transaction. Check it." |
| 57–68s | Over-cap attempt terminal, contract error #10, on-screen label "simulation revert — no tx hash" | "Over the per-call cap, the mandate reverts. This is a simulation rejection; no transaction was submitted." |
| 68–78s | Disposable mandate: owner revoke CLI, post-revoke pay rejected, withdraw tx | "The owner revokes with their own key. Later payments revert, unspent funds come back." |
| 78–86s | Dashboard cards again: allowlist, caps, expiry, revoked state | "Allowlist, caps, expiry, revoke — enforced by the contract, not the prompt." |
| 86–90s | Hero line, repo URL | "leash402. Testnet only, unaudited. x402 v2 headers, custom mandate scheme, self-facilitator." |

## Logo brief

Bounded orbit: a thick teal (#24D6B3) near-circular loop on navy
(#101827), interrupted at the upper right by a square stop block in
amber (#F4BB55). Inside, a white (#F4F8F7) agent dot on a short leash
curve anchored to the loop. Wordmark: `leash402` in near-white,
lowercase, no tagline in the mark. Never use green-check or shield
imagery that implies an audit.
