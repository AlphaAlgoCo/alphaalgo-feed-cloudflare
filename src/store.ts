/**
 * Durable storage abstraction for Cloudflare D1 (`D1FeedStore`)
 * plus an identical in-memory implementation (`MemoryFeedStore`) for zero-dependency tests.
 *
 * Uses atomic D1 `batch()` transactions so `receipts`, `paper_positions`, and
 * `paper_events` never diverge on transient failures or concurrent retries.
 */
import type {
  LedgerSummary,
  PaperEventAudit,
  PaperPosition,
} from "./types.ts";

export interface ReceiptRecord {
  eventId: string;
  bodySha256: string;
  receivedAt: number;
  rawBody: string;
}

export type CommitEventOutcome =
  | { status: "committed" }
  | { status: "duplicate" }
  | { status: "collision" };

export interface FeedStore {
  getReceiptSha256(eventId: string): Promise<string | null>;
  getPosition(tradeRef: string): Promise<PaperPosition | null>;
  commitEvent(
    receipt: ReceiptRecord,
    position: PaperPosition | null,
    audit: PaperEventAudit,
  ): Promise<CommitEventOutcome>;
  listPositions(): Promise<PaperPosition[]>;
  getSummary(): Promise<LedgerSummary>;
}

interface PositionRow {
  trade_ref: string;
  strategy_id: string;
  sub_strategy: string | null;
  ticker: string;
  contract: string;
  instrument_kind: string;
  leg_count: number;
  instrument_complete: number;
  occ_legs_valid: number;
  status: string;
  last_revision: number;
  last_event_kind: string;
  record_kind: string;
  position_scale_x: number | null;
  entry_quantity: number;
  cumulative_exit_quantity: number;
  remaining_quantity: number;
  quantity_conserved: number;
  entry_price: number | null;
  last_exit_price: number | null;
  cumulative_pnl_dollars: number | null;
  cumulative_return_pct: number | null;
  requires_reconciliation: number;
  expired_at_receipt: number;
  delivery_latency_ms: number | null;
  events_applied: number;
  warnings_json: string;
  legs_json: string;
  updated_at: number;
}

