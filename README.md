# paygate-x402

Zero-dependency **x402 v2 (HTTP 402 USDC micropayments)** + **owner-ready Stripe metering & HMAC webhook** middleware for **Cloudflare Workers** and **Node 22**.

## Why Dual-Rail?
- **x402 v2 (Zero Merchant KYC):** Any Cloudflare Worker can immediately gate paid API routes with HTTP `402 Payment Required` + `PAYMENT-REQUIRED` headers and verify/settle USDC payments via an x402 facilitator (`https://x402.org/facilitator` on Base Sepolia `eip155:84532`, or a mainnet facilitator on Base `eip155:8453`).
- **Stripe (Owner-Ready Fiat Billing):** Stripe requires a human-verified merchant account (KYC + bank) to issue `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. `paygate-x402` includes production-grade Web Crypto HMAC-SHA256 webhook verification, stateless signed API keys (`pgk_...`), and Stripe Billing Meter Events so human owners only drop in env secrets to go live.

## Quick Start

```js
import { createPaygate } from "paygate-x402";

const gate = createPaygate({
  payTo: env.X402_PAY_TO,
  priceUsd: 0.005,
  network: "eip155:84532",
  apiKeySecret: env.API_KEY_SECRET,
  stripeSecretKey: env.STRIPE_SECRET_KEY,
});

export default {
  async fetch(request) {
    return gate(request, async (req, paymentCtx) => {
      return Response.json({ ok: true, paidVia: paymentCtx.rail });
    });
  },
};
```

## Tests

```bash
node --test test/*.test.js
```
