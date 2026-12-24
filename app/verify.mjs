// Merchant-side payment verification.
//
// A payment counts only if the Stellar RPC says the transaction succeeded
// AND it contains a `Payment` contract event from the expected mandate
// contract whose merchant, token, amount and request_id all match the
// 402 challenge the merchant issued. Anything else is rejected.
import { Address, StrKey, rpc, scValToNative } from "@stellar/stellar-sdk";

export const RPC_URL = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";

const val = (x) => (typeof x === "function" ? x() : x);

// The SDK returns contract events as plain JSON-ish objects
// ({contract_id, body:{v0:{topics:[{symbol},{address}], data:{vec:[...]}}}}),
// while unit tests build real XDR objects. Decode both.
const PLAIN_KINDS = new Set(["symbol", "string", "address", "i128", "u128", "i64", "u64", "vec"]);
function native(v) {
  const keys = v && typeof v === "object" ? Object.keys(v) : [];
  if (keys.length === 1 && PLAIN_KINDS.has(keys[0])) {
    const [kind] = keys;
    const value = v[kind];
    if (kind === "vec") return value.map(native);
    if (["i128", "u128", "i64", "u64"].includes(kind)) return BigInt(value);
    return value; // symbol / string / address
  }
  return scValToNative(v);
}

/** Decode Payment events out of an RPC getTransaction response. */
export function decodePaymentEvents(txResponse) {
  const groups = txResponse?.events?.contractEventsXdr ?? [];
  const payments = [];
  for (const evt of groups.flat()) {
    try {
      const body = val(evt.body)?.v0;
      if (!body) continue;
      const topics = val(body.topics).map(native);
      if (topics[0] !== "Payment") continue;
      const [token, amount, requestId, spentTotal] = native(val(body.data));
      payments.push({
        // RPC events carry contractId as raw bytes; tests may use a
        // plain contract_id string or an ScAddress.
        contract:
          evt.contract_id ??
          (val(evt.contractId)?.value instanceof Uint8Array
            ? StrKey.encodeContract(Buffer.from(val(evt.contractId).value))
            : Address.fromScAddress(val(evt.contractId)).toString()),
        merchant: String(topics[1]),
        token: String(token),
        amount: BigInt(amount).toString(),
        requestId: String(requestId),
        spentTotal: BigInt(spentTotal).toString(),
      });
    } catch {
      // Not a Payment event we understand; ignore it.
    }
  }
  return payments;
}

/**
 * Pure check, unit-tested with mocked RPC responses.
 * expected: { mandateContract, merchant, token, amount, requestId }
 * Returns { ok: true, payment } or { ok: false, reason }.
 */
export function verifyPayment(txResponse, expected) {
  if (!txResponse || txResponse.status === "NOT_FOUND") {
    return { ok: false, reason: "transaction not found" };
  }
  if (txResponse.status !== "SUCCESS") {
    return { ok: false, reason: `transaction status is ${txResponse.status}` };
  }
  const payments = decodePaymentEvents(txResponse);
  if (payments.length === 0) {
    return { ok: false, reason: "no Payment event in transaction" };
  }
  const match = payments.find(
    (p) =>
      p.contract === expected.mandateContract &&
      p.merchant === expected.merchant &&
      p.token === expected.token &&
      p.amount === BigInt(expected.amount).toString() &&
      p.requestId === expected.requestId,
  );
  if (!match) {
    return { ok: false, reason: "Payment event does not match the 402 challenge" };
  }
  return { ok: true, payment: match };
}

/** Fetch the transaction from Stellar RPC and verify it. */
export async function fetchAndVerify(txHash, expected, rpcUrl = RPC_URL) {
  if (!/^[0-9a-fA-F]{64}$/.test(txHash || "")) {
    return { ok: false, reason: "malformed transaction hash" };
  }
  const server = new rpc.Server(rpcUrl);
  let tx;
  try {
    tx = await server.getTransaction(txHash.toLowerCase());
  } catch (e) {
    return { ok: false, reason: `RPC lookup failed: ${e.message}` };
  }
  return verifyPayment(tx, expected);
}
