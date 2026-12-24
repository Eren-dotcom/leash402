// Deploy the Leash402 wasm to Stellar testnet via the JS SDK
// (upload wasm + create contract WITH constructor args, so the mandate
// is initialized atomically at deploy — no init front-running window).
// Prints the contract ID to stdout; writes {contractId, uploadTx,
// createTx} JSON to DEPLOY_JSON if set.
// Env: OWNER_SECRET, OWNER_ADDR, AGENT_ADDR, MERCHANT_ADDR,
//      EXPIRY_UNIX, WASM_PATH (default target/wasm32v1-none/release/leash402.wasm)
import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  Address, BASE_FEE, Keypair, Operation, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, RPC_URL } from "../app/network.mjs";

const env = process.env;
const XLM = 10_000_000n;
const TOKEN = env.TOKEN || "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const keypair = Keypair.fromSecret(env.OWNER_SECRET);
const server = new rpc.Server(RPC_URL);
const addr = (a) => new Address(a).toScVal();
const i128 = (n) => nativeToScVal(BigInt(n), { type: "i128" });

async function submit(op, label) {
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE,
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
  return { hash: sent.hash, final };
}

const wasm = readFileSync(env.WASM_PATH || "target/wasm32v1-none/release/leash402.wasm");
const upload = await submit(Operation.uploadContractWasm({ wasm }), "upload wasm");
const wasmHash = Buffer.from(scValToNative(upload.final.returnValue));
// Caps: per-call 2 XLM, total 5 XLM, epoch 3 XLM per day.
const constructorArgs = [
  addr(env.OWNER_ADDR), addr(env.AGENT_ADDR), addr(TOKEN),
  i128(2n * XLM), i128(5n * XLM), i128(3n * XLM),
  nativeToScVal(86_400n, { type: "u64" }),
  xdr.ScVal.scvVec([addr(env.MERCHANT_ADDR)]),
  nativeToScVal(BigInt(env.EXPIRY_UNIX), { type: "u64" }),
];
const create = await submit(
  Operation.createCustomContract({
    address: new Address(keypair.publicKey()),
    wasmHash,
    salt: randomBytes(32),
    constructorArgs,
  }),
  "create contract (constructor init)",
);
const contractId = scValToNative(create.final.returnValue);
if (env.DEPLOY_JSON) {
  writeFileSync(
    env.DEPLOY_JSON,
    JSON.stringify({ contractId, uploadTx: upload.hash, createTx: create.hash }, null, 2),
  );
}
console.log(contractId);
