// leash402 merchant SDK: paywall middleware for Node http and Express.
//
// Wraps the same challenge/verify core as app/merchant.mjs: unpaid
// requests get HTTP 402 + PAYMENT-REQUIRED (x402 v2, leash402-mandate
// scheme), paid retries are verified against the on-chain Payment
// event, and authorized requests continue with req.leash402 set to
// { data, receipt } and PAYMENT-RESPONSE on the response.
//
// Node http:
//   import { createPaywall } from "./sdk/index.mjs";
//   const paywall = createPaywall({ config });
//   createServer(async (req, res) => {
//     if (await paywall(req, res)) return; // 402/error already sent
//     res.end(JSON.stringify(req.leash402.data));
//   });
//
// Express:
//   import { expressPaywall } from "./sdk/index.mjs";
//   app.get("/paid/report", expressPaywall({ config }), (req, res) => {
//     res.json(req.leash402.data);
//   });
//
// config: { mandateContract, merchant, token, price, network }
// Options: verify, dataProvider, storePath (persist challenges;
// required in production so restarts cannot replay payments).
import { createMerchant } from "../app/merchant.mjs";

export function createPaywall(options) {
  const merchant = createMerchant(options);
  // Returns true if the response was handled (402 or error), false if
  // authorized and the caller should serve its resource.
  return async function paywall(req, res) {
    const r = await merchant.authorize(req);
    if (!r.authorized) {
      res.writeHead(r.status, { "content-type": "application/json", ...r.headers });
      res.end(JSON.stringify(r.body, null, 2));
      return true;
    }
    req.leash402 = r.body;
    for (const [k, v] of Object.entries(r.headers)) res.setHeader?.(k, v);
    return false;
  };
}

export function expressPaywall(options) {
  const paywall = createPaywall(options);
  return async function leash402Express(req, res, next) {
    try {
      const handled = await paywall(req, res);
      if (!handled) next();
    } catch (e) {
      next(e);
    }
  };
}
