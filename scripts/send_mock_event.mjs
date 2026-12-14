#!/usr/bin/env node
/**
 * Zero-dependency signed mock event sender & full lifecycle scenario replayer
 * for AlphaAlgo Developer Feed v3 (covers all 6 instrument kinds + edge cases).
 *
 * Examples:
 *   node scripts/send_mock_event.mjs --kind equity_entry
 *   node scripts/send_mock_event.mjs --kind spx_ic_entry
 *   node scripts/send_mock_event.mjs --scenario full_demo --url http://127.0.0.1:8787/events
 */
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const SINGLE_EVENT_KINDS = [
  "equity_entry",
  "equity_entry_update",
  "equity_partial_exit",
  "equity_exit",
  "spx_spread_entry",
  "spx_spread_exit",
  "spx_debit_spread_entry",
  "spx_debit_spread_exit",
  "spx_ibf_entry",
  "spx_ibf_exit",
  "spx_ibf_settlement",
  "spx_rev_ibf_entry",
  "spx_rev_ibf_exit",
  "spx_ic_entry",
  "spx_ic_exit",
  "stale_entry",
  "incomplete_spread",
  "connectivity_test",
];

export const SCENARIO_NAMES = [
  "equity_lifecycle",
  "spread_lifecycle",
  "debit_spread_lifecycle",
  "ibf_lifecycle",
  "rev_ibf_lifecycle",
  "ic_lifecycle",
  "edge_cases",
  "full_demo",
];

function mockEventId(sourceId) {
  const hash = crypto
    .createHash("sha256")
    .update(`mock\0${sourceId}`, "utf8")
    .digest("hex");
  return `aa3-${hash}`;
}

function leg(role, option_symbol, root, expiration, right, strike, entry_side, exit_side) {
  return {
    role,
    option_symbol,
    root,
    expiration,
    right,
    strike,
    ratio: 1,
    entry_side,
    exit_side,
  };
}

function equityInstrument(
  occ = "NVDA261218C00150000",
  root = "NVDA",
  expiration = "2026-12-18",
  right = "C",
  strike = 150.0,
) {
  return {
    descriptor_version: 1,
    kind: "single_option",
    complete: true,
    incomplete_reason: null,
    quantity_unit: "contracts",
    contract_multiplier: 100,
    legs: [leg("single", occ, root, expiration, right, strike, "buy_to_open", "sell_to_close")],
  };
}

function spxCreditSpreadInstrument(exp = "2026-11-23", complete = true) {
  const shortLeg = leg("short", "SPXW261123P06000000", "SPXW", exp, "P", 6000.0, "sell_to_open", "buy_to_close");
  const longLeg = leg("long", "SPXW261123P05980000", "SPXW", exp, "P", 5980.0, "buy_to_open", "sell_to_close");
  if (!complete) {
    return {
      descriptor_version: 1,
      kind: "vertical_credit_spread",
      structure: "CPS",
      complete: false,
      incomplete_reason: "missing_or_invalid_spread_leg",
      quantity_unit: "spreads",
      spread_width_points: null,
      contract_multiplier: null,
      entry_price_basis: "positive_net_credit_per_share",
      exit_price_basis: "positive_net_debit_per_share",
      return_basis: "original_entry_net_credit",
      legs: [{
        role: shortLeg.role,
        option_symbol: shortLeg.option_symbol,
        root: shortLeg.root,
        expiration: shortLeg.expiration,
        right: shortLeg.right,
        strike: shortLeg.strike,
      }],
    };
  }
  return {
    descriptor_version: 1,
    kind: "vertical_credit_spread",
    structure: "CPS",
    complete: true,
    incomplete_reason: null,
    quantity_unit: "spreads",
    spread_width_points: 20.0,
    contract_multiplier: 100,
    entry_price_basis: "positive_net_credit_per_share",
    exit_price_basis: "positive_net_debit_per_share",
    return_basis: "original_entry_net_credit",
    legs: [shortLeg, longLeg],
  };
}

