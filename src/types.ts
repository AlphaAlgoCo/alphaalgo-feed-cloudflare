/**
 * Strict TypeScript contracts for AlphaAlgo Developer Feed (Schema v3)
 * and the built-in Paper / Dry-Run Lifecycle State Machine.
 *
 * Strictly read-only telemetry — never connects to any brokerage or places orders.
 */

export type InstrumentKind =
  | "single_option"
  | "vertical_credit_spread"
  | "vertical_debit_spread"
  | "iron_butterfly"
  | "reverse_iron_butterfly"
  | "iron_condor"
  | "test";

export type EventKind =
  | "entry"
  | "entry_update"
  | "partial_exit"
  | "exit"
  | "snapshot"
  | "test";

export type RecordKind =
  | "fill"
  | "settlement_observation"
  | "non_execution_close"
  | "test";

export type LegRole =
  | "single"
  | "short"
  | "long"
  | "short_call"
  | "long_call"
  | "short_put"
  | "long_put";

export interface InstrumentLeg {
  role: LegRole | string;
  option_symbol: string;
  root: string;
  expiration: string;
  right: "C" | "P" | string;
  strike: number;
  ratio?: number;
  entry_side?: "buy_to_open" | "sell_to_open" | string;
  exit_side?: "sell_to_close" | "buy_to_close" | string;
}

export interface InstrumentDescriptor {
  descriptor_version: number;
  kind: InstrumentKind | string;
  structure?: string | null;
  complete: boolean;
  incomplete_reason: string | null;
  quantity_unit?: string;
  contract_multiplier?: number | null;
  spread_width_points?: number | null;
  center_strike?: number | null;
  short_call_strike?: number | null;
  long_call_strike?: number | null;
  short_put_strike?: number | null;
  long_put_strike?: number | null;
  entry_price_basis?: string;
  exit_price_basis?: string;
  return_basis?: string;
  legs: InstrumentLeg[];
}

export interface SourceExecution {
  live_origin_verified: boolean;
  broker: string | null;
  environment: string;
  evidence_source: string | null;
}

export interface FeedEventV3 {
  schema_version: 3;
  event_id: string;
  source_event_id?: string;
  source_id?: string;
  source_execution?: SourceExecution;
  trade_ref: string;
  trade_revision: number;
  event_kind: EventKind | string;
  record_kind?: RecordKind | string;
  test_event?: boolean;
  broker_execution?: boolean | null;
  settlement_model?: string | null;
  settlement_underlying_price?: number | null;
  strategy_id: string;
  sub_strategy?: string | null;
  ticker: string;
  option_symbol: string | null;
  position_scale_x?: number | null;
  position_scale_max_x?: number | null;
  entry_quantity?: number | null;
  exit_fill_quantity?: number | null;
  cumulative_exit_quantity?: number | null;
  remaining_quantity?: number | null;
  entry_price?: number | null;
  entry_cost?: number | null;
  exit_fill_price?: number | null;
  cumulative_pnl_dollars?: number | null;
  cumulative_return_pct?: number | null;
  fill_timestamp?: number | null;
  observed_timestamp?: number | null;
  fill_time_verified?: boolean;
  fill_time_unknown?: boolean;
  published_at?: number | null;
  expires_at?: number | null;
  expiry_reason?: string | null;
  requires_position_reconciliation?: boolean;
  instrument: InstrumentDescriptor;
  disclaimer?: string;
  message?: string;
}

export interface ParsedOccSymbol {
  raw: string;
  root: string;
  expiration: string;
  right: "C" | "P";
  strike: number;
}

export interface OccValidationReport {
  valid: boolean;
  parsedLegs: ParsedOccSymbol[];
  errors: string[];
}

export type PositionStatus = "OPEN" | "CLOSED";

export interface PaperPosition {
  trade_ref: string;
  strategy_id: string;
  sub_strategy: string | null;
  ticker: string;
  contract: string;
  instrument_kind: string;
  leg_count: number;
  instrument_complete: boolean;
  occ_legs_valid: boolean;
  status: PositionStatus;
  last_revision: number;
  last_event_kind: string;
  record_kind: string;
  position_scale_x: number | null;
  entry_quantity: number;
  cumulative_exit_quantity: number;
  remaining_quantity: number;
  quantity_conserved: boolean;
  entry_price: number | null;
  last_exit_price: number | null;
  cumulative_pnl_dollars: number | null;
  cumulative_return_pct: number | null;
  requires_reconciliation: boolean;
  expired_at_receipt: boolean;
  delivery_latency_ms: number | null;
  events_applied: number;
  warnings: string[];
  legs: InstrumentLeg[];
  updated_at: number;
}

export type ApplyAction =
  | "applied"
  | "ignored_stale_revision"
  | "ignored_test_event"
  | "ignored_invalid";

export interface LedgerApplyResult {
  action: ApplyAction;
  trade_ref: string;
  revision: number;
  status: PositionStatus | null;
  is_live_fill: boolean;
  instrument_complete: boolean;
  occ_legs_valid: boolean;
  expired_at_receipt: boolean;
  remaining_ttl_sec: number | null;
  delivery_latency_ms: number | null;
  quantity_conserved: boolean;
  warnings: string[];
  note: string;
  position: PaperPosition | null;
}

export interface PaperEventAudit {
  event_id: string;
  trade_ref: string;
  trade_revision: number;
  event_kind: string;
  record_kind: string;
  action: ApplyAction;
  status: PositionStatus | null;
  note: string;
  warnings: string[];
  received_at: number;
}

export interface LedgerSummary {
  total_positions: number;
  open_positions: number;
  closed_positions: number;
  applied_events: number;
  stale_revisions_ignored: number;
  non_fill_events: number;
  incomplete_instrument_events: number;
  expired_entry_events: number;
  occ_mismatch_events: number;
  qty_mismatch_events: number;
}

export interface Env {
  DB?: D1Database;
  ALPHAALGO_SIGNING_SECRET: string;
  LEDGER_READ_TOKEN?: string;
  DISCORD_WEBHOOK_URL?: string;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_CHAT_ID?: string;
}
