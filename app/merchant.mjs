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
//
// Challenges expire after 10 minutes and outstanding challenges are
// capped, so unauthenticated requests cannot grow the store without
// bound. Redemption is reserved in-flight before the awaited RPC check,
// so concurrent retries cannot both be served for one request.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchAndVerify } from "./verify.mjs";
import { HORIZON_URL, NETWORK, explorerTx } from "./network.mjs";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import { buildPaymentRequired, mandateSettleResponse, verifyMandatePayload } from "./x402.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const MAX_OUTSTANDING_CHALLENGES = 1000;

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

/**
 * The paid data: live Stellar ledger + fee stats fetched from Horizon at
 * serve time. This is real network data with a named source, not a
 * canned report. Throws if Horizon is unreachable; the merchant then
 * returns 502 before redeeming, so the payer can retry the same tx.
 */
export async function fetchLedgerStats(fetchFn = fetch, horizonUrl = HORIZON_URL) {
  const [ledgersRes, feesRes] = await Promise.all([
    fetchFn(`${horizonUrl}/ledgers?order=desc&limit=1`),
    fetchFn(`${horizonUrl}/fee_stats`),
  ]);
  if (!ledgersRes.ok) throw new Error(`Horizon ledgers HTTP ${ledgersRes.status}`);
  if (!feesRes.ok) throw new Error(`Horizon fee_stats HTTP ${feesRes.status}`);
  const ledger = (await ledgersRes.json())?._embedded?.records?.[0];
  const fees = await feesRes.json();
  if (!ledger) throw new Error("Horizon returned no ledger");
  return {
    report: "Stellar network ledger and fee stats",
    source: horizonUrl,
    network: NETWORK,
    latestLedger: {
      sequence: ledger.sequence,
      closedAt: ledger.closed_at,
      transactionCount: ledger.successful_transaction_count,
      failedTransactionCount: ledger.failed_transaction_count,
      operationCount: ledger.operation_count,
      baseFeeStroops: ledger.base_fee_in_stroops,
      baseReserveStroops: ledger.base_reserve_in_stroops,
    },
    feeStats: {
      lastLedger: fees.last_ledger,
      ledgerCapacityUsage: fees.ledger_capacity_usage,
      feeChargedP50Stroops: fees.fee_charged?.p50,
      feeChargedP99Stroops: fees.fee_charged?.p99,
    },
    generatedAt: new Date().toISOString(),
  };
}

