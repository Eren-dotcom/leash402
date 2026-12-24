import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createMerchant } from "./merchant.mjs";
import { runAgent } from "./agent.mjs";

const config = {
  mandateContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  merchant: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  price: "10000000",
  network: "testnet",
};
const GOOD_TX = "a".repeat(64);

async function withMerchant(verify, fn) {
  const { handle } = createMerchant({ config, verify });
  const server = createServer(handle);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}/paid/report`;
  try {
    await fn(base);
  } finally {
    server.close();
  }
}

const okVerify = async () => ({ ok: true, payment: { spentTotal: "10000000" } });

test("402 challenge shape", async () => {
  await withMerchant(okVerify, async (base) => {
    const res = await fetch(base);
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.error, "payment_required");
    assert.equal(body.token, config.token);
    assert.equal(body.price, config.price);
    assert.equal(body.merchant, config.merchant);
    assert.equal(body.mandate_contract, config.mandateContract);
    assert.ok(body.request_id.startsWith("req-"));
  });
});

test("paid retry serves data; same request+tx is idempotent", async () => {
  await withMerchant(okVerify, async (base) => {
    const challenge = await (await fetch(base)).json();
    const headers = { "x-request-id": challenge.request_id, "x-payment-tx": GOOD_TX };
    const first = await fetch(base, { headers });
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.receipt.tx, GOOD_TX);
    assert.equal(body.receipt.idempotent_replay, false);

    const again = await fetch(base, { headers });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).receipt.idempotent_replay, true);
  });
});

test("replayed tx for a different request is rejected", async () => {
  await withMerchant(okVerify, async (base) => {
    const c1 = await (await fetch(base)).json();
    const ok = await fetch(base, {
      headers: { "x-request-id": c1.request_id, "x-payment-tx": GOOD_TX },
    });
    assert.equal(ok.status, 200);
    const c2 = await (await fetch(base)).json();
    const replay = await fetch(base, {
      headers: { "x-request-id": c2.request_id, "x-payment-tx": GOOD_TX },
    });
    assert.equal(replay.status, 409);
  });
});

test("redeemed request with a different tx is rejected", async () => {
  await withMerchant(okVerify, async (base) => {
    const c = await (await fetch(base)).json();
    await fetch(base, { headers: { "x-request-id": c.request_id, "x-payment-tx": GOOD_TX } });
    const res = await fetch(base, {
      headers: { "x-request-id": c.request_id, "x-payment-tx": "b".repeat(64) },
    });
    assert.equal(res.status, 409);
  });
});

test("unknown request_id and failed verification are rejected", async () => {
  await withMerchant(async () => ({ ok: false, reason: "no Payment event in transaction" }), async (base) => {
    const unknown = await fetch(base, {
      headers: { "x-request-id": "req-nope", "x-payment-tx": GOOD_TX },
    });
    assert.equal(unknown.status, 400);
    const c = await (await fetch(base)).json();
    const forged = await fetch(base, {
      headers: { "x-request-id": c.request_id, "x-payment-tx": GOOD_TX },
    });
    assert.equal(forged.status, 402);
  });
});

test("agent flow: 402 -> pay -> retry -> data (mocked pay)", async () => {
  await withMerchant(okVerify, async (base) => {
    let paid = null;
    const { txHash, body } = await runAgent({
      merchantUrl: base,
      agentSecret: "unused-in-mock",
      pay: async (args) => {
        paid = args;
        return GOOD_TX;
      },
    });
    assert.equal(txHash, GOOD_TX);
    assert.equal(paid.merchant, config.merchant);
    assert.equal(paid.amount, config.price);
    assert.ok(body.data.report);
  });
});