function rowToPosition(row: PositionRow): PaperPosition {
  return {
    trade_ref: row.trade_ref,
    strategy_id: row.strategy_id,
    sub_strategy: row.sub_strategy,
    ticker: row.ticker,
    contract: row.contract,
    instrument_kind: row.instrument_kind,
    leg_count: row.leg_count,
    instrument_complete: row.instrument_complete === 1,
    occ_legs_valid: row.occ_legs_valid === 1,
    status: row.status === "CLOSED" ? "CLOSED" : "OPEN",
    last_revision: row.last_revision,
    last_event_kind: row.last_event_kind,
    record_kind: row.record_kind,
    position_scale_x: row.position_scale_x,
    entry_quantity: row.entry_quantity,
    cumulative_exit_quantity: row.cumulative_exit_quantity,
    remaining_quantity: row.remaining_quantity,
    quantity_conserved: row.quantity_conserved === 1,
    entry_price: row.entry_price,
    last_exit_price: row.last_exit_price,
    cumulative_pnl_dollars: row.cumulative_pnl_dollars,
    cumulative_return_pct: row.cumulative_return_pct,
    requires_reconciliation: row.requires_reconciliation === 1,
    expired_at_receipt: row.expired_at_receipt === 1,
    delivery_latency_ms: row.delivery_latency_ms,
    events_applied: row.events_applied,
    warnings: JSON.parse(row.warnings_json),
    legs: JSON.parse(row.legs_json),
    updated_at: row.updated_at,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /unique constraint|constraint failed|SQLITE_CONSTRAINT/i.test(msg);
}

/**
 * Idempotent DDL statements matching `migrations/0001_init.sql`.
 * Auto-applied once per Worker isolate / D1 binding so one-click "Deploy to Cloudflare"
 * deployments work immediately without requiring manual D1 Console SQL or CLI migrations.
 */
export const D1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS receipts (
  event_id TEXT PRIMARY KEY,
  body_sha256 TEXT NOT NULL,
  received_at REAL NOT NULL,
  raw_body TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS paper_positions (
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
)`,
  `CREATE TABLE IF NOT EXISTS paper_events (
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
)`,
  `CREATE INDEX IF NOT EXISTS idx_paper_events_trade_ref
  ON paper_events (trade_ref, trade_revision)`,
];

const initializedDbs = new WeakMap<D1Database, Promise<void>>();

export class D1FeedStore implements FeedStore {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  /**
   * Ensures `receipts`, `paper_positions`, and `paper_events` exist on the bound D1
   * database. Cached per `D1Database` binding instance in this isolate; transient
   * failures clear the cache entry so the next request retries cleanly.
   */
  ensureSchema(): Promise<void> {
    let ready = initializedDbs.get(this.db);
    if (!ready) {
      const pending = this.db
        .batch(D1_SCHEMA_STATEMENTS.map((sql) => this.db.prepare(sql)))
        .then(() => undefined)
        .catch((err) => {
          if (initializedDbs.get(this.db) === pending) {
            initializedDbs.delete(this.db);
          }
          throw err;
        });
      ready = pending;
      initializedDbs.set(this.db, pending);
    }
    return ready;
  }

  async getReceiptSha256(eventId: string): Promise<string | null> {
    await this.ensureSchema();
    const existing = await this.db
      .prepare("SELECT body_sha256 FROM receipts WHERE event_id = ?")
      .bind(eventId)
      .first<{ body_sha256: string }>();
    return existing ? existing.body_sha256 : null;
  }

  async getPosition(tradeRef: string): Promise<PaperPosition | null> {
    await this.ensureSchema();
    const row = await this.db
      .prepare("SELECT * FROM paper_positions WHERE trade_ref = ?")
      .bind(tradeRef)
      .first<PositionRow>();
    return row ? rowToPosition(row) : null;
  }

  async commitEvent(
    receipt: ReceiptRecord,
    position: PaperPosition | null,
    audit: PaperEventAudit,
  ): Promise<CommitEventOutcome> {
    await this.ensureSchema();
    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          "INSERT INTO receipts (event_id, body_sha256, received_at, raw_body) VALUES (?, ?, ?, ?)",
        )
        .bind(
          receipt.eventId,
          receipt.bodySha256,
          receipt.receivedAt,
          receipt.rawBody,
        ),
    ];

    if (position !== null) {
      stmts.push(
        this.db
          .prepare(
            `INSERT INTO paper_positions (
              trade_ref, strategy_id, sub_strategy, ticker, contract, instrument_kind,
              leg_count, instrument_complete, occ_legs_valid, status, last_revision,
              last_event_kind, record_kind, position_scale_x, entry_quantity,
              cumulative_exit_quantity, remaining_quantity, quantity_conserved,
              entry_price, last_exit_price, cumulative_pnl_dollars, cumulative_return_pct,
              requires_reconciliation, expired_at_receipt, delivery_latency_ms,
              events_applied, warnings_json, legs_json, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(trade_ref) DO UPDATE SET
              strategy_id=excluded.strategy_id,
              sub_strategy=excluded.sub_strategy,
              ticker=excluded.ticker,
              contract=excluded.contract,
              instrument_kind=excluded.instrument_kind,
              leg_count=excluded.leg_count,
              instrument_complete=excluded.instrument_complete,
              occ_legs_valid=excluded.occ_legs_valid,
              status=excluded.status,
              last_revision=excluded.last_revision,
              last_event_kind=excluded.last_event_kind,
              record_kind=excluded.record_kind,
              position_scale_x=excluded.position_scale_x,
              entry_quantity=excluded.entry_quantity,
              cumulative_exit_quantity=excluded.cumulative_exit_quantity,
              remaining_quantity=excluded.remaining_quantity,
              quantity_conserved=excluded.quantity_conserved,
              entry_price=excluded.entry_price,
              last_exit_price=excluded.last_exit_price,
              cumulative_pnl_dollars=excluded.cumulative_pnl_dollars,
              cumulative_return_pct=excluded.cumulative_return_pct,
              requires_reconciliation=excluded.requires_reconciliation,
              expired_at_receipt=excluded.expired_at_receipt,
              delivery_latency_ms=excluded.delivery_latency_ms,
              events_applied=excluded.events_applied,
              warnings_json=excluded.warnings_json,
              legs_json=excluded.legs_json,
              updated_at=excluded.updated_at
            WHERE excluded.last_revision > paper_positions.last_revision`,
          )
          .bind(
            position.trade_ref,
            position.strategy_id,
            position.sub_strategy,
            position.ticker,
            position.contract,
            position.instrument_kind,
            position.leg_count,
            position.instrument_complete ? 1 : 0,
            position.occ_legs_valid ? 1 : 0,
            position.status,
            position.last_revision,
            position.last_event_kind,
            position.record_kind,
            position.position_scale_x,
            position.entry_quantity,
            position.cumulative_exit_quantity,
            position.remaining_quantity,
            position.quantity_conserved ? 1 : 0,
            position.entry_price,
            position.last_exit_price,
            position.cumulative_pnl_dollars,
            position.cumulative_return_pct,
            position.requires_reconciliation ? 1 : 0,
            position.expired_at_receipt ? 1 : 0,
            position.delivery_latency_ms,
            position.events_applied,
            JSON.stringify(position.warnings),
            JSON.stringify(position.legs),
            position.updated_at,
          ),
      );
    }

    stmts.push(
      this.db
        .prepare(
          `INSERT INTO paper_events (
            event_id, trade_ref, trade_revision, event_kind, record_kind,
            action, status, note, warnings_json, received_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          audit.event_id,
          audit.trade_ref,
          audit.trade_revision,
          audit.event_kind,
          audit.record_kind,
          audit.action,
          audit.status,
          audit.note,
          JSON.stringify(audit.warnings),
          audit.received_at,
        ),
    );

    try {
      await this.db.batch(stmts);
      return { status: "committed" };
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const priorSha = await this.getReceiptSha256(receipt.eventId);
        if (priorSha !== null) {
          return priorSha === receipt.bodySha256
            ? { status: "duplicate" }
            : { status: "collision" };
        }
      }
      throw err;
    }
  }

  async listPositions(): Promise<PaperPosition[]> {
    await this.ensureSchema();
    const res = await this.db
      .prepare(
        "SELECT * FROM paper_positions ORDER BY updated_at DESC, trade_ref ASC",
      )
      .all<PositionRow>();
    return (res.results ?? []).map(rowToPosition);
  }

  async getSummary(): Promise<LedgerSummary> {
    await this.ensureSchema();
    const positions = await this.listPositions();
    const eventsRes = await this.db
      .prepare("SELECT action, record_kind, warnings_json FROM paper_events")
      .all<{ action: string; record_kind: string; warnings_json: string }>();
    return computeSummary(positions, eventsRes.results ?? []);
  }
}

