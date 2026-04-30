// ============================================================
// src/validate.ts — Programmatic Data Integrity Validation
//
// Runs assertions against the target TimescaleDB and reports
// PASS/FAIL for each check. Exits with code 1 if any fail.
//
// Usage: bun run src/validate.ts
// ============================================================
import { loadConfig } from "./config.js";
import { createPools, closePools, getSourcePool, getTargetPool } from "./db.js";
import { logger } from "./logger.js";

// ── Types ────────────────────────────────────────────────────────────────────
interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

// ── Validation Checks ────────────────────────────────────────────────────────

async function checkRowCount(): Promise<CheckResult> {
  const source = getSourcePool();
  const target = getTargetPool();

  const srcResult = await source.query<{ cnt: string }>(
    `SELECT COUNT(*) AS cnt FROM "PriceHistory"`
  );
  const tgtResult = await target.query<{ cnt: string }>(
    `SELECT COUNT(*) AS cnt FROM price_history`
  );

  const srcCount = parseInt(srcResult.rows[0].cnt, 10);
  const tgtCount = parseInt(tgtResult.rows[0].cnt, 10);
  const passed = tgtCount >= srcCount;

  return {
    name: "Row Count Match",
    passed,
    detail: `source=${logger.formatNumber(srcCount)} target=${logger.formatNumber(tgtCount)}` +
      (passed ? "" : ` (MISSING ${logger.formatNumber(srcCount - tgtCount)} rows)`),
  };
}

async function checkDuplicates(): Promise<CheckResult> {
  const target = getTargetPool();

  const result = await target.query<{ cnt: string }>(`
    SELECT COUNT(*) AS cnt FROM (
      SELECT symbol, "ohlcDate", interval
      FROM price_history
      GROUP BY symbol, "ohlcDate", interval
      HAVING COUNT(*) > 1
      LIMIT 1
    ) dups
  `);

  const dupCount = parseInt(result.rows[0].cnt, 10);
  return {
    name: "No Duplicates",
    passed: dupCount === 0,
    detail: dupCount === 0 ? "0 duplicates found" : `${dupCount} duplicate groups detected`,
  };
}

async function checkPriceSanity(): Promise<CheckResult> {
  const target = getTargetPool();

  const result = await target.query<{ cnt: string }>(`
    SELECT COUNT(*) AS cnt
    FROM price_history
    WHERE
      (high IS NOT NULL AND low IS NOT NULL AND high < low)
      OR (open IS NOT NULL AND open < 0)
      OR (close IS NOT NULL AND close < 0)
      OR (volume IS NOT NULL AND volume < 0)
  `);

  const violations = parseInt(result.rows[0].cnt, 10);
  return {
    name: "Price Sanity",
    passed: violations === 0,
    detail: violations === 0
      ? "All prices valid (high >= low, no negatives)"
      : `${logger.formatNumber(violations)} violations found`,
  };
}

async function checkSymbolCoverage(): Promise<CheckResult> {
  const source = getSourcePool();
  const target = getTargetPool();

  const srcResult = await source.query<{ cnt: string }>(`
    SELECT COUNT(DISTINCT i.symbol) AS cnt
    FROM "PriceHistory" ph
    JOIN "Instrument" i ON i.id = ph."instrumentId"
  `);

  const tgtResult = await target.query<{ cnt: string }>(`
    SELECT COUNT(DISTINCT symbol) AS cnt FROM price_history
  `);

  const srcSymbols = parseInt(srcResult.rows[0].cnt, 10);
  const tgtSymbols = parseInt(tgtResult.rows[0].cnt, 10);
  const passed = tgtSymbols >= srcSymbols;

  return {
    name: "Symbol Coverage",
    passed,
    detail: `source=${srcSymbols} symbols, target=${tgtSymbols} symbols` +
      (passed ? "" : ` (MISSING ${srcSymbols - tgtSymbols})`),
  };
}

