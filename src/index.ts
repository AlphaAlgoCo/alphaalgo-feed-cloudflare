/**
 * Cloudflare Worker entrypoint for AlphaAlgo Developer Feed (Schema v3).
 *
 * Routes:
 *   GET  /        — Setup summary (`webhook_url`, `health_url`, secret config status)
 *   GET  /healthz — Readiness check (`execution: "disabled"`)
 *   POST /events  — Signed webhook ingestion, atomic D1 deduplication + Paper Ledger update
 *   GET  /ledger  — Optional read-only Paper Ledger snapshot (requires LEDGER_READ_TOKEN)
 *
 * Strictly read-only telemetry — never connects to any brokerage or places orders.
 */
import { onVerifiedEvent } from "./handler.ts";
import { evaluateEventForPaperLedger } from "./paper_ledger.ts";
import {
  FeedConfigError,
  FeedSecurityError,
  MAX_BODY_BYTES,
  parseSigningSecrets,
  sha256Hex,
  timingSafeTokenEqual,
  verifyWebhookRequest,
} from "./security.ts";
import { D1FeedStore, type FeedStore } from "./store.ts";
import type { Env, FeedEventV3, LedgerApplyResult } from "./types.ts";

export interface WorkerRuntimeOptions {
  store?: FeedStore;
  nowSec?: () => number;
  onEvent?: (
    event: FeedEventV3,
    ledgerResult: LedgerApplyResult,
    env: Env,
  ) => Promise<void>;
}

const CONTENT_LENGTH_RE = /^[0-9]{1,10}$/;

function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function isValidEventEnvelope(
  parsed: unknown,
  expectedEventId: string,
): parsed is FeedEventV3 {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 3 || !Number.isInteger(obj.schema_version)) {
    return false;
  }
  if (obj.event_id !== expectedEventId) {
    return false;
  }
  return true;
}

