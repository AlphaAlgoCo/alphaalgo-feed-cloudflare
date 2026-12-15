# AGENTS.md — AI Assistant Guide for `alphaalgo-feed-cloudflare`

This repository is the official open-source, **read-only serverless TypeScript (Cloudflare Workers + D1)** webhook receiver and Paper/Dry-Run State Machine for the [AlphaAlgo Developer Feed](https://alphaalgo.co) (`schema_version: 3`).

If you are an AI coding assistant (Cursor, Claude Code, Codex, Antigravity, etc.) helping a subscriber understand, customize, test, or deploy this repository, follow these rules strictly.

---

## 1. Repository Architecture

- `src/security.ts`: Pure Web Crypto API Standard Webhooks v1 raw-byte HMAC-SHA256 verification (`Webhook-Id`, `Webhook-Timestamp`, `Webhook-Signature`, optional `Webhook-Key-Id`), ±300s replay guard, comma-separated `ALPHAALGO_SIGNING_SECRET` rotation, and SHA-256 constant-time token comparison. **Do not weaken or bypass.**
- `src/occ.ts`: Strict OCC 21-char option symbol parser and multi-leg consistency validator across all 6 Schema v3 `instrument.kind` types (`single_option`, `vertical_credit_spread`, `vertical_debit_spread`, `iron_butterfly`, `reverse_iron_butterfly`, `iron_condor`).
- `src/paper_ledger.ts`: Built-in **Paper / Dry-Run State Machine & Lifecycle Validator** (`applyEventToPaperLedger`) enforcing `trade_ref` lifecycle transitions, monotonic `trade_revision` out-of-order rejection, 30-second `expires_at` entry freshness checks, `record_kind == "fill"` / `instrument.complete` gates, and quantity conservation checks.
- `src/store.ts`: Cloudflare D1 SQLite adapter (`D1FeedStore`) with automatic first-request DDL bootstrap (`ensureSchema`) and atomic `db.batch([...])` transactions across `receipts`, `paper_positions`, and `paper_events` (`200 duplicate:true` / `409 Conflict`), plus an identical `MemoryFeedStore` for offline unit tests.
- `src/handler.ts`: **Primary customization point.** Edit `onVerifiedEvent(event, ledgerResult, env)` (invoked asynchronously inside `ctx.waitUntil(...)`). Includes mention-safe Discord & Telegram read-only sinks.
- `src/index.ts`: Cloudflare Worker `fetch` router (`GET /`, `GET /healthz`, `POST /events`, optional Bearer-authenticated `GET /ledger`).
- `docs/SCHEMA_V3.md`: Authoritative Schema v3 contract covering all 6 `instrument.kind` types. **Always read before referencing field names.**

---

## 2. Hard Invariants (Never Violate)

1. **Preserve the Read-Only Core**: Keep `src/` strictly free of brokerage SDKs or order-placement code (`execution: "disabled"`). Subscribers retain sole responsibility for any separate downstream software they build.
2. **Zero Runtime Dependencies**: Keep `dependencies` absent from `package.json`. Use standard Web Crypto / Fetch / Cloudflare Workers APIs only.
3. **Never Break Raw-Byte Verification**: Always read raw request bytes through the bounded stream reader (`readBoundedBody`, capped at `MAX_BODY_BYTES`) and verify HMAC-SHA256 on exact raw bytes BEFORE `JSON.parse`.
4. **Always Inspect `event.instrument.legs`**: Top-level `event.option_symbol` is `null` for all 2-leg and 4-leg instruments (`vertical_credit_spread`, `vertical_debit_spread`, `iron_butterfly`, `reverse_iron_butterfly`, `iron_condor`).
5. **Honor Paper Ledger Validation Flags**:
   - Check `ledgerResult.is_live_fill` (`record_kind === "fill"`).
   - Check `ledgerResult.instrument_complete && ledgerResult.occ_legs_valid`.
   - Ignore `ledgerResult.action === "ignored_stale_revision"` and `ledgerResult.action === "ignored_test_event"`.
   - Check `ledgerResult.expired_at_receipt` on opening entries (`expires_at`).
6. **Keep `GET /ledger` Fail-Closed**: Never expose `/ledger` without a configured `LEDGER_READ_TOKEN` and constant-time Bearer token verification.
7. **Never Leak Secrets**: Never log `ALPHAALGO_SIGNING_SECRET`, `LEDGER_READ_TOKEN`, `DISCORD_WEBHOOK_URL`, or `TELEGRAM_BOT_TOKEN`.
8. **Keep `/events` Non-Blocking**: Run outbound HTTP/notification work inside `ctx.waitUntil(...)` so HTTP `200 OK` returns promptly.

---

## 3. Local Verification Commands

```bash
npm run check   # TypeScript typecheck (`tsc --noEmit`) + full `node --test` suite
```

For end-to-end Wrangler replay testing:

```bash
npm run dev
# In terminal 2:
node scripts/send_mock_event.mjs --url http://127.0.0.1:8787/events --scenario full_demo
```

For downstream integration recipes, see `.agents/skills/alphaalgo-feed-integration/SKILL.md`.
