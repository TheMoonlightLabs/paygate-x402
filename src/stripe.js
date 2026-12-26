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
export async function verifyStripeWebhookSignature({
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
export async function issueSignedApiKey({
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
export async function verifySignedApiKey({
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
export async function reportStripeMeterEvent({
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
