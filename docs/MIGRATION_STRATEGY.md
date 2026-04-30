# PriceHistory → TimescaleDB Migration Strategy

**Project:** `postgres-timescale-etl-pipeline`
**Last Updated:** 2026-04-30
**Runtime:** TypeScript (Bun) + `pg-copy-streams` + `chalk`
**Status:** Production-Ready (psql-free)

---

## 1. Problem Statement

The existing `PriceHistory` table in the primary PostgreSQL/Prisma database has accumulated **millions of OHLCV candle records** and must be migrated to a dedicated **TimescaleDB** instance for efficient time-series querying, compression, and analytics.

### Three Hard Constraints

| Constraint | Requirement |
|---|---|
| **Speed** | Low downtime window — migration must not block the source application |
| **Deduplication** | Idempotent — re-runs must skip already-migrated rows safely |
| **Data Integrity** | Every row must be validated post-migration (count, price sanity, no dups) |

---

## 2. Schema Delta

### Source Schema (current — Prisma DB)

```prisma
model PriceHistory {
  id           String     @id @default(cuid())   // surrogate PK
  instrumentId String                             // FK to Instrument
  open         Float                              // IEEE 754, lossy
  high         Float
  low          Float
  close        Float
  volume       Int                                // required
  ohlcDate     DateTime
  interval     String
  instrument   Instrument @relation(...)

  @@unique([instrumentId, ohlcDate, interval])
}
```

### Target Schema (TimescaleDB)

```prisma
model PriceHistory {
  symbol   String                          // denormalised — no FK
  open     Decimal?  @db.Decimal(20, 4)   // exact numeric, nullable
  high     Decimal?  @db.Decimal(20, 4)
  low      Decimal?  @db.Decimal(20, 4)
  close    Decimal?  @db.Decimal(20, 4)
  volume   Int?                            // nullable
  ohlcDate DateTime                        // time-series dimension
  interval String

  @@id([symbol, ohlcDate, interval])       // composite PK, no surrogate
}
```

### Why These Changes?

| Change | Rationale |
|---|---|
| FK → denormalised `symbol` | TimescaleDB hypertables are optimised for self-contained rows; JOINs across instances are expensive |
| `Float` → `Decimal(20,4)` | Financial data requires exact fixed-point arithmetic — IEEE 754 has rounding errors at financial precision |
| Nullable OHLCV | Real-world market data feeds sometimes emit partial candles (e.g. volume-only ticks) |
| Composite PK | Eliminates surrogate column, reduces row width, and the PK directly enforces the deduplication constraint |

---

## 3. Architecture

```
┌──────────────────────────────────┐           ┌──────────────────────────────────────┐
│  Source PostgreSQL (Prisma DB)   │           │       Target TimescaleDB             │
│                                  │  COPY     │                                      │
│  PriceHistory (old schema)       │──stream──►│  temp staging table (per-worker)     │
│  + Instrument (for symbol join)  │           │            │                         │
│                                  │           │            ▼                         │
│                                  │           │  INSERT ... ON CONFLICT DO NOTHING   │
│                                  │           │            │                         │
│                                  │           │            ▼                         │
│                                  │           │  price_history (hypertable)          │
└──────────────────────────────────┘           └──────────────────────────────────────┘

                                    Orchestrated by: src/migrate.ts
                                    Protocol: pg-copy-streams (PostgreSQL COPY wire protocol)
                                    SQL Runner: scripts/run-sql.ts (Internal JS runner, psql-free)
```

### Why TypeScript + `pg-copy-streams`?

The ETL engine uses PostgreSQL's native **COPY protocol** via the `pg-copy-streams` library. This is the same binary wire protocol that `psql \COPY` uses, but wrapped in Node.js/Bun readable/writable streams with proper backpressure.

