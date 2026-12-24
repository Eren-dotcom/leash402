import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createMerchant } from "./merchant.mjs";
import {
  X402_NETWORK,
  X402_SCHEME,
  buildPaymentRequired,
  runAgentX402,
  verifyMandatePayload,
} from "./x402.mjs";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";

const config = {
  mandateContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  merchant: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  price: "10000000",
  network: "testnet",
};
const expected = {
  mandateContract: config.mandateContract,
  merchant: config.merchant,
  token: config.token,
  maxPrice: "20000000",
};
const GOOD_TX = "c".repeat(64);
const okVerify = async () => ({ ok: true, payment: { spentTotal: config.price } });

async function withMerchant(fn) {
  const { handle } = createMerchant({
    config,
    verify: okVerify,
    dataProvider: async () => ({ report: "mock ledger stats", source: "mock" }),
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

test("402 carries standard PAYMENT-REQUIRED header (x402 v2, custom scheme)", async () => {
  await withMerchant(async (base) => {
    const res = await fetch(base);
    assert.equal(res.status, 402);
    const header = res.headers.get("payment-required");
    assert.ok(header, "PAYMENT-REQUIRED header present");
    const required = decodePaymentRequiredHeader(header);
    assert.equal(required.x402Version, 2);
    assert.equal(required.accepts[0].scheme, X402_SCHEME);
    assert.equal(required.accepts[0].network, X402_NETWORK);
    assert.equal(required.accepts[0].asset, config.token);
    assert.equal(required.accepts[0].amount, config.price);
    assert.equal(required.accepts[0].payTo, config.merchant);
    assert.equal(required.accepts[0].extra.mandateContract, config.mandateContract);
    assert.ok(required.accepts[0].extra.request_id.startsWith("req-"));
  });
});

test("full x402 v2 flow: PAYMENT-SIGNATURE in, PAYMENT-RESPONSE out", async () => {
  await withMerchant(async (base) => {
    let paid = null;
    const { txHash, body, settlement } = await runAgentX402({
      merchantUrl: base,
      agentSecret: "unused-in-mock",
      expected,
      pay: async (args) => {
        paid = args;
        return GOOD_TX;
      },
    });
    assert.equal(txHash, GOOD_TX);
    assert.equal(paid.merchant, config.merchant);
    assert.equal(paid.amount, config.price);
    assert.equal(body.data.report, "mock ledger stats");
    assert.equal(settlement.success, true);
    assert.equal(settlement.transaction, GOOD_TX);
    assert.equal(settlement.network, X402_NETWORK);
    assert.equal(settlement.payer, config.mandateContract);
  });
});

test("tampered PAYMENT-SIGNATURE accepted terms are rejected", async () => {
  await withMerchant(async (base) => {
    const first = await fetch(base);
    const required = decodePaymentRequiredHeader(first.headers.get("payment-required"));
    const accepted = { ...required.accepts[0], payTo: "GATTACKERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
    const payload = {
      x402Version: 2,
      accepted,
      payload: { transaction: GOOD_TX, requestId: accepted.extra.request_id },
    };
    const res = await fetch(base, {
      headers: { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) },
    });
    assert.equal(res.status, 402);
    // Round-trip: the header we sent decodes to the same payload shape.
    assert.equal(
      decodePaymentSignatureHeader(encodePaymentSignatureHeader(payload)).accepted.payTo,
      accepted.payTo,
    );
  });
});

test("self-facilitator verify rejects mismatched payload fields", async () => {
  const required = buildPaymentRequired({
    config,
    requestId: "req-1",
    price: config.price,
    resourceUrl: "http://localhost/paid/report",
  });
  const challenge = { price: config.price };
  const good = {
    x402Version: 2,
    accepted: required.accepts[0],
    payload: { transaction: GOOD_TX, requestId: "req-1" },
  };
  assert.equal(
    (await verifyMandatePayload({ payload: good, config, challenge, verify: okVerify })).ok,
    true,
  );
  const badAmount = {
    ...good,
    accepted: { ...required.accepts[0], amount: "1" },
  };
  assert.equal(
    (await verifyMandatePayload({ payload: badAmount, config, challenge, verify: okVerify })).ok,
    false,
  );
  const settle = decodePaymentResponseHeader(
    (await import("@x402/core/http")).encodePaymentResponseHeader({
      success: true,
      transaction: GOOD_TX,
      network: X402_NETWORK,
      amount: config.price,
      payer: config.mandateContract,
    }),
  );
  assert.equal(settle.success, true);
});
