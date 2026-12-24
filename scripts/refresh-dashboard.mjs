// Refresh dashboard/data.json spent/balance/revoked from chain.
// Env: AGENT_SECRET (any funded testnet account works as simulation source)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { simulateContract } from "../app/invoke.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const path = join(root, "dashboard", "data.json");
const dash = JSON.parse(readFileSync(path, "utf8"));
const status = await simulateContract({
  secret: process.env.AGENT_SECRET, contractId: dash.mandateContract, fn: "status",
});
dash.spent = status.returnValue.spent.toString();
dash.balance = status.returnValue.balance.toString();
dash.revoked = status.returnValue.revoked;
dash.generatedAt = new Date().toISOString();
writeFileSync(path, JSON.stringify(dash, null, 2));
console.log(`dashboard refreshed: spent=${dash.spent} balance=${dash.balance} revoked=${dash.revoked}`);
