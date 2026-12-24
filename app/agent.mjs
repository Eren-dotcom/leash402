// Leash402 agent client.
//
// Calls the paid API, receives HTTP 402, pays through the owner's mandate
// contract (the agent key can only spend within the mandate's caps and
// allowlist), then retries with the transaction hash and prints the receipt.
//
// Env: AGENT_SECRET (testnet agent key, never the owner's),
//      MERCHANT_URL (default http://localhost:8402/paid/report)
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { invokeContract } from "./invoke.mjs";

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

export async function runAgent({ merchantUrl, agentSecret, fetchFn = fetch, pay = payViaMandate }) {
  const first = await fetchFn(merchantUrl);
  if (first.status !== 402) {
    throw new Error(`expected HTTP 402 from merchant, got ${first.status}`);
  }
  const challenge = await first.json();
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
  console.log(`paid on testnet: ${txHash}`);
  console.log(`explorer: https://stellar.expert/explorer/testnet/tx/${txHash}`);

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
  runAgent({
    merchantUrl: process.env.MERCHANT_URL || "http://localhost:8402/paid/report",
    agentSecret,
  }).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
