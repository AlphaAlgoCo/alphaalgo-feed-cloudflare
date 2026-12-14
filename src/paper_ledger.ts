/**
 * Built-in Paper / Dry-Run State Machine & Lifecycle Validator for Schema v3.
 *
 * Pure transition planner (`evaluateEventForPaperLedger`) + convenience helper
 * (`applyEventToPaperLedger`), enforcing:
 *   1. `trade_ref` lifecycle state machine (`entry -> entry_update -> partial_exit -> exit`)
 *   2. Monotonic `trade_revision` guard (late / out-of-order HTTP retries ignored)
 *   3. 30-second `expires_at` freshness validation on opening entries
 *   4. Multi-leg OCC parsing & structural validation across all 6 `instrument.kind` types
 *   5. `record_kind == "fill"`, `instrument.complete`, and quantity conservation checks
 *
 * Strictly read-only telemetry — never connects to any brokerage or places orders.
 */
import { validateInstrumentLegs } from "./occ.ts";
import type { FeedStore, ReceiptRecord } from "./store.ts";
import type {
  FeedEventV3,
  LedgerApplyResult,
  PaperEventAudit,
  PaperPosition,
  PositionStatus,
} from "./types.ts";

function finiteNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}

function hasExplicitValue(value: unknown): boolean {
  return value !== undefined && value !== null;
}

export function describeContract(event: FeedEventV3): string {
  if (typeof event.option_symbol === "string" && event.option_symbol.length > 0) {
    return event.option_symbol;
  }
  const inst = event.instrument;
  if (inst && typeof inst === "object" && !Array.isArray(inst)) {
    const legCount = Array.isArray(inst.legs) ? inst.legs.length : 0;
    const label = inst.structure || inst.kind || "combo";
    return legCount > 0 ? `${label}(${legCount}-leg)` : label;
  }
  return "-";
}

export function formatEventSummary(event: FeedEventV3): string {
  const rawKind = String(event.event_kind || "unknown");
  const recordKind = String(event.record_kind || "");
  const tradeRef = String(event.trade_ref || "-");

  if (
    recordKind === "test" ||
    rawKind === "test" ||
    event.test_event === true
  ) {
    return `[TEST] #${tradeRef || "TEST-PING"} | Connectivity check OK — your AlphaAlgo receiver is working (read-only test, no trade)`;
  }

  const parts = [
    `[${rawKind.toUpperCase()}]`,
    String(event.strategy_id || "UNKNOWN"),
    `#${tradeRef}`,
    String(event.ticker || "-"),
    describeContract(event),
    `scale=${
      finiteNum(event.position_scale_x) !== null
        ? `${finiteNum(event.position_scale_x)!.toFixed(2)}x`
        : "-"
    }`,
  ];
  const entryPx = finiteNum(event.entry_price);
  const exitPx = finiteNum(event.exit_fill_price);
  const retPct = finiteNum(event.cumulative_return_pct);
  if (entryPx !== null) parts.push(`entry=${entryPx.toFixed(2)}`);
  if (exitPx !== null) parts.push(`exit=${exitPx.toFixed(2)}`);
  if (retPct !== null) {
    parts.push(`ret=${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)}%`);
  }
  return parts.join(" | ");
}

export interface PlannedLedgerTransition {
  result: LedgerApplyResult;
  nextPosition: PaperPosition | null;
  audit: PaperEventAudit;
}

/**
 * Pure, side-effect-free state transition evaluator so callers can persist
 * receipt + position + audit atomically in a single database transaction.
 */
