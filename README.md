# paygate-x402

Zero-dependency **x402 v2 (HTTP 402 USDC micropayments)** + **owner-ready Stripe metering & HMAC webhook** middleware for **Cloudflare Workers** and **Node 22**.

Live demo Worker: `https://an-sable-paygate-x402.moonlightlabs.workers.dev`

## Install

```bash
npm install paygate-x402
```

## Usage

```js
import { createPaygate } from "paygate-x402";
```

## Tests

```bash
node --test test/*.test.js
```
