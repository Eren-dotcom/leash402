// Set up the live demo mandate (separate from the proof mandate, which
// ends revoked + withdrawn) and write deployment.json + dashboard data.
// Env: CONTRACT_ID, OWNER_SECRET, OWNER_ADDR, AGENT_ADDR, MERCHANT_ADDR
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { invokeContract, simulateContract } from "../app/invoke.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = process.env;
const XLM = 10_000_000n;
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const contractId = env.CONTRACT_ID;
const addr = (a) => new Address(a).toScVal();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });
const expiry = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;

const init = await invokeContract({
  secret: env.OWNER_SECRET, contractId, fn: "init",
  args: [
    addr(env.OWNER_ADDR), addr(env.AGENT_ADDR), addr(TOKEN),
    i128(2n * XLM), i128(5n * XLM),
    xdr.ScVal.scvVec([addr(env.MERCHANT_ADDR)]),
    nativeToScVal(BigInt(expiry), { type: "u64" }),
  ],
});
const deposit = await invokeContract({
  secret: env.OWNER_SECRET, contractId, fn: "deposit", args: [i128(10n * XLM)],
});
console.log(`demo mandate init: ${init.hash}`);
console.log(`demo mandate deposit: ${deposit.hash}`);

const deployment = {
  network: "testnet",
  mandateContract: contractId,
  merchant: env.MERCHANT_ADDR,
  owner: env.OWNER_ADDR,
  agent: env.AGENT_ADDR,
  token: TOKEN,
  price: XLM.toString(),
  perCallCap: (2n * XLM).toString(),
  totalCap: (5n * XLM).toString(),
  expiryUnix: expiry,
  explorer: `https://stellar.expert/explorer/testnet/contract/${contractId}`,
};
writeFileSync(join(root, "deployment.json"), JSON.stringify(deployment, null, 2));

// Dashboard snapshot (honest: generated at setup; page also links explorer
// for live state). Refreshed by scripts/refresh-dashboard.mjs.
const status = await simulateContract({ secret: env.OWNER_SECRET, contractId, fn: "status" });
const dash = {
  generatedAt: new Date().toISOString(),
  ...deployment,
  spent: status.returnValue.spent.toString(),
  balance: status.returnValue.balance.toString(),
  revoked: status.returnValue.revoked,
  proof: existsSync(join(root, "TESTNET_PROOF.json"))
    ? JSON.parse(readFileSync(join(root, "TESTNET_PROOF.json"), "utf8"))
    : null,
};
writeFileSync(join(root, "dashboard", "data.json"), JSON.stringify(dash, null, 2));

// Merge demo mandate into the proof file, clearly labelled.
if (dash.proof) {
  dash.proof.demoMandate = {
    ...deployment,
    note: "Live demo mandate (not revoked). The proof mandate above ends revoked + withdrawn; this one backs deployment.json, the dashboard and scripts/demo.sh.",
    initTx: init.hash,
    depositTx: deposit.hash,
  };
  writeFileSync(join(root, "TESTNET_PROOF.json"), JSON.stringify(dash.proof, null, 2));
}
console.log(`demo mandate live: ${contractId}`);
