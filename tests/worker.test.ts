import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractDeployedUrl,
  formatPostDeployBanner,
} from "../scripts/deploy.mjs";
import { buildMockEvent, buildScenario } from "../scripts/send_mock_event.mjs";
import {
  isValidDiscordWebhookUrl,
  isValidTelegramConfig,
} from "../src/handler.ts";
import { handleRequest } from "../src/index.ts";
import { generateSigningSecret, signEvent } from "../src/security.ts";
import {
  type CommitEventOutcome,
  type FeedStore,
  MemoryFeedStore,
  type ReceiptRecord,
} from "../src/store.ts";
import type {
  Env,
  PaperEventAudit,
  PaperPosition,
} from "../src/types.ts";

test("Worker handles /healthz, full 6-structure scenario, dedupe, 409, 401, and /ledger auth", async () => {
  const secret = generateSigningSecret();
  const store = new MemoryFeedStore();
  const now = 1_795_000_000;
  const env: Env = {
    ALPHAALGO_SIGNING_SECRET: secret,
    LEDGER_READ_TOKEN: "test-read-token-xyz",
  };

  // 1. Health check
  const healthResp = await handleRequest(
    new Request("https://receiver.example/healthz"),
    env,
    undefined,
    { store, nowSec: () => now },
  );
  assert.equal(healthResp.status, 200);
  const health = (await healthResp.json()) as Record<string, unknown>;
  assert.equal(health.execution, "disabled");
  assert.equal(health.schema_version, 3);

  // 2. Full demo scenario replay (all 6 instrument kinds + edge cases)
  const steps = buildScenario("full_demo", now, "w1");
  assert.ok(steps.length >= 20);

  let handlerInvocations = 0;
  for (const step of steps) {
    const raw = new TextEncoder().encode(JSON.stringify(step.event));
    const sigHeaders = await signEvent(step.event.event_id, now, raw, secret);
    const wire = step.tamperBody
      ? new Uint8Array([...raw, 0x20])
      : raw;
    const req = new Request("https://receiver.example/events", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...sigHeaders,
      },
      body: wire,
    });
    const resp = await handleRequest(req, env, undefined, {
      store,
      nowSec: () => now,
      onEvent: async () => {
        handlerInvocations++;
      },
    });
    assert.equal(
      resp.status,
      step.expectedStatus,
      `Step "${step.label}" expected ${step.expectedStatus}, got ${resp.status}`,
    );
  }

  // Exact duplicate retry must NOT re-invoke onEvent, nor 409/401
  assert.equal(handlerInvocations, steps.length - 3);

  // 3. /ledger requires valid Bearer token
  const noAuth = await handleRequest(
    new Request("https://receiver.example/ledger"),
    env,
    undefined,
    { store, nowSec: () => now },
  );
  assert.equal(noAuth.status, 401);

  const disabledResp = await handleRequest(
    new Request("https://receiver.example/ledger"),
    { ALPHAALGO_SIGNING_SECRET: secret },
    undefined,
    { store, nowSec: () => now },
  );
  assert.equal(disabledResp.status, 404);

  const ledgerResp = await handleRequest(
    new Request("https://receiver.example/ledger", {
      headers: { Authorization: "Bearer test-read-token-xyz" },
    }),
    env,
    undefined,
    { store, nowSec: () => now },
  );
  assert.equal(ledgerResp.status, 200);
  const ledger = (await ledgerResp.json()) as {
    summary: Record<string, number>;
    positions: Array<{
      trade_ref: string;
      status: string;
      instrument_kind: string;
      leg_count: number;
      occ_legs_valid: boolean;
      expired_at_receipt: boolean;
      instrument_complete: boolean;
    }>;
  };

  const byRef = new Map(ledger.positions.map((p) => [p.trade_ref, p]));
  assert.equal(byRef.get("DEMO-EQ-w1")?.status, "CLOSED");
  assert.equal(byRef.get("DEMO-SPX-w1")?.instrument_kind, "vertical_credit_spread");
  assert.equal(byRef.get("DEMO-PDS-w1")?.instrument_kind, "vertical_debit_spread");
  assert.equal(byRef.get("DEMO-IBF-w1")?.instrument_kind, "iron_butterfly");
  assert.equal(byRef.get("DEMO-REVIBF-w1")?.instrument_kind, "reverse_iron_butterfly");
  assert.equal(byRef.get("DEMO-IC-w1")?.instrument_kind, "iron_condor");
  assert.equal(byRef.get("DEMO-EQ-w1-ooo")?.status, "OPEN");
  assert.equal(byRef.get("DEMO-STALE-w1")?.expired_at_receipt, true);
  assert.equal(byRef.get("DEMO-INC-w1")?.instrument_complete, false);

  assert.equal(ledger.summary.stale_revisions_ignored, 1);
  assert.equal(ledger.summary.non_fill_events, 1);
  assert.equal(ledger.summary.incomplete_instrument_events, 1);
  assert.equal(ledger.summary.expired_entry_events, 1);
});

