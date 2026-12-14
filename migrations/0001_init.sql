-- AlphaAlgo Developer Feed (Schema v3) — D1 Storage Schema
-- Strictly read-only telemetry receipts and Paper / Dry-Run State Machine.

CREATE TABLE IF NOT EXISTS receipts (
  event_id TEXT PRIMARY KEY,
  body_sha256 TEXT NOT NULL,
  received_at REAL NOT NULL,
  raw_body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_positions (
  trade_ref TEXT PRIMARY KEY,
  strategy_id TEXT NOT NULL,
  sub_strategy TEXT,
  ticker TEXT NOT NULL,
  contract TEXT NOT NULL,
  instrument_kind TEXT NOT NULL,
  leg_count INTEGER NOT NULL,
  instrument_complete INTEGER NOT NULL,
  occ_legs_valid INTEGER NOT NULL,
  status TEXT NOT NULL,
  last_revision INTEGER NOT NULL,
  last_event_kind TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  position_scale_x REAL,
  entry_quantity INTEGER NOT NULL,
  cumulative_exit_quantity INTEGER NOT NULL,
  remaining_quantity INTEGER NOT NULL,
  quantity_conserved INTEGER NOT NULL,
  entry_price REAL,
  last_exit_price REAL,
  cumulative_pnl_dollars REAL,
  cumulative_return_pct REAL,
  requires_reconciliation INTEGER NOT NULL,
  expired_at_receipt INTEGER NOT NULL,
  delivery_latency_ms REAL,
  events_applied INTEGER NOT NULL,
  warnings_json TEXT NOT NULL,
  legs_json TEXT NOT NULL,
  updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS paper_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  trade_ref TEXT NOT NULL,
  trade_revision INTEGER NOT NULL,
  event_kind TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  action TEXT NOT NULL,
  status TEXT,
  note TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  received_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_paper_events_trade_ref
  ON paper_events (trade_ref, trade_revision);