// Issued challenges + redemptions, persisted so a restart cannot be used
// to replay a payment. store: { issued: {requestId: {price, issuedAt,
// expiresAt}}, redeemed: {requestId: txHash}, txBoundTo: {txHash: requestId} }
export function createMerchant({
  config,
  verify = fetchAndVerify,
  dataProvider = () => fetchLedgerStats(),
  storePath,
  challengeTtlMs = CHALLENGE_TTL_MS,
  maxOutstanding = MAX_OUTSTANDING_CHALLENGES,
  now = Date.now,
} = {}) {
  let store = { issued: {}, redeemed: {}, txBoundTo: {}, redeemedData: {} };
  if (storePath && existsSync(storePath)) {
    store = { ...store, ...JSON.parse(readFileSync(storePath, "utf8")) };
  }
  // In-flight redemption reservations (this process): one request_id and
  // one tx hash can be verifying at a time; concurrent duplicates get 409.
  const inFlightRequests = new Set();
  const inFlightTxs = new Set();

  const save = () => {
    if (!storePath) return;
    // Atomic write: temp file + rename, so a crash mid-write cannot
    // corrupt the store.
    const tmp = `${storePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(store, null, 2));
    renameSync(tmp, storePath);
  };

  const isExpired = (challenge) =>
    challenge.expiresAt != null && now() > challenge.expiresAt;

  // Drop expired, unredeemed challenges. Redeemed records stay: they are
  // the idempotency/replay evidence and grow only with real payments.
  const prune = () => {
    let changed = false;
    for (const [id, challenge] of Object.entries(store.issued)) {
      if (!store.redeemed[id] && isExpired(challenge)) {
        delete store.issued[id];
        changed = true;
      }
    }
    if (changed) save();
  };

  // Core authorization shared by the merchant route and the SDK
  // middleware. Returns { status, body, headers, authorized } and
  // never writes to a response itself.
  async function authorize(req) {
    const result = (status, body, headers = {}) => ({
      status,
      body,
      headers,
      authorized: status === 200,
    });
    const send = result;
    const url = new URL(req.url || "/", "http://localhost");

    let requestId = req.headers["x-request-id"];
    let txHash = req.headers["x-payment-tx"];
    let x402Payload = null;
    const sigHeader = req.headers["payment-signature"];
    if (sigHeader) {
      try {
        x402Payload = decodePaymentSignatureHeader(sigHeader);
        requestId = x402Payload.payload?.requestId;
        txHash = x402Payload.payload?.transaction;
      } catch {
        return send(400, { error: "malformed PAYMENT-SIGNATURE header" });
      }
    }

    if (!requestId || !txHash) {
      prune();
      const outstanding = Object.keys(store.issued).filter((id) => !store.redeemed[id]).length;
      if (outstanding >= maxOutstanding) {
        return send(429, { error: "too many outstanding payment challenges; retry shortly" });
      }
      const id = `req-${randomUUID()}`;
      const issuedAtMs = now();
      store.issued[id] = {
        price: config.price,
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: issuedAtMs + challengeTtlMs,
      };
      save();
      const paymentRequired = buildPaymentRequired({
        config,
        requestId: id,
        price: config.price,
        resourceUrl: `http://${req.headers.host || "localhost"}${url.pathname}`,
      });
      return send(402, {
        error: "payment_required",
        scheme: "leash402-mandate",
        network: config.network,
        token: config.token,
        price: config.price,
        merchant: config.merchant,
        mandate_contract: config.mandateContract,
        request_id: id,
        expires_at: new Date(issuedAtMs + challengeTtlMs).toISOString(),
        instructions:
          "x402 v2: read PAYMENT-REQUIRED, pay via the mandate contract, retry with PAYMENT-SIGNATURE. Custom x-request-id/x-payment-tx headers also accepted.",
      }, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(paymentRequired) });
    }

    const challenge = store.issued[requestId];
    if (!challenge) return send(400, { error: "unknown request_id (not issued by this merchant)" });

    // Idempotent retry: same request_id + same tx returns the same data.
    if (store.redeemed[requestId]) {
      if (store.redeemed[requestId] === txHash) {
        return send(
          200,
          paidBody(config, requestId, txHash, true, null, challenge.price, store.redeemedData[requestId]),
          settleHeaders(config, txHash, challenge.price),
        );
      }
      return send(409, { error: "request_id already redeemed with a different transaction" });
    }
    if (isExpired(challenge)) {
      prune();
      return send(410, { error: "payment challenge expired; request a new 402 challenge" });
    }
    // One transaction pays for exactly one request.
    if (store.txBoundTo[txHash] && store.txBoundTo[txHash] !== requestId) {
      return send(409, { error: "transaction already redeemed for a different request_id" });
    }
    // Reserve before the awaited RPC verification: a concurrent retry
    // for this request (or with this tx) must not also be served.
    if (inFlightRequests.has(requestId) || inFlightTxs.has(txHash)) {
      return send(409, { error: "redemption already in progress for this request_id or transaction" });
    }
    inFlightRequests.add(requestId);
    inFlightTxs.add(txHash);
    try {
      // Fetch the paid data first: if the data source is down we return
      // 502 without redeeming, so the payer can retry the same tx.
      let data;
      try {
        data = await dataProvider();
      } catch (e) {
        return send(502, { error: "paid data source unavailable; retry with the same transaction", reason: e.message });
      }
      const result = x402Payload
        ? await verifyMandatePayload({ payload: x402Payload, config, challenge, verify })
        : await verify(txHash, {
            mandateContract: config.mandateContract,
            merchant: config.merchant,
            token: config.token,
            amount: challenge.price,
            requestId,
          });
      if (!result.ok) return send(402, { error: "payment verification failed", reason: result.reason });

      store.redeemed[requestId] = txHash;
      store.txBoundTo[txHash] = requestId;
      store.redeemedData[requestId] = data;
      save();
      return send(
        200,
        paidBody(config, requestId, txHash, false, result.payment, challenge.price, data),
        settleHeaders(config, txHash, challenge.price),
      );
    } finally {
      inFlightRequests.delete(requestId);
      inFlightTxs.delete(txHash);
    }
  }

  async function handle(req, res) {
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body, null, 2));
    };
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/health") return send(200, { ok: true, service: "leash402-merchant" });
    if (url.pathname !== "/paid/report") return send(404, { error: "not found" });
    if (req.method !== "GET") return send(405, { error: "method not allowed; use GET" });
    const r = await authorize(req);
    return send(r.status, r.body, r.headers);
  }

  return { handle, authorize, store };
}

function settleHeaders(config, txHash, amount) {
  return {
    "PAYMENT-RESPONSE": encodePaymentResponseHeader(
      mandateSettleResponse({ config, txHash, amount }),
    ),
  };
}

function paidBody(config, requestId, txHash, idempotentReplay, payment, amount, data) {
  return {
    data: data ?? { report: "data unavailable in stored receipt" },
    receipt: {
      request_id: requestId,
      tx: txHash,
      // Amount is bound to the issued challenge, not the merchant's
      // current configured price (which may have changed since issue).
      amount,
      token: config.token,
      merchant: config.merchant,
      mandate_contract: config.mandateContract,
      spent_total: payment?.spentTotal ?? null,
      explorer: explorerTx(txHash),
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
