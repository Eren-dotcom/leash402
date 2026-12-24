// x402 v2 transport with a custom "leash402-mandate" scheme.
//
// Standard parts (from @x402/core 2.35.0): PAYMENT-REQUIRED,
// PAYMENT-SIGNATURE and PAYMENT-RESPONSE headers carrying base64 JSON
// PaymentRequired / PaymentPayload / SettleResponse objects, CAIP-2
// network "stellar:testnet", and the x402Client spend-controls layer.
//
// Custom part: the scheme. The stock @x402/stellar "exact" scheme has
// the client sign a Soroban auth entry for a token transfer from the
// client's own wallet, settled by a facilitator. That bypasses the
// mandate, so leash402 defines its own scheme instead: the payload
// carries the mandate pay() transaction hash + request_id, settlement
// already happened on-chain through the mandate, and the merchant acts
// as its own facilitator (self-facilitator) verifying the Payment event
// against Stellar RPC. This is x402 v2 transport with a custom scheme,
// not "exact" scheme compliance. Asset is the native XLM SAC on
// testnet, not USDC.
import { x402Client } from "@x402/core/client";
import { x402HTTPClient } from "@x402/core/http";
import { STELLAR_PUBNET_CAIP2, STELLAR_TESTNET_CAIP2 } from "@x402/stellar";
import { NETWORK } from "./network.mjs";
import { validateChallenge } from "./agent.mjs";

export const X402_SCHEME = "leash402-mandate";
export const X402_NETWORK =
  NETWORK === "mainnet" ? STELLAR_PUBNET_CAIP2 : STELLAR_TESTNET_CAIP2;

/** PaymentRequirements for one issued challenge. */
export function mandateRequirements({ config, requestId, price }) {
  return {
    scheme: X402_SCHEME,
    network: X402_NETWORK,
    asset: config.token,
    amount: String(price),
    payTo: config.merchant,
    maxTimeoutSeconds: 600,
    extra: { mandateContract: config.mandateContract, request_id: requestId },
  };
}

/** PaymentRequired object for the PAYMENT-REQUIRED header. */
export function buildPaymentRequired({ config, requestId, price, resourceUrl }) {
  return {
    x402Version: 2,
    error: "payment_required",
    resource: {
      url: resourceUrl,
      description: "Live Stellar ledger and fee stats, paid via leash402 mandate",
      mimeType: "application/json",
    },
    accepts: [mandateRequirements({ config, requestId, price })],
  };
}

/**
 * Client scheme for @x402/core: validates the requirements against the
 * pinned expectation, pays through the mandate, and returns the
 * scheme payload { transaction, requestId }.
 */
export class MandateSchemeClient {
  scheme = X402_SCHEME;
  constructor({ agentSecret, expected, pay }) {
    this.agentSecret = agentSecret;
    this.expected = expected;
    this.pay = pay;
  }
  async createPaymentPayload(x402Version, requirements) {
    if (x402Version !== 2) throw new Error(`unsupported x402 version ${x402Version}`);
    // Reuse the same pinning checks as the custom-header flow.
    validateChallenge(
      {
        mandate_contract: requirements.extra?.mandateContract,
        merchant: requirements.payTo,
        token: requirements.asset,
        price: requirements.amount,
        request_id: requirements.extra?.request_id,
      },
      this.expected,
    );
    if (requirements.scheme !== X402_SCHEME || requirements.network !== X402_NETWORK) {
      throw new Error(
        `unsupported payment requirements: ${requirements.scheme} on ${requirements.network}`,
      );
    }
    const txHash = await this.pay({
      agentSecret: this.agentSecret,
      mandateContract: requirements.extra.mandateContract,
      merchant: requirements.payTo,
      amount: requirements.amount,
      requestId: requirements.extra.request_id,
    });
    return {
      x402Version: 2,
      payload: { transaction: txHash, requestId: requirements.extra.request_id },
    };
  }
}

