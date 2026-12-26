import test from "node:test";
import assert from "node:assert/strict";
import {
  buildPaymentRequired,
  decodeBase64Json,
  encodeBase64Json,
  usdToUsdcAtomic,
  verifyStripeWebhookSignature,
  issueSignedApiKey,
  verifySignedApiKey,
  createPaygate,
} from "../src/index.js";

test("usdToUsdcAtomic converts USD to 6-decimal USDC atomic units", () => {
  assert.equal(usdToUsdcAtomic(0.005), "5000");
  assert.equal(usdToUsdcAtomic("1.25"), "1250000");
  assert.throws(() => usdToUsdcAtomic(0));
  assert.throws(() => usdToUsdcAtomic(-1));
});

test("buildPaymentRequired produces valid x402 v2 header & payload", () => {
  const { paymentRequired, headerName, headerValue } = buildPaymentRequired({
    resource: "https://api.example.com/v1/diff",
    description: "Batch OpenAPI diff",
    payTo: "0x1111111111111111111111111111111111111111",
    priceUsd: 0.01,
    network: "eip155:84532",
  });

  assert.equal(headerName, "PAYMENT-REQUIRED");
  assert.equal(paymentRequired.x402Version, 2);
  assert.equal(paymentRequired.accepts[0].maxAmountRequired, "10000");
  assert.equal(paymentRequired.accepts[0].network, "eip155:84532");

  const decoded = decodeBase64Json(headerValue);
  assert.deepEqual(decoded, paymentRequired);
});

test("Stripe HMAC-SHA256 webhook signature verification accepts valid & rejects tampered/expired", async () => {
  const secret = "whsec_test_secret_12345";
  const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
  const ts = 1700000000;

  // Compute expected HMAC using Web Crypto
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(`${ts}.${body}`));
  const sigHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const valid = await verifyStripeWebhookSignature({
    rawBody: body,
    signatureHeader: `t=${ts},v1=${sigHex}`,
    webhookSecret: secret,
    nowSeconds: ts + 10,
  });
  assert.equal(valid.valid, true);

  const tampered = await verifyStripeWebhookSignature({
    rawBody: body + " ",
    signatureHeader: `t=${ts},v1=${sigHex}`,
    webhookSecret: secret,
    nowSeconds: ts + 10,
  });
  assert.equal(tampered.valid, false);

  const expired = await verifyStripeWebhookSignature({
    rawBody: body,
    signatureHeader: `t=${ts},v1=${sigHex}`,
    webhookSecret: secret,
    nowSeconds: ts + 600,
  });
  assert.equal(expired.valid, false);
});

test("issueSignedApiKey and verifySignedApiKey round-trip cleanly", async () => {
  const secret = "super-secret-signing-key";
  const token = await issueSignedApiKey({
    secret,
    customerId: "cus_abc123",
    tier: "pro",
    expiresAtMs: Date.now() + 60_000,
  });

  assert.ok(token.startsWith("pgk_"));

  const ok = await verifySignedApiKey({
    authHeader: `Bearer ${token}`,
    secret,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.customerId, "cus_abc123");
  assert.equal(ok.tier, "pro");

  const bad = await verifySignedApiKey({
    authHeader: `Bearer ${token}x`,
    secret,
  });
  assert.equal(bad.valid, false);
});

test("createPaygate returns 402 without payment, and 200 with valid x402 verify+settle", async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.endsWith("/verify")) {
      return new Response(JSON.stringify({ isValid: true, payer: "0xBuyer" }), { status: 200 });
    }
    if (url.endsWith("/settle")) {
      return new Response(
        JSON.stringify({ success: true, transaction: "0xtxhash", network: "eip155:84532" }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  };

  const gate = createPaygate({
    payTo: "0xSeller",
    priceUsd: 0.005,
    network: "eip155:84532",
    facilitatorUrl: "https://facilitator.test",
    fetchImpl: mockFetch,
  });

  // 1. Unpaid request -> 402 Payment Required
  const req1 = new Request("https://api.example.com/v1/analyze", { method: "POST" });
  const res1 = await gate(req1, async () => new Response("ok"));
  assert.equal(res1.status, 402);
  assert.ok(res1.headers.get("PAYMENT-REQUIRED"));

  // 2. Paid request with PAYMENT-SIGNATURE -> 200 + PAYMENT-RESPONSE
  const paymentSig = encodeBase64Json({
    x402Version: 2,
    scheme: "exact",
    network: "eip155:84532",
    payload: { signature: "0xdeadbeef", authorization: {} },
  });
  const req2 = new Request("https://api.example.com/v1/analyze", {
    method: "POST",
    headers: { "PAYMENT-SIGNATURE": paymentSig },
  });
  const res2 = await gate(req2, async (_req, ctx) =>
    new Response(JSON.stringify({ ok: true, payer: ctx.payer }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );

  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get("X-Payment-Rail"), "x402");
  assert.ok(res2.headers.get("PAYMENT-RESPONSE"));
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith("/verify"));
  assert.ok(calls[1].url.endsWith("/settle"));
});

test("createPaygate accepts Stripe-backed signed Bearer API key and reports meter event", async () => {
  const secret = "hmac-key-123";
  const token = await issueSignedApiKey({ secret, customerId: "cus_999", tier: "pro" });
  const meterCalls = [];

  const mockFetch = async (url, init) => {
    meterCalls.push({ url, body: init.body });
    return new Response(JSON.stringify({ id: "mtr_1" }), { status: 200 });
  };

  const gate = createPaygate({
    payTo: "0xSeller",
    apiKeySecret: secret,
    stripeSecretKey: "sk_test_fake",
    stripeMeterEventName: "contract_diffs",
    fetchImpl: mockFetch,
  });

  const req = new Request("https://api.example.com/v1/analyze", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  const res = await gate(req, async (_req, ctx) =>
    new Response(JSON.stringify({ ok: true, rail: ctx.rail, payer: ctx.payer }), { status: 200 })
  );

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("X-Payment-Rail"), "stripe-api-key");
  assert.equal(meterCalls.length, 1);
  assert.equal(meterCalls[0].url, "https://api.stripe.com/v1/billing/meter_events");
});