test("all 6 JSON examples in docs/SCHEMA_V3.md verify and apply cleanly", async () => {
  const secret = generateSigningSecret();
  const store = new MemoryFeedStore();
  const now = 1_795_000_000;
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const schemaPath = path.resolve(thisDir, "../docs/SCHEMA_V3.md");
  const md = fs.readFileSync(schemaPath, "utf8");
  const blocks = [...md.matchAll(/```json\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
  assert.equal(blocks.length, 6);

  const kinds = new Set<string>();
  for (const rawJson of blocks) {
    const ev = JSON.parse(rawJson) as { event_id: string; instrument: { kind: string } };
    kinds.add(ev.instrument.kind);
    const raw = new TextEncoder().encode(rawJson);
    const sigHeaders = await signEvent(ev.event_id, now, raw, secret);
    const resp = await handleRequest(
      new Request("https://receiver.example/events", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...sigHeaders },
        body: raw,
      }),
      { ALPHAALGO_SIGNING_SECRET: secret },
      undefined,
      { store, nowSec: () => now, onEvent: async () => {} },
    );
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as { accepted: boolean; warnings: string[] };
    assert.equal(body.accepted, true);
    assert.equal(body.warnings.includes("occ_leg_mismatch"), false);
  }

  assert.deepEqual(
    kinds,
    new Set([
      "single_option",
      "vertical_credit_spread",
      "vertical_debit_spread",
      "iron_butterfly",
      "reverse_iron_butterfly",
      "iron_condor",
    ]),
  );
  assert.equal((await store.listPositions()).length, 6);
});

test("handler sink config validators enforce strict HTTPS Discord and Telegram formats", () => {
  assert.equal(
    isValidDiscordWebhookUrl("https://discord.com/api/webhooks/12345/secret"),
    true,
  );
  assert.equal(
    isValidDiscordWebhookUrl("http://discord.com/api/webhooks/12345/secret"),
    false,
  );
  assert.equal(
    isValidDiscordWebhookUrl("https://evil.example/api/webhooks/12345/secret"),
    false,
  );
  assert.equal(
    isValidDiscordWebhookUrl("https://discord.com/api/webhooks/"),
    false,
  );
  assert.equal(
    isValidDiscordWebhookUrl("https://discord.com/api/webhooks/notnumeric/token"),
    false,
  );
  assert.equal(
    isValidTelegramConfig("123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ1234", "-1001234567890"),
    true,
  );
  assert.equal(isValidTelegramConfig("not-a-token", "-100123"), false);
});

test("Worker returns 503 on misconfigured signing secret and 400 on oversized Content-Length", async () => {
  const store = new MemoryFeedStore();
  const now = 1_795_000_000;
  const ev = buildMockEvent("equity_entry", now, "cfg");
  const raw = new TextEncoder().encode(JSON.stringify(ev));

  // Misconfigured receiver secret (missing whsec_ prefix) -> 503 signing_secret_invalid
  const badCfgResp = await handleRequest(
    new Request("https://receiver.example/events", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Webhook-Id": ev.event_id,
        "Webhook-Timestamp": String(now),
        "Webhook-Signature": "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
      body: raw,
    }),
    { ALPHAALGO_SIGNING_SECRET: "not-a-valid-whsec-secret" },
    undefined,
    { store, nowSec: () => now },
  );
  assert.equal(badCfgResp.status, 503);
  const badCfgBody = (await badCfgResp.json()) as { error: string };
  assert.equal(badCfgBody.error, "signing_secret_invalid");

  // Oversized Content-Length header rejected before reading body
  const hugeResp = await handleRequest(
    new Request("https://receiver.example/events", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "999999",
      },
      body: raw,
    }),
    { ALPHAALGO_SIGNING_SECRET: generateSigningSecret() },
    undefined,
    { store, nowSec: () => now },
  );
  assert.equal(hugeResp.status, 400);
  const hugeBody = (await hugeResp.json()) as { error: string };
  assert.equal(hugeBody.error, "invalid_body_size");
});

test("Worker atomic commitEvent prevents receipt poisoning on transient D1 failure and handles concurrent duplicate race", async () => {
  const secret = generateSigningSecret();
  const now = 1_795_000_000;
  const backing = new MemoryFeedStore();
  let failNextCommit = true;
  let forceRaceDuplicate = false;

  const flakyStore: FeedStore = {
    getReceiptSha256: (id) => backing.getReceiptSha256(id),
    getPosition: (ref) => backing.getPosition(ref),
    listPositions: () => backing.listPositions(),
    getSummary: () => backing.getSummary(),
    async commitEvent(
      receipt: ReceiptRecord,
      position: PaperPosition | null,
      audit: PaperEventAudit,
    ): Promise<CommitEventOutcome> {
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error("simulated transient D1 outage");
      }
      if (forceRaceDuplicate) {
        forceRaceDuplicate = false;
        return { status: "duplicate" };
      }
      return backing.commitEvent(receipt, position, audit);
    },
  };

  const ev = buildMockEvent("equity_entry", now, "retry");
  const raw = new TextEncoder().encode(JSON.stringify(ev));
  const sigHeaders = await signEvent(ev.event_id, now, raw, secret);
  let handled = 0;

  // 1. First attempt fails during atomic commit -> 503, nothing persisted, onEvent not called
  const resp1 = await handleRequest(
    new Request("https://receiver.example/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sigHeaders },
      body: raw,
    }),
    { ALPHAALGO_SIGNING_SECRET: secret },
    undefined,
    {
      store: flakyStore,
      nowSec: () => now,
      onEvent: async () => {
        handled++;
      },
    },
  );
  assert.equal(resp1.status, 503);
  assert.equal(handled, 0);
  assert.equal(await backing.getReceiptSha256(ev.event_id), null);
  assert.equal((await backing.listPositions()).length, 0);

  // 2. Upstream retry succeeds cleanly -> 200 duplicate:false, position created, onEvent called once
  const resp2 = await handleRequest(
    new Request("https://receiver.example/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sigHeaders },
      body: raw,
    }),
    { ALPHAALGO_SIGNING_SECRET: secret },
    undefined,
    {
      store: flakyStore,
      nowSec: () => now,
      onEvent: async () => {
        handled++;
      },
    },
  );
  assert.equal(resp2.status, 200);
  const body2 = (await resp2.json()) as { accepted: boolean; duplicate: boolean };
  assert.equal(body2.accepted, true);
  assert.equal(body2.duplicate, false);
  assert.equal(handled, 1);
  assert.equal((await backing.listPositions()).length, 1);

  // 3. Simulated concurrent duplicate race inside commitEvent -> 200 duplicate:true, onEvent skipped
  const evRace = buildMockEvent("spx_spread_entry", now, "race");
  const rawRace = new TextEncoder().encode(JSON.stringify(evRace));
  const sigRace = await signEvent(evRace.event_id, now, rawRace, secret);
  forceRaceDuplicate = true;
  const resp3 = await handleRequest(
    new Request("https://receiver.example/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sigRace },
      body: rawRace,
    }),
    { ALPHAALGO_SIGNING_SECRET: secret },
    undefined,
    {
      store: flakyStore,
      nowSec: () => now,
      onEvent: async () => {
        handled++;
      },
    },
  );
  assert.equal(resp3.status, 200);
  const body3 = (await resp3.json()) as { accepted: boolean; duplicate: boolean };
  assert.equal(body3.accepted, true);
  assert.equal(body3.duplicate, true);
  assert.equal(handled, 1);

  // 4. Signed payload with malformed null leg must return 200 + occ_leg_mismatch (never 503 TypeError)
  const badLegEv = buildMockEvent("spx_spread_entry", now, "nullleg") as unknown as Record<string, unknown>;
  badLegEv.instrument = {
    descriptor_version: 1,
    kind: "vertical_credit_spread",
    complete: true,
    legs: [null],
  };
  const rawBadLeg = new TextEncoder().encode(JSON.stringify(badLegEv));
  const sigBadLeg = await signEvent(String(badLegEv.event_id), now, rawBadLeg, secret);
  const resp4 = await handleRequest(
    new Request("https://receiver.example/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sigBadLeg },
      body: rawBadLeg,
    }),
    { ALPHAALGO_SIGNING_SECRET: secret },
    undefined,
    { store: backing, nowSec: () => now, onEvent: async () => {} },
  );
  assert.equal(resp4.status, 200);
  const body4 = (await resp4.json()) as { accepted: boolean; warnings: string[] };
  assert.equal(body4.accepted, true);
  assert.ok(body4.warnings.includes("occ_leg_mismatch"));
});

test("GET / returns exact webhook_url (/events) and secret setup guidance without leaking secrets", async () => {
  const store = new MemoryFeedStore();
  const unconfigured = await handleRequest(
    new Request("https://alphaalgo-feed-receiver.demo.workers.dev/"),
    { ALPHAALGO_SIGNING_SECRET: "" },
    undefined,
    { store },
  );
  assert.equal(unconfigured.status, 200);
  const body1 = (await unconfigured.json()) as {
    webhook_url: string;
    health_url: string;
    signing_secret_configured: boolean;
    signing_secret_status: string;
    next_steps: string[];
  };
  assert.equal(
    body1.webhook_url,
    "https://alphaalgo-feed-receiver.demo.workers.dev/events",
  );
  assert.equal(
    body1.health_url,
    "https://alphaalgo-feed-receiver.demo.workers.dev/healthz",
  );
  assert.equal(body1.signing_secret_configured, false);
  assert.equal(body1.signing_secret_status, "unconfigured");
  assert.ok(
    body1.next_steps.some((s) => s.includes("ALPHAALGO_SIGNING_SECRET")),
  );

  // Invalid format (e.g. accidentally pasted with quotes) must NOT report configured=true
  const quotedSecret = `"${generateSigningSecret()}"`;
  const invalidFormat = await handleRequest(
    new Request("https://alphaalgo-feed-receiver.demo.workers.dev/"),
    { ALPHAALGO_SIGNING_SECRET: quotedSecret },
    undefined,
    { store },
  );
  assert.equal(invalidFormat.status, 200);
  const invalidRaw = await invalidFormat.text();
  assert.equal(invalidRaw.includes(quotedSecret), false);
  const invalidBody = JSON.parse(invalidRaw) as {
    signing_secret_configured: boolean;
    signing_secret_status: string;
  };
  assert.equal(invalidBody.signing_secret_configured, false);
  assert.equal(invalidBody.signing_secret_status, "invalid_format");

  const secret = generateSigningSecret();
  const configured = await handleRequest(
    new Request("https://alphaalgo-feed-receiver.demo.workers.dev/"),
    { ALPHAALGO_SIGNING_SECRET: secret },
    undefined,
    { store },
  );
  assert.equal(configured.status, 200);
  const rawText = await configured.text();
  assert.equal(rawText.includes(secret), false, "GET / must never leak signing secret");
  const validBody = JSON.parse(rawText) as {
    signing_secret_configured: boolean;
    signing_secret_status: string;
  };
  assert.equal(validBody.signing_secret_configured, true);
  assert.equal(validBody.signing_secret_status, "valid");
});

test("deploy script extracts production URL (ignoring preview URLs & OSC/CSI ANSI) and prints /events + secret instructions", () => {
  const sampleWranglerOutput = [
    "Uploaded alphaalgo-feed-receiver (4.42 sec)",
    "Version Preview URL: https://6e0e6c05-alphaalgo-feed-receiver.xuzh-fdu-815.workers.dev",
    "Deployed alphaalgo-feed-receiver triggers (1.53 sec)",
    "  \x1b]8;;https://alphaalgo-feed-receiver.xuzh-fdu-815.workers.dev\x07\x1b[36mhttps://alphaalgo-feed-receiver.xuzh-fdu-815.workers.dev\x1b[0m\x1b]8;;\x07",
    "Current Version ID: 6e0e6c05-803f-4e42-8ebd-d6a7e37828b2",
    "Learn more at https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler/telemetry",
  ].join("\n");

  const extracted = extractDeployedUrl(sampleWranglerOutput);
  assert.equal(
    extracted,
    "https://alphaalgo-feed-receiver.xuzh-fdu-815.workers.dev",
  );
  const banner = formatPostDeployBanner(extracted);
  assert.ok(
    banner.includes(
      "https://alphaalgo-feed-receiver.xuzh-fdu-815.workers.dev/events",
    ),
  );
  assert.ok(banner.includes("ALPHAALGO_SIGNING_SECRET"));
  assert.ok(banner.includes("Variables and Secrets"));
  assert.ok(banner.includes("whsec_..."));

  // Custom HTTPS trigger without workers.dev
  const customTriggerOutput = [
    "Deployed alphaalgo-feed-receiver triggers (1.10 sec)",
    "  https://feed.example.com/",
    "Current Version ID: 1234",
  ].join("\n");
  assert.equal(extractDeployedUrl(customTriggerOutput), "https://feed.example.com");

  // Preview URL alone without triggers block must NOT be misidentified
  assert.equal(
    extractDeployedUrl(
      "Version Preview URL: https://abc123-alphaalgo-feed-receiver.demo.workers.dev",
    ),
    null,
  );

  // Fallback when no URL is present (e.g. --dry-run)
  assert.equal(extractDeployedUrl("--dry-run: exiting now."), null);
  const fallbackBanner = formatPostDeployBanner(null);
  assert.ok(fallbackBanner.includes("/events"));
});
