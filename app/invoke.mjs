// Minimal Soroban invoke helper shared by the agent and the proof script.
import {
  Contract,
  Keypair,
  TransactionBuilder,
  BASE_FEE,
  rpc,
  scValToNative,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASE, RPC_URL } from "./network.mjs";

async function buildTx(secret, contractId, fn, args, rpcUrl) {
  const keypair = Keypair.fromSecret(secret);
  const server = new rpc.Server(rpcUrl);
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(120)
    .build();
  return { keypair, server, tx };
}

/** Simulate only. Returns { ok, returnValue } or { ok:false, error }. */
export async function simulateContract({ secret, contractId, fn, args = [], rpcUrl = RPC_URL }) {
  const { server, tx } = await buildTx(secret, contractId, fn, args, rpcUrl);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return { ok: false, error: sim.error };
  return { ok: true, returnValue: sim.result?.retval ? scValToNative(sim.result.retval) : null };
}

/** Simulate, sign, submit, wait. Returns { hash, returnValue }. Throws on rejection. */
export async function invokeContract({ secret, contractId, fn, args = [], rpcUrl = RPC_URL }) {
  const { keypair, server, tx } = await buildTx(secret, contractId, fn, args, rpcUrl);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${fn} rejected in simulation: ${sim.error}`);
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`${fn} submission failed: ${JSON.stringify(sent.errorResult)}`);
  }
  const final = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (final.status !== "SUCCESS") {
    throw new Error(`${fn} transaction ${sent.hash} ended as ${final.status}`);
  }
  return {
    hash: sent.hash,
    returnValue: final.returnValue ? scValToNative(final.returnValue) : null,
  };
}
