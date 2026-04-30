-- ============================================================
-- 01-create-target.sql  (run against TARGET TimescaleDB)
-- Creates the price_history hypertable + staging table
-- ============================================================

\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  SETUP — Target TimescaleDB Instance'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'

-- ── 1. Enable extension ──────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE;

SELECT default_version, installed_version
FROM pg_available_extensions
WHERE name = 'timescaledb';

-- ── 2. Create hypertable ─────────────────────────────────────────────────
-- Matches the Prisma target schema exactly.
-- Column names follow Prisma camelCase convention (quoted).

CREATE TABLE IF NOT EXISTS price_history (
  symbol    TEXT            NOT NULL,
  open      DECIMAL(20, 4),
  high      DECIMAL(20, 4),
  low       DECIMAL(20, 4),
  close     DECIMAL(20, 4),
  volume    INTEGER,
  "ohlcDate" TIMESTAMPTZ   NOT NULL,
  interval  TEXT            NOT NULL,
  PRIMARY KEY (symbol, "ohlcDate", interval)
);

\echo '[✓] price_history table created'

-- ── 3. Convert to hypertable (time-partitioned on ohlcDate) ──────────────
-- chunk_time_interval = 1 month (optimal for daily/hourly financial candles)
-- Aligns with the month-by-month ETL chunk strategy.
SELECT create_hypertable(
  'price_history',
  'ohlcDate',
  chunk_time_interval => INTERVAL '1 month',
  migrate_data        => FALSE,
  if_not_exists       => TRUE
);

\echo '[✓] Hypertable created with 1-month chunk interval'

-- ── 4. Reusable staging table (UNLOGGED = no WAL = max ingest speed) ─────
-- Used by migrate.sh: COPY → staging → INSERT ON CONFLICT DO NOTHING
-- Lives permanently (not per-session) so the shell script can reference it.
-- Truncated per-batch by migrate.sh before each COPY.
DROP TABLE IF EXISTS price_history_staging;

CREATE UNLOGGED TABLE price_history_staging (
  symbol    TEXT            NOT NULL,
  open      DECIMAL(20, 4),
  high      DECIMAL(20, 4),
  low       DECIMAL(20, 4),
  close     DECIMAL(20, 4),
  volume    INTEGER,
  "ohlcDate" TIMESTAMPTZ   NOT NULL,
  interval  TEXT            NOT NULL
);

\echo '[✓] Unlogged staging table created (no WAL overhead)'

-- ── 5. Progress tracking table ───────────────────────────────────────────
-- migrate.sh writes completed months here to enable resume on failure.
CREATE TABLE IF NOT EXISTS migration_progress (
  month_start   DATE        NOT NULL PRIMARY KEY,
  rows_copied   BIGINT      NOT NULL DEFAULT 0,
  rows_inserted BIGINT      NOT NULL DEFAULT 0,
  rows_skipped  BIGINT      NOT NULL DEFAULT 0,
  duration_ms   BIGINT,
  completed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

\echo '[✓] migration_progress tracking table created'

\echo ''
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
\echo '  Target setup complete. Run migrate.sh next.'
\echo '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'
