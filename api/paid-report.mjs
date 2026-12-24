// Vercel serverless route: hosted leash402 merchant API.
// Deploy: vercel deploy (director step). Env: MANDATE_CONTRACT,
// MERCHANT_ADDRESS, TOKEN_ADDRESS, PRICE_STROOPS, STELLAR_NETWORK,
// STELLAR_RPC_URL. No secrets are needed or stored: the merchant only
// verifies Payment events and serves live Horizon data. Challenge store
// is in-memory per instance on serverless; replay protection across
// instances needs a shared store (see README honest limits).
import { createMerchant } from "../app/merchant.mjs";

const config = {
  mandateContract: process.env.MANDATE_CONTRACT,
  merchant: process.env.MERCHANT_ADDRESS,
  token: process.env.TOKEN_ADDRESS,
  price: process.env.PRICE_STROOPS || "10000000",
  network: process.env.STELLAR_NETWORK || "testnet",
};

let merchant;
export default async function handler(req, res) {
  if (!config.mandateContract || !config.merchant || !config.token) {
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "merchant env not configured" }));
    return;
  }
  merchant ??= createMerchant({ config });
  // Merchant route logic expects /paid/report; normalize the path.
  req.url = "/paid/report";
  await merchant.handle(req, res);
}
