/**
 * Live Cloudflare Worker Demo for `paygate-x402`
 *
 * Routes:
 *   GET  /                  -> JSON/HTML overview & live payment-rail status
 *   GET  /v1/facilitator    -> Live proxy probe of x402.org/facilitator/supported
 *   POST /v1/analyze        -> Dual-rail paid endpoint ($0.005 USDC via x402 v2 OR Bearer pgk_... Stripe API key)
 *   POST /v1/webhooks/stripe -> Owner-ready Stripe webhook endpoint with real HMAC-SHA256 verification
 */

import {
  createPaygate,
  verifyStripeWebhookSignature,
  DEFAULT_FACILITATOR_URL,
} from "../src/index.js";

const DEFAULT_PAY_TO = "0x000000000000000000000000000000000000dEaD";

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, PAYMENT-SIGNATURE, X-PAYMENT, Stripe-Signature",
    "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Payment-Rail",
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...corsHeaders(),
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request, env = {}) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const facilitatorUrl = env.X402_FACILITATOR_URL || DEFAULT_FACILITATOR_URL;
    const payTo = env.X402_PAY_TO || DEFAULT_PAY_TO;
    const network = env.X402_NETWORK || "eip155:84532";

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        service: "paygate-x402",
        version: "0.1.0",
        description: "Dual-rail x402 v2 (HTTP 402 USDC) + owner-ready Stripe metering gateway for Cloudflare Workers",
        rails: {
          x402: {
            version: 2,
            network,
            facilitatorUrl,
            payTo,
            kycRequired: false,
          },
          stripe: {
            configured: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
            note: "Drop in STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, and API_KEY_SECRET to enable fiat billing",
          },
        },
        endpoints: {
          "GET /v1/facilitator": "Live probe of configured x402 facilitator /supported",
          "POST /v1/analyze": "Paid JSON payload stats & schema fingerprint ($0.005 USDC x402 or Bearer pgk_...)",
          "POST /v1/webhooks/stripe": "HMAC-SHA256 verified Stripe webhook receiver",
        },
      });
    }

    if (url.pathname === "/v1/facilitator" && request.method === "GET") {
      try {
        const res = await fetch(`${facilitatorUrl.replace(/\/+$/, "")}/supported`);
        const body = await res.json();
        return json({ ok: res.ok, facilitatorUrl, supported: body }, res.status);
      } catch (err) {
        return json({ ok: false, facilitatorUrl, error: err.message }, 502);
      }
    }

    if (url.pathname === "/v1/webhooks/stripe" && request.method === "POST") {
      const rawBody = await request.text();
      const sig = request.headers.get("stripe-signature");
      const check = await verifyStripeWebhookSignature({
        rawBody,
        signatureHeader: sig,
        webhookSecret: env.STRIPE_WEBHOOK_SECRET,
      });
      if (!check.valid) {
        return json({ ok: false, error: check.reason }, 400);
      }
      const event = JSON.parse(rawBody);
      return json({ ok: true, received: event.type || "unknown", timestamp: check.timestamp });
    }

    if (url.pathname === "/v1/analyze" && request.method === "POST") {
      const gate = createPaygate({
        payTo,
        priceUsd: 0.005,
        network,
        description: "JSON payload structure & size analysis ($0.005 USDC)",
        facilitatorUrl,
        facilitatorApiKey: env.X402_FACILITATOR_API_KEY,
        apiKeySecret: env.API_KEY_SECRET,
        stripeSecretKey: env.STRIPE_SECRET_KEY,
        stripeCheckoutUrl: env.STRIPE_CHECKOUT_URL || null,
      });

      const res = await gate(request, async (req, paymentCtx) => {
        let payload;
        try {
          payload = await req.json();
        } catch {
          return json({ error: "Request body must be valid JSON" }, 400);
        }

        const keys = payload && typeof payload === "object" && !Array.isArray(payload)
          ? Object.keys(payload)
          : [];
        const rawBytes = new TextEncoder().encode(JSON.stringify(payload)).length;

        return json({
          ok: true,
          payment: paymentCtx,
          analysis: {
            type: Array.isArray(payload) ? "array" : typeof payload,
            topLevelKeys: keys,
            keyCount: keys.length,
            byteLength: rawBytes,
          },
        });
      });

      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(corsHeaders())) {
        headers.set(k, v);
      }
      return new Response(res.body, { status: res.status, headers });
    }

    return json({ error: "Not Found" }, 404);
  },
};
