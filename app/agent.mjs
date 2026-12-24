// Leash402 agent client.
//
// Calls the paid API, receives HTTP 402, pays through the owner's mandate
// contract (the agent key can only spend within the mandate's caps and
// allowlist), then retries with the transaction hash and prints the receipt.
//
// The agent does NOT blindly trust the merchant's 402 challenge: it pins
// the expected mandate contract, merchant, token and maximum price from
// local config (deployment.json / env) and rejects any challenge that
// does not match, before signing anything.
//
// Env: AGENT_SECRET (testnet agent key, never the owner's),
//      MERCHANT_URL (default http://localhost:8402/paid/report),
//      LEASH402_CONFIG (default ../deployment.json),
//      EXPECTED_MANDATE / EXPECTED_MERCHANT / EXPECTED_TOKEN /
//      MAX_PRICE_STROOPS (override the pinned values)
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { invokeContract } from "./invoke.mjs";
import { explorerTx } from "./network.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** Pinned expectations the 402 challenge must match before we sign. */
export function loadExpected() {
  const path = process.env.LEASH402_CONFIG || join(here, "..", "deployment.json");
  const d = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const expected = {
    mandateContract: process.env.EXPECTED_MANDATE || d.mandateContract,
    merchant: process.env.EXPECTED_MERCHANT || d.merchant,
    token: process.env.EXPECTED_TOKEN || d.token,
    // Default ceiling is the mandate's per-call cap from local config.
    maxPrice: process.env.MAX_PRICE_STROOPS || d.perCallCap || d.price,
  };
  for (const [k, v] of Object.entries(expected)) {
    if (!v) throw new Error(`missing pinned ${k}: set deployment.json or EXPECTED_* env`);
  }
  return expected;
}

/** Reject a 402 challenge that does not match the pinned expectation. */
export function validateChallenge(challenge, expected) {
  if (!challenge || typeof challenge !== "object") throw new Error("malformed 402 challenge");
  if (challenge.mandate_contract !== expected.mandateContract) {
    throw new Error(
      `402 challenge mandate ${challenge.mandate_contract} != pinned ${expected.mandateContract}; refusing to sign`,
    );
  }
  if (challenge.merchant !== expected.merchant) {
    throw new Error(
      `402 challenge merchant ${challenge.merchant} != pinned ${expected.merchant}; refusing to sign`,
    );
  }
  if (challenge.token !== expected.token) {
    throw new Error(
      `402 challenge token ${challenge.token} != pinned ${expected.token}; refusing to sign`,
    );
  }
  let price;
  try {
    price = BigInt(challenge.price);
  } catch {
    throw new Error(`402 challenge price is not an integer: ${challenge.price}`);
  }
  if (price <= 0n) throw new Error("402 challenge price must be positive");
  if (price > BigInt(expected.maxPrice)) {
    throw new Error(
      `402 challenge price ${price} exceeds pinned max ${expected.maxPrice}; refusing to sign`,
    );
  }
  if (
    typeof challenge.request_id !== "string" ||
    challenge.request_id.length === 0 ||
    challenge.request_id.length > 128
  ) {
    throw new Error("402 challenge request_id missing or too long");
  }
  return challenge;
}

/** Invoke mandate.pay(merchant, amount, requestId) signed by the agent. */
export async function payViaMandate({ agentSecret, mandateContract, merchant, amount, requestId }) {
  const { hash } = await invokeContract({
    secret: agentSecret,
    contractId: mandateContract,
    fn: "pay",
    args: [
      new Address(merchant).toScVal(),
      nativeToScVal(BigInt(amount), { type: "i128" }),
      nativeToScVal(requestId),
    ],
  });
  return hash;
}

export async function runAgent({
  merchantUrl,
  agentSecret,
  expected = loadExpected(),
  fetchFn = fetch,
  pay = payViaMandate,
}) {
  const first = await fetchFn(merchantUrl);
  if (first.status !== 402) {
    throw new Error(`expected HTTP 402 from merchant, got ${first.status}`);
  }
  const challenge = validateChallenge(await first.json(), expected);
  console.log(
    `402 payment required: ${challenge.price} stroops to ${challenge.merchant} ` +
      `via mandate ${challenge.mandate_contract} (request ${challenge.request_id})`,
  );
  const txHash = await pay({
    agentSecret,
    mandateContract: challenge.mandate_contract,
    merchant: challenge.merchant,
    amount: challenge.price,
    requestId: challenge.request_id,
  });
  console.log(`paid: ${txHash}`);
  console.log(`explorer: ${explorerTx(txHash)}`);

  const retry = await fetchFn(merchantUrl, {
    headers: { "x-request-id": challenge.request_id, "x-payment-tx": txHash },
  });
  const body = await retry.json();
  if (retry.status !== 200) {
    throw new Error(`merchant rejected payment (${retry.status}): ${JSON.stringify(body)}`);
  }
  console.log("merchant verified Payment event and served data:");
  console.log(JSON.stringify(body, null, 2));
  return { challenge, txHash, body };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const agentSecret = process.env.AGENT_SECRET;
  if (!agentSecret) {
    console.error("AGENT_SECRET is required (testnet agent key). See README / scripts/demo.sh.");
    process.exit(1);
  }
  // Default flow is standard x402 v2 headers with the mandate scheme.
  import("./x402.mjs")
    .then(({ runAgentX402 }) =>
      runAgentX402({
        merchantUrl: process.env.MERCHANT_URL || "http://localhost:8402/paid/report",
        agentSecret,
        expected: loadExpected(),
      }),
    )
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