/** x402HTTPClient wired with the mandate scheme + spend controls. */
export function createX402HttpClient({ agentSecret, expected, pay }) {
  const core = x402Client.fromConfig({
    schemes: [
      {
        network: X402_NETWORK,
        client: new MandateSchemeClient({ agentSecret, expected, pay }),
      },
    ],
    spendControls: {
      allowedAssets: [
        {
          network: X402_NETWORK,
          asset: expected.token,
          maxAmountPerPayment: String(expected.maxPrice),
        },
      ],
    },
  });
  return new x402HTTPClient(core);
}

/**
 * Self-facilitator verify: the payload must reference the issued
 * challenge and the on-chain Payment event must match it. Settlement
 * already happened in the mandate pay() transaction; there is no
 * separate facilitator submission. Labelled self-facilitator wherever
 * this is described.
 */
export async function verifyMandatePayload({ payload, config, challenge, verify }) {
  const accepted = payload?.accepted;
  const body = payload?.payload;
  if (payload?.x402Version !== 2) return { ok: false, reason: "unsupported x402 version" };
  if (accepted?.scheme !== X402_SCHEME) return { ok: false, reason: "unsupported scheme" };
  if (accepted?.network !== X402_NETWORK) return { ok: false, reason: "unsupported network" };
  if (accepted?.asset !== config.token) return { ok: false, reason: "asset mismatch" };
  if (accepted?.payTo !== config.merchant) return { ok: false, reason: "payTo mismatch" };
  if (accepted?.amount !== String(challenge.price)) return { ok: false, reason: "amount mismatch" };
  if (accepted?.extra?.mandateContract !== config.mandateContract) {
    return { ok: false, reason: "mandate contract mismatch" };
  }
  if (accepted?.extra?.request_id !== body?.requestId) {
    return { ok: false, reason: "request_id mismatch" };
  }
  if (!/^[0-9a-fA-F]{64}$/.test(body?.transaction || "")) {
    return { ok: false, reason: "malformed transaction hash" };
  }
  return verify(body.transaction, {
    mandateContract: config.mandateContract,
    merchant: config.merchant,
    token: config.token,
    amount: challenge.price,
    requestId: body.requestId,
  });
}

/** SettleResponse for the PAYMENT-RESPONSE header (self-facilitator). */
export function mandateSettleResponse({ config, txHash, amount }) {
  return {
    success: true,
    transaction: txHash,
    network: X402_NETWORK,
    amount: String(amount),
    payer: config.mandateContract,
    extra: { facilitator: "self", scheme: X402_SCHEME },
  };
}

/**
 * Agent flow over standard x402 v2 headers: GET, read PAYMENT-REQUIRED,
 * create payload via @x402/core (which pays through the mandate),
 * retry with PAYMENT-SIGNATURE, read PAYMENT-RESPONSE settlement.
 */
export async function runAgentX402({ merchantUrl, agentSecret, expected, fetchFn = fetch, pay }) {
  const { payViaMandate } = await import("./agent.mjs");
  const client = createX402HttpClient({
    agentSecret,
    expected,
    pay: pay ?? payViaMandate,
  });
  const first = await fetchFn(merchantUrl);
  if (first.status !== 402) {
    throw new Error(`expected HTTP 402 from merchant, got ${first.status}`);
  }
  const paymentRequired = client.getPaymentRequiredResponse(
    (name) => first.headers.get(name),
    await first.clone?.().json().catch(() => ({})),
  );
  const payload = await client.createPaymentPayload(paymentRequired);
  const txHash = payload.payload.transaction;
  console.log(`paid via mandate (x402 v2 ${X402_SCHEME}): ${txHash}`);
  const retry = await fetchFn(merchantUrl, {
    headers: client.encodePaymentSignatureHeader(payload),
  });
  const body = await retry.json();
  if (retry.status !== 200) {
    throw new Error(`merchant rejected payment (${retry.status}): ${JSON.stringify(body)}`);
  }
  const settlement = client.getPaymentSettleResponse((name) => retry.headers.get(name));
  console.log("merchant verified Payment event and served data:");
  console.log(JSON.stringify(body, null, 2));
  console.log("PAYMENT-RESPONSE settlement:", JSON.stringify(settlement));
  return {
    challenge: { request_id: payload.payload.requestId },
    txHash,
    body,
    settlement,
  };
}
