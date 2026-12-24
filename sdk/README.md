# leash402 merchant SDK

Paywall middleware that charges per request through a leash402 mandate
contract on Stellar. Unpaid requests get HTTP 402 with a standard x402
v2 `PAYMENT-REQUIRED` header (custom `leash402-mandate` scheme); paid
retries carry `PAYMENT-SIGNATURE` and are verified against the on-chain
`Payment` event before your handler runs. Settlement already happened
in the mandate `pay()` transaction; the merchant is its own facilitator
(self-facilitator), labelled as such in `PAYMENT-RESPONSE`.

```js
import express from "express";
import { expressPaywall } from "./sdk/index.mjs";

const app = express();
app.get(
  "/paid/report",
  expressPaywall({
    config: {
      mandateContract: process.env.MANDATE_CONTRACT,
      merchant: process.env.MERCHANT_ADDRESS,
      token: process.env.TOKEN_ADDRESS, // native XLM SAC on testnet
      price: "10000000", // stroops, 1 XLM
      network: "testnet",
    },
    storePath: "./.merchant-store.json", // persist challenges in production
  }),
  (req, res) => res.json({ data: req.leash402.data, receipt: req.leash402.receipt }),
);
app.listen(8402);
```

Node `http` without Express: `createPaywall(options)` returns an async
`(req, res) => handled` function; see `sdk/index.mjs`.

Options: `verify` (inject payment verification, for tests),
`dataProvider` (paid data source; defaults to live Horizon ledger/fee
stats), `storePath`, `challengeTtlMs`, `maxOutstanding`.

Limits: testnet-proven, unaudited, one token/mandate per paywall,
delivery is not atomic with payment. See the root README honest limits.