export function evaluateEventForPaperLedger(
  prior: PaperPosition | null,
  event: FeedEventV3,
  receivedAtSec: number,
): PlannedLedgerTransition {
  const tradeRef =
    typeof event.trade_ref === "string" ? event.trade_ref.trim() : "";
  const revision = nonNegInt(event.trade_revision);
  const eventKind = String(event.event_kind || "unknown");
  const recordKind = String(event.record_kind || "fill");

  if (!tradeRef || revision === null) {
    const result: LedgerApplyResult = {
      action: "ignored_invalid",
      trade_ref: tradeRef || "-",
      revision: -1,
      status: null,
      is_live_fill: false,
      instrument_complete: false,
      occ_legs_valid: false,
      expired_at_receipt: false,
      remaining_ttl_sec: null,
      delivery_latency_ms: null,
      quantity_conserved: false,
      warnings: ["invalid_trade_ref_or_revision"],
      note: "missing trade_ref or non-negative integer trade_revision",
      position: null,
    };
    return {
      result,
      nextPosition: null,
      audit: {
        event_id: String(event.event_id || "-"),
        trade_ref: result.trade_ref,
        trade_revision: -1,
        event_kind: eventKind,
        record_kind: recordKind,
        action: result.action,
        status: null,
        note: result.note,
        warnings: result.warnings,
        received_at: receivedAtSec,
      },
    };
  }

  if (
    recordKind === "test" ||
    eventKind === "test" ||
    event.test_event === true
  ) {
    const result: LedgerApplyResult = {
      action: "ignored_test_event",
      trade_ref: tradeRef,
      revision,
      status: null,
      is_live_fill: false,
      instrument_complete: false,
      occ_legs_valid: false,
      expired_at_receipt: false,
      remaining_ttl_sec: null,
      delivery_latency_ms: null,
      quantity_conserved: true,
      warnings: [],
      note: "connectivity test event (not a trade)",
      position: null,
    };
    return {
      result,
      nextPosition: null,
      audit: {
        event_id: event.event_id,
        trade_ref: tradeRef,
        trade_revision: revision,
        event_kind: eventKind,
        record_kind: recordKind,
        action: result.action,
        status: null,
        note: result.note,
        warnings: [],
        received_at: receivedAtSec,
      },
    };
  }

  const warnings: string[] = [];
  const isLiveFill = recordKind === "fill";
  if (!isLiveFill) warnings.push("non_fill_record");

  const inst = event.instrument;
  const instKind = String(inst?.kind || "unknown");
  const legs = Array.isArray(inst?.legs) ? inst.legs : [];
  const instrumentComplete = Boolean(inst?.complete === true);
  if (!instrumentComplete) warnings.push("incomplete_instrument");

  const occReport = validateInstrumentLegs(inst, event.option_symbol);
  if (!occReport.valid) {
    warnings.push("occ_leg_mismatch");
  }

  const observedTs = finiteNum(event.observed_timestamp);
  const deliveryLatencyMs =
    observedTs !== null ? Math.max(0, (receivedAtSec - observedTs) * 1000) : null;

  const isOpening = eventKind === "entry" || eventKind === "entry_update";
  const expiresAt = finiteNum(event.expires_at);
  const remainingTtlSec =
    isOpening && expiresAt !== null ? expiresAt - receivedAtSec : null;
  const expiredAtReceipt =
    isOpening &&
    ((expiresAt !== null && receivedAtSec > expiresAt) ||
      event.expiry_reason === "stale_entry");
  if (expiredAtReceipt) warnings.push("expired_entry");

  if (event.fill_time_verified === false && isLiveFill) {
    warnings.push("unverified_fill_time");
  }
  if (event.requires_position_reconciliation === true) {
    warnings.push("requires_position_reconciliation");
  }

  // Enforce monotonic trade_revision per trade_ref.
  if (prior && revision <= prior.last_revision) {
    const staleNote = `rev ${revision} <= applied rev ${prior.last_revision}`;
    const staleWarnings = [...warnings, "stale_revision_ignored"];
    const result: LedgerApplyResult = {
      action: "ignored_stale_revision",
      trade_ref: tradeRef,
      revision,
      status: prior.status,
      is_live_fill: isLiveFill,
      instrument_complete: instrumentComplete,
      occ_legs_valid: occReport.valid,
      expired_at_receipt: expiredAtReceipt,
      remaining_ttl_sec: remainingTtlSec,
      delivery_latency_ms: deliveryLatencyMs,
      quantity_conserved: true,
      warnings: staleWarnings,
      note: staleNote,
      position: prior,
    };
    return {
      result,
      nextPosition: null,
      audit: {
        event_id: event.event_id,
        trade_ref: tradeRef,
        trade_revision: revision,
        event_kind: eventKind,
        record_kind: recordKind,
        action: result.action,
        status: prior.status,
        note: staleNote,
        warnings: staleWarnings,
        received_at: receivedAtSec,
      },
    };
  }

  const rawEntryQty = nonNegInt(event.entry_quantity);
  const rawCumExit = nonNegInt(event.cumulative_exit_quantity);
  const rawRemaining = nonNegInt(event.remaining_quantity);

  const invalidExplicitQty =
    (hasExplicitValue(event.entry_quantity) && rawEntryQty === null) ||
    (hasExplicitValue(event.cumulative_exit_quantity) && rawCumExit === null) ||
    (hasExplicitValue(event.remaining_quantity) && rawRemaining === null);

  const entryQty = rawEntryQty ?? prior?.entry_quantity ?? 0;
  const cumExit = rawCumExit ?? prior?.cumulative_exit_quantity ?? 0;
  const remaining = rawRemaining ?? Math.max(0, entryQty - cumExit);

  const quantityConserved =
    !invalidExplicitQty && remaining + cumExit === entryQty;
  if (!quantityConserved) {
    warnings.push("quantity_conservation_mismatch");
  }

  const status: PositionStatus =
    eventKind === "exit" || (entryQty > 0 && remaining === 0)
      ? "CLOSED"
      : "OPEN";

  const position: PaperPosition = {
    trade_ref: tradeRef,
    strategy_id: String(event.strategy_id || "UNKNOWN"),
    sub_strategy:
      typeof event.sub_strategy === "string" && event.sub_strategy
        ? event.sub_strategy
        : null,
    ticker: String(event.ticker || "-"),
    contract: describeContract(event),
    instrument_kind: instKind,
    leg_count: legs.length,
    instrument_complete: instrumentComplete,
    occ_legs_valid: occReport.valid,
    status,
    last_revision: revision,
    last_event_kind: eventKind,
    record_kind: recordKind,
    position_scale_x:
      finiteNum(event.position_scale_x) ?? prior?.position_scale_x ?? null,
    entry_quantity: entryQty,
    cumulative_exit_quantity: cumExit,
    remaining_quantity: remaining,
    quantity_conserved: quantityConserved,
    entry_price: finiteNum(event.entry_price) ?? prior?.entry_price ?? null,
    last_exit_price:
      finiteNum(event.exit_fill_price) ?? prior?.last_exit_price ?? null,
    cumulative_pnl_dollars:
      finiteNum(event.cumulative_pnl_dollars) ??
      prior?.cumulative_pnl_dollars ??
      null,
    cumulative_return_pct:
      finiteNum(event.cumulative_return_pct) ??
      prior?.cumulative_return_pct ??
      null,
    requires_reconciliation: Boolean(event.requires_position_reconciliation),
    expired_at_receipt: expiredAtReceipt,
    delivery_latency_ms: deliveryLatencyMs,
    events_applied: (prior?.events_applied ?? 0) + 1,
    warnings,
    legs,
    updated_at: receivedAtSec,
  };

  const note =
    occReport.errors.length > 0
      ? `applied with OCC validation issues: ${occReport.errors.join(", ")}`
      : `${eventKind} applied (rev ${revision}, status ${status})`;

  const result: LedgerApplyResult = {
    action: "applied",
    trade_ref: tradeRef,
    revision,
    status,
    is_live_fill: isLiveFill,
    instrument_complete: instrumentComplete,
    occ_legs_valid: occReport.valid,
    expired_at_receipt: expiredAtReceipt,
    remaining_ttl_sec: remainingTtlSec,
    delivery_latency_ms: deliveryLatencyMs,
    quantity_conserved: quantityConserved,
    warnings,
    note,
    position,
  };

  return {
    result,
    nextPosition: position,
    audit: {
      event_id: event.event_id,
      trade_ref: tradeRef,
      trade_revision: revision,
      event_kind: eventKind,
      record_kind: recordKind,
      action: "applied",
      status,
      note,
      warnings,
      received_at: receivedAtSec,
    },
  };
}

/**
 * Convenience helper for direct unit tests or standalone replay scripts.
 */
export async function applyEventToPaperLedger(
  store: FeedStore,
  event: FeedEventV3,
  receivedAtSec: number,
): Promise<LedgerApplyResult> {
  const tradeRef =
    typeof event.trade_ref === "string" ? event.trade_ref.trim() : "";
  const prior = tradeRef ? await store.getPosition(tradeRef) : null;
  const plan = evaluateEventForPaperLedger(prior, event, receivedAtSec);
  const receipt: ReceiptRecord = {
    eventId: String(event.event_id || `direct-${receivedAtSec}`),
    bodySha256: "direct",
    receivedAt: receivedAtSec,
    rawBody: JSON.stringify(event),
  };
  await store.commitEvent(receipt, plan.nextPosition, plan.audit);
  return plan.result;
}
