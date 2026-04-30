-- ============================================================
-- Migration: PriceHistory Refactor
-- Source: id (cuid) + instrumentId (FK) + Float prices
-- Target: composite PK (symbol, ohlcDate, interval) + Decimal prices
--
-- STRATEGY: Non-destructive ADD COLUMN → backfill → ALTER → DROP
-- Safe for production. Run inside a transaction where possible.
-- ============================================================

BEGIN;

-- ── Step 1: Add denormalised symbol column (backfill from Instrument) ──────
ALTER TABLE "PriceHistory"
  ADD COLUMN IF NOT EXISTS "symbol" TEXT;

UPDATE "PriceHistory" ph
SET "symbol" = i."symbol"
FROM "Instrument" i
WHERE ph."instrumentId" = i."id";

-- Verify no nulls before proceeding
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "PriceHistory" WHERE "symbol" IS NULL) THEN
    RAISE EXCEPTION 'Backfill incomplete: some PriceHistory rows have NULL symbol. Aborting.';
  END IF;
END $$;

ALTER TABLE "PriceHistory"
  ALTER COLUMN "symbol" SET NOT NULL;

-- ── Step 2: Migrate Float → Decimal(20,4) ────────────────────────────────
-- Also make nullable to match target schema
ALTER TABLE "PriceHistory"
  ALTER COLUMN "open"   TYPE DECIMAL(20,4) USING "open"::DECIMAL(20,4),
  ALTER COLUMN "high"   TYPE DECIMAL(20,4) USING "high"::DECIMAL(20,4),
  ALTER COLUMN "low"    TYPE DECIMAL(20,4) USING "low"::DECIMAL(20,4),
  ALTER COLUMN "close"  TYPE DECIMAL(20,4) USING "close"::DECIMAL(20,4),
  ALTER COLUMN "open"   DROP NOT NULL,
  ALTER COLUMN "high"   DROP NOT NULL,
  ALTER COLUMN "low"    DROP NOT NULL,
  ALTER COLUMN "close"  DROP NOT NULL,
  ALTER COLUMN "volume" DROP NOT NULL;

-- ── Step 3: Swap primary key ─────────────────────────────────────────────
-- Drop old unique constraint (covers instrumentId, ohlcDate, interval)
ALTER TABLE "PriceHistory"
  DROP CONSTRAINT IF EXISTS "PriceHistory_instrumentId_ohlcDate_interval_key";

-- Drop old surrogate PK
ALTER TABLE "PriceHistory"
  DROP CONSTRAINT IF EXISTS "PriceHistory_pkey";

-- Drop surrogate id column
ALTER TABLE "PriceHistory"
  DROP COLUMN IF EXISTS "id";

-- Add composite PK
ALTER TABLE "PriceHistory"
  ADD CONSTRAINT "PriceHistory_pkey"
  PRIMARY KEY ("symbol", "ohlcDate", "interval");

-- ── Step 4: Drop FK and instrumentId column ──────────────────────────────
ALTER TABLE "PriceHistory"
  DROP CONSTRAINT IF EXISTS "PriceHistory_instrumentId_fkey";

DROP INDEX IF EXISTS "PriceHistory_instrumentId_ohlcDate_idx";

ALTER TABLE "PriceHistory"
  DROP COLUMN IF EXISTS "instrumentId";

-- ── Step 5: Create new covering index ────────────────────────────────────
CREATE INDEX IF NOT EXISTS "PriceHistory_symbol_ohlcDate_idx"
  ON "PriceHistory" ("symbol", "ohlcDate" DESC);

COMMIT;
