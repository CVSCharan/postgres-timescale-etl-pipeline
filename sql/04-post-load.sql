-- ============================================================
-- 04-post-load.sql  (run against TARGET TimescaleDB)
-- Post-migration: additional indexes, compression, and policies.
-- Run AFTER migrate.sh completes and 03-validate.sql passes.
-- ============================================================

\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  POST-LOAD — Indexes + Compression'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'

-- ── 1. Covering indexes for common query patterns ────────────────────────
\echo ''
\echo '[1] Creating covering indexes...'

-- Pattern: fetch all candles for a symbol+interval in a time range
-- e.g. SELECT * FROM price_history WHERE symbol='NIFTY' AND interval='1d' AND ...
CREATE INDEX IF NOT EXISTS idx_ph_symbol_interval_date
  ON price_history (symbol, interval, "ohlcDate" DESC);

-- Pattern: latest candle per symbol (dashboard widgets)
CREATE INDEX IF NOT EXISTS idx_ph_date_desc
  ON price_history ("ohlcDate" DESC);

-- Pattern: range scan by date only (analytics aggregations)
CREATE INDEX IF NOT EXISTS idx_ph_date_brin
  ON price_history USING BRIN ("ohlcDate");

\echo '[✓] Indexes created'

-- ── 2. Enable native TimescaleDB compression ─────────────────────────────
-- compress_segmentby: values stored together per segment (high cardinality)
-- compress_orderby:   sort order within segment (best for time-range scans)
\echo ''
\echo '[2] Enabling TimescaleDB compression...'

ALTER TABLE price_history SET (
  timescaledb.compress,
  timescaledb.compress_orderby   = '"ohlcDate" DESC',
  timescaledb.compress_segmentby = 'symbol, interval'
);

\echo '[✓] Compression policy configured'

-- ── 3. Compress all existing chunks ──────────────────────────────────────
-- This is a blocking operation per chunk but non-blocking overall.
-- Expected compression ratio: 8–12x (OHLCV data compresses extremely well)
\echo ''
\echo '[3] Compressing existing chunks (may take a few minutes)...'

SELECT compress_chunk(format('%I.%I', chunk_schema, chunk_name)::regclass)
FROM timescaledb_information.chunks
WHERE hypertable_name = 'price_history'
  AND is_compressed = FALSE
ORDER BY range_start ASC;

\echo '[✓] All existing chunks compressed'

-- ── 4. Automation policies ───────────────────────────────────────────────
\echo ''
\echo '[4] Adding continuous compression policy...'

-- Auto-compress chunks older than 7 days (runs nightly)
SELECT add_compression_policy(
  'price_history',
  compress_after => INTERVAL '7 days',
  if_not_exists  => TRUE
);

\echo '[✓] Compression policy: chunks older than 7 days auto-compressed'

-- Optional: Uncomment to auto-drop data older than 10 years
-- SELECT add_retention_policy('price_history', INTERVAL '10 years', if_not_exists => TRUE);

-- ── 5. Clean up staging table ────────────────────────────────────────────
\echo ''
\echo '[5] Cleaning up staging table...'
TRUNCATE price_history_staging;
\echo '[✓] Staging table truncated (kept for future incremental loads)'

-- ── 6. Final size report ─────────────────────────────────────────────────
\echo ''
\echo '[6] Final storage report after compression:'
SELECT
  pg_size_pretty(pg_total_relation_size('price_history')) AS total_compressed_size,
  (
    SELECT COUNT(*) FROM timescaledb_information.chunks
    WHERE hypertable_name = 'price_history' AND is_compressed = TRUE
  ) AS compressed_chunks,
  (
    SELECT COUNT(*) FROM timescaledb_information.chunks
    WHERE hypertable_name = 'price_history' AND is_compressed = FALSE
  ) AS uncompressed_chunks;

-- ── 7. Run ANALYZE ───────────────────────────────────────────────────────
\echo ''
\echo '[7] Updating planner statistics...'
ANALYZE price_history;
\echo '[✓] ANALYZE complete'

\echo ''
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  Post-load complete. Migration fully done.'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
