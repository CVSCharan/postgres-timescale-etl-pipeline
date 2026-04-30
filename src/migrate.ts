// ============================================================
// src/migrate.ts — Core ETL Pipeline
//
// Strategy: PostgreSQL COPY protocol via pg-copy-streams
//   Source → COPY TO STDOUT (stream) → COPY FROM STDIN (stream) → Staging
//                                                                    ↓
//                                          INSERT ON CONFLICT DO NOTHING
//                                                                    ↓
//                                          price_history (hypertable)
//
// Features:
//   • Cross-platform (macOS, Linux, Windows)
//   • Month-by-month chunking (aligns with hypertable chunks)
//   • Resume support via migration_progress table
//   • Configurable concurrency with isolated temp staging tables
//   • Proper error handling with stream backpressure
//   • Dry-run mode for row count preview
//
// Usage:
//   bun run src/migrate.ts [--dry-run] [--from YYYY-MM] [--to YYYY-MM] [--concurrency N]
//
// ============================================================
import { pipeline } from "node:stream/promises";
import pg from "pg";
import copyStreams from "pg-copy-streams";

import { loadConfig, type MigrationConfig } from "./config.js";
import { createPools, closePools, getSourcePool, getTargetPool } from "./db.js";
import { logger } from "./logger.js";

// ── Types ────────────────────────────────────────────────────────────────────
interface MonthResult {
  month: string;
  rowsCopied: number;
  rowsInserted: number;
  rowsSkipped: number;
  durationMs: number;
}

// ── Date Utilities (pure JS, no OS dependencies) ─────────────────────────────
function addMonths(dateStr: string, n: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10); // YYYY-MM-DD
}

function toMonthStr(dateStr: string): string {
  return dateStr.slice(0, 7); // YYYY-MM
}

function buildMonthList(from: string, to: string): string[] {
  const months: string[] = [];
  let current = `${from}-01`;
  const end = `${to}-01`;
  while (current <= end) {
    months.push(toMonthStr(current));
    current = addMonths(current, 1);
  }
  return months;
}

// ── Step 0: Discover date range from source ──────────────────────────────────
async function discoverDateRange(
  config: MigrationConfig
): Promise<{ fromMonth: string; toMonth: string; totalRows: number }> {
  const source = getSourcePool();

  const rangeResult = await source.query<{ mn: string; mx: string }>(`
    SELECT
      TO_CHAR(MIN(DATE_TRUNC('month', "ohlcDate")), 'YYYY-MM') AS mn,
      TO_CHAR(MAX(DATE_TRUNC('month', "ohlcDate")), 'YYYY-MM') AS mx
    FROM "PriceHistory"
  `);

  const countResult = await source.query<{ total: string }>(
    `SELECT COUNT(*) AS total FROM "PriceHistory"`
  );

  const { mn, mx } = rangeResult.rows[0];
  const totalRows = parseInt(countResult.rows[0].total, 10);

  return {
    fromMonth: config.fromMonth ?? mn,
    toMonth: config.toMonth ?? mx,
    totalRows,
  };
}

// ── Step 1: Check completed months (resume support) ──────────────────────────
async function getCompletedMonths(): Promise<Set<string>> {
  const target = getTargetPool();
  try {
    const result = await target.query<{ month: string }>(
      `SELECT TO_CHAR(month_start, 'YYYY-MM') AS month FROM migration_progress`
    );
    return new Set(result.rows.map((r) => r.month));
  } catch {
    // Table might not exist yet
    return new Set();
  }
}

