/**
 * x402 v2 Protocol Helpers (Zero-dependency, Web Standards / Cloudflare Workers & Node 22)
 * Spec: https://github.com/x402-foundation/x402
 */

export const X402_VERSION = 2;

export const USDC_ASSETS = Object.freeze({
  "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base Mainnet USDC
  "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e", // Base Sepolia USDC
});

export const DEFAULT_FACILITATOR_URL = "https://x402.org/facilitator";

/**
 * Encode a UTF-8 JSON object to standard Base64 (works in Node 22 & Cloudflare Workers).
 */
export function encodeBase64Json(obj) {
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
export function decodeBase64Json(b64) {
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
export function usdToUsdcAtomic(usdAmount) {
  const num = typeof usdAmount === "number" ? usdAmount : Number(usdAmount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid USD amount: ${usdAmount}`);
  }
  return String(Math.round(num * 1_000_000));
}

/**
 * Build a spec-compliant x402 v2 PaymentRequired object and encoded header value.
 */
export function buildPaymentRequired({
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
export function parsePaymentSignature(request) {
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
export async function verifyPayment({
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
export async function settlePayment({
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
