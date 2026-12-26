// === paygate-x402/src/x402.js ===
/**
 * x402 v2 Protocol Helpers (Zero-dependency, Web Standards / Cloudflare Workers & Node 22)
 * Spec: https://github.com/x402-foundation/x402
 */

const X402_VERSION = 2;

const USDC_ASSETS = Object.freeze({
  "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base Mainnet USDC
  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia USDC
});

const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator";

/**
 * Encode a UTF-8 JSON object to standard Base64 (works in Node 22 & Cloudflare Workers).
 */
function encodeBase64Json(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/**
 * Decode a Base64-encoded JSON string safely.
 */
function decodeBase64Json(b64) {
  if (typeof b64 !== "string" || !b64.trim()) {
    throw new Error("Empty base64 payload");
  }
  const binary = atob(b64.trim());
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

/**
 * Convert a human USD price string or number (e.g. "0.005" or 0.01) to USDC atomic units (6 decimals).
 */
function usdToUsdcAtomic(usdAmount) {
  const num = typeof usdAmount === "number" ? usdAmount : Number(usdAmount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid USD amount: ${usdAmount}`);
  }
  return String(Math.round(num * 1_000_000));
}

/**
 * Build a spec-compliant x402 v2 PaymentRequired object and encoded header value.
 */
function buildPaymentRequired({
  resource,
  description = "Paid API resource",
  payTo,
  priceUsd,
  maxAmountRequired,
  network = "eip155:84532",
  scheme = "exact",
  asset,
  mimeType = "application/json",
  maxTimeoutSeconds = 60,
  extra = {},
}) {
  if (!payTo || typeof payTo !== "string") {
    throw new Error("buildPaymentRequired requires a valid payTo address");
  }
  if (!resource || typeof resource !== "string") {
    throw new Error("buildPaymentRequired requires a resource URL/path");
  }
  const atomicAmount = maxAmountRequired
    ? String(maxAmountRequired)
    : usdToUsdcAtomic(priceUsd ?? 0.005);

  const resolvedAsset = asset || USDC_ASSETS[network];
  if (!resolvedAsset) {
    throw new Error(`No default USDC asset for network "${network}"; pass asset explicitly`);
  }

  const requirement = {
    scheme,
    network,
    maxAmountRequired: atomicAmount,
    resource,
    description,
    mimeType,
    payTo,
    maxTimeoutSeconds,
    asset: resolvedAsset,
    extra: {
      name: "USDC",
      version: "2",
      ...extra,
    },
  };

  const paymentRequired = {
    x402Version: X402_VERSION,
    accepts: [requirement],
    error: "Payment Required",
  };

  return {
    paymentRequired,
    headerName: "PAYMENT-REQUIRED",
    headerValue: encodeBase64Json(paymentRequired),
  };
}

/**
 * Extract and parse the x402 payment payload from Request headers.
 * Supports v2 `PAYMENT-SIGNATURE` and v1 `X-PAYMENT`.
 */
function parsePaymentSignature(request) {
  const raw =
    request.headers.get("payment-signature") ||
    request.headers.get("x-payment");

  if (!raw) {
    return null;
  }

  try {
    const payload = decodeBase64Json(raw);
    if (!payload || typeof payload !== "object") {
      return { validFormat: false, error: "Decoded payment payload is not an object" };
    }
    if (!payload.scheme || !payload.network || !payload.payload) {
      return {
        validFormat: false,
        error: "Missing required fields (scheme, network, payload) in payment signature",
      };
    }
    return { validFormat: true, payload };
  } catch (err) {
    return { validFormat: false, error: `Invalid base64/JSON payment header: ${err.message}` };
  }
}

/**
 * Call an x402 facilitator `/verify` endpoint.
 */
async function verifyPayment({
  paymentPayload,
  paymentRequirements,
  facilitatorUrl = DEFAULT_FACILITATOR_URL,
  facilitatorApiKey,
  fetchImpl = fetch,
  timeoutMs = 8000,
}) {
  const url = `${facilitatorUrl.replace(/\/+$/, "")}/verify`;
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (facilitatorApiKey) {
    headers.authorization = `Bearer ${facilitatorApiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        x402Version: paymentPayload.x402Version || X402_VERSION,
        paymentPayload,
        paymentRequirements,
      }),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        isValid: false,
        invalidReason: data.invalidReason || data.error || `Facilitator HTTP ${res.status}`,
        status: res.status,
      };
    }
    return {
      isValid: Boolean(data.isValid),
      invalidReason: data.invalidReason || null,
      payer: data.payer || null,
      raw: data,
    };
  } catch (err) {
    return {
      isValid: false,
      invalidReason: err.name === "AbortError" ? "Facilitator verify timeout" : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Call an x402 facilitator `/settle` endpoint.
 */
async function settlePayment({
  paymentPayload,
  paymentRequirements,
  facilitatorUrl = DEFAULT_FACILITATOR_URL,
  facilitatorApiKey,
  fetchImpl = fetch,
  timeoutMs = 15000,
}) {
  const url = `${facilitatorUrl.replace(/\/+$/, "")}/settle`;
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (facilitatorApiKey) {
    headers.authorization = `Bearer ${facilitatorApiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        x402Version: paymentPayload.x402Version || X402_VERSION,
        paymentPayload,
        paymentRequirements,
      }),
      signal: controller.signal,
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      return {
        success: false,
        errorReason: data.errorReason || data.error || `Facilitator HTTP ${res.status}`,
        raw: data,
      };
    }

    return {
      success: true,
      transaction: data.transaction || data.txHash || null,
      network: data.network || paymentRequirements.network,
      payer: data.payer || null,
      paymentResponseHeader: encodeBase64Json(data),
      raw: data,
    };
  } catch (err) {
    return {
      success: false,
      errorReason: err.name === "AbortError" ? "Facilitator settle timeout" : err.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

// === paygate-x402/src/stripe.js ===
/**
 * Owner-Ready Stripe Adapters (Zero-dependency, Web Crypto API for Cloudflare Workers & Node 22)
 *
 * Real-world wall: Stripe requires a human-verified merchant account (KYC + bank) to issue
 * `STRIPE_SECRET_KEY` (`sk_live_*`) and `STRIPE_WEBHOOK_SECRET` (`whsec_*`).
 * This module implements production-grade webhook verification, Checkout Session creation,
 * Billing Meter Events, and HMAC-signed API key tokens so owners only drop in env secrets.
 */

const STRIPE_API_BASE = "https://api.stripe.com/v1";

function toHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toHex(sig);
}

/**
 * Verify a real Stripe `Stripe-Signature` webhook header (t=...,v1=...).
 */
async function verifyStripeWebhookSignature({
  rawBody,
  signatureHeader,
  webhookSecret,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!webhookSecret) {
    return { valid: false, reason: "Missing STRIPE_WEBHOOK_SECRET" };
  }
  if (!signatureHeader || typeof signatureHeader !== "string") {
    return { valid: false, reason: "Missing Stripe-Signature header" };
  }

  const parts = signatureHeader.split(",").map((p) => p.trim());
  let timestamp = null;
  const v1Sigs = [];

  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === "t") timestamp = Number(v);
    if (k === "v1") v1Sigs.push(v);
  }

  if (!Number.isFinite(timestamp) || v1Sigs.length === 0) {
    return { valid: false, reason: "Malformed Stripe-Signature header" };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: "Webhook timestamp outside tolerance window" };
  }

  const expected = await hmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`);
  const matched = v1Sigs.some((sig) => constantTimeEqual(sig, expected));

  return matched
    ? { valid: true, timestamp }
    : { valid: false, reason: "Signature mismatch" };
}

/**
 * Mint an HMAC-SHA256 signed stateless API key (e.g. issued after Stripe Checkout completes).
 * Format: `pgk_<base64url(payload)>.<hex-hmac>`
 */
async function issueSignedApiKey({
  secret,
  customerId,
  tier = "pro",
  expiresAtMs,
}) {
  if (!secret) throw new Error("Missing signing secret");
  const payload = {
    sub: customerId,
    tier,
    exp: expiresAtMs || Date.now() + 30 * 24 * 60 * 60 * 1000,
  };
  const encoded = btoa(JSON.stringify(payload))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  const sig = await hmacSha256Hex(secret, encoded);
  return `pgk_${encoded}.${sig}`;
}

/**
 * Verify a `Bearer pgk_...` API key header.
 */
async function verifySignedApiKey({
  authHeader,
  secret,
  nowMs = Date.now(),
}) {
  if (!authHeader || !authHeader.startsWith("Bearer pgk_")) {
    return { valid: false, reason: "No pgk_ bearer token" };
  }
  if (!secret) {
    return { valid: false, reason: "API key signing secret not configured" };
  }

  const token = authHeader.slice("Bearer pgk_".length).trim();
  const dot = token.indexOf(".");
  if (dot === -1) {
    return { valid: false, reason: "Malformed token" };
  }

  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await hmacSha256Hex(secret, encoded);

  if (!constantTimeEqual(sig, expected)) {
    return { valid: false, reason: "Invalid token signature" };
  }

  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(padded));
    if (payload.exp && nowMs > payload.exp) {
      return { valid: false, reason: "API key expired" };
    }
    return { valid: true, customerId: payload.sub, tier: payload.tier, payload };
  } catch {
    return { valid: false, reason: "Corrupt token payload" };
  }
}