function spxDebitSpreadInstrument(exp = "2026-11-23") {
  return {
    descriptor_version: 1,
    kind: "vertical_debit_spread",
    structure: "PDS",
    complete: true,
    incomplete_reason: null,
    quantity_unit: "spreads",
    spread_width_points: 15.0,
    contract_multiplier: 100,
    entry_price_basis: "positive_net_debit_per_share",
    exit_price_basis: "positive_net_credit_per_share",
    return_basis: "original_entry_net_debit",
    legs: [
      leg("long", "SPXW261123P06000000", "SPXW", exp, "P", 6000.0, "buy_to_open", "sell_to_close"),
      leg("short", "SPXW261123P05985000", "SPXW", exp, "P", 5985.0, "sell_to_open", "buy_to_close"),
    ],
  };
}

function spxIbfInstrument(exp = "2026-11-23") {
  return {
    descriptor_version: 1,
    kind: "iron_butterfly",
    structure: "IBF",
    complete: true,
    incomplete_reason: null,
    quantity_unit: "spreads",
    center_strike: 6000.0,
    spread_width_points: 15.0,
    contract_multiplier: 100,
    entry_price_basis: "positive_net_credit_per_share",
    exit_price_basis: "positive_net_debit_per_share",
    return_basis: "original_entry_net_credit",
    legs: [
      leg("short_call", "SPXW261123C06000000", "SPXW", exp, "C", 6000.0, "sell_to_open", "buy_to_close"),
      leg("long_call", "SPXW261123C06015000", "SPXW", exp, "C", 6015.0, "buy_to_open", "sell_to_close"),
      leg("short_put", "SPXW261123P06000000", "SPXW", exp, "P", 6000.0, "sell_to_open", "buy_to_close"),
      leg("long_put", "SPXW261123P05985000", "SPXW", exp, "P", 5985.0, "buy_to_open", "sell_to_close"),
    ],
  };
}

function spxRevIbfInstrument(exp = "2026-11-23") {
  return {
    descriptor_version: 1,
    kind: "reverse_iron_butterfly",
    structure: "REV_IBF",
    complete: true,
    incomplete_reason: null,
    quantity_unit: "spreads",
    center_strike: 6000.0,
    spread_width_points: 15.0,
    contract_multiplier: 100,
    entry_price_basis: "positive_net_debit_per_share",
    exit_price_basis: "positive_net_credit_per_share",
    return_basis: "original_entry_net_debit",
    legs: [
      leg("long_call", "SPXW261123C06000000", "SPXW", exp, "C", 6000.0, "buy_to_open", "sell_to_close"),
      leg("short_call", "SPXW261123C06015000", "SPXW", exp, "C", 6015.0, "sell_to_open", "buy_to_close"),
      leg("long_put", "SPXW261123P06000000", "SPXW", exp, "P", 6000.0, "buy_to_open", "sell_to_close"),
      leg("short_put", "SPXW261123P05985000", "SPXW", exp, "P", 5985.0, "sell_to_open", "buy_to_close"),
    ],
  };
}

function spxIcInstrument(exp = "2026-11-23") {
  return {
    descriptor_version: 1,
    kind: "iron_condor",
    structure: "IC",
    complete: true,
    incomplete_reason: null,
    quantity_unit: "spreads",
    spread_width_points: 20.0,
    short_call_strike: 6035.0,
    long_call_strike: 6055.0,
    short_put_strike: 5965.0,
    long_put_strike: 5945.0,
    contract_multiplier: 100,
    entry_price_basis: "positive_net_credit_per_share",
    exit_price_basis: "positive_net_debit_per_share",
    return_basis: "original_entry_net_credit",
    legs: [
      leg("short_call", "SPXW261123C06035000", "SPXW", exp, "C", 6035.0, "sell_to_open", "buy_to_close"),
      leg("long_call", "SPXW261123C06055000", "SPXW", exp, "C", 6055.0, "buy_to_open", "sell_to_close"),
      leg("short_put", "SPXW261123P05965000", "SPXW", exp, "P", 5965.0, "sell_to_open", "buy_to_close"),
      leg("long_put", "SPXW261123P05945000", "SPXW", exp, "P", 5945.0, "buy_to_open", "sell_to_close"),
    ],
  };
}

