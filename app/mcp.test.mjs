import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createLeash402McpServer } from "../mcp/server.mjs";

const deployment = {
  mandateContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  merchant: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
  price: "10000000",
  perCallCap: "20000000",
  totalCap: "50000000",
};

async function withClient(opts, fn) {
  const server = createLeash402McpServer({ deployment, ...opts });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}
const text = (res) => JSON.parse(res.content.map((c) => c.text).join("\n"));

test("MCP tools/list exposes mandate tools", async () => {
  await withClient({}, async (client) => {
    const tools = await client.listTools();
    assert.deepEqual(
      tools.tools.map((t) => t.name).sort(),
      ["get_mandate_status", "pay_for_api", "simulate_attack"],
    );
  });
});

test("MCP get_mandate_status via mocked RPC simulation", async () => {
  await withClient(
    {
      agentSecret: "unused",
      simulate: async () => ({
        ok: true,
        returnValue: { spent: 10000000n, balance: 90000000n, revoked: false },
      }),
    },
    async (client) => {
      const out = text(await client.callTool({ name: "get_mandate_status", arguments: {} }));
      assert.equal(out.status.spent, "10000000");
      assert.equal(out.status.revoked, false);
    },
  );
});

test("MCP simulate_attack: injected challenge refused, simulation labelled", async () => {
  await withClient(
    {
      agentSecret: "unused",
      simulate: async () => ({ ok: false, error: "HostError: Error(Contract, #9)" }),
    },
    async (client) => {
      const out = text(
        await client.callTool({
          name: "simulate_attack",
          arguments: { kind: "injected_challenge" },
        }),
      );
      assert.equal(out.simulation, true);
      assert.equal(out.transactionSubmitted, false);
      assert.match(out.layer1AgentPinning, /refused before signing/);
      assert.match(out.layer2OnChainMandate, /reverted in simulation, no tx submitted/);
    },
  );
});