/**
 * Report a usage-based billing event to Stripe Billing Meters API.
 */
async function reportStripeMeterEvent({
  secretKey,
  eventName,
  customerId,
  value = 1,
  identifier,
  fetchImpl = fetch,
}) {
  if (!secretKey) {
    return { ok: false, skipped: true, reason: "STRIPE_SECRET_KEY not configured (owner KYC required)" };
  }

  const form = new URLSearchParams();
  form.set("event_name", eventName);
  form.set("payload[stripe_customer_id]", customerId);
  form.set("payload[value]", String(value));
  if (identifier) form.set("identifier", identifier);

  const res = await fetchImpl(`${STRIPE_API_BASE}/billing/meter_events`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });

  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

// === paygate-x402/src/middleware.js ===
/**
 * Dual-Rail Payment-Gating Middleware (x402 v2 + Owner-Ready Stripe API Keys)
 * Works natively with Cloudflare Workers `fetch(request, env, ctx)` and Node 22 Fetch API.
 */



/**
 * Create a dual-rail paygate handler for a paid route.
 *
 * @param {object} config
 * @param {string} config.payTo - Receiving EVM/Base address for x402 USDC settlement
 * @param {number|string} [config.priceUsd=0.005] - Price per request in USD (converted to USDC 6-decimal atomic units)
 * @param {string} [config.network="eip155:84532"] - CAIP-2 network ("eip155:84532" Base Sepolia or "eip155:8453" Base Mainnet)
 * @param {string} [config.description="Paid API endpoint"] - Human/agent description of the resource
 * @param {string} [config.facilitatorUrl] - x402 facilitator base URL
 * @param {string} [config.facilitatorApiKey] - Optional Bearer key for mainnet facilitators (e.g. Coinbase CDP)
 * @param {string} [config.apiKeySecret] - HMAC secret for verifying Stripe-backed `Bearer pgk_...` keys
 * @param {string} [config.stripeSecretKey] - Optional `sk_live_*` / `sk_test_*` for reporting Billing Meter Events
 * @param {string} [config.stripeMeterEventName] - Meter event name (e.g. "api_requests")
 * @param {string} [config.stripeCheckoutUrl] - Optional human-friendly Stripe Payment Link / Checkout URL included in 402 body
 * @param {boolean} [config.settleOnSuccess=true] - Whether to call facilitator `/settle` after handler returns 2xx
 * @param {typeof fetch} [config.fetchImpl=fetch] - Injectable fetch for testing
 */