function computeSummary(
  positions: PaperPosition[],
  events: Array<{ action: string; record_kind: string; warnings_json: string }>,
): LedgerSummary {
  let applied = 0;
  let stale = 0;
  let nonFill = 0;
  let incomplete = 0;
  let expired = 0;
  let occMismatch = 0;
  let qtyMismatch = 0;

  for (const ev of events) {
    if (ev.action === "applied") {
      applied++;
      const warnings: string[] = JSON.parse(ev.warnings_json);
      if (ev.record_kind !== "fill") nonFill++;
      if (warnings.includes("incomplete_instrument")) incomplete++;
      if (warnings.includes("expired_entry")) expired++;
      if (warnings.includes("occ_leg_mismatch")) occMismatch++;
      if (warnings.includes("quantity_conservation_mismatch")) qtyMismatch++;
    } else if (ev.action === "ignored_stale_revision") {
      stale++;
    }
  }

  const openPositions = positions.filter((p) => p.status === "OPEN").length;
  return {
    total_positions: positions.length,
    open_positions: openPositions,
    closed_positions: positions.length - openPositions,
    applied_events: applied,
    stale_revisions_ignored: stale,
    non_fill_events: nonFill,
    incomplete_instrument_events: incomplete,
    expired_entry_events: expired,
    occ_mismatch_events: occMismatch,
    qty_mismatch_events: qtyMismatch,
  };
}

/**
 * In-memory implementation mirroring D1FeedStore atomic semantics for unit tests.
 */
export class MemoryFeedStore implements FeedStore {
  readonly receipts = new Map<string, ReceiptRecord>();
  readonly positions = new Map<string, PaperPosition>();
  readonly events: PaperEventAudit[] = [];

  async getReceiptSha256(eventId: string): Promise<string | null> {
    return this.receipts.get(eventId)?.bodySha256 ?? null;
  }

  async getPosition(tradeRef: string): Promise<PaperPosition | null> {
    const pos = this.positions.get(tradeRef);
    return pos ? structuredClone(pos) : null;
  }

  async commitEvent(
    receipt: ReceiptRecord,
    position: PaperPosition | null,
    audit: PaperEventAudit,
  ): Promise<CommitEventOutcome> {
    const existing = this.receipts.get(receipt.eventId);
    if (existing) {
      return existing.bodySha256 === receipt.bodySha256
        ? { status: "duplicate" }
        : { status: "collision" };
    }
    this.receipts.set(receipt.eventId, structuredClone(receipt));
    if (position !== null) {
      const prior = this.positions.get(position.trade_ref);
      if (!prior || position.last_revision > prior.last_revision) {
        this.positions.set(position.trade_ref, structuredClone(position));
      }
    }
    this.events.push(structuredClone(audit));
    return { status: "committed" };
  }

  async listPositions(): Promise<PaperPosition[]> {
    return Array.from(this.positions.values()).sort((a, b) =>
      b.updated_at !== a.updated_at
        ? b.updated_at - a.updated_at
        : a.trade_ref.localeCompare(b.trade_ref),
    );
  }

  async getSummary(): Promise<LedgerSummary> {
    return computeSummary(
      await this.listPositions(),
      this.events.map((e) => ({
        action: e.action,
        record_kind: e.record_kind,
        warnings_json: JSON.stringify(e.warnings),
      })),
    );
  }
}
