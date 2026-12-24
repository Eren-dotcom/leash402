// Leash402 merchant: an x402-style paid API.
//
//   GET /paid/report                      -> 402 + payment challenge
//   GET /paid/report  (x-request-id,
//                      x-payment-tx)      -> verifies the Payment event
//                                            on Stellar testnet, then data
//
// "x402-style": same 402 -> pay -> retry shape as x402, but settlement is a
// Soroban mandate contract payment verified directly against Stellar RPC.
// It is NOT x402 facilitator-compliant (no facilitator, custom headers).
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchAndVerify } from "./verify.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export function loadConfig() {
  const path = process.env.LEASH402_CONFIG || join(here, "..", "deployment.json");
  if (!existsSync(path)) {
    throw new Error(`config not found at ${path} — run scripts/demo.sh first (or set LEASH402_CONFIG)`);
  }
  const d = JSON.parse(readFileSync(path, "utf8"));
  return {
    mandateContract: d.mandateContract,
    merchant: d.merchant,
    token: d.token,
    price: String(d.price ?? "10000000"), // stroops; 10_000_000 = 1 XLM
    network: d.network ?? "testnet",
  };
}

// Issued challenges + redemptions, persisted so a restart cannot be used
// to replay a payment. store: { issued: {requestId: {...}}, redeemed:
// {requestId: txHash}, txBoundTo: {txHash: requestId} }
export function createMerchant({ config, verify = fetchAndVerify, storePath } = {}) {
  let store = { issued: {}, redeemed: {}, txBoundTo: {} };
  if (storePath && existsSync(storePath)) {
    store = JSON.parse(readFileSync(storePath, "utf8"));
  }
  const save = () => {
    if (storePath) writeFileSync(storePath, JSON.stringify(store, null, 2));
  };

  async function handle(req, res) {
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body, null, 2));
    };
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/health") return send(200, { ok: true, service: "leash402-merchant" });
    if (url.pathname !== "/paid/report") return send(404, { error: "not found" });

    const requestId = req.headers["x-request-id"];
    const txHash = req.headers["x-payment-tx"];

    if (!requestId || !txHash) {
      const id = `req-${randomUUID()}`;
      store.issued[id] = { price: config.price, issuedAt: new Date().toISOString() };
      save();
      return send(402, {
        error: "payment_required",
        scheme: "leash402-x402-style",
        network: config.network,
        token: config.token,
        price: config.price,
        merchant: config.merchant,
        mandate_contract: config.mandateContract,
        request_id: id,
        instructions:
          "Pay via the mandate contract: pay(merchant, price, request_id), then retry with headers x-request-id and x-payment-tx (the transaction hash).",
      });
    }

    const challenge = store.issued[requestId];
    if (!challenge) return send(400, { error: "unknown request_id (not issued by this merchant)" });

    // Idempotent retry: same request_id + same tx returns the same data.
    if (store.redeemed[requestId]) {
      if (store.redeemed[requestId] === txHash) {
        return send(200, paidBody(config, requestId, txHash, true));
      }
      return send(409, { error: "request_id already redeemed with a different transaction" });
    }
    // One transaction pays for exactly one request.
    if (store.txBoundTo[txHash] && store.txBoundTo[txHash] !== requestId) {
      return send(409, { error: "transaction already redeemed for a different request_id" });
    }

    const result = await verify(txHash, {
      mandateContract: config.mandateContract,
      merchant: config.merchant,
      token: config.token,
      amount: challenge.price,
      requestId,
    });
    if (!result.ok) return send(402, { error: "payment verification failed", reason: result.reason });

    store.redeemed[requestId] = txHash;
    store.txBoundTo[txHash] = requestId;
    save();
    return send(200, paidBody(config, requestId, txHash, false, result.payment));
  }

  return { handle, store };
}

function paidBody(config, requestId, txHash, idempotentReplay, payment) {
  return {
    data: {
      report: "Stellar testnet agent-payment signal",
      signal: "mandate-bounded payments verified",
      generatedAt: new Date().toISOString(),
    },
    receipt: {
      request_id: requestId,
      tx: txHash,
      amount: config.price,
      token: config.token,
      merchant: config.merchant,
      mandate_contract: config.mandateContract,
      spent_total: payment?.spentTotal ?? null,
      explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
      idempotent_replay: idempotentReplay,
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 8402);
  const config = loadConfig();
  const { handle } = createMerchant({
    config,
    storePath: process.env.MERCHANT_STORE || join(here, ".merchant-store.json"),
  });
  createServer(handle).listen(port, () =>
    console.log(`leash402 merchant on http://localhost:${port}  GET /paid/report (price ${config.price} stroops)`),
  );
}
