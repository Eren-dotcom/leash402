// Leash402 testnet proof run.
//
// Expects a freshly deployed (uninitialized) mandate contract and
// friendbot-funded testnet identities in env:
//   CONTRACT_ID, OWNER_SECRET, AGENT_SECRET,
//   OWNER_ADDR, AGENT_ADDR, MERCHANT_ADDR, STRANGER_ADDR
// Secrets are used in-process only and never written to disk or printed.
//
// Flow: init -> deposit 10 XLM -> merchant 402 -> agent pays 1 XLM ->
// merchant verifies Payment event -> rejected attempts (simulation) ->
// revoke -> post-revoke pay rejected -> withdraw unspent 9 XLM.
// Writes TESTNET_PROOF.json (merged by deploy-and-proof.sh with the
// separate live demo mandate).
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { invokeContract, simulateContract } from "../app/invoke.mjs";
import { createMerchant } from "../app/merchant.mjs";
import { runAgent } from "../app/agent.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const XLM = 10_000_000n;
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"; // native XLM SAC, testnet
const contractId = env.CONTRACT_ID;
const explorerTx = (h) => `https://stellar.expert/explorer/testnet/tx/${h}`;
const addr = (a) => new Address(a).toScVal();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });

const ERROR_NAMES = {
  7: "Revoked", 8: "Expired", 9: "NotAllowlisted",
  10: "PerCallCapExceeded", 11: "TotalCapExceeded", 12: "ReplayRequest",
  13: "InsufficientBalance",
};

const proof = {
  network: "testnet",
  generatedAt: new Date().toISOString(),
  token: TOKEN,
  tokenNote: "native XLM via Stellar Asset Contract",
  proofMandate: {
    contractId,
    explorer: `https://stellar.expert/explorer/testnet/contract/${contractId}`,
    owner: env.OWNER_ADDR,
    agent: env.AGENT_ADDR,
    merchant: env.MERCHANT_ADDR,
    perCallCapStroops: (2n * XLM).toString(),
    totalCapStroops: (5n * XLM).toString(),
    depositStroops: (10n * XLM).toString(),
    priceStroops: XLM.toString(),
  },
  transactions: {},
  rejectedAttempts: {},
  merchantChecks: {},
};
const record = (key, hash, proves) => {
  proof.transactions[key] = { hash, explorer: explorerTx(hash), proves };
  console.log(`${key}: ${hash}`);
};

