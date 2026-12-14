import assert from "node:assert/strict";
import test from "node:test";
import { buildMockEvent } from "../scripts/send_mock_event.mjs";
import { parseOccSymbol, validateInstrumentLegs } from "../src/occ.ts";
import { applyEventToPaperLedger } from "../src/paper_ledger.ts";
import { MemoryFeedStore } from "../src/store.ts";
import type { FeedEventV3 } from "../src/types.ts";

test("parseOccSymbol parses equity and SPXW symbols and rejects invalid ones", () => {
  const eq = parseOccSymbol("NVDA261218C00150000");
  assert.deepEqual(eq, {
    raw: "NVDA261218C00150000",
    root: "NVDA",
    expiration: "2026-12-18",
    right: "C",
    strike: 150,
  });

  const spx = parseOccSymbol("SPXW261123P06000000");
  assert.deepEqual(spx, {
    raw: "SPXW261123P06000000",
    root: "SPXW",
    expiration: "2026-11-23",
    right: "P",
    strike: 6000,
  });

  assert.equal(parseOccSymbol("INVALID"), null);
  assert.equal(parseOccSymbol("SPXW260230P06000000"), null); // Feb 30 invalid
  assert.equal(parseOccSymbol("SPXW261123X06000000"), null); // invalid right
});

test("validateInstrumentLegs validates all 6 instrument kinds and catches OCC drift", () => {
  const now = 1_795_000_000;
  const entryKinds = [
    "equity_entry",
    "spx_spread_entry",
    "spx_debit_spread_entry",
    "spx_ibf_entry",
    "spx_rev_ibf_entry",
    "spx_ic_entry",
  ];
  for (const kind of entryKinds) {
    const ev = buildMockEvent(kind, now, "occ") as FeedEventV3;
    const report = validateInstrumentLegs(ev.instrument, ev.option_symbol);
    assert.equal(report.valid, true, `${kind} should be valid: ${report.errors.join(",")}`);
  }

  // Catch strike mismatch between OCC symbol and leg metadata
  const mutated = buildMockEvent("spx_ic_entry", now, "bad") as FeedEventV3;
  mutated.instrument.legs[0]!.strike = 9999;
  const badReport = validateInstrumentLegs(mutated.instrument, mutated.option_symbol);
  assert.equal(badReport.valid, false);
  assert.ok(badReport.errors.some((e) => e.includes("strike_mismatch")));

  // Catch multi-leg event wrongly setting top-level option_symbol
  const badTop = buildMockEvent("spx_spread_entry", now, "badtop") as FeedEventV3;
  badTop.option_symbol = "SPXW261123P06000000";
  const badTopReport = validateInstrumentLegs(badTop.instrument, badTop.option_symbol);
  assert.equal(badTopReport.valid, false);
  assert.ok(badTopReport.errors.includes("multileg_top_level_option_symbol_must_be_null"));

  // Catch malformed leg entries (null / primitive) and array instrument without throwing TypeError
  const malformedInst = {
    descriptor_version: 1,
    kind: "vertical_credit_spread",
    complete: true,
    legs: [null, "bad-leg"],
  } as unknown as FeedEventV3["instrument"];
  const malformedReport = validateInstrumentLegs(malformedInst, null);
  assert.equal(malformedReport.valid, false);
  assert.ok(malformedReport.errors.includes("leg_0_not_object"));
  assert.ok(malformedReport.errors.includes("leg_1_not_object"));

  const arrayInstReport = validateInstrumentLegs(
    [] as unknown as FeedEventV3["instrument"],
    null,
  );
  assert.equal(arrayInstReport.valid, false);
  assert.ok(arrayInstReport.errors.includes("missing_instrument"));
});

test("PaperLedger enforces trade_ref FSM, monotonic trade_revision, and 30s expires_at", async () => {
  const store = new MemoryFeedStore();
  const now = 1_795_000_000;

  // 1. Apply rev 3 first (out of order)
  const rev3 = buildMockEvent("equity_partial_exit", now, "fsm") as FeedEventV3;
  const r3 = await applyEventToPaperLedger(store, rev3, now);
  assert.equal(r3.action, "applied");
  assert.equal(r3.status, "OPEN");
  assert.equal(r3.position?.last_revision, 3);
  assert.equal(r3.position?.remaining_quantity, 3);

  // 2. Late rev 2 must be ignored without regressing state
  const rev2 = buildMockEvent("equity_entry_update", now, "fsm") as FeedEventV3;
  const r2 = await applyEventToPaperLedger(store, rev2, now + 1);
  assert.equal(r2.action, "ignored_stale_revision");
  assert.equal(r2.position?.last_revision, 3);
  assert.ok(r2.warnings.includes("stale_revision_ignored"));

  // 3. Final rev 4 closes the position
  const rev4 = buildMockEvent("equity_exit", now, "fsm") as FeedEventV3;
  const r4 = await applyEventToPaperLedger(store, rev4, now + 2);
  assert.equal(r4.action, "applied");
  assert.equal(r4.status, "CLOSED");
  assert.equal(r4.position?.remaining_quantity, 0);

  // 4. Stale entry past 30s expires_at is flagged
  const stale = buildMockEvent("stale_entry", now, "fsm") as FeedEventV3;
  const rs = await applyEventToPaperLedger(store, stale, now);
  assert.equal(rs.action, "applied");
  assert.equal(rs.expired_at_receipt, true);
  assert.ok((rs.remaining_ttl_sec ?? 0) < 0);
  assert.ok(rs.warnings.includes("expired_entry"));

  // 5. Connectivity test ping never creates a position
  const ping = buildMockEvent("connectivity_test", now, "fsm") as FeedEventV3;
  const rp = await applyEventToPaperLedger(store, ping, now);
  assert.equal(rp.action, "ignored_test_event");
  assert.equal((await store.listPositions()).length, 2);

  // 6. Explicit negative remaining_quantity must trip quantity_conservation_mismatch
  const negQty = buildMockEvent("equity_entry", now, "negqty") as FeedEventV3;
  negQty.remaining_quantity = -1;
  const rn = await applyEventToPaperLedger(store, negQty, now);
  assert.equal(rn.action, "applied");
  assert.equal(rn.position?.quantity_conserved, false);
  assert.ok(rn.warnings.includes("quantity_conservation_mismatch"));

  const summary = await store.getSummary();
  assert.equal(summary.stale_revisions_ignored, 1);
  assert.equal(summary.expired_entry_events, 1);
  assert.equal(summary.qty_mismatch_events, 1);
});