function baseEnvelope(opts) {
  const {
    sourceId,
    tradeRef,
    strategyId,
    subStrategy = null,
    ticker,
    optionSymbol = null,
    scaleX = 1.0,
    qty,
    entryPrice,
    now,
    instrument,
    eventKind = "entry",
    tradeRevision = 1,
    recordKind = "fill",
    exitFillQuantity = 0,
    cumulativeExitQuantity = 0,
    exitFillPrice = null,
    cumulativePnlDollars = 0.0,
    cumulativeReturnPct = 0.0,
    observedOffsetSec = 0.0,
    expiresOffsetSec = 30.0,
    expiryReason = null,
    settlementModel = null,
    settlementUnderlyingPrice = null,
  } = opts;

  const isEntry = eventKind === "entry" || eventKind === "entry_update";
  const isFill = recordKind === "fill";
  const observed = now + observedOffsetSec;
  const expiresAt = isEntry && expiresOffsetSec !== null ? observed + expiresOffsetSec : null;

  return {
    schema_version: 3,
    event_id: mockEventId(sourceId),
    source_event_id: sourceId,
    source_id: "mock",
    source_execution: {
      live_origin_verified: isFill,
      broker: isFill ? "tradier" : null,
      environment: isFill ? "live" : "unknown",
      evidence_source: isFill ? "broker_order_query" : null,
    },
    trade_ref: tradeRef,
    trade_revision: tradeRevision,
    event_kind: eventKind,
    record_kind: recordKind,
    broker_execution: isFill ? null : false,
    settlement_model: settlementModel,
    settlement_underlying_price: settlementUnderlyingPrice,
    strategy_id: strategyId,
    sub_strategy: subStrategy,
    ticker,
    option_symbol: optionSymbol,
    reference_allocation_x: scaleX,
    position_scale_x: scaleX,
    position_scale_max_x: 1.5,
    position_scale_basis: "system_base_unit_customer_defined",
    position_scale_max_scope: "strategy_entry",
    allocation_basis: "system_base_unit_customer_defined",
    entry_quantity: qty,
    exit_fill_quantity: exitFillQuantity,
    cumulative_exit_quantity: cumulativeExitQuantity,
    remaining_quantity: qty - cumulativeExitQuantity,
    entry_price: entryPrice,
    entry_cost: Number((entryPrice * qty * 100).toFixed(2)),
    exit_fill_price: exitFillPrice,
    cumulative_pnl_dollars: cumulativePnlDollars,
    cumulative_return_pct: cumulativeReturnPct,
    fill_timestamp: isFill ? observed : null,
    observed_timestamp: observed,
    fill_time_verified: isFill,
    broker_fill_time_unknown: !isFill,
    fill_time_provenance: isFill
      ? "broker_reported"
      : recordKind === "settlement_observation"
        ? "settlement_model_observation"
        : "non_execution_close_observation",
    fill_time_unknown: false,
    published_at: now,
    expires_at: expiresAt,
    expiry_reason: expiryReason,
    requires_position_reconciliation: ["entry_update", "partial_exit", "exit"].includes(eventKind),
    instrument,
    disclaimer: "Synthetic mock event for local receiver testing.",
  };
}