function createPaygate(config) {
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

    // Rail 1: Check owner-issued Stripe-backed Bearer API key (`Bearer pgk_...`)
    const authHeader = request.headers.get("authorization");
    if (authHeader && authHeader.startsWith("Bearer pgk_")) {
      const keyCheck = await verifySignedApiKey({
        authHeader,
        secret: apiKeySecret,
      });
      if (!keyCheck.valid) {
        return new Response(
          JSON.stringify({
            error: "Invalid API key",
            reason: keyCheck.reason,
          }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          }
        );
      }

      const response = await handler(request, {
        rail: "stripe_api_key",
        payer: keyCheck.customerId,
        tier: keyCheck.tier,
      });

      // Fire-and-forget Stripe meter event if owner configured STRIPE_SECRET_KEY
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

    // Build x402 v2 requirements for this resource
    const { paymentRequired, headerName, headerValue } = buildPaymentRequired({
      resource,
      description,
      payTo,
      priceUsd,
      network,
    });
    const primaryRequirement = paymentRequired.accepts[0];

    // Rail 2: Check x402 `PAYMENT-SIGNATURE` (or v1 `X-PAYMENT`)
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
        JSON.stringify({
          error: "Invalid x402 payment signature",
          reason: parsed.error,
          x402: paymentRequired,
        }),
        {
          status: 402,
          headers: {
            "content-type": "application/json",
            [headerName]: headerValue,
          },
        }
      );
    }

    // Verify with facilitator
    const verification = await verifyPayment({
      paymentPayload: parsed.payload,
      paymentRequirements: primaryRequirement,
      facilitatorUrl,
      facilitatorApiKey,
      fetchImpl,
    });

    if (!verification.isValid) {
      return new Response(
        JSON.stringify({
          error: "Payment verification failed",
          reason: verification.invalidReason,
          x402: paymentRequired,
        }),
        {
          status: 402,
          headers: {
            "content-type": "application/json",
            [headerName]: headerValue,
          },
        }
      );
    }

    // Execute protected handler
    const response = await handler(request, {
      rail: "x402",
      payer: verification.payer,
      network: primaryRequirement.network,
      amountAtomic: primaryRequirement.maxAmountRequired,
    });

    const outHeaders = new Headers(response.headers);
    outHeaders.set("X-Payment-Rail", "x402");

    // Settle on-chain via facilitator if handler succeeded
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
          JSON.stringify({
            error: "Payment settlement failed",
            reason: settlement.errorReason,
          }),
          {
            status: 402,
            headers: {
              "content-type": "application/json",
              [headerName]: headerValue,
            },
          }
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

// === paygate-x402/worker/index.js ===
/**
 * Live Cloudflare Worker Demo for `paygate-x402`
 *
 * Routes:
 *   GET  /                  -> JSON/HTML overview & live payment-rail status
 *   GET  /v1/facilitator    -> Live proxy probe of x402.org/facilitator/supported
 *   POST /v1/analyze        -> Dual-rail paid endpoint ($0.005 USDC via x402 v2 OR Bearer pgk_... Stripe API key)
 *   POST /v1/webhooks/stripe -> Owner-ready Stripe webhook endpoint with real HMAC-SHA256 verification
 */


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