// ── Step 2: Migrate a single month ───────────────────────────────────────────
async function migrateMonth(month: string, dryRun: boolean): Promise<MonthResult> {
  const monthStart = `${month}-01`;
  const monthEnd = addMonths(monthStart, 1);
  const t0 = Date.now();

  const source = getSourcePool();
  const target = getTargetPool();

  // ── Dry run: count only ──────────────────────────────────────────────────
  if (dryRun) {
    const countResult = await source.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt FROM "PriceHistory"
       WHERE "ohlcDate" >= $1 AND "ohlcDate" < $2`,
      [monthStart, monthEnd]
    );
    const count = parseInt(countResult.rows[0].cnt, 10);
    logger.info(`[DRY-RUN] ${month}: ${logger.formatNumber(count)} rows would be migrated`);
    return { month, rowsCopied: count, rowsInserted: 0, rowsSkipped: 0, durationMs: Date.now() - t0 };
  }

  // ── Phase A: Create session-scoped temp staging table ────────────────────
  // Each worker gets its own staging table — safe for concurrent migration.
  const stagingTable = `staging_${month.replace("-", "_")}`;
  const targetClient = await target.connect();

  try {
    await targetClient.query(`
      CREATE TEMP TABLE IF NOT EXISTS "${stagingTable}" (
        symbol    TEXT            NOT NULL,
        open      DECIMAL(20, 4),
        high      DECIMAL(20, 4),
        low       DECIMAL(20, 4),
        close     DECIMAL(20, 4),
        volume    INTEGER,
        "ohlcDate" TIMESTAMPTZ   NOT NULL,
        interval  TEXT            NOT NULL
      ) ON COMMIT PRESERVE ROWS
    `);
    await targetClient.query(`TRUNCATE "${stagingTable}"`);

    // ── Phase B: COPY from source → staging via stream ───────────────────
    const sourceClient = await source.connect();
    let rowsCopied = 0;

    try {
      const copyFromQuery = `
        COPY (
          SELECT
            i.symbol,
            ph.open::DECIMAL(20,4),
            ph.high::DECIMAL(20,4),
            ph.low::DECIMAL(20,4),
            ph.close::DECIMAL(20,4),
            ph.volume,
            ph."ohlcDate",
            ph.interval
          FROM "PriceHistory" ph
          JOIN "Instrument" i ON i.id = ph."instrumentId"
          WHERE ph."ohlcDate" >= '${monthStart}'
            AND ph."ohlcDate" < '${monthEnd}'
          ORDER BY ph."ohlcDate" ASC
        ) TO STDOUT WITH (FORMAT csv, HEADER false)
      `;

      const copyToQuery = `
        COPY "${stagingTable}" (symbol, open, high, low, close, volume, "ohlcDate", interval)
        FROM STDIN WITH (FORMAT csv, HEADER false)
      `;

      const sourceStream = sourceClient.query(copyStreams.to(copyFromQuery));
      const targetStream = targetClient.query(copyStreams.from(copyToQuery));

      // Stream pipeline with proper backpressure
      await pipeline(sourceStream, targetStream);

      rowsCopied = (targetStream as any).rowCount ?? 0;
    } finally {
      sourceClient.release();
    }

    // ── Phase C: INSERT from staging → hypertable with deduplication ──────
    const insertResult = await targetClient.query(`
      WITH ins AS (
        INSERT INTO price_history
          (symbol, open, high, low, close, volume, "ohlcDate", interval)
        SELECT
          symbol, open, high, low, close, volume, "ohlcDate", interval
        FROM "${stagingTable}"
        ON CONFLICT (symbol, "ohlcDate", interval) DO NOTHING
        RETURNING 1
      )
      SELECT COUNT(*) AS cnt FROM ins
    `);

    const rowsInserted = parseInt(insertResult.rows[0].cnt, 10);
    const rowsSkipped = rowsCopied - rowsInserted;
    const durationMs = Date.now() - t0;

    // ── Phase D: Record progress ─────────────────────────────────────────
    await targetClient.query(
      `INSERT INTO migration_progress
         (month_start, rows_copied, rows_inserted, rows_skipped, duration_ms)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (month_start) DO UPDATE SET
         rows_copied   = EXCLUDED.rows_copied,
         rows_inserted = EXCLUDED.rows_inserted,
         rows_skipped  = EXCLUDED.rows_skipped,
         duration_ms   = EXCLUDED.duration_ms,
         completed_at  = NOW()`,
      [monthStart, rowsCopied, rowsInserted, rowsSkipped, durationMs]
    );

    const rate = rowsCopied > 0 ? Math.round(rowsCopied / (durationMs / 1000)) : 0;
    logger.success(
      `${month}: ${logger.formatNumber(rowsInserted)} inserted, ` +
        `${logger.formatNumber(rowsSkipped)} skipped ` +
        `(${logger.formatNumber(rowsCopied)} copied) — ` +
        `${logger.formatDuration(durationMs)} (${logger.formatNumber(rate)} rows/s)`
    );

    // Clean up temp table
    await targetClient.query(`DROP TABLE IF EXISTS "${stagingTable}"`);

    return { month, rowsCopied, rowsInserted, rowsSkipped, durationMs };
  } finally {
    targetClient.release();
  }
}

// ── Step 3: Run migration with concurrency control ───────────────────────────
async function runMigration(
  pendingMonths: string[],
  config: MigrationConfig
): Promise<MonthResult[]> {
  const results: MonthResult[] = [];

  if (config.concurrency <= 1) {
    // Sequential execution
    logger.info("Running sequentially (use --concurrency N for parallel)");
    for (const month of pendingMonths) {
      const result = await migrateMonth(month, config.dryRun);
      results.push(result);
    }
  } else {
    // Concurrent execution with bounded parallelism
    logger.info(`Running with concurrency=${config.concurrency}`);
    const executing = new Set<Promise<void>>();

    for (const month of pendingMonths) {
      const task = (async () => {
        const result = await migrateMonth(month, config.dryRun);
        results.push(result);
      })();

      executing.add(task);
      task.finally(() => executing.delete(task));

      // Enforce concurrency limit
      if (executing.size >= config.concurrency) {
        await Promise.race(executing);
      }
    }

    // Wait for remaining tasks
    await Promise.all(executing);
  }

  return results;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const config = loadConfig();

  logger.section("PriceHistory → TimescaleDB Migration");
  logger.summary("Mode", config.dryRun ? "DRY RUN (no data movement)" : "LIVE");
  logger.summary("Concurrency", config.concurrency.toString());
  logger.blank();

  // Connect
  await createPools(config.sourceDsn, config.targetDsn);
  logger.blank();

  // Discover date range
  logger.section("Step 1: Discover Date Range");
  const { fromMonth, toMonth, totalRows } = await discoverDateRange(config);
  logger.summary("Source rows", logger.formatNumber(totalRows));
  logger.summary("Date range", `${fromMonth} → ${toMonth}`);

  // Build month list
  const allMonths = buildMonthList(fromMonth, toMonth);
  logger.summary("Total months", allMonths.length.toString());

  // Check resume state
  logger.section("Step 2: Resume Check");
  const completed = await getCompletedMonths();
  const pendingMonths = allMonths.filter((m) => !completed.has(m));

  if (completed.size > 0) {
    logger.info(`${completed.size} months already completed — skipping`);
  }
  logger.summary("Pending months", pendingMonths.length.toString());

  if (pendingMonths.length === 0) {
    logger.success("All months already migrated. Run 'npm run validate' to confirm.");
    await closePools();
    return;
  }

  // Run migration
  logger.section("Step 3: Migrate");
  const t0 = Date.now();
  const results = await runMigration(pendingMonths, config);
  const totalDuration = Date.now() - t0;

  // Summary
  logger.section("Migration Summary");
  const totalCopied = results.reduce((s, r) => s + r.rowsCopied, 0);
  const totalInserted = results.reduce((s, r) => s + r.rowsInserted, 0);
  const totalSkipped = results.reduce((s, r) => s + r.rowsSkipped, 0);
  const overallRate = totalCopied > 0 ? Math.round(totalCopied / (totalDuration / 1000)) : 0;

  logger.blank();
  logger.summary("Rows copied", logger.formatNumber(totalCopied));
  logger.summary("Rows inserted", logger.formatNumber(totalInserted));
  logger.summary("Rows skipped", `${logger.formatNumber(totalSkipped)} (duplicates)`);
  logger.summary("Wall clock time", logger.formatDuration(totalDuration));
  logger.summary("Throughput", `${logger.formatNumber(overallRate)} rows/sec`);
  logger.blank();
  logger.info("Next step: npm run validate");

  await closePools();
}

main().catch((err) => {
  logger.error("Migration failed:", err);
  closePools().finally(() => process.exit(1));
});