| Method | Throughput | Cross-Platform | Error Handling |
|---|---|---|---|
| Single-row INSERT | ~5k rows/min | ✅ | ✅ |
| Batch INSERT (10k params) | ~50–100k rows/min | ✅ | ✅ |
| Shell pipe (`psql \| psql`) | ~500k–2M rows/min | ❌ macOS/Windows issues | ❌ Errors swallowed in pipe |
| **`pg-copy-streams` (ours)** | **~500k–2M rows/min** | **✅** | **✅** |

We get the throughput of native COPY with the reliability and portability of a proper application.

### Why a Staging Table?

The COPY protocol cannot apply `ON CONFLICT` logic inline. The staging table decouples:

1. **COPY → staging** — pure speed, no constraints, no WAL (UNLOGGED)
2. **INSERT FROM staging → hypertable** — `ON CONFLICT DO NOTHING` deduplication

Each concurrent worker creates a **session-scoped temp table**, eliminating any race conditions between parallel workers.

---

## 4. Month-by-Month Chunking

### Why Chunk by Month?

| Reason | Detail |
|---|---|
| **Aligns with TimescaleDB** | Hypertable uses 1-month chunk intervals. Each ETL chunk maps to exactly one TimescaleDB chunk |
| **Memory bounded** | Each chunk fits in PostgreSQL's `work_mem` |
| **Resumable** | Completed months are recorded in `migration_progress` — skipped on re-run |
| **Observable** | Per-month progress with row counts, durations, and throughput |
| **Parallelisable** | `--concurrency N` runs N months simultaneously with isolated staging tables |

### Per-Month Pipeline

```
1. CREATE TEMP TABLE staging_YYYY_MM (session-scoped, no race conditions)
2. COPY stream:
     Source → SELECT i.symbol, ph.open::DECIMAL, ... FROM PriceHistory ph
              JOIN Instrument i ON i.id = ph.instrumentId
              WHERE ph.ohlcDate >= 'YYYY-MM-01' AND ph.ohlcDate < 'YYYY-MM+1-01'
     → staging_YYYY_MM (via pg-copy-streams)
3. INSERT INTO price_history
     SELECT * FROM staging_YYYY_MM
     ON CONFLICT (symbol, ohlcDate, interval) DO NOTHING
4. Record progress in migration_progress table
5. DROP TEMP TABLE staging_YYYY_MM
```

---

## 5. Deduplication

### Mechanism: `ON CONFLICT (symbol, ohlcDate, interval) DO NOTHING`

The composite primary key is the single source of truth for uniqueness. Any row that conflicts is silently skipped.

**Idempotency guarantees:**
- Re-running any month inserts 0 rows (all conflict) — zero errors
- Partial failures can be retried without data corruption
- Incremental loads (new data) use the same mechanism

### Why Not UPSERT?

`DO UPDATE` triggers MVCC version churn and is semantically wrong for historical migration where data should not change.

---

## 6. TimescaleDB Hypertable Design

### Time Partitioning

```sql
SELECT create_hypertable(
  'price_history',
  'ohlcDate',
  chunk_time_interval => INTERVAL '1 month'
);
```

### Compression (enabled post-migration)

```sql
ALTER TABLE price_history SET (
  timescaledb.compress,
  timescaledb.compress_orderby   = '"ohlcDate" DESC',
  timescaledb.compress_segmentby = 'symbol, interval'
);
```

- **`compress_segmentby`**: Rows for same symbol+interval stored together
- **`compress_orderby`**: Newest-first within segment
- **Expected compression**: 8–12× on OHLCV data

### Index Strategy

| Index | Columns | Query Pattern |
|---|---|---|
| PRIMARY KEY | `(symbol, ohlcDate, interval)` | Point lookups, dedup |
| `idx_ph_symbol_interval_date` | `(symbol, interval, ohlcDate DESC)` | Range scans per symbol+interval |
| `idx_ph_date_desc` | `(ohlcDate DESC)` | Latest candle queries |
| `idx_ph_date_brin` | BRIN on `ohlcDate` | Large-range analytics |

---

## 7. Execution Phases

### Phase Order (Critical)

The ETL reads from the **old schema** (with `instrumentId`). The Prisma migration that drops `instrumentId` must run **after** the ETL completes.