export function buildMockEvent(kind, now, tag = String(Math.trunc(now))) {
  const occ = "NVDA261218C00150000";
  switch (kind) {
    case "equity_entry":
      return baseEnvelope({
        sourceId: `mock-eq-entry-${tag}`,
        tradeRef: `DEMO-EQ-${tag}`,
        strategyId: "S608",
        ticker: "NVDA",
        optionSymbol: occ,
        scaleX: 0.75,
        qty: 4,
        entryPrice: 4.25,
        now,
        instrument: equityInstrument(occ),
      });
    case "equity_entry_update":
      return baseEnvelope({
        sourceId: `mock-eq-upd-${tag}`,
        tradeRef: `DEMO-EQ-${tag}`,
        strategyId: "S608",
        ticker: "NVDA",
        optionSymbol: occ,
        scaleX: 1.0,
        qty: 6,
        entryPrice: 4.4,
        now,
        instrument: equityInstrument(occ),
        eventKind: "entry_update",
        tradeRevision: 2,
      });
    case "equity_partial_exit":
      return baseEnvelope({
        sourceId: `mock-eq-pexit-${tag}`,
        tradeRef: `DEMO-EQ-${tag}`,
        strategyId: "S608",
        ticker: "NVDA",
        optionSymbol: occ,
        scaleX: 1.0,
        qty: 6,
        entryPrice: 4.4,
        now,
        instrument: equityInstrument(occ),
        eventKind: "partial_exit",
        tradeRevision: 3,
        exitFillQuantity: 3,
        cumulativeExitQuantity: 3,
        exitFillPrice: 6.1,
        cumulativePnlDollars: 510.0,
        cumulativeReturnPct: 19.32,
      });
    case "equity_exit":
      return baseEnvelope({
        sourceId: `mock-eq-exit-${tag}`,
        tradeRef: `DEMO-EQ-${tag}`,
        strategyId: "S608",
        ticker: "NVDA",
        optionSymbol: occ,
        scaleX: 1.0,
        qty: 6,
        entryPrice: 4.4,
        now,
        instrument: equityInstrument(occ),
        eventKind: "exit",
        tradeRevision: 4,
        exitFillQuantity: 3,
        cumulativeExitQuantity: 6,
        exitFillPrice: 6.6,
        cumulativePnlDollars: 1170.0,
        cumulativeReturnPct: 44.32,
      });
    case "spx_spread_entry":
      return baseEnvelope({
        sourceId: `mock-spx-entry-${tag}`,
        tradeRef: `DEMO-SPX-${tag}`,
        strategyId: "S623",
        subStrategy: "CPS",
        ticker: "SPX",
        qty: 1,
        entryPrice: 2.4,
        now,
        instrument: spxCreditSpreadInstrument(),
      });
    case "spx_spread_exit":
      return baseEnvelope({
        sourceId: `mock-spx-exit-${tag}`,
        tradeRef: `DEMO-SPX-${tag}`,
        strategyId: "S623",
        subStrategy: "CPS",
        ticker: "SPX",
        qty: 1,
        entryPrice: 2.4,
        now,
        instrument: spxCreditSpreadInstrument(),
        eventKind: "exit",
        tradeRevision: 2,
        exitFillQuantity: 1,
        cumulativeExitQuantity: 1,
        exitFillPrice: 0.6,
        cumulativePnlDollars: 180.0,
        cumulativeReturnPct: 75.0,
      });
    case "spx_debit_spread_entry":
      return baseEnvelope({
        sourceId: `mock-pds-entry-${tag}`,
        tradeRef: `DEMO-PDS-${tag}`,
        strategyId: "S680",
        subStrategy: "PDS",
        ticker: "SPX",
        qty: 1,
        entryPrice: 4.5,
        now,
        instrument: spxDebitSpreadInstrument(),
      });
    case "spx_debit_spread_exit":
      return baseEnvelope({
        sourceId: `mock-pds-exit-${tag}`,
        tradeRef: `DEMO-PDS-${tag}`,
        strategyId: "S680",
        subStrategy: "PDS",
        ticker: "SPX",
        qty: 1,
        entryPrice: 4.5,
        now,
        instrument: spxDebitSpreadInstrument(),
        eventKind: "exit",
        tradeRevision: 2,
        exitFillQuantity: 1,
        cumulativeExitQuantity: 1,
        exitFillPrice: 7.2,
        cumulativePnlDollars: 270.0,
        cumulativeReturnPct: 60.0,
      });
    case "spx_ibf_entry":
      return baseEnvelope({
        sourceId: `mock-ibf-entry-${tag}`,
        tradeRef: `DEMO-IBF-${tag}`,
        strategyId: "S662",
        subStrategy: "IBF",
        ticker: "SPX",
        qty: 1,
        entryPrice: 11.2,
        now,
        instrument: spxIbfInstrument(),
      });
    case "spx_ibf_exit":
      return baseEnvelope({
        sourceId: `mock-ibf-exit-${tag}`,
        tradeRef: `DEMO-IBF-${tag}`,
        strategyId: "S662",
        subStrategy: "IBF",
        ticker: "SPX",
        qty: 1,
        entryPrice: 11.2,
        now,
        instrument: spxIbfInstrument(),
        eventKind: "exit",
        tradeRevision: 2,
        exitFillQuantity: 1,
        cumulativeExitQuantity: 1,
        exitFillPrice: 6.4,
        cumulativePnlDollars: 480.0,
        cumulativeReturnPct: 42.86,
      });
    case "spx_ibf_settlement":
      return baseEnvelope({
        sourceId: `mock-ibf-settle-${tag}`,
        tradeRef: `DEMO-IBF-${tag}`,
        strategyId: "S662",
        subStrategy: "IBF",
        ticker: "SPX",
        qty: 1,
        entryPrice: 11.2,
        now,
        instrument: spxIbfInstrument(),
        eventKind: "exit",
        tradeRevision: 2,
        recordKind: "settlement_observation",
        exitFillQuantity: 1,
        cumulativeExitQuantity: 1,
        exitFillPrice: 4.0,
        cumulativePnlDollars: 720.0,
        cumulativeReturnPct: 64.29,
        settlementModel: "spxw_european_cash_settlement_1600",
        settlementUnderlyingPrice: 6004.0,
      });
    case "spx_rev_ibf_entry":
      return baseEnvelope({
        sourceId: `mock-revibf-entry-${tag}`,
        tradeRef: `DEMO-REVIBF-${tag}`,
        strategyId: "S680",
        subStrategy: "REV_IBF",
        ticker: "SPX",
        qty: 1,
        entryPrice: 8.2,
        now,
        instrument: spxRevIbfInstrument(),
      });
    case "spx_rev_ibf_exit":
      return baseEnvelope({
        sourceId: `mock-revibf-exit-${tag}`,
        tradeRef: `DEMO-REVIBF-${tag}`,
        strategyId: "S680",
        subStrategy: "REV_IBF",
        ticker: "SPX",
        qty: 1,
        entryPrice: 8.2,
        now,
        instrument: spxRevIbfInstrument(),
        eventKind: "exit",
        tradeRevision: 2,
        exitFillQuantity: 1,
        cumulativeExitQuantity: 1,
        exitFillPrice: 11.4,
        cumulativePnlDollars: 320.0,
        cumulativeReturnPct: 39.02,
      });
    case "spx_ic_entry":
      return baseEnvelope({
        sourceId: `mock-ic-entry-${tag}`,
        tradeRef: `DEMO-IC-${tag}`,
        strategyId: "S695",
        subStrategy: "IC",
        ticker: "SPX",
        qty: 1,
        entryPrice: 3.8,
        now,
        instrument: spxIcInstrument(),
      });
    case "spx_ic_exit":
      return baseEnvelope({
        sourceId: `mock-ic-exit-${tag}`,
        tradeRef: `DEMO-IC-${tag}`,
        strategyId: "S695",
        subStrategy: "IC",
        ticker: "SPX",
        qty: 1,
        entryPrice: 3.8,
        now,
        instrument: spxIcInstrument(),
        eventKind: "exit",
        tradeRevision: 2,
        exitFillQuantity: 1,
        cumulativeExitQuantity: 1,
        exitFillPrice: 1.1,
        cumulativePnlDollars: 270.0,
        cumulativeReturnPct: 71.05,
      });
    case "stale_entry":
      return baseEnvelope({
        sourceId: `mock-stale-${tag}`,
        tradeRef: `DEMO-STALE-${tag}`,
        strategyId: "S650",
        ticker: "SPY",
        optionSymbol: "SPY261124C00600000",
        qty: 2,
        entryPrice: 2.15,
        now,
        instrument: equityInstrument("SPY261124C00600000", "SPY", "2026-11-24", "C", 600.0),
        observedOffsetSec: -90.0,
        expiresOffsetSec: 30.0,
        expiryReason: "stale_entry",
      });
    case "incomplete_spread":
      return baseEnvelope({
        sourceId: `mock-inc-${tag}`,
        tradeRef: `DEMO-INC-${tag}`,
        strategyId: "S623",
        subStrategy: "CPS",
        ticker: "SPX",
        qty: 1,
        entryPrice: 2.4,
        now,
        instrument: spxCreditSpreadInstrument("2026-11-23", false),
      });
    case "connectivity_test": {
      const sourceId = `mock-test-${tag}`;
      return {
        schema_version: 3,
        event_id: mockEventId(sourceId),
        source_event_id: sourceId,
        source_id: "portal_test",
        trade_ref: `TEST-PING-${tag}`,
        trade_revision: 1,
        event_kind: "test",
        record_kind: "test",
        test_event: true,
        broker_execution: false,
        strategy_id: "TEST",
        sub_strategy: null,
        ticker: "TEST",
        option_symbol: null,
        position_scale_x: null,
        entry_quantity: 0,
        exit_fill_quantity: 0,
        cumulative_exit_quantity: 0,
        remaining_quantity: 0,
        entry_price: null,
        exit_fill_price: null,
        fill_time_verified: false,
        expires_at: null,
        expiry_reason: "connectivity_test",
        requires_position_reconciliation: false,
        published_at: Number(now.toFixed(3)),
        instrument: {
          descriptor_version: 1,
          kind: "test",
          structure: null,
          complete: false,
          incomplete_reason: "connectivity_test",
          legs: [],
        },
        message: "AlphaAlgo connectivity test event. Not a trade record.",
      };
    }
    default:
      throw new Error(`unsupported mock event kind: ${kind}`);
  }
}