async function checkNullDistribution(): Promise<CheckResult> {
  const target = getTargetPool();

  const result = await target.query<{
    total: string;
    null_open: string;
    null_close: string;
  }>(`
    SELECT
      COUNT(*)                                    AS total,
      COUNT(*) FILTER (WHERE open IS NULL)        AS null_open,
      COUNT(*) FILTER (WHERE close IS NULL)       AS null_close
    FROM price_history
  `);

  const { total, null_open, null_close } = result.rows[0];
  const totalN = parseInt(total, 10);
  const nullOpenN = parseInt(null_open, 10);
  const nullCloseN = parseInt(null_close, 10);
  const nullPct = totalN > 0 ? ((nullOpenN / totalN) * 100).toFixed(2) : "0";

  // Warning if >5% nulls, but not a failure (nulls are valid in target schema)
  return {
    name: "Null Distribution",
    passed: true, // informational
    detail: `${nullPct}% null open, ${logger.formatNumber(nullOpenN)} null open, ${logger.formatNumber(nullCloseN)} null close out of ${logger.formatNumber(totalN)}`,
  };
}

async function checkMigrationProgress(): Promise<CheckResult> {
  const target = getTargetPool();

  const result = await target.query<{
    months: string;
    total_inserted: string;
    total_skipped: string;
  }>(`
    SELECT
      COUNT(*) AS months,
      COALESCE(SUM(rows_inserted), 0) AS total_inserted,
      COALESCE(SUM(rows_skipped), 0)  AS total_skipped
    FROM migration_progress
  `);

  const { months, total_inserted, total_skipped } = result.rows[0];

  return {
    name: "Migration Progress",
    passed: parseInt(months, 10) > 0,
    detail: `${months} months completed, ${logger.formatNumber(parseInt(total_inserted, 10))} inserted, ${logger.formatNumber(parseInt(total_skipped, 10))} skipped`,
  };
}

async function checkHypertableChunks(): Promise<CheckResult> {
  const target = getTargetPool();

  try {
    const result = await target.query<{ cnt: string }>(`
      SELECT COUNT(*) AS cnt
      FROM timescaledb_information.chunks
      WHERE hypertable_name = 'price_history'
    `);

    const chunkCount = parseInt(result.rows[0].cnt, 10);
    return {
      name: "Hypertable Chunks",
      passed: chunkCount > 0,
      detail: `${chunkCount} chunks created`,
    };
  } catch {
    return {
      name: "Hypertable Chunks",
      passed: false,
      detail: "TimescaleDB metadata not accessible",
    };
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  const config = loadConfig();

  logger.section("Data Integrity Validation");

  await createPools(config.sourceDsn, config.targetDsn);
  logger.blank();

  const checks: CheckResult[] = [];

  const validators = [
    { name: "Row Count", fn: checkRowCount },
    { name: "Duplicates", fn: checkDuplicates },
    { name: "Price Sanity", fn: checkPriceSanity },
    { name: "Symbol Coverage", fn: checkSymbolCoverage },
    { name: "Null Distribution", fn: checkNullDistribution },
    { name: "Migration Progress", fn: checkMigrationProgress },
    { name: "Hypertable Chunks", fn: checkHypertableChunks },
  ];

  for (const v of validators) {
    try {
      const result = await v.fn();
      checks.push(result);
      if (result.passed) {
        logger.success(`${result.name}: ${result.detail}`);
      } else {
        logger.error(`${result.name}: ${result.detail}`);
      }
    } catch (err) {
      checks.push({
        name: v.name,
        passed: false,
        detail: `Error: ${(err as Error).message}`,
      });
      logger.error(`${v.name}: ${(err as Error).message}`);
    }
  }

  // Summary
  logger.section("Validation Summary");
  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.filter((c) => !c.passed).length;
  logger.blank();
  logger.summary("Passed", `${passed}/${checks.length}`);
  logger.summary("Failed", failed.toString());
  logger.blank();

  if (failed > 0) {
    logger.error("Validation FAILED. Do NOT proceed with Prisma migration until all checks pass.");
    await closePools();
    process.exit(1);
  } else {
    logger.success("All checks passed. Safe to proceed with: npm run post-load");
    await closePools();
  }
}

main().catch((err) => {
  logger.error("Validation crashed:", err);
  closePools().finally(() => process.exit(1));
});
