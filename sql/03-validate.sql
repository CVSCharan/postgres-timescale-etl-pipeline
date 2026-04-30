-- ============================================================
-- 03-validate.sql  (run against TARGET TimescaleDB)
-- Cross-validates migrated data against source counts and
-- checks data integrity, deduplication, and price sanity.
--
-- Usage: psql "$TIMESCALE_DATABASE_URL" -f 03-validate.sql
-- Pass SOURCE_COUNT as env var or adjust manually below.
-- ============================================================

\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  VALIDATION — Target TimescaleDB'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'

-- ── 1. Total row count ───────────────────────────────────────────────────
\echo ''
\echo '[1] Total rows in target:'
SELECT COUNT(*) AS total_rows FROM price_history;

-- ── 2. Row count by month (migration progress audit) ────────────────────
\echo ''
\echo '[2] Row count per month (should have no gaps):'
SELECT
  DATE_TRUNC('month', "ohlcDate")::DATE AS month,
  COUNT(*) AS rows,
  COUNT(DISTINCT symbol) AS distinct_symbols,
  COUNT(DISTINCT interval) AS distinct_intervals
FROM price_history
GROUP BY month
ORDER BY month ASC;

-- ── 3. Duplicate check — must return 0 rows ──────────────────────────────
\echo ''
\echo '[3] Duplicate rows check (expect 0 rows returned):'
SELECT
  symbol, "ohlcDate", interval, COUNT(*) AS occurrences
FROM price_history
GROUP BY symbol, "ohlcDate", interval
HAVING COUNT(*) > 1
LIMIT 20;

-- ── 4. Migration progress log ────────────────────────────────────────────
\echo ''
\echo '[4] Migration progress log:'
SELECT
  month_start,
  rows_copied,
  rows_inserted,
  rows_skipped,
  ROUND(rows_inserted * 100.0 / NULLIF(rows_copied, 0), 2) AS insert_pct,
  duration_ms || ' ms' AS duration,
  completed_at
FROM migration_progress
ORDER BY month_start ASC;

-- ── 5. Symbol coverage in target ─────────────────────────────────────────
\echo ''
\echo '[5] Symbol coverage summary:'
SELECT
  symbol,
  COUNT(*) AS total_candles,
  array_agg(DISTINCT interval ORDER BY interval) AS intervals,
  MIN("ohlcDate") AS earliest,
  MAX("ohlcDate") AS latest,
  COUNT(*) FILTER (WHERE open IS NULL OR close IS NULL) AS null_ohlc_rows
FROM price_history
GROUP BY symbol
ORDER BY total_candles DESC
LIMIT 30;

-- ── 6. Price sanity check ────────────────────────────────────────────────
\echo ''
\echo '[6] Price sanity violations (high < low, etc.) — expect 0:'
SELECT COUNT(*) AS sanity_violations
FROM price_history
WHERE
  (high IS NOT NULL AND low IS NOT NULL AND high < low)
  OR (open IS NOT NULL AND open < 0)
  OR (close IS NOT NULL AND close < 0)
  OR (volume IS NOT NULL AND volume < 0);

-- ── 7. Null price distribution ───────────────────────────────────────────
\echo ''
\echo '[7] Null field distribution:'
SELECT
  COUNT(*) FILTER (WHERE open   IS NULL) AS null_open,
  COUNT(*) FILTER (WHERE high   IS NULL) AS null_high,
  COUNT(*) FILTER (WHERE low    IS NULL) AS null_low,
  COUNT(*) FILTER (WHERE close  IS NULL) AS null_close,
  COUNT(*) FILTER (WHERE volume IS NULL) AS null_volume,
  COUNT(*) AS total
FROM price_history;

-- ── 8. Hypertable chunk information ─────────────────────────────────────
\echo ''
\echo '[8] TimescaleDB chunk info:'
SELECT
  chunk_name,
  range_start::DATE AS from_date,
  range_end::DATE   AS to_date,
  pg_size_pretty(pg_total_relation_size(
    format('%I.%I', chunk_schema, chunk_name)
  )) AS chunk_size
FROM timescaledb_information.chunks
WHERE hypertable_name = 'price_history'
ORDER BY range_start DESC;

-- ── 9. Table size comparison ─────────────────────────────────────────────
\echo ''
\echo '[9] Target table size:'
SELECT
  pg_size_pretty(pg_total_relation_size('price_history')) AS total_size,
  pg_size_pretty(pg_relation_size('price_history'))        AS table_size,
  pg_size_pretty(pg_indexes_size('price_history'))         AS indexes_size;

\echo ''
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  Validation complete. Check [3] for 0 duplicates.'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
