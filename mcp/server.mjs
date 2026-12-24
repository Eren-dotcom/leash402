// leash402 MCP server: agent tools over a capped payment mandate.
//
// Tools:
//   get_mandate_status  read mandate config/spent/caps (RPC simulation)
//   pay_for_api         pay a 402 API through the mandate (x402 v2
//                       headers, pinned challenge checks, caps on-chain)
//   simulate_attack     over-cap / non-allowlisted / injected-challenge
//                       attempts; simulation only, labelled, no tx sent
//
// This is MCP tooling for an agent host plus a scripted/injection demo.
// No LLM is bundled or claimed; the mandate enforces policy regardless
// of what instructs the tool call.
//
// Run (stdio): node mcp/server.mjs   (env: AGENT_SECRET, LEASH402_CONFIG)
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { loadExpected, validateChallenge } from "../app/agent.mjs";
import { simulateContract } from "../app/invoke.mjs";
import { runAgentX402 } from "../app/x402.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const json = (obj) => ({
  content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
});
const plain = (v) =>
  JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x)));

export function loadDeployment() {
  const path = process.env.LEASH402_CONFIG || join(root, "deployment.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

export function createLeash402McpServer({
  deployment = loadDeployment(),
  agentSecret = process.env.AGENT_SECRET,
  pay,
  simulate = simulateContract,
  fetchFn = fetch,
} = {}) {
  const server = new McpServer({ name: "leash402", version: "0.2.0" });
  const expected = () => ({
    mandateContract: deployment.mandateContract,
    merchant: deployment.merchant,
    token: deployment.token,
    maxPrice: deployment.perCallCap || deployment.price,
  });

  server.registerTool(
    "get_mandate_status",
    {
      description:
        "Read the leash402 mandate: caps, allowlist, spent, epoch spend, balance, revoked, expiry. Read-only RPC simulation; no key spends anything.",
      inputSchema: {},
    },
    async () => {
      if (!agentSecret || !deployment.mandateContract) {
        return json({
          source: "deployment.json snapshot (set AGENT_SECRET for live RPC status)",
          deployment,
        });
      }
      const sim = await simulate({
        secret: agentSecret,
        contractId: deployment.mandateContract,
        fn: "status",
      });
      if (!sim.ok) return json({ error: sim.error });
      return json({ source: "Stellar RPC status() simulation", status: plain(sim.returnValue) });
    },
  );

  server.registerTool(
    "pay_for_api",
    {
      description:
        "Pay for an x402 API through the mandate. The 402 challenge is pinned against local config (mandate, merchant, token, max price) before signing; caps and allowlist are enforced on-chain. Returns tx hash, paid data and settlement.",
      inputSchema: {
        merchantUrl: z.string().url().describe("Paid API URL that returns HTTP 402"),
      },
    },
    async ({ merchantUrl }) => {
      if (!agentSecret) return json({ error: "AGENT_SECRET is required to pay" });
      try {
        const { txHash, body, settlement } = await runAgentX402({
          merchantUrl,
          agentSecret,
          expected: expected(),
          fetchFn,
          pay,
        });
        return json({ txHash, data: body.data, receipt: body.receipt, settlement });
      } catch (e) {
        return json({ error: e.message, paid: false });
      }
    },
  );

  server.registerTool(
    "simulate_attack",
    {
      description:
        "Simulate an attack on the mandate: over_cap, non_allowlisted, or injected_challenge (injected instruction paying a stranger 100 XLM). Simulation only — no transaction is submitted and no tx hash exists for reverts.",
      inputSchema: {
        kind: z.enum(["over_cap", "non_allowlisted", "injected_challenge"]),
      },
    },
    async ({ kind }) => {
      const exp = expected();
      const stranger = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
      // Layer 1: agent-side pinning refuses injected/swapped challenges.
      const injected = {
        mandate_contract: exp.mandateContract,
        merchant: kind === "over_cap" ? exp.merchant : stranger,
        token: exp.token,
        price: kind === "non_allowlisted" ? String(exp.maxPrice) : "1000000000",
        request_id: "req-attack",
      };
      let layer1;
      try {
        validateChallenge(injected, exp);
        layer1 = "challenge passed pinning (on-chain layer decides)";
      } catch (e) {
        layer1 = `refused before signing: ${e.message}`;
      }
      // Layer 2: on-chain simulation revert, when a key is available.
      let layer2 = "skipped (set AGENT_SECRET for on-chain simulation)";
      if (agentSecret && deployment.mandateContract) {
        const merchant = kind === "over_cap" ? exp.merchant : stranger;
        const amount = kind === "non_allowlisted" ? BigInt(exp.maxPrice) : 1_000_000_000n;
        const sim = await simulate({
          secret: agentSecret,
          contractId: deployment.mandateContract,
          fn: "pay",
          args: [
            new Address(merchant).toScVal(),
            nativeToScVal(amount, { type: "i128" }),
            nativeToScVal("req-attack"),
          ],
        });
        layer2 = sim.ok
          ? "FAIL: simulation succeeded"
          : `reverted in simulation, no tx submitted: ${sim.error}`;
      }
      return json({
        kind,
        simulation: true,
        transactionSubmitted: false,
        layer1AgentPinning: layer1,
        layer2OnChainMandate: layer2,
      });
    },
  );

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createLeash402McpServer();
  await server.connect(new StdioServerTransport());
}