export function buildScenario(name, now, tag = String(Math.trunc(now))) {
  switch (name) {
    case "equity_lifecycle":
      return [
        { label: "1-leg S608 entry (rev 1)", event: buildMockEvent("equity_entry", now, tag), expectedStatus: 200 },
        { label: "1-leg S608 entry_update (rev 2)", event: buildMockEvent("equity_entry_update", now, tag), expectedStatus: 200 },
        { label: "1-leg S608 partial_exit (rev 3)", event: buildMockEvent("equity_partial_exit", now, tag), expectedStatus: 200 },
        { label: "1-leg S608 final exit (rev 4)", event: buildMockEvent("equity_exit", now, tag), expectedStatus: 200 },
      ];
    case "spread_lifecycle":
      return [
        { label: "2-leg S623 SPX CPS entry (rev 1)", event: buildMockEvent("spx_spread_entry", now, tag), expectedStatus: 200 },
        { label: "2-leg S623 SPX CPS exit (rev 2)", event: buildMockEvent("spx_spread_exit", now, tag), expectedStatus: 200 },
      ];
    case "debit_spread_lifecycle":
      return [
        { label: "2-leg S680 SPX PDS entry (rev 1)", event: buildMockEvent("spx_debit_spread_entry", now, tag), expectedStatus: 200 },
        { label: "2-leg S680 SPX PDS exit (rev 2)", event: buildMockEvent("spx_debit_spread_exit", now, tag), expectedStatus: 200 },
      ];
    case "ibf_lifecycle":
      return [
        { label: "4-leg S662 SPX IBF entry (rev 1)", event: buildMockEvent("spx_ibf_entry", now, tag), expectedStatus: 200 },
        { label: "4-leg S662 settlement_observation (rev 2)", event: buildMockEvent("spx_ibf_settlement", now, tag), expectedStatus: 200 },
      ];
    case "rev_ibf_lifecycle":
      return [
        { label: "4-leg S680 SPX REV_IBF entry (rev 1)", event: buildMockEvent("spx_rev_ibf_entry", now, tag), expectedStatus: 200 },
        { label: "4-leg S680 SPX REV_IBF exit (rev 2)", event: buildMockEvent("spx_rev_ibf_exit", now, tag), expectedStatus: 200 },
      ];
    case "ic_lifecycle":
      return [
        { label: "4-leg S695 SPX IC entry (rev 1)", event: buildMockEvent("spx_ic_entry", now, tag), expectedStatus: 200 },
        { label: "4-leg S695 SPX IC exit (rev 2)", event: buildMockEvent("spx_ic_exit", now, tag), expectedStatus: 200 },
      ];
    case "edge_cases": {
      const dupEv = buildMockEvent("spx_spread_entry", now, `${tag}-dup`);
      const collisionEv = { ...dupEv, entry_price: 9.99 };
      const oooRev3 = buildMockEvent("equity_partial_exit", now, `${tag}-ooo`);
      const oooRev2 = buildMockEvent("equity_entry_update", now, `${tag}-ooo`);
      const tamperEv = buildMockEvent("equity_entry", now, `${tag}-tamper`);
      return [
        { label: "Baseline spread entry", event: dupEv, expectedStatus: 200 },
        { label: "Exact retry (expect 200 duplicate=true)", event: dupEv, expectedStatus: 200 },
        { label: "Mutated body same event_id (expect 409)", event: collisionEv, expectedStatus: 409 },
        { label: "Out-of-order: rev 3 arrives first", event: oooRev3, expectedStatus: 200 },
        { label: "Out-of-order: older rev 2 arrives late (ignored)", event: oooRev2, expectedStatus: 200 },
        { label: "Stale entry past 30s expires_at", event: buildMockEvent("stale_entry", now, tag), expectedStatus: 200 },
        { label: "Incomplete multi-leg instrument", event: buildMockEvent("incomplete_spread", now, tag), expectedStatus: 200 },
        { label: "Connectivity test ping", event: buildMockEvent("connectivity_test", now, tag), expectedStatus: 200 },
        { label: "Tampered body after signing (expect 401)", event: tamperEv, expectedStatus: 401, tamperBody: true },
      ];
    }
    case "full_demo":
      return [
        ...buildScenario("equity_lifecycle", now, tag),
        ...buildScenario("spread_lifecycle", now, tag),
        ...buildScenario("debit_spread_lifecycle", now, tag),
        ...buildScenario("ibf_lifecycle", now, tag),
        ...buildScenario("rev_ibf_lifecycle", now, tag),
        ...buildScenario("ic_lifecycle", now, tag),
        ...buildScenario("edge_cases", now, tag),
      ];
    default:
      throw new Error(`unsupported scenario: ${name}`);
  }
}

