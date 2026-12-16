# AlphaAlgo Developer Feed — Serverless Cloudflare Receiver (v3)

[![CI](https://github.com/AlphaAlgoCo/alphaalgo-feed-cloudflare/actions/workflows/ci.yml/badge.svg)](https://github.com/AlphaAlgoCo/alphaalgo-feed-cloudflare/actions/workflows/ci.yml)
[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AlphaAlgoCo/alphaalgo-feed-cloudflare)

Official **serverless TypeScript** reference receiver for the **[AlphaAlgo](https://alphaalgo.co)** Signed Developer Webhook Feed (`schema_version: 3`), running on **Cloudflare Workers + Cloudflare D1 (Free Tier)** with **zero runtime dependencies**.

Get a production-ready public HTTPS (port 443) `/events` endpoint in under 2 minutes — no VPS, no Docker, no Caddy/Nginx TLS setup, and no server restarts to manage.

- **Raw-byte HMAC-SHA256 verification** via Web Crypto API following [Standard Webhooks v1](https://www.standardwebhooks.com/) (`Webhook-Id`, `Webhook-Timestamp`, `Webhook-Signature`, optional `Webhook-Key-Id`)
- **Replay protection** (±300s timestamp window) + comma-separated `ALPHAALGO_SIGNING_SECRET` support for zero-downtime secret rotation
- **Atomic D1 SQLite deduplication** — `200 OK` (`duplicate: true`) on exact retries, `409 Conflict` on mutated payload collisions
- **Built-in Paper / Dry-Run State Machine & Lifecycle Validator** (`src/paper_ledger.ts` + `src/occ.ts`):
  - Tracks per-`trade_ref` lifecycles (`entry -> entry_update -> partial_exit -> exit`) in D1
  - Enforces **monotonic `trade_revision` out-of-order protection**
  - Validates **30-second `expires_at` entry freshness** & delivery latency
  - Parses and validates **multi-leg OCC symbols** across all **6 Schema v3 `instrument.kind` types** (`single_option`, `vertical_credit_spread`, `vertical_debit_spread`, `iron_butterfly`, `reverse_iron_butterfly`, `iron_condor`)
  - Flags `record_kind != "fill"`, `instrument.complete == false`, quantity conservation mismatches, and `requires_position_reconciliation`
- **Fast async handler hook (`src/handler.ts`)** — runs inside `ctx.waitUntil(...)` with optional mention-safe Discord & Telegram read-only alerting
- **Optional authenticated `GET /ledger`** — inspect live Paper Ledger positions & summary JSON when `LEDGER_READ_TOKEN` is configured (fail-closed / `404` when unset)

> **Research & Telemetry Only — No Brokerage Execution:** This repository is strictly a read-only webhook receiver, lifecycle validator, and logging starter kit (`execution: "disabled"`). It never connects to any brokerage API and never places orders. Subscribers retain sole control over their own infrastructure, trading decisions, and risk.

---

## 60-Second Setup Walkthrough

Watch the full end-to-end deployment on **Cloudflare Workers + D1's Free Tier ($0/mo)** through live Whop webhook verification:

https://github.com/user-attachments/assets/e0c761ba-8e9c-43f4-a1d9-54625845bdf9

---

## Which Official Receiver Should You Pick?

| Repository | Best For | Hosting |
| :--- | :--- | :--- |
| **[`alphaalgo-feed-receiver`](https://github.com/AlphaAlgoCo/alphaalgo-feed-receiver)** *(Python · Self-Hosted)* | Subscribers with a VPS/Docker host or an existing Python quant stack | Local / VPS / Docker / Railway / Render / Fly.io (SQLite WAL) |
| **`alphaalgo-feed-cloudflare`** *(this repo · TypeScript · Serverless)* | **Subscribers who want a free public HTTPS 443 endpoint in 2 minutes** with zero server maintenance + built-in Paper State Machine | Cloudflare Workers + D1 SQLite (free tier ready) |

---

## Project Layout

```text
src/
  handler.ts       <-- START HERE: edit `onVerifiedEvent(event, ledgerResult, env)`
  index.ts         <-- Worker routes (`GET /`, `GET /healthz`, `POST /events`, `GET /ledger`)
  security.ts      <-- Web Crypto Standard Webhooks v1 HMAC-SHA256 & ±300s anti-replay
  occ.ts           <-- Strict 21-char OCC parser & 6-structure multi-leg validator
  paper_ledger.ts  <-- Built-in Paper / Dry-Run State Machine & Lifecycle Validator
  store.ts         <-- D1 SQLite adapter + in-memory test store (`MemoryFeedStore`)
  types.ts         <-- Strict TypeScript Schema v3 interfaces
migrations/
  0001_init.sql    <-- D1 tables: `receipts`, `paper_positions`, `paper_events`
scripts/
  send_mock_event.mjs <-- Zero-dependency signed mock sender & `full_demo` replayer
docs/
  SCHEMA_V3.md     <-- Full Schema v3 field contract, all 6 JSON examples & invariants
tests/             <-- Unit & end-to-end Worker tests (`npm test`)
AGENTS.md          <-- AI coding assistant guide (Cursor, Claude Code, Codex, Antigravity)
.agents/skills/    <-- Reusable Agent Skill (`alphaalgo-feed-integration/SKILL.md`)
```

---

## Quickstart (2 Minutes)

### Option A — One-Click Deploy to Cloudflare (Browser Only, Recommended)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AlphaAlgoCo/alphaalgo-feed-cloudflare)

1. **Click "Deploy to Cloudflare"** above and sign into your **Cloudflare** and **GitHub (or GitLab)** accounts when prompted.
   - *Note:* Cloudflare's Deploy button automatically copies this repo into your own GitHub/GitLab account for Workers Builds CI/CD. You do **not** need to fork or clone manually first—just authorize **Cloudflare Workers and Pages** if prompted (if the wizard stalls at GitHub authorization, check **GitHub Settings → Applications → Installed GitHub Apps → Cloudflare Workers and Pages** or retry in an incognito window after signing into Cloudflare and GitHub).
2. **Copy your Webhook URL:** Once the build shows `Success! Build completed.`, find your Worker URL in the deploy log (`https://<worker>.<subdomain>.workers.dev`). Your webhook endpoint is **`https://<worker>.<subdomain>.workers.dev/events`**.
   - Optional quick check: open `https://<worker>.<subdomain>.workers.dev/healthz` in your browser and confirm `"storage": "d1"`.
   - **No manual database setup needed:** the D1 tables (`receipts`, `paper_positions`, `paper_events`) initialize automatically on the first request.
3. **Register the URL in AlphaAlgo Whop:** Open **AlphaAlgo Developer Feed** in Whop → **Add a receiver** → paste `https://<worker>.<subdomain>.workers.dev/events` → save and copy the **one-time signing secret** (`whsec_...`).
4. **Set the Secret in Cloudflare Dashboard:** Open **Workers & Pages → `alphaalgo-feed-receiver` → Settings → Variables and Secrets**, click the **pencil (Edit) icon** next to `ALPHAALGO_SIGNING_SECRET` *(or **+ Add** if it is not listed yet)*:
   - **Type:** `Secret` *(recommended so the value stays hidden in the UI; `Text` also works)*
   - **Name:** `ALPHAALGO_SIGNING_SECRET`
   - **Value:** paste your `whsec_...` secret (no quotes or spaces) → click **Deploy**.
   - *(Optional)* Add `LEDGER_READ_TOKEN` (any strong random token to enable `GET /ledger`), `DISCORD_WEBHOOK_URL`, or `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` the same way.
5. **Inspect received events (including test events):**
   - **D1 Database (permanent records):** **Storage & databases → D1 SQLite Database → `alphaalgo-feed-db` → Explore Data** (`receipts` for raw JSON payloads, `paper_events` for audit rows including `test` events, `paper_positions` for live fills).
   - **Worker Logs:** **Workers & Pages → `alphaalgo-feed-receiver` → Observability → Logs** (enabled out of the box via `[observability]`).

---

### Option B — Local CLI Deploy (No GitHub Account Needed)

#### 1. Download/clone, install dev tooling & run tests locally (no subscription required)

```bash
git clone https://github.com/AlphaAlgoCo/alphaalgo-feed-cloudflare.git
cd alphaalgo-feed-cloudflare
npm install
npm run check   # runs `tsc --noEmit` + full unit & lifecycle test suite
```

#### 2. Provision free Cloudflare D1 & deploy

```bash
# 1. Create a free D1 database and paste the returned `database_id` into wrangler.toml
npx wrangler d1 create alphaalgo-feed-db

# 2. Optional: explicitly apply SQL migrations (tables also auto-initialize on first request)
npm run db:migrate:remote

# 3. Deploy to get your public HTTPS endpoint: https://<worker>.<subdomain>.workers.dev/events
npm run deploy

# 4. Register https://<worker>.<subdomain>.workers.dev/events in AlphaAlgo Whop, then save the one-time secret:
npx wrangler secret put ALPHAALGO_SIGNING_SECRET

# Optional: enable read-only `GET /ledger` endpoint (protected by Bearer token)
npx wrangler secret put LEDGER_READ_TOKEN
```

### Verify locally with the full 6-structure lifecycle replay

Terminal 1 — create `.dev.vars` with a local test key and start Wrangler:

```bash
SECRET="whsec_$(node -e "console.log(crypto.randomBytes(32).toString('base64'))")"
printf 'ALPHAALGO_SIGNING_SECRET="%s"\nLEDGER_READ_TOKEN="local-demo-token"\n' "$SECRET" > .dev.vars
npm run dev
```

Terminal 2 — replay all 6 instrument kinds (`single_option`, `vertical_credit_spread`, `vertical_debit_spread`, `iron_butterfly`, `reverse_iron_butterfly`, `iron_condor`) plus duplicates, `409 Conflict`, out-of-order `trade_revision`, expired 30s `expires_at`, incomplete spreads, OCC validation, and `401` tamper rejection:

```bash
export ALPHAALGO_SIGNING_SECRET="$(grep ALPHAALGO_SIGNING_SECRET .dev.vars | cut -d'"' -f2)"
node scripts/send_mock_event.mjs --url http://127.0.0.1:8787/events --scenario full_demo

# Inspect the built-in Paper / Dry-Run Ledger state
curl -s -H "Authorization: Bearer local-demo-token" http://127.0.0.1:8787/ledger | jq .summary
```

---

## Where to Customize (`src/handler.ts`)

Edit `onVerifiedEvent(event, ledgerResult, env)` in [`src/handler.ts`](src/handler.ts). Every event reaching your handler has already passed raw-byte HMAC verification, D1 `event_id` deduplication, OCC leg validation, monotonic `trade_revision` checking, and 30-second `expires_at` freshness evaluation:

```ts
export async function onVerifiedEvent(
  event: FeedEventV3,
  ledgerResult: LedgerApplyResult,
  env: Env,
): Promise<void> {
  if (!ledgerResult.is_live_fill) return;
  if (!ledgerResult.instrument_complete || !ledgerResult.occ_legs_valid) return;
  if (ledgerResult.action === "ignored_stale_revision") return;
  if (ledgerResult.expired_at_receipt) return;

  for (const leg of event.instrument.legs) {
    console.log(event.strategy_id, event.trade_ref, leg.role, leg.option_symbol);
  }
}
```

Optional read-only Discord or Telegram notifications work out of the box via Wrangler secrets:

```bash
npx wrangler secret put DISCORD_WEBHOOK_URL
# or:
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_CHAT_ID
```

---

## Built for AI Coding Assistants

Open this repository directly in **Claude Code, Cursor, Codex, or Antigravity** — it ships with [`AGENTS.md`](AGENTS.md), [`docs/SCHEMA_V3.md`](docs/SCHEMA_V3.md), and [`.agents/skills/alphaalgo-feed-integration/SKILL.md`](.agents/skills/alphaalgo-feed-integration/SKILL.md) so your AI can safely extend `src/handler.ts` without guessing field names or weakening HMAC/idempotency guarantees.

---

## License

MIT — see [`LICENSE`](LICENSE). Live events require an active [AlphaAlgo](https://alphaalgo.co) Developer Feed subscription; full offline testing and scenario replay work out of the box without a subscription.
