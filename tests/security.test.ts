import assert from "node:assert/strict";
import test from "node:test";
import {
  FeedConfigError,
  FeedSecurityError,
  generateSigningSecret,
  parseSigningSecrets,
  signEvent,
  timingSafeTokenEqual,
  verifyWebhookRequest,
} from "../src/security.ts";

test("sign and verify raw bytes with single and rotated comma-separated secrets", async () => {
  const s1 = generateSigningSecret();
  const s2 = generateSigningSecret();
  const now = 1_795_000_000;
  const raw = new TextEncoder().encode('{"schema_version":3,"event_id":"aa3-abc"}');

  const hdrs1 = new Headers(await signEvent("aa3-abc", now, raw, s1));
  const ok1 = await verifyWebhookRequest(raw, hdrs1, s1, now + 10);
  assert.equal(ok1.eventId, "aa3-abc");

  // Zero-downtime rotation: signed with old s1, receiver configured with "s2,s1"
  const okRot = await verifyWebhookRequest(raw, hdrs1, `${s2}, ${s1}`, now + 10);
  assert.equal(okRot.eventId, "aa3-abc");
});

test("rejects tampered bytes, wrong secret, stale timestamp, and short secrets", async () => {
  const secret = generateSigningSecret();
  const now = 1_795_000_000;
  const raw = new TextEncoder().encode('{"schema_version":3,"event_id":"aa3-1"}');
  const hdrs = new Headers(await signEvent("aa3-1", now, raw, secret));

  // Trailing whitespace mutates raw bytes -> must fail HMAC
  const tampered = new TextEncoder().encode('{"schema_version":3,"event_id":"aa3-1"} ');
  await assert.rejects(
    () => verifyWebhookRequest(tampered, hdrs, secret, now),
    (err: unknown) =>
      err instanceof FeedSecurityError && err.code === "invalid_signature",
  );

  // Stale timestamp outside +/-300s replay window
  await assert.rejects(
    () => verifyWebhookRequest(raw, hdrs, secret, now + 301),
    (err: unknown) =>
      err instanceof FeedSecurityError && err.code === "stale_timestamp",
  );

  // Wrong secret
  const other = generateSigningSecret();
  await assert.rejects(
    () => verifyWebhookRequest(raw, hdrs, other, now),
    (err: unknown) =>
      err instanceof FeedSecurityError && err.code === "invalid_signature",
  );

  // Too-short secret (< 32 bytes) -> FeedConfigError (receiver misconfig, not client auth)
  assert.throws(
    () => parseSigningSecrets("whsec_c2hvcnQ="),
    (err: unknown) =>
      err instanceof FeedConfigError &&
      err.code === "signing_secret_too_short",
  );

  // Missing whsec_ prefix
  assert.throws(
    () => parseSigningSecrets(secret.slice(6)),
    (err: unknown) =>
      err instanceof FeedConfigError && err.code === "missing_whsec_prefix",
  );

  // Empty comma-separated entry
  assert.throws(
    () => parseSigningSecrets(`${secret}, , ${secret}`),
    (err: unknown) =>
      err instanceof FeedConfigError &&
      err.code === "empty_signing_secret_entry",
  );

  // Too many signing keys (> 16)
  const seventeen = Array.from({ length: 17 }, () => secret).join(",");
  assert.throws(
    () => parseSigningSecrets(seventeen),
    (err: unknown) =>
      err instanceof FeedConfigError && err.code === "too_many_signing_keys",
  );

  // Oversized Webhook-Signature header (> 2048 chars)
  const hugeSigHdrs = new Headers(hdrs);
  hugeSigHdrs.set("Webhook-Signature", `v1,${"A".repeat(2050)}`);
  await assert.rejects(
    () => verifyWebhookRequest(raw, hugeSigHdrs, secret, now),
    (err: unknown) =>
      err instanceof FeedSecurityError && err.code === "invalid_signature",
  );

  // Non-ASCII Webhook-Signature header
  const nonAsciiHdrs = new Headers(hdrs);
  nonAsciiHdrs.set("Webhook-Signature", "v1,abc\u00e9def");
  await assert.rejects(
    () => verifyWebhookRequest(raw, nonAsciiHdrs, secret, now),
    (err: unknown) =>
      err instanceof FeedSecurityError && err.code === "invalid_signature",
  );

  // Oversized Webhook-Id (> 256 chars)
  const longIdHdrs = new Headers(hdrs);
  longIdHdrs.set("Webhook-Id", "a".repeat(257));
  await assert.rejects(
    () => verifyWebhookRequest(raw, longIdHdrs, secret, now),
    (err: unknown) =>
      err instanceof FeedSecurityError &&
      err.code === "missing_or_invalid_webhook_id",
  );
});

test("timingSafeTokenEqual compares equal and unequal length tokens", async () => {
  assert.equal(await timingSafeTokenEqual("abc-123", "abc-123"), true);
  assert.equal(await timingSafeTokenEqual("abc-123", "abc-124"), false);
  assert.equal(await timingSafeTokenEqual("short", "much-longer-token"), false);
});