function signNode(eventId, tsSec, rawBytes, secret, keyId = "v1") {
  const firstSecret = secret.split(",")[0].trim();
  if (!firstSecret.startsWith("whsec_")) {
    throw new Error('ALPHAALGO_SIGNING_SECRET must start with "whsec_"');
  }
  const keyBytes = Buffer.from(firstSecret.slice(6), "base64");
  if (keyBytes.byteLength < 32) {
    throw new Error("ALPHAALGO_SIGNING_SECRET must decode to at least 32 bytes");
  }
  const signedPayload = Buffer.concat([
    Buffer.from(`${eventId}.${tsSec}.`, "ascii"),
    rawBytes,
  ]);
  const sig = crypto.createHmac("sha256", keyBytes).update(signedPayload).digest("base64");
  return {
    "Content-Type": "application/json",
    "Webhook-Id": eventId,
    "Webhook-Timestamp": String(tsSec),
    "Webhook-Key-Id": keyId,
    "Webhook-Signature": `v1,${sig}`,
  };
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/send_mock_event.mjs [options]",
      "",
      "Options:",
      "  --url <url>          Target /events URL (default: http://127.0.0.1:8787/events)",
      `  --kind <kind>        Single event kind (${SINGLE_EVENT_KINDS.join(", ")})`,
      `  --scenario <name>    Multi-step scenario (${SCENARIO_NAMES.join(", ")})`,
      "  --tag <string>       Custom tag suffix for trade_ref / source_event_id",
      "  --delay-ms <ms>      Pause between scenario steps (default: 150)",
      "  -h, --help           Show this help message",
      "",
      'Requires env: ALPHAALGO_SIGNING_SECRET="whsec_..."',
    ].join("\n"),
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printUsage();
    return;
  }
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const url = getArg("--url", process.env.ALPHAALGO_RECEIVER_URL || "http://127.0.0.1:8787/events");
  const kind = getArg("--kind", "equity_entry");
  const scenario = getArg("--scenario", "");
  const delayMs = Number(getArg("--delay-ms", "150"));
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    console.error("--delay-ms must be a non-negative finite number");
    process.exit(2);
  }
  const secret = (process.env.ALPHAALGO_SIGNING_SECRET || "").trim();
  if (!secret) {
    console.error('Set ALPHAALGO_SIGNING_SECRET="whsec_..." before running send_mock_event.mjs');
    process.exit(2);
  }

  const now = Date.now() / 1000;
  const tag = getArg("--tag", String(Math.trunc(now)));
  const steps = scenario
    ? buildScenario(scenario, now, tag)
    : [{ label: kind, event: buildMockEvent(kind, now, tag), expectedStatus: 200 }];

  let failures = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const bodyBuf = Buffer.from(JSON.stringify(step.event), "utf8");
    const ts = Math.trunc(Date.now() / 1000);
    const headers = signNode(step.event.event_id, ts, bodyBuf, secret);
    const wire = step.tamperBody ? Buffer.concat([bodyBuf, Buffer.from(" ")]) : bodyBuf;
    const resp = await fetch(url, { method: "POST", headers, body: wire });
    const text = await resp.text();
    const ok = resp.status === step.expectedStatus;
    console.log(
      `[${i + 1}/${steps.length}] ${ok ? "OK" : "FAIL"} | ${step.label}\n    HTTP ${resp.status} (expected ${step.expectedStatus}): ${text}`,
    );
    if (!ok) failures++;
    if (scenario && i < steps.length - 1 && delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  if (failures > 0) process.exit(1);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