async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const clHeader = request.headers.get("content-length");
  if (clHeader !== null) {
    const trimmed = clHeader.trim();
    if (!CONTENT_LENGTH_RE.test(trimmed)) {
      return null;
    }
    const declared = Number.parseInt(trimmed, 10);
    if (declared <= 0 || declared > maxBytes) {
      return null;
    }
  }

  if (!request.body) {
    return null;
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  options: WorkerRuntimeOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const nowSec = options.nowSec ? options.nowSec() : Date.now() / 1000;

  if (url.pathname === "/" && method === "GET") {
    const webhookUrl = `${url.origin}/events`;
    const healthUrl = `${url.origin}/healthz`;
    const rawSecret = (env.ALPHAALGO_SIGNING_SECRET ?? "").trim();
    let signingSecretStatus: "unconfigured" | "invalid_format" | "valid" =
      "unconfigured";
    if (rawSecret) {
      try {
        parseSigningSecrets(rawSecret);
        signingSecretStatus = "valid";
      } catch {
        signingSecretStatus = "invalid_format";
      }
    }
    return jsonResponse(200, {
      service: "alphaalgo-feed-cloudflare",
      schema_version: 3,
      execution: "disabled",
      storage: options.store ? "custom" : env.DB ? "d1" : "unconfigured",
      signing_secret_configured: signingSecretStatus === "valid",
      signing_secret_status: signingSecretStatus,
      webhook_url: webhookUrl,
      health_url: healthUrl,
      next_steps: [
        "1. In AlphaAlgo Whop -> AlphaAlgo Developer Feed -> Add a receiver, paste webhook_url (must end with /events) and copy the one-time whsec_... signing secret.",
        "2. In Cloudflare Dashboard -> Workers & Pages -> Settings -> Variables and Secrets, click the pencil (Edit) icon on ALPHAALGO_SIGNING_SECRET (or + Add if absent), set Type to Secret (recommended), paste whsec_... as Value, and click Deploy.",
        "3. View received events in D1 (alphaalgo-feed-db -> Explore Data -> receipts / paper_events) or Worker Observability -> Logs.",
      ],
    });
  }

  if (url.pathname === "/healthz" && method === "GET") {
    return jsonResponse(200, {
      service: "alphaalgo-feed-cloudflare",
      schema_version: 3,
      execution: "disabled",
      storage: options.store ? "custom" : env.DB ? "d1" : "unconfigured",
    });
  }

  const store = options.store ?? (env.DB ? new D1FeedStore(env.DB) : null);

  if (url.pathname === "/ledger" && method === "GET") {
    const configuredToken = (env.LEDGER_READ_TOKEN ?? "").trim();
    if (!configuredToken) {
      return jsonResponse(404, { error: "ledger_endpoint_disabled" });
    }
    const authHeader = (request.headers.get("authorization") ?? "").trim();
    const prefix = "Bearer ";
    const provided = authHeader.startsWith(prefix)
      ? authHeader.slice(prefix.length).trim()
      : "";
    if (!provided || !(await timingSafeTokenEqual(provided, configuredToken))) {
      return jsonResponse(401, { error: "unauthorized" });
    }
    if (!store) {
      return jsonResponse(503, { error: "storage_unconfigured" });
    }
    try {
      const [summary, positions] = await Promise.all([
        store.getSummary(),
        store.listPositions(),
      ]);
      return jsonResponse(200, {
        service: "alphaalgo-feed-cloudflare",
        execution: "disabled",
        summary,
        positions,
      });
    } catch {
      return jsonResponse(503, { error: "receiver_unavailable" });
    }
  }

  if (url.pathname !== "/events" || method !== "POST") {
    return jsonResponse(404, { error: "route_not_found" });
  }

  const contentType = (request.headers.get("content-type") ?? "")
    .split(";")[0]!
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    return jsonResponse(400, { error: "invalid_content_type" });
  }

  const rawBytes = await readBoundedBody(request, MAX_BODY_BYTES);
  if (!rawBytes) {
    return jsonResponse(400, { error: "invalid_body_size" });
  }

  if (!env.ALPHAALGO_SIGNING_SECRET) {
    return jsonResponse(503, { error: "signing_secret_unconfigured" });
  }
  if (!store) {
    return jsonResponse(503, { error: "storage_unconfigured" });
  }

  let verifiedEventId: string;
  try {
    const verified = await verifyWebhookRequest(
      rawBytes,
      request.headers,
      env.ALPHAALGO_SIGNING_SECRET,
      nowSec,
    );
    verifiedEventId = verified.eventId;
  } catch (err) {
    if (err instanceof FeedConfigError) {
      return jsonResponse(503, { error: "signing_secret_invalid" });
    }
    const code =
      err instanceof FeedSecurityError ? err.code : "signature_rejected";
    return jsonResponse(401, { error: "signature_rejected", reason: code });
  }

  let rawText: string;
  let parsed: unknown;
  try {
    rawText = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: false,
    }).decode(rawBytes);
    parsed = JSON.parse(rawText);
  } catch {
    return jsonResponse(400, { error: "invalid_json" });
  }

  if (!isValidEventEnvelope(parsed, verifiedEventId)) {
    return jsonResponse(400, { error: "invalid_event_envelope" });
  }

  const bodySha256 = await sha256Hex(rawBytes);

  // Fast-path dedup check before computing state transition.
  let existingSha: string | null;
  try {
    existingSha = await store.getReceiptSha256(verifiedEventId);
  } catch {
    return jsonResponse(503, { error: "receiver_unavailable" });
  }
  if (existingSha !== null) {
    if (existingSha !== bodySha256) {
      return jsonResponse(409, { error: "event_id_collision" });
    }
    return jsonResponse(200, {
      accepted: true,
      duplicate: true,
      execution: "disabled",
    });
  }

  // Compute Paper Ledger transition and commit receipt + position + audit atomically.
  let ledgerResult: LedgerApplyResult;
  try {
    const tradeRef =
      typeof parsed.trade_ref === "string" ? parsed.trade_ref.trim() : "";
    const prior = tradeRef ? await store.getPosition(tradeRef) : null;
    const plan = evaluateEventForPaperLedger(prior, parsed, nowSec);
    const commitOutcome = await store.commitEvent(
      {
        eventId: verifiedEventId,
        bodySha256,
        receivedAt: nowSec,
        rawBody: rawText,
      },
      plan.nextPosition,
      plan.audit,
    );
    if (commitOutcome.status === "collision") {
      return jsonResponse(409, { error: "event_id_collision" });
    }
    if (commitOutcome.status === "duplicate") {
      return jsonResponse(200, {
        accepted: true,
        duplicate: true,
        execution: "disabled",
      });
    }
    ledgerResult = plan.result;
  } catch {
    return jsonResponse(503, { error: "receiver_unavailable" });
  }

  const handler = options.onEvent ?? onVerifiedEvent;
  const sideEffect = Promise.resolve()
    .then(() => handler(parsed, ledgerResult, env))
    .catch((err) => {
      console.warn(
        `Async handler failed for ${verifiedEventId}: ${err instanceof Error ? err.name : "error"}`,
      );
    });

  if (ctx && typeof ctx.waitUntil === "function") {
    ctx.waitUntil(sideEffect);
  } else {
    await sideEffect;
  }

  return jsonResponse(200, {
    accepted: true,
    duplicate: false,
    execution: "disabled",
    ledger_action: ledgerResult.action,
    warnings: ledgerResult.warnings,
  });
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
