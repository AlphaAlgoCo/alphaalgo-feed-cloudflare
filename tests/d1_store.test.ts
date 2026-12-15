import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
// @ts-expect-error -- node:sqlite is built into Node 22+ even when @types/node predates it
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildMockEvent } from "../scripts/send_mock_event.mjs";
import { evaluateEventForPaperLedger } from "../src/paper_ledger.ts";
import { D1FeedStore } from "../src/store.ts";
import type { FeedEventV3 } from "../src/types.ts";

/**
 * Minimal Cloudflare D1Database adapter backed by Node 22's built-in node:sqlite
 * (DatabaseSync) so `D1FeedStore` SQL queries and `migrations/0001_init.sql`
 * are tested against real SQLite transactional semantics without wrangler.
 */
function createSqliteD1Adapter(sqlMigration = ""): {
  db: D1Database;
  sqlite: DatabaseSync;
  batchCount: () => number;
  close: () => void;
} {
  const sqlite = new DatabaseSync(":memory:");
  if (sqlMigration.trim()) {
    sqlite.exec(sqlMigration);
  }
  let batches = 0;

  type BoundStmt = {
    sql: string;
    params: unknown[];
  };

  function makePrepared(sql: string, params: unknown[] = []): D1PreparedStatement {
    const stmt: D1PreparedStatement & { _bound: BoundStmt } = {
      _bound: { sql, params },
      bind(...values: unknown[]) {
        return makePrepared(sql, values);
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const row = sqlite.prepare(sql).get(...params) as
          | Record<string, unknown>
          | undefined;
        if (!row) return null;
        if (colName !== undefined) {
          return (row[colName] ?? null) as T | null;
        }
        return row as T;
      },
      async all<T = Record<string, unknown>>() {
        const rows = sqlite.prepare(sql).all(...params) as T[];
        return {
          results: rows,
          success: true,
          meta: {} as D1Meta & Record<string, unknown>,
        } as D1Result<T>;
      },
      async run() {
        sqlite.prepare(sql).run(...params);
        return {
          results: [],
          success: true,
          meta: {} as D1Meta & Record<string, unknown>,
        } as D1Result<never>;
      },
      raw: (async () => []) as unknown as D1PreparedStatement["raw"],
    };
    return stmt;
  }

  const db = {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      batches++;
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const out: D1Result<T>[] = [];
        for (const s of statements) {
          const bound = (s as D1PreparedStatement & { _bound: BoundStmt })._bound;
          sqlite.prepare(bound.sql).run(...bound.params);
          out.push({
            results: [],
            success: true,
            meta: {} as D1Meta & Record<string, unknown>,
          } as D1Result<T>);
        }
        sqlite.exec("COMMIT");
        return out;
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;

  return { db, sqlite, batchCount: () => batches, close: () => sqlite.close() };
}

test("D1FeedStore executes 0001_init.sql atomically with dedupe, collision, monotonic revision, and summary", async () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const migrationSql = fs.readFileSync(
    path.resolve(thisDir, "../migrations/0001_init.sql"),
    "utf8",
  );
  const { db, close } = createSqliteD1Adapter(migrationSql);

  try {
    const store = new D1FeedStore(db);
    const now = 1_795_000_000;

    // 1. Commit rev 3 first (out-of-order)
    const rev3 = buildMockEvent("equity_partial_exit", now, "d1") as FeedEventV3;
    const plan3 = evaluateEventForPaperLedger(null, rev3, now);
    const c3 = await store.commitEvent(
      {
        eventId: rev3.event_id,
        bodySha256: "sha-rev3",
        receivedAt: now,
        rawBody: JSON.stringify(rev3),
      },
      plan3.nextPosition,
      plan3.audit,
    );
    assert.deepEqual(c3, { status: "committed" });
    assert.equal(await store.getReceiptSha256(rev3.event_id), "sha-rev3");

    // 2. Exact duplicate commit returns duplicate and rolls back audit/position writes
    const c3Dup = await store.commitEvent(
      {
        eventId: rev3.event_id,
        bodySha256: "sha-rev3",
        receivedAt: now + 1,
        rawBody: JSON.stringify(rev3),
      },
      plan3.nextPosition,
      plan3.audit,
    );
    assert.deepEqual(c3Dup, { status: "duplicate" });

    // 3. Same event_id with different body hash returns collision
    const c3Col = await store.commitEvent(
      {
        eventId: rev3.event_id,
        bodySha256: "sha-different",
        receivedAt: now + 1,
        rawBody: "{}",
      },
      plan3.nextPosition,
      plan3.audit,
    );
    assert.deepEqual(c3Col, { status: "collision" });

    // 4. Stale rev 2 attempted concurrently (passing non-null lower-revision position
    //    to verify SQL `WHERE excluded.last_revision > paper_positions.last_revision`)
    const rev2 = buildMockEvent("equity_entry_update", now, "d1") as FeedEventV3;
    const stalePlanAsFresh = evaluateEventForPaperLedger(null, rev2, now + 2);
    assert.equal(stalePlanAsFresh.nextPosition?.last_revision, 2);
    const c2Race = await store.commitEvent(
      {
        eventId: rev2.event_id,
        bodySha256: "sha-rev2",
        receivedAt: now + 2,
        rawBody: JSON.stringify(rev2),
      },
      stalePlanAsFresh.nextPosition,
      stalePlanAsFresh.audit,
    );
    assert.deepEqual(c2Race, { status: "committed" });
    const posAfterRace = await store.getPosition(rev3.trade_ref);
    assert.equal(
      posAfterRace?.last_revision,
      3,
      "SQL ON CONFLICT WHERE clause must prevent stale revision from overwriting rev 3",
    );

    // 5. Normal stale rev 1 (evaluated against prior rev 3) records stale audit
    const rev1 = buildMockEvent("equity_entry", now, "d1") as FeedEventV3;
    const plan1 = evaluateEventForPaperLedger(posAfterRace, rev1, now + 3);
    assert.equal(plan1.nextPosition, null);
    assert.equal(plan1.audit.action, "ignored_stale_revision");
    await store.commitEvent(
      {
        eventId: rev1.event_id,
        bodySha256: "sha-rev1",
        receivedAt: now + 3,
        rawBody: JSON.stringify(rev1),
      },
      plan1.nextPosition,
      plan1.audit,
    );

    // 6. Negative remaining_quantity event records qty_mismatch_events in summary
    const negQty = buildMockEvent("spx_ic_entry", now, "d1qty") as FeedEventV3;
    negQty.remaining_quantity = -2;
    const planNeg = evaluateEventForPaperLedger(null, negQty, now + 4);
    await store.commitEvent(
      {
        eventId: negQty.event_id,
        bodySha256: "sha-neg",
        receivedAt: now + 4,
        rawBody: JSON.stringify(negQty),
      },
      planNeg.nextPosition,
      planNeg.audit,
    );

    const positions = await store.listPositions();
    assert.equal(positions.length, 2);
    const icPos = positions.find((p) => p.trade_ref === negQty.trade_ref);
    assert.equal(icPos?.quantity_conserved, false);
    assert.equal(icPos?.leg_count, 4);

    const summary = await store.getSummary();
    assert.equal(summary.total_positions, 2);
    assert.equal(summary.open_positions, 2);
    assert.equal(summary.closed_positions, 0);
    assert.equal(summary.stale_revisions_ignored, 1);
    assert.equal(summary.qty_mismatch_events, 1);
  } finally {
    close();
  }
});

