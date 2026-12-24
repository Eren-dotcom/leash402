// Network configuration. Default is testnet; set STELLAR_NETWORK=mainnet
// plus STELLAR_RPC_URL (and optionally HORIZON_URL) to point the agent,
// merchant and scripts at mainnet. Nothing here holds keys.
import { Networks } from "@stellar/stellar-sdk";

export const NETWORK = process.env.STELLAR_NETWORK || "testnet";
if (!["testnet", "mainnet"].includes(NETWORK)) {
  throw new Error(`STELLAR_NETWORK must be testnet or mainnet, got ${NETWORK}`);
}

export const NETWORK_PASSPHRASE =
  NETWORK === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

export const RPC_URL =
  process.env.STELLAR_RPC_URL ||
  (NETWORK === "mainnet" ? "" : "https://soroban-testnet.stellar.org");
if (!RPC_URL) {
  throw new Error("STELLAR_RPC_URL is required for mainnet (no default public RPC is assumed)");
}

export const HORIZON_URL =
  process.env.HORIZON_URL ||
  (NETWORK === "mainnet"
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org");

const EXPLORER_BASE =
  NETWORK === "mainnet"
    ? "https://stellar.expert/explorer/public"
    : "https://stellar.expert/explorer/testnet";

export const explorerTx = (hash) => `${EXPLORER_BASE}/tx/${hash}`;
export const explorerContract = (id) => `${EXPLORER_BASE}/contract/${id}`;
