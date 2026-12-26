/**
 * Dual-Rail Payment-Gating Middleware (x402 v2 + Owner-Ready Stripe API Keys)
 * Works natively with Cloudflare Workers `fetch(request, env, ctx)` and Node 22 Fetch API.
 */

import {
  buildPaymentRequired,
  parsePaymentSignature,
  verifyPayment,
  settlePayment,
  DEFAULT_FACILITATOR_URL,
} from "./x402.js";
import { verifySignedApiKey, reportStripeMeterEvent } from "./stripe.js";

export function createPaygate(config) {
  const {
    payTo,
    priceUsd = 0.005,
    network = "eip155:84532",
    description = "Paid API endpoint",
    facilitatorUrl = DEFAULT_FACILITATOR_URL,
    facilitatorApiKey,
    apiKeySecret,
    stripeSecretKey,
    stripeMeterEventName = "api_requests",
    stripeCheckoutUrl = null,
    settleOnSuccess = true,
    fetchImpl = fetch,
  } = config;

  return async function gate(request, handler) {
    const url = new URL(request.url);
    const resource = url.toString();

    const authHeader = request.headers.get("authorization");
    if (authHeader && authHeader.startsWith("Bearer pgk_")) {
      const keyCheck = await verifySignedApiKey({
        authHeader,
        secret: apiKeySecret,
      });
      if (!keyCheck.valid) {
        return new Response(
          JSON.stringify({ error: "Invalid API key", reason: keyCheck.reason }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      }

      const response = await handler(request, {
        rail: "stripe_api_key",
        payer: keyCheck.customerId,
        tier: keyCheck.tier,
      });

      if (response.ok && stripeSecretKey && keyCheck.customerId) {
        await reportStripeMeterEvent({
          secretKey: stripeSecretKey,
          eventName: stripeMeterEventName,
          customerId: keyCheck.customerId,
          value: 1,
          fetchImpl,
        }).catch(() => {});
      }

      const outHeaders = new Headers(response.headers);
      outHeaders.set("X-Payment-Rail", "stripe-api-key");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: outHeaders,
      });
    }

    const { paymentRequired, headerName, headerValue } = buildPaymentRequired({
      resource,
      description,
      payTo,
      priceUsd,
      network,
    });
    const primaryRequirement = paymentRequired.accepts[0];

    const parsed = parsePaymentSignature(request);
    if (!parsed) {
      return new Response(
        JSON.stringify({
          error: "Payment Required",
          message: `Pay $${priceUsd} USDC via x402 (${network}) or provide a Stripe-backed Bearer API key.`,
          x402: paymentRequired,
          stripe: stripeCheckoutUrl
            ? { checkoutUrl: stripeCheckoutUrl, authHeader: "Authorization: Bearer pgk_..." }
            : { status: "owner_keys_required", docs: "Set STRIPE_SECRET_KEY + API_KEY_SECRET to enable fiat billing" },
        }),
        {
          status: 402,
          headers: {
            "content-type": "application/json",
            [headerName]: headerValue,
            "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-Payment-Rail",
          },
        }
      );
    }

    if (!parsed.validFormat) {
      return new Response(
        JSON.stringify({ error: "Invalid x402 payment signature", reason: parsed.error, x402: paymentRequired }),
        { status: 402, headers: { "content-type": "application/json", [headerName]: headerValue } }
      );
    }

    const verification = await verifyPayment({
      paymentPayload: parsed.payload,
      paymentRequirements: primaryRequirement,
      facilitatorUrl,
      facilitatorApiKey,
      fetchImpl,
    });

    if (!verification.isValid) {
      return new Response(
        JSON.stringify({ error: "Payment verification failed", reason: verification.invalidReason, x402: paymentRequired }),
        { status: 402, headers: { "content-type": "application/json", [headerName]: headerValue } }
      );
    }

    const response = await handler(request, {
      rail: "x402",
      payer: verification.payer,
      network: primaryRequirement.network,
      amountAtomic: primaryRequirement.maxAmountRequired,
    });

    const outHeaders = new Headers(response.headers);
    outHeaders.set("X-Payment-Rail", "x402");

    if (settleOnSuccess && response.ok) {
      const settlement = await settlePayment({
        paymentPayload: parsed.payload,
        paymentRequirements: primaryRequirement,
        facilitatorUrl,
        facilitatorApiKey,
        fetchImpl,
      });
      if (!settlement.success) {
        return new Response(
          JSON.stringify({ error: "Payment settlement failed", reason: settlement.errorReason }),
          { status: 402, headers: { "content-type": "application/json", [headerName]: headerValue } }
        );
      }
      if (settlement.paymentResponseHeader) {
        outHeaders.set("PAYMENT-RESPONSE", settlement.paymentResponseHeader);
      }
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: outHeaders,
    });
  };
}
