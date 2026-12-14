/**
 * Cloudflare Worker entrypoint for AlphaAlgo Developer Feed (Schema v3).
 *
 * Routes:
 *   GET  /healthz — Readiness check (`execution: "disabled"`)
 *   POST /events  — Signed webhook ingestion, D1 deduplication, Paper Ledger update
 *   GET  /ledger  — Optional read-only Paper Ledger snapshot (requires LEDGER_READ_TOKEN)
 *
 * Strictly read-only telemetry — never connects to any brokerage or places orders.
 */
import { onVerifiedEvent } from "./handler.ts";
import { applyEventToPaperLedger } from "./paper_ledger.ts";
import {
  FeedSecurityError,
  MAX_BODY_BYTES,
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

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  options: WorkerRuntimeOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const nowSec = options.nowSec ? options.nowSec() : Date.now() / 1000;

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

  const rawBuf = await request.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuf);
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_BODY_BYTES) {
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
  let receiptOutcome;
  try {
    receiptOutcome = await store.recordReceipt(
      verifiedEventId,
      bodySha256,
      nowSec,
      rawText,
    );
  } catch {
    return jsonResponse(503, { error: "receiver_unavailable" });
  }

  if (receiptOutcome.status === "collision") {
    return jsonResponse(409, { error: "event_id_collision" });
  }
  if (receiptOutcome.status === "duplicate") {
    return jsonResponse(200, {
      accepted: true,
      duplicate: true,
      execution: "disabled",
    });
  }

  let ledgerResult: LedgerApplyResult;
  try {
    ledgerResult = await applyEventToPaperLedger(store, parsed, nowSec);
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
