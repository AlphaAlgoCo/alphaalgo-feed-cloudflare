/**
 * Standard Webhooks v1 raw-byte HMAC-SHA256 verification and replay protection
 * using the Web Crypto API (zero external dependencies).
 */

export const MAX_REPLAY_WINDOW_SEC = 300;
export const MIN_SECRET_BYTES = 32;
export const MAX_SIGNING_KEYS = 16;
export const MAX_BODY_BYTES = 65536;
export const MAX_SIGNATURE_HEADER_LEN = 2048;

export class FeedSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "FeedSecurityError";
    this.code = code;
  }
}

export class FeedConfigError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "FeedConfigError";
    this.code = code;
  }
}

const ASCII_INT_RE = /^[0-9]{1,16}$/;
const ASCII_PRINTABLE_RE = /^[\x20-\x7E]+$/;
const WEBHOOK_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

function decodeBase64(b64: string, onInvalid: (code: string) => Error): Uint8Array {
  const cleaned = b64.trim();
  if (!cleaned || cleaned.length % 4 === 1) {
    throw onInvalid("invalid_base64");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw onInvalid("invalid_base64");
  }
  let binary: string;
  try {
    binary = atob(cleaned);
  } catch {
    throw onInvalid("invalid_base64");
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * Parse one or comma-separated `whsec_<base64>` secrets for zero-downtime key rotation.
 * Throws `FeedConfigError` when receiver configuration is invalid.
 */
export function parseSigningSecrets(raw: string): Uint8Array[] {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new FeedConfigError("missing_signing_secret");
  }
  const rawParts = raw.split(",");
  if (rawParts.length > MAX_SIGNING_KEYS) {
    throw new FeedConfigError("too_many_signing_keys");
  }
  return rawParts.map((part) => {
    const secret = part.trim();
    if (!secret) {
      throw new FeedConfigError("empty_signing_secret_entry");
    }
    if (!secret.startsWith("whsec_")) {
      throw new FeedConfigError("missing_whsec_prefix");
    }
    const keyBytes = decodeBase64(
      secret.slice(6),
      (code) => new FeedConfigError(code),
    );
    if (keyBytes.byteLength < MIN_SECRET_BYTES) {
      throw new FeedConfigError("signing_secret_too_short");
    }
    return keyBytes;
  });
}

function buildSignedPayload(
  webhookId: string,
  webhookTimestamp: string,
  rawBody: Uint8Array,
): Uint8Array {
  const prefix = new TextEncoder().encode(`${webhookId}.${webhookTimestamp}.`);
  const payload = new Uint8Array(prefix.byteLength + rawBody.byteLength);
  payload.set(prefix, 0);
  payload.set(rawBody, prefix.byteLength);
  return payload;
}

export async function signEvent(
  eventId: string,
  timestampSec: number,
  rawBody: Uint8Array,
  secret: string,
  keyId = "v1",
): Promise<Record<string, string>> {
  const [keyBytes] = parseSigningSecrets(secret);
  const tsStr = String(Math.trunc(timestampSec));
  const payload = buildSignedPayload(eventId, tsStr, rawBody);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes!,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", cryptoKey, payload);
  const sigB64 = encodeBase64(new Uint8Array(sigBuf));
  return {
    "Webhook-Id": eventId,
    "Webhook-Timestamp": tsStr,
    "Webhook-Key-Id": keyId,
    "Webhook-Signature": `v1,${sigB64}`,
  };
}

export async function verifyWebhookRequest(
  rawBody: Uint8Array,
  headers: Headers,
  rawSecrets: string,
  nowSec = Date.now() / 1000,
): Promise<{ eventId: string; timestampSec: number }> {
  // Validate receiver secret configuration first so misconfig surfaces as 503.
  const secretKeyList = parseSigningSecrets(rawSecrets);

  const webhookId = (headers.get("webhook-id") ?? "").trim();
  const tsRaw = (headers.get("webhook-timestamp") ?? "").trim();
  const sigHeader = (headers.get("webhook-signature") ?? "").trim();

  if (!webhookId || !WEBHOOK_ID_RE.test(webhookId)) {
    throw new FeedSecurityError("missing_or_invalid_webhook_id");
  }
  if (!tsRaw || !ASCII_INT_RE.test(tsRaw)) {
    throw new FeedSecurityError("missing_or_invalid_timestamp");
  }
  const timestampSec = Number.parseInt(tsRaw, 10);
  if (
    !Number.isSafeInteger(timestampSec) ||
    Math.abs(nowSec - timestampSec) > MAX_REPLAY_WINDOW_SEC
  ) {
    throw new FeedSecurityError("stale_timestamp");
  }
  if (
    !sigHeader ||
    sigHeader.length > MAX_SIGNATURE_HEADER_LEN ||
    !ASCII_PRINTABLE_RE.test(sigHeader)
  ) {
    throw new FeedSecurityError("invalid_signature");
  }

  const candidateSigs: Uint8Array[] = [];
  for (const token of sigHeader.split(" ")) {
    if (!token || !token.startsWith("v1,")) continue;
    try {
      const sigBytes = decodeBase64(
        token.slice(3),
        (code) => new FeedSecurityError(code),
      );
      if (sigBytes.byteLength === 32) {
        candidateSigs.push(sigBytes);
      }
    } catch {
      // Ignore malformed candidate tokens; require at least one valid match.
    }
  }
  if (candidateSigs.length === 0) {
    throw new FeedSecurityError("invalid_signature_format");
  }

  const signedPayload = buildSignedPayload(webhookId, tsRaw, rawBody);

  for (const keyBytes of secretKeyList) {
    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    for (const sigBytes of candidateSigs) {
      const ok = await crypto.subtle.verify(
        "HMAC",
        cryptoKey,
        sigBytes,
        signedPayload,
      );
      if (ok) {
        return { eventId: webhookId, timestampSec };
      }
    }
  }

  throw new FeedSecurityError("invalid_signature");
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Constant-time token comparison via SHA-256 digest equality (safe for unequal lengths).
 */
export async function timingSafeTokenEqual(
  provided: string,
  expected: string,
): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const av = new Uint8Array(a);
  const bv = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < av.length; i++) {
    diff |= av[i]! ^ bv[i]!;
  }
  return diff === 0;
}

export function generateSigningSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `whsec_${encodeBase64(bytes)}`;
}
