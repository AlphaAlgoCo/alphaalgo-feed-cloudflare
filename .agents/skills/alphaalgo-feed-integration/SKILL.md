---
name: alphaalgo-feed-integration
description: Customize, test, and deploy the serverless Cloudflare Workers TypeScript receiver and built-in Paper/Dry-Run State Machine for AlphaAlgo Developer Feed v3 without guessing field names or breaking security invariants.
---

# AlphaAlgo Developer Feed v3 — Cloudflare Workers AI Integration Skill

Use this skill whenever helping a user extend `alphaalgo-feed-cloudflare`, add read-only alerts/sinks, query the Paper Ledger, or troubleshoot Cloudflare Workers / D1 webhook delivery.

## 1. Authoritative Files (Read First)

- Schema v3 contract (all 6 instrument kinds): `docs/SCHEMA_V3.md`
- Strict TypeScript interfaces: `src/types.ts`
- Customization hook: `src/handler.ts` (`onVerifiedEvent`)
- Paper / Dry-Run State Machine & OCC validator: `src/paper_ledger.ts`, `src/occ.ts`
- Local signed replay tool: `scripts/send_mock_event.mjs`

## 2. Safe Customization Pattern (`src/handler.ts`)

```ts
export async function onVerifiedEvent(
  event: FeedEventV3,
  ledgerResult: LedgerApplyResult,
  env: Env,
): Promise<void> {
  if (!ledgerResult.is_live_fill) return;
  if (!ledgerResult.instrument_complete || !ledgerResult.occ_legs_valid) return;
  if (ledgerResult.action !== "applied") return;
  if (ledgerResult.expired_at_receipt) return;

  for (const leg of event.instrument.legs) {
    // Handle single_option (1 leg), spreads (2 legs), IBF / REV_IBF / IC (4 legs) uniformly
    console.log(event.strategy_id, event.trade_ref, leg.role, leg.option_symbol);
  }
}
```

## 3. Troubleshooting Checklist

| Symptom | Most Likely Cause | Fix |
| :--- | :--- | :--- |
| `401 signature_rejected` (`invalid_signature`) | Secret mismatch or modified request bytes | Re-run `npx wrangler secret put ALPHAALGO_SIGNING_SECRET` with exact `whsec_...` value from Whop portal |
| `401 signature_rejected` (`stale_timestamp`) | Replay timestamp > ±300s | Expected anti-replay guard; ensure test scripts use current Unix epoch seconds |
| `409 event_id_collision` | Same `event_id` sent with altered payload | Expected integrity guard; use unique `source_event_id` for distinct test events |
| `404 ledger_endpoint_disabled` on `GET /ledger` | `LEDGER_READ_TOKEN` not configured | Expected fail-closed behavior; set `npx wrangler secret put LEDGER_READ_TOKEN` to enable |
| `503 storage_unconfigured` | Missing D1 `DB` binding | Provision/bind a D1 database (`DB`) in `wrangler.toml` or Cloudflare Dashboard (tables auto-initialize on first request) |
| `option_symbol` is `null` | Event is a 2-leg or 4-leg multi-leg structure | Always iterate `event.instrument.legs` |

## 4. Verification Before Finishing

1. Run `npm run check` (`tsc --noEmit` + all unit & Worker tests).
2. Confirm no secrets (`whsec_`, tokens, webhook URLs) appear in source or logs.
3. Keep `src/` strictly read-only (`execution: "disabled"`).
