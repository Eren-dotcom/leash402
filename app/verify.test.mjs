import { test } from "node:test";
import assert from "node:assert/strict";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { verifyPayment, decodePaymentEvents } from "./verify.mjs";

const contractAddr = () => StrKey.encodeContract(randomBytes(32));
const mandate = contractAddr();
const merchant = Keypair.random().publicKey();
const token = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const expected = {
  mandateContract: mandate,
  merchant,
  token,
  amount: "10000000",
  requestId: "req-123",
};

// Build a mocked RPC getTransaction response carrying a real XDR
// ContractEvent, so decoding is exercised exactly as on testnet.
function txWithPayment({ contract = mandate, to = merchant, tok = token, amount = 10000000n, requestId = "req-123", status = "SUCCESS" } = {}) {
  const evt = new xdr.ContractEvent({
    type: xdr.ContractEventType.contract,
    contractId: new Address(contract).toScAddress(),
    body: xdr.ContractEventBody.v0(
      new xdr.ContractEventV0({
        topics: [nativeToScVal("Payment", { type: "symbol" }), new Address(to).toScVal()],
        data: xdr.ScVal.scvVec([
          new Address(tok).toScVal(),
          nativeToScVal(amount, { type: "i128" }),
          nativeToScVal(requestId),
          nativeToScVal(amount, { type: "i128" }),
        ]),
      }),
    ),
  });
  return { status, events: { contractEventsXdr: [[evt]], transactionEventsXdr: [] } };
}

test("accepts a matching Payment event", () => {
  const r = verifyPayment(txWithPayment(), expected);
  assert.equal(r.ok, true);
  assert.equal(r.payment.amount, "10000000");
  assert.equal(r.payment.requestId, "req-123");
});

test("rejects not-found and failed transactions", () => {
  assert.equal(verifyPayment({ status: "NOT_FOUND" }, expected).ok, false);
  assert.equal(verifyPayment(txWithPayment({ status: "FAILED" }), expected).ok, false);
});

test("rejects forged / mismatched payments", () => {
  const other = Keypair.random().publicKey();
  assert.equal(verifyPayment(txWithPayment({ to: other }), expected).ok, false, "wrong merchant");
  assert.equal(verifyPayment(txWithPayment({ amount: 1n }), expected).ok, false, "wrong amount");
  assert.equal(verifyPayment(txWithPayment({ requestId: "req-other" }), expected).ok, false, "wrong request_id");
  assert.equal(
    verifyPayment(txWithPayment({ contract: contractAddr() }), expected).ok,
    false,
    "wrong mandate contract",
  );
  assert.equal(
    verifyPayment(txWithPayment({ tok: contractAddr() }), expected).ok,
    false,
    "wrong token",
  );
});

test("accepts the plain JSON event shape the SDK returns from RPC", () => {
  // Shape captured from a real testnet getTransaction response.
  const tx = {
    status: "SUCCESS",
    events: {
      contractEventsXdr: [[
        {
          contract_id: token, type: "contract",
          body: { v0: { topics: [{ symbol: "transfer" }], data: { i128: "10000000" } } },
        },
        {
          contract_id: mandate, type: "contract",
          body: {
            v0: {
              topics: [{ symbol: "Payment" }, { address: merchant }],
              data: { vec: [{ address: token }, { i128: "10000000" }, { string: "req-123" }, { i128: "10000000" }] },
            },
          },
        },
      ]],
      transactionEventsXdr: [],
    },
  };
  const r = verifyPayment(tx, expected);
  assert.equal(r.ok, true);
  assert.equal(r.payment.spentTotal, "10000000");
});

test("rejects a successful tx with no Payment event", () => {
  const tx = { status: "SUCCESS", events: { contractEventsXdr: [[]], transactionEventsXdr: [] } };
  assert.equal(verifyPayment(tx, expected).ok, false);
  assert.deepEqual(decodePaymentEvents(tx), []);
});