```
Phase 0: npm run preflight      → Source DB health checks
Phase 1: npm run setup          → Create hypertable + staging + progress table
Phase 2: npm run migrate        → COPY stream ETL (bulk of time)
Phase 3: npm run validate       → 7 programmatic integrity assertions
Phase 4: npx prisma migrate     → ALTER source schema (runs LAST)
Phase 5: npm run post-load      → Indexes + compression + ANALYZE
```

### Timeline Estimates

| Volume | Sequential | 4x Concurrent |
|---|---|---|
| 1M rows | ~2 min | ~40s |
| 5M rows | ~8 min | ~2 min |
| 20M rows | ~30 min | ~8 min |
| 50M rows | ~1.5 hr | ~25 min |

---

## 8. Validation (7 Assertions)

`npm run validate` (or `bun run src/validate.ts`) runs these programmatic checks:

| # | Check | Pass Criteria |
|---|---|---|
| 1 | Row Count Match | `target >= source` |
| 2 | No Duplicates | 0 duplicate composite keys |
| 3 | Price Sanity | 0 violations (`high >= low`, no negatives) |
| 4 | Symbol Coverage | All source symbols present in target |
| 5 | Null Distribution | Informational (nulls are valid in target schema) |
| 6 | Migration Progress | All months recorded in progress table |
| 7 | Hypertable Chunks | At least 1 TimescaleDB chunk exists |

**Exit code 1** if any non-informational check fails — CI/CD friendly.

---

## 9. Rollback Plan

The source database is **never modified** until Phase 4 (Prisma migration).

| Phase | Rollback Action |
|---|---|
| Phase 0–3 (ETL) | `DROP TABLE price_history CASCADE;` on TimescaleDB — zero source impact |
| Phase 4 (Prisma) | Reverse migration SQL (add back `id`, `instrumentId`, re-add FK) |
| Phase 5 (post-load) | No data impact; just remove indexes/policies |

---

## 10. Operational Runbook

### First-Time Setup

```bash
# Install
bun install

# Configure
cp .env.example .env
# Edit .env: set SOURCE_DATABASE_URL and TIMESCALE_DATABASE_URL

# Test connections
psql "$SOURCE_DATABASE_URL" -c "SELECT 1;"
psql "$TIMESCALE_DATABASE_URL" -c "SELECT 1;"
```

### Running the Pipeline

```bash
# Full automated pipeline
npm run pipeline

# Or step-by-step with manual review between each phase:
npm run preflight        # Review output
npm run setup            # Creates tables
npm run migrate:dry-run  # Preview row counts
npm run migrate          # Full migration
npm run validate         # Must all pass
npm run post-load        # Indexes + compression
```

### Monitoring Progress

```bash
# In a separate terminal — watch migration progress
watch -n 5 'psql "$TIMESCALE_DATABASE_URL" -c "
  SELECT month_start, rows_inserted, rows_skipped,
         duration_ms || '\''ms'\'' AS duration
  FROM migration_progress ORDER BY month_start;"'
```

### Incremental / Future Loads

```bash
# Load only current month (safe to run at any frequency)
bun run src/migrate.ts --from $(date +%Y-%m) --to $(date +%Y-%m)
```

---

## 11. Key Files Reference

| File | Purpose | Run Against |
|---|---|---|
| `src/migrate.ts` | Core ETL — COPY stream + deduplication | Both DBs |
| `src/validate.ts` | Programmatic integrity checks (7 assertions) | Both DBs |
| `src/config.ts` | Environment + CLI configuration | — |
| `src/logger.ts` | Structured logging | — |
| `src/db.ts` | Connection pool management | — |
| `sql/00-preflight.sql` | Source DB health checks | Source |
| `sql/01-create-target.sql` | Hypertable + staging setup | Target |
| `sql/03-validate.sql` | SQL-based validation (manual) | Target |
| `sql/04-post-load.sql` | Indexes, compression, policies | Target |
| `prisma/migrations/.../migration.sql` | Source schema refactor | Source |
