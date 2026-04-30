-- ============================================================
-- 00-preflight.sql  (run against SOURCE database)
-- Validates: table exists, symbol backfill possible, date range
-- ============================================================

\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  PREFLIGHT CHECK — Source Database'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'

-- 1. Total rows
\echo ''
\echo '[1] Row count in PriceHistory:'
SELECT COUNT(*) AS total_rows FROM "PriceHistory";

-- 2. Verify Instrument join integrity (no orphaned instrumentId)
\echo ''
\echo '[2] Orphaned rows (instrumentId not in Instrument table) — expect 0:'
SELECT COUNT(*) AS orphaned_rows
FROM "PriceHistory" ph
WHERE NOT EXISTS (
  SELECT 1 FROM "Instrument" i WHERE i."id" = ph."instrumentId"
);

-- 3. Date range of data
\echo ''
\echo '[3] Date range of OHLC data:'
SELECT
  MIN("ohlcDate") AS earliest_date,
  MAX("ohlcDate") AS latest_date,
  COUNT(DISTINCT DATE_TRUNC('month', "ohlcDate")) AS distinct_months
FROM "PriceHistory";

-- 4. Symbol distribution (via join)
\echo ''
\echo '[4] Distinct symbols and row counts (top 20):'
SELECT
  i."symbol",
  COUNT(*) AS row_count,
  COUNT(DISTINCT ph."interval") AS interval_types,
  array_agg(DISTINCT ph."interval" ORDER BY ph."interval") AS intervals
FROM "PriceHistory" ph
JOIN "Instrument" i ON i."id" = ph."instrumentId"
GROUP BY i."symbol"
ORDER BY row_count DESC
LIMIT 20;

-- 5. Interval distribution
\echo ''
\echo '[5] Interval distribution:'
SELECT
  ph."interval",
  COUNT(*) AS count,
  ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER (), 2) AS pct
FROM "PriceHistory" ph
GROUP BY ph."interval"
ORDER BY count DESC;

-- 6. Null/invalid price check
\echo ''
\echo '[6] Rows with NULL or zero open price (should ideally be 0):'
SELECT COUNT(*) AS suspect_rows
FROM "PriceHistory"
WHERE "open" IS NULL OR "open" = 0;

-- 7. Table size
\echo ''
\echo '[7] PriceHistory table size on disk:'
SELECT
  pg_size_pretty(pg_total_relation_size('"PriceHistory"')) AS total_size,
  pg_size_pretty(pg_relation_size('"PriceHistory"'))        AS table_size,
  pg_size_pretty(pg_indexes_size('"PriceHistory"'))         AS indexes_size;

\echo ''
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  Preflight complete. Review output before proceeding.'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