test("D1FeedStore auto-bootstraps schema on an empty D1 database, matches 0001_init.sql, caches once, and recovers from transient bootstrap failure", async () => {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const migrationSql = fs.readFileSync(
    path.resolve(thisDir, "../migrations/0001_init.sql"),
    "utf8",
  );
  const migrated = createSqliteD1Adapter(migrationSql);
  const empty = createSqliteD1Adapter();

  try {
    // 1. Fresh unmigrated D1 database auto-initializes on first access
    const storeA = new D1FeedStore(empty.db);
    assert.equal(await storeA.getReceiptSha256("evt_missing"), null);
    assert.equal(empty.batchCount(), 1, "DDL bootstrap should run exactly once");

    // 2. Subsequent D1FeedStore instances on the same env.DB binding reuse cache
    const storeB = new D1FeedStore(empty.db);
    assert.deepEqual(await storeB.listPositions(), []);
    assert.equal(
      empty.batchCount(),
      1,
      "Schema bootstrap must be memoized per D1Database binding across requests",
    );

    // 3. Full write + read works seamlessly without manual migration
    const now = 1_795_000_000;
    const ev = buildMockEvent("equity_entry", now, "auto") as FeedEventV3;
    const plan = evaluateEventForPaperLedger(null, ev, now);
    const outcome = await storeB.commitEvent(
      {
        eventId: ev.event_id,
        bodySha256: "sha-auto",
        receivedAt: now,
        rawBody: JSON.stringify(ev),
      },
      plan.nextPosition,
      plan.audit,
    );
    assert.deepEqual(outcome, { status: "committed" });
    const summary = await new D1FeedStore(empty.db).getSummary();
    assert.equal(summary.total_positions, 1);
    assert.equal(summary.applied_events, 1);

    // 4. Schema parity between auto-bootstrap DDL and migrations/0001_init.sql
    const readSchema = (sq: DatabaseSync) =>
      (
        sq
          .prepare(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
          )
          .all() as Array<{ type: string; name: string; tbl_name: string; sql: string }>
      ).map((r) => ({
        ...r,
        sql: r.sql.replace(/\s+/g, " ").trim(),
      }));
    assert.deepEqual(readSchema(empty.sqlite), readSchema(migrated.sqlite));

    // 5. Transient failure during bootstrap clears the cache so the next request retries
    const flaky = createSqliteD1Adapter();
    try {
      let shouldFail = true;
      const realBatch = flaky.db.batch.bind(flaky.db);
      flaky.db.batch = (async <T = unknown>(stmts: D1PreparedStatement[]) => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("transient D1 timeout");
        }
        return realBatch<T>(stmts);
      }) as D1Database["batch"];

      const flakyStore = new D1FeedStore(flaky.db);
      await assert.rejects(
        () => flakyStore.getReceiptSha256("evt_retry"),
        /transient D1 timeout/,
      );
      assert.equal(await flakyStore.getReceiptSha256("evt_retry"), null);
    } finally {
      flaky.close();
    }
  } finally {
    empty.close();
    migrated.close();
  }
});
