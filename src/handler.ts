/**
 * Event Handler — START HERE to customize what happens after an event arrives.
 *
 * Every event passed to `onVerifiedEvent` has ALREADY been:
 *   1. Cryptographically verified (Standard Webhooks v1 HMAC-SHA256 on exact raw bytes).
 *   2. Checked for replay freshness (within +/-300 seconds).
 *   3. Deduplicated and durably persisted in Cloudflare D1 by `event_id`.
 *   4. Validated and tracked by the built-in Paper / Dry-Run State Machine (`ledgerResult`).
 *
 * This function runs inside `ctx.waitUntil(...)` so HTTP `200 OK` returns immediately
 * to the upstream AlphaAlgo publisher.
 *
 * Strictly read-only telemetry — never connects to any brokerage or places orders.
 */
import { formatEventSummary } from "./paper_ledger.ts";
import type { Env, FeedEventV3, LedgerApplyResult } from "./types.ts";

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com"]);
const DISCORD_WEBHOOK_PATH_RE = /^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{20,}$/;
const TELEGRAM_CHAT_ID_RE = /^(?:-?\d+|@[A-Za-z0-9_]{5,})$/;
const OUTBOUND_TIMEOUT_MS = 8000;
const DISCORD_MAX_CHARS = 1950;
const TELEGRAM_MAX_CHARS = 4000;

function sanitizeLine(text: string, maxChars: number): string {
  const clean = text.replace(/`/g, "'").replace(/[\r\n]+/g, " ");
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 3)}...` : clean;
}

export function isValidDiscordWebhookUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      DISCORD_HOSTS.has(parsed.hostname.toLowerCase()) &&
      !parsed.username &&
      !parsed.password &&
      DISCORD_WEBHOOK_PATH_RE.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function isValidTelegramConfig(botToken: string, chatId: string): boolean {
  return (
    TELEGRAM_TOKEN_RE.test(botToken.trim()) &&
    TELEGRAM_CHAT_ID_RE.test(chatId.trim())
  );
}

async function forwardDiscord(
  webhookUrl: string,
  summary: string,
  eventId: string,
): Promise<void> {
  if (!isValidDiscordWebhookUrl(webhookUrl)) {
    console.warn(`Discord forward skipped for ${eventId}: invalid webhook URL`);
    return;
  }
  try {
    const resp = await fetch(webhookUrl, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "alphaalgo-feed-cloudflare/1.0",
      },
      body: JSON.stringify({
        content: `\`${sanitizeLine(summary, DISCORD_MAX_CHARS)}\``,
        allowed_mentions: { parse: [] },
      }),
    });
    if (!resp.ok) {
      // Never log the Discord webhook URL (contains its secret token).
      console.warn(`Discord forward failed for ${eventId}: HTTP ${resp.status}`);
    }
  } catch {
    console.warn(`Discord forward network error for ${eventId}`);
  }
}

async function forwardTelegram(
  botToken: string,
  chatId: string,
  summary: string,
  eventId: string,
): Promise<void> {
  if (!isValidTelegramConfig(botToken, chatId)) {
    console.warn(`Telegram forward skipped for ${eventId}: invalid bot config`);
    return;
  }
  try {
    const url = `https://api.telegram.org/bot${botToken.trim()}/sendMessage`;
    const resp = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "alphaalgo-feed-cloudflare/1.0",
      },
      body: JSON.stringify({
        chat_id: chatId.trim(),
        text: sanitizeLine(summary, TELEGRAM_MAX_CHARS),
        disable_web_page_preview: true,
      }),
    });
    if (!resp.ok) {
      // Never log the Telegram bot token URL.
      console.warn(`Telegram forward failed for ${eventId}: HTTP ${resp.status}`);
    }
  } catch {
    console.warn(`Telegram forward network error for ${eventId}`);
  }
}

/**
 * Primary customization hook invoked once per unique verified v3 event.
 */
export async function onVerifiedEvent(
  event: FeedEventV3,
  ledgerResult: LedgerApplyResult,
  env: Env,
): Promise<void> {
  // >>> ADD YOUR OWN READ-ONLY TELEMETRY / ALERTING LOGIC HERE <<<
  // Example guards before acting on legs:
  //   if (!ledgerResult.is_live_fill) return;
  //   if (!ledgerResult.instrument_complete || !ledgerResult.occ_legs_valid) return;
  //   if (ledgerResult.action === "ignored_stale_revision") return;
  //   if (ledgerResult.expired_at_receipt) return;
  //   for (const leg of event.instrument.legs) { ... }

  const flagTag =
    ledgerResult.warnings.length > 0
      ? ` | flags=${ledgerResult.warnings.join(",")}`
      : "";
  const summary = `${formatEventSummary(event)}${flagTag}`;
  console.log(`Event verified (${ledgerResult.action}): ${summary}`);

  const tasks: Promise<void>[] = [];
  if (env.DISCORD_WEBHOOK_URL) {
    tasks.push(forwardDiscord(env.DISCORD_WEBHOOK_URL, summary, event.event_id));
  }
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    tasks.push(
      forwardTelegram(
        env.TELEGRAM_BOT_TOKEN,
        env.TELEGRAM_CHAT_ID,
        summary,
        event.event_id,
      ),
    );
  }
  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}
