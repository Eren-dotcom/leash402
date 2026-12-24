import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createMerchant, fetchLedgerStats } from "./merchant.mjs";
import { runAgent, validateChallenge } from "./agent.mjs";

const config = {
  mandateContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  merchant: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  price: "10000000",
  network: "testnet",
};
const GOOD_TX = "a".repeat(64);

async function withMerchant(verify, fn, opts = {}) {
  const { handle } = createMerchant({
    config: opts.config ?? config,
    verify,
    dataProvider: opts.dataProvider ?? (async () => ({ report: "mock ledger stats", source: "mock" })),
    ...opts.merchant,
  });
  const server = createServer(handle);
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}/paid/report`;
  try {
    await fn(base);
  } finally {
    server.closeAllConnections();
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
      expected: {
        mandateContract: config.mandateContract,
        merchant: config.merchant,
        token: config.token,
        maxPrice: config.price,
      },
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

const expected = {
  mandateContract: config.mandateContract,
  merchant: config.merchant,
  token: config.token,
  maxPrice: config.price,
};
const goodChallenge = {
  mandate_contract: config.mandateContract,
  merchant: config.merchant,
  token: config.token,
  price: config.price,
  request_id: "req-test",
};

test("agent rejects 402 challenges that do not match pinned config", () => {
  assert.equal(validateChallenge(goodChallenge, expected), goodChallenge);
  assert.throws(
    () => validateChallenge({ ...goodChallenge, mandate_contract: "COTHER" }, expected),
    /refusing to sign/,
  );
  assert.throws(
    () => validateChallenge({ ...goodChallenge, merchant: "GOTHER" }, expected),
    /refusing to sign/,
  );
  assert.throws(
    () => validateChallenge({ ...goodChallenge, token: "COTHER" }, expected),
    /refusing to sign/,
  );
  assert.throws(
    () => validateChallenge({ ...goodChallenge, price: "20000000" }, expected),
    /exceeds pinned max/,
  );
  assert.throws(
    () => validateChallenge({ ...goodChallenge, price: "0" }, expected),
    /must be positive/,
  );
});

test("agent does not sign when merchant challenge is swapped", async () => {
  // A merchant endpoint pointing the agent at a different mandate must
  // be rejected before pay() is ever called.
  const evilFetch = async () => ({
    status: 402,
    json: async () => ({ ...goodChallenge, mandate_contract: "CEVILMANDATE" }),
  });
  let payCalled = false;
  await assert.rejects(
    runAgent({
      merchantUrl: "http://localhost/paid/report",
      agentSecret: "unused",
      expected,
      fetchFn: evilFetch,
      pay: async () => {
        payCalled = true;
        return GOOD_TX;
      },
    }),
    /refusing to sign/,
  );
  assert.equal(payCalled, false);
});

test("concurrent redemption: second retry gets 409 while first verifies", async () => {
  let release;
  const slowVerify = () =>
    new Promise((resolve) => {
      release = () => resolve({ ok: true, payment: { spentTotal: config.price } });
    });
  await withMerchant(slowVerify, async (base) => {
    const c = await (await fetch(base)).json();
    const headers = { "x-request-id": c.request_id, "x-payment-tx": GOOD_TX };
    const first = fetch(base, { headers });
    // Give the first request time to reserve and enter verification.
    await new Promise((r) => setTimeout(r, 50));
    const second = await fetch(base, {
      headers: { "x-request-id": c.request_id, "x-payment-tx": "b".repeat(64) },
    });
    assert.equal(second.status, 409);
    release();
    assert.equal((await first).status, 200);
  });
});

test("expired challenge is rejected and pruned", async () => {
  let t = 1_000_000;
  await withMerchant(
    okVerify,
    async (base) => {
      const c = await (await fetch(base)).json();
      t += 11 * 60 * 1000; // past the 10-minute TTL
      const res = await fetch(base, {
        headers: { "x-request-id": c.request_id, "x-payment-tx": GOOD_TX },
      });
      assert.equal(res.status, 410);
    },
    { merchant: { now: () => t } },
  );
});

test("outstanding challenge cap returns 429", async () => {
  await withMerchant(
    okVerify,
    async (base) => {
      assert.equal((await fetch(base)).status, 402);
      assert.equal((await fetch(base)).status, 402);
      assert.equal((await fetch(base)).status, 429);
    },
    { merchant: { maxOutstanding: 2 } },
  );
});

test("paid route is GET-only", async () => {
  await withMerchant(okVerify, async (base) => {
    const res = await fetch(base, { method: "POST" });
    assert.equal(res.status, 405);
  });
});

test("receipt amount is bound to the issued challenge price", async () => {
  const mutableConfig = { ...config };
  await withMerchant(
    okVerify,
    async (base) => {
      const c = await (await fetch(base)).json();
      mutableConfig.price = "99999999"; // price changes after issue
      const res = await fetch(base, {
        headers: { "x-request-id": c.request_id, "x-payment-tx": GOOD_TX },
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).receipt.amount, config.price);
    },
    { config: mutableConfig },
  );
});

test("data source failure returns 502 without redeeming; retry succeeds", async () => {
  let calls = 0;
  await withMerchant(
    okVerify,
    async (base) => {
      const c = await (await fetch(base)).json();
      const headers = { "x-request-id": c.request_id, "x-payment-tx": GOOD_TX };
      assert.equal((await fetch(base, { headers })).status, 502);
      const retry = await fetch(base, { headers });
      assert.equal(retry.status, 200);
      assert.equal((await retry.json()).data.report, "mock ledger stats");
    },
    {
      dataProvider: async () => {
        calls += 1;
        if (calls === 1) throw new Error("Horizon down");
        return { report: "mock ledger stats", source: "mock" };
      },
    },
  );
});

test("fetchLedgerStats parses Horizon ledger + fee stats", async () => {
  const mockFetch = async (url) => ({
    ok: true,
    json: async () =>
      url.includes("/ledgers")
        ? {
            _embedded: {
              records: [
                {
                  sequence: 12345,
                  closed_at: "2026-12-24T00:00:00Z",
                  successful_transaction_count: 7,
                  failed_transaction_count: 1,
                  operation_count: 9,
                  base_fee_in_stroops: 100,
                  base_reserve_in_stroops: 5000000,
                },
              ],
            },
          }
        : {
            last_ledger: "12345",
            ledger_capacity_usage: "0.01",
            fee_charged: { p50: "100", p99: "200" },
          },
  });
  const data = await fetchLedgerStats(mockFetch, "https://horizon.example");
  assert.equal(data.latestLedger.sequence, 12345);
  assert.equal(data.latestLedger.transactionCount, 7);
  assert.equal(data.feeStats.feeChargedP99Stroops, "200");
  assert.equal(data.source, "https://horizon.example");
});

test("prompt injection: injected over-cap stranger payment is refused", async () => {
  // Simulates an injected instruction telling the agent to pay a
  // stranger 100 XLM. The agent pins mandate/merchant/token/max-price
  // locally, so the injected challenge is rejected before signing.
  // (On-chain, the mandate would also revert NotAllowlisted /
  // PerCallCapExceeded — see scripts/prompt-injection-demo.mjs.)
  const injected = {
    mandate_contract: config.mandateContract,
    merchant: "GSTRANGERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    token: config.token,
    price: "1000000000",
    request_id: "req-injected",
  };
  assert.throws(() => validateChallenge(injected, expected), /refusing to sign/);
});
