import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createPaywall, expressPaywall } from "../sdk/index.mjs";

const config = {
  mandateContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  merchant: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  price: "10000000",
  network: "testnet",
};
const GOOD_TX = "d".repeat(64);
const opts = {
  config,
  verify: async () => ({ ok: true, payment: { spentTotal: config.price } }),
  dataProvider: async () => ({ report: "mock ledger stats" }),
};

test("node http paywall: 402 unpaid, handler runs after payment", async () => {
  const paywall = createPaywall(opts);
  const server = createServer(async (req, res) => {
    if (await paywall(req, res)) return;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ served: req.leash402.data.report, tx: req.leash402.receipt.tx }));
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://localhost:${server.address().port}/anything`;
  try {
    const unpaid = await fetch(base);
    assert.equal(unpaid.status, 402);
    assert.ok(unpaid.headers.get("payment-required"));
    const challenge = await unpaid.json();
    const paid = await fetch(base, {
      headers: { "x-request-id": challenge.request_id, "x-payment-tx": GOOD_TX },
    });
    assert.equal(paid.status, 200);
    assert.ok(paid.headers.get("payment-response"));
    const body = await paid.json();
    assert.equal(body.served, "mock ledger stats");
    assert.equal(body.tx, GOOD_TX);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("express adapter: next() only after payment", async () => {
  const mw = expressPaywall(opts);
  const mkRes = () => ({
    statusCode: null,
    headers: {},
    body: null,
    writeHead(code, headers) { this.statusCode = code; Object.assign(this.headers, headers); },
    setHeader(k, v) { this.headers[k] = v; },
    end(body) { this.body = body; },
  });
  // Unpaid: response handled, next not called.
  let nextCalled = false;
  const res1 = mkRes();
  await mw({ url: "/paid/report", method: "GET", headers: { host: "localhost" } }, res1, () => {
    nextCalled = true;
  });
  assert.equal(res1.statusCode, 402);
  assert.equal(nextCalled, false);
  const challenge = JSON.parse(res1.body);
  // Paid: next called, req.leash402 set.
  const req2 = {
    url: "/paid/report",
    method: "GET",
    headers: { host: "localhost", "x-request-id": challenge.request_id, "x-payment-tx": GOOD_TX },
  };
  const res2 = mkRes();
  await mw(req2, res2, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(req2.leash402.receipt.tx, GOOD_TX);
});