async function rejectedAttempt(key, merchantAddr, amount, requestId, expectCode) {
  const sim = await simulateContract({
    secret: env.AGENT_SECRET,
    contractId,
    fn: "pay",
    args: [addr(merchantAddr), i128(amount), nativeToScVal(requestId)],
  });
  if (sim.ok) throw new Error(`${key}: expected rejection but simulation succeeded`);
  const code = Number(sim.error.match(/Error\(Contract, #(\d+)\)/)?.[1]);
  proof.rejectedAttempts[key] = {
    kind: "simulation (rejected before submission; no tx hash exists)",
    command: `stellar contract invoke --id ${contractId} --network testnet --source <agent> -- pay --merchant ${merchantAddr} --amount ${amount} --request_id ${requestId}`,
    error: sim.error,
    contractErrorCode: code,
    contractError: ERROR_NAMES[code] ?? "unknown",
    expectedError: ERROR_NAMES[expectCode],
    matchesExpected: code === expectCode,
  };
  console.log(`${key}: rejected in simulation, contract error #${code} (${ERROR_NAMES[code]})`);
  if (code !== expectCode) throw new Error(`${key}: expected error #${expectCode}, got #${code}: ${sim.error}`);
}

// 1. init + deposit
const expiry = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
proof.proofMandate.expiryUnix = expiry;
let r = await invokeContract({
  secret: env.OWNER_SECRET, contractId, fn: "init",
  args: [
    addr(env.OWNER_ADDR), addr(env.AGENT_ADDR), addr(TOKEN),
    i128(2n * XLM), i128(5n * XLM),
    xdr.ScVal.scvVec([addr(env.MERCHANT_ADDR)]),
    nativeToScVal(BigInt(expiry), { type: "u64" }),
  ],
});
record("init", r.hash, "Mandate created: agent bound, merchant allowlisted, per-call cap 2 XLM, total cap 5 XLM, 7-day expiry");

r = await invokeContract({
  secret: env.OWNER_SECRET, contractId, fn: "deposit", args: [i128(10n * XLM)],
});
record("deposit", r.hash, "Owner pre-funded the mandate with 10 XLM (the agent's maximum possible spend)");

// 2. Merchant 402 flow end-to-end (real HTTP server, real RPC verification)
const config = {
  mandateContract: contractId, merchant: env.MERCHANT_ADDR,
  token: TOKEN, price: XLM.toString(), network: "testnet",
};
const { handle } = createMerchant({ config, storePath: join(root, "app", ".merchant-store.json") });
const server = createServer(handle);
await new Promise((res) => server.listen(0, res));
const url = `http://localhost:${server.address().port}/paid/report`;
try {
  const { challenge, txHash, body } = await runAgent({ merchantUrl: url, agentSecret: env.AGENT_SECRET });
  record("agentPayVia402", txHash, "Agent paid 1 XLM through the mandate after HTTP 402; merchant verified the on-chain Payment event (contract, merchant, token, amount, request_id) before serving data");
  proof.merchantChecks.paidFlow = {
    requestId: challenge.request_id,
    merchantServedData: Boolean(body.data?.report),
    receiptSpentTotal: body.receipt.spent_total,
  };

  // Idempotent retry: same request_id + tx -> 200 again.
  const again = await fetch(url, { headers: { "x-request-id": challenge.request_id, "x-payment-tx": txHash } });
  proof.merchantChecks.idempotentRetryStatus = again.status;
  console.log(`idempotent retry: HTTP ${again.status}`);

  // Replay: same tx against a fresh request_id -> 409.
  const c2 = await (await fetch(url)).json();
  const replay = await fetch(url, { headers: { "x-request-id": c2.request_id, "x-payment-tx": txHash } });
  proof.merchantChecks.replayedTxForNewRequestStatus = replay.status;
  console.log(`replayed tx for new request: HTTP ${replay.status}`);

  // Forged tx hash -> 402.
  const c3 = await (await fetch(url)).json();
  const forged = await fetch(url, { headers: { "x-request-id": c3.request_id, "x-payment-tx": "0".repeat(64) } });
  proof.merchantChecks.forgedTxStatus = forged.status;
  console.log(`forged tx hash: HTTP ${forged.status}`);

  // 3. On-chain rejections (simulation; contract reverts with distinct errors)
  await rejectedAttempt("overPerCallCap", env.MERCHANT_ADDR, 3n * XLM, "proof-over-cap", 10);
  await rejectedAttempt("nonAllowlistedMerchant", env.STRANGER_ADDR, XLM, "proof-stranger", 9);
  await rejectedAttempt("replayedRequestId", env.MERCHANT_ADDR, XLM, challenge.request_id, 12);
} finally {
  server.close();
}

// 4. Revoke, post-revoke rejection, withdraw unspent
r = await invokeContract({ secret: env.OWNER_SECRET, contractId, fn: "revoke" });
record("revoke", r.hash, "Owner revoked the mandate");
await rejectedAttempt("payAfterRevoke", env.MERCHANT_ADDR, XLM, "proof-after-revoke", 7);

r = await invokeContract({ secret: env.OWNER_SECRET, contractId, fn: "withdraw" });
record("withdraw", r.hash, "Owner withdrew the unspent balance");
proof.transactions.withdraw.returnedStroops = r.returnValue?.toString();

const status = await simulateContract({ secret: env.OWNER_SECRET, contractId, fn: "status" });
proof.finalStatus = JSON.parse(
  JSON.stringify(status.returnValue, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
);
console.log("final status:", JSON.stringify(proof.finalStatus));

writeFileSync(join(root, "TESTNET_PROOF.json"), JSON.stringify(proof, null, 2));
console.log("wrote TESTNET_PROOF.json");
