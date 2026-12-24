// Deploy the Leash402 wasm to Stellar testnet via the JS SDK
// (upload wasm + create contract). Prints the contract ID to stdout.
// Env: OWNER_SECRET, WASM_PATH (default target/wasm32v1-none/release/leash402.wasm)
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  Address, BASE_FEE, Keypair, Networks, Operation,
  TransactionBuilder, rpc, scValToNative,
} from "@stellar/stellar-sdk";
import { RPC_URL } from "../app/verify.mjs";

const keypair = Keypair.fromSecret(process.env.OWNER_SECRET);
const server = new rpc.Server(RPC_URL);

async function submit(op, label) {
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET,
  }).addOperation(op).setTimeout(120).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${label} simulation failed: ${sim.error}`);
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`${label} submission failed`);
  const final = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (final.status !== "SUCCESS") throw new Error(`${label} tx ${sent.hash} ended as ${final.status}`);
  console.error(`${label}: ${sent.hash}`);
  return final;
}

const wasm = readFileSync(process.env.WASM_PATH || "target/wasm32v1-none/release/leash402.wasm");
const upload = await submit(Operation.uploadContractWasm({ wasm }), "upload wasm");
const wasmHash = Buffer.from(scValToNative(upload.returnValue));
const create = await submit(
  Operation.createCustomContract({
    address: new Address(keypair.publicKey()),
    wasmHash,
    salt: randomBytes(32),
  }),
  "create contract",
);
console.log(scValToNative(create.returnValue));
