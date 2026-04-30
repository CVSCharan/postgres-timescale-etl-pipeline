# Operational Runbook

> Step-by-step guide for executing the PriceHistory → TimescaleDB migration.
> For architecture and code details, see [MIGRATION_STRATEGY.md](./MIGRATION_STRATEGY.md) and [IMPLEMENTATION_GUIDE.md](./IMPLEMENTATION_GUIDE.md).

---

## Prerequisites Checklist

- [ ] **Bun** runtime installed (`curl -fsSL https://bun.sh/install | bash`)
- [ ] (Optional) **psql** client (Internal runner `scripts/run-sql.ts` is used by default)
- [ ] Source PostgreSQL database accessible
- [ ] Target TimescaleDB instance running
- [ ] Docker Desktop (Optional, for local testing)
- [ ] Both connection strings ready (DSN format)

---

## Step-by-Step Execution

### 1. Setup Project

```bash
# Clone / navigate to the project
cd postgres-timescale-etl-pipeline

# Install dependencies
bun install

# Create env file from template
cp .env.example .env
```

Edit `.env` with your actual connection strings:

```env
SOURCE_DATABASE_URL=postgresql://user:pass@localhost:5432/your_source_db
TIMESCALE_DATABASE_URL=postgresql://user:pass@localhost:5433/your_timescale_db
```

### 2. Test Connections

```bash
# Source env
export $(grep -v '^#' .env | xargs)

# Verify source
psql "$SOURCE_DATABASE_URL" -c "SELECT current_database(), COUNT(*) FROM \"PriceHistory\";"

# Verify target
psql "$TIMESCALE_DATABASE_URL" -c "SELECT 1;"
```

### 3. Run Preflight (Source DB Health Check)

```bash
npm run preflight
```

**Review the output:**
- `[1]` Row count — this is your baseline number
- `[2]` Orphaned rows — must be 0
- `[3]` Date range — note the span
- `[4]` Top symbols — verify expected instruments
- `[5]` Intervals — note what timeframes exist
- `[7]` Table size — anticipate target size

### 4. Setup Target (Create Hypertable)

```bash
npm run setup
```

This creates:
- `price_history` hypertable (1-month chunks)
- `price_history_staging` (UNLOGGED, for manual SQL workflows)
- `migration_progress` (resume tracking)

### 5. Dry Run (Preview)

```bash
npm run migrate:dry-run
```

Reviews row counts per month without moving any data. Verify the month list and counts look correct.

### 6. Run Migration

```bash
# Sequential (safest, recommended for first run)
npm run migrate

# OR: parallel (faster, use for large datasets)
bun run src/migrate.ts --concurrency 4

# OR: specific date range
bun run src/migrate.ts --from 2023-01 --to 2024-12

# OR: combine
bun run src/migrate.ts --from 2023-01 --to 2024-12 --concurrency 4
```

### 7. Monitor Progress (Optional — Open Second Terminal)

```bash
export $(grep -v '^#' .env | xargs)
watch -n 5 'psql "$TIMESCALE_DATABASE_URL" -c "
  SELECT month_start, rows_inserted, rows_skipped,
         duration_ms || '\''ms'\'' AS duration
  FROM migration_progress ORDER BY month_start;"'
```

### 8. Validate

```bash
npm run validate
```

All 7 checks must pass:
- ✓ Row Count Match
- ✓ No Duplicates
- ✓ Price Sanity
- ✓ Symbol Coverage
- ✓ Null Distribution (informational)
- ✓ Migration Progress
- ✓ Hypertable Chunks

**If validation fails:** Do NOT proceed. Fix the issue and re-run migration.

### 9. Apply Prisma Schema Migration (Source DB)

**Only after validation passes:**

```bash
npx prisma migrate deploy
```

This modifies the source `PriceHistory` table:
- Adds `symbol` column (backfilled from `Instrument`)
- Changes `Float` → `Decimal(20,4)`
- Swaps surrogate PK for composite PK
- Drops `instrumentId` FK

### 10. Post-Load (Indexes + Compression)

```bash
npm run post-load
```

This creates:
- Covering indexes for query patterns
- TimescaleDB compression (8–12x storage reduction)
- Auto-compression policy (chunks older than 7 days)
- Runs ANALYZE for planner statistics

---

## One-Command Pipeline

If you want to run everything sequentially without manual review:

```bash
npm run pipeline
```

Equivalent to: `preflight → setup → migrate → validate → post-load`

> **Note:** The pipeline does NOT include `prisma migrate deploy` — that must be run manually after validation.

---

## Troubleshooting

### Migration failed midway

The script is **resumable**. Just re-run:

```bash
npm run migrate
```

Completed months (recorded in `migration_progress`) are skipped. Failed months are retried.

### Validation reports missing rows

Check which months have fewer rows than expected:

```bash
psql "$TIMESCALE_DATABASE_URL" -c "
  SELECT month_start, rows_copied, rows_inserted, rows_skipped
  FROM migration_progress
  ORDER BY month_start;"
```

Re-run migration for specific months:

```bash
bun run src/migrate.ts --from 2024-03 --to 2024-03
```

### Target table needs to be reset

```bash
psql "$TIMESCALE_DATABASE_URL" -c "
  DROP TABLE IF EXISTS price_history CASCADE;
  DROP TABLE IF EXISTS price_history_staging;
  DROP TABLE IF EXISTS migration_progress;"
npm run setup    # recreate
npm run migrate  # re-run
```

### Connection timeout during COPY

Increase `connectionTimeoutMillis` in `src/db.ts` (default: 10,000ms).

For very large months (>1M rows per month), consider adding `statement_timeout` to the source pool config:

```typescript
sourcePool = new Pool({
  connectionString: sourceDsn,
  max: 5,
  statement_timeout: 300_000, // 5 minutes
});
```

---

## Post-Migration: Incremental Loads

After the initial migration, load new data incrementally:

```bash
# Load current month (safe to run repeatedly — duplicates are skipped)
bun run src/migrate.ts --from $(date +%Y-%m) --to $(date +%Y-%m)
```

Automate with cron:

```bash
# Nightly at 2 AM
0 2 * * * cd /path/to/repo && export $(grep -v '^#' .env | xargs) && bun run src/migrate.ts --from $(date +\%Y-\%m) --to $(date +\%Y-\%m) >> /var/log/etl-pipeline.log 2>&1
```

## Local Testing with Docker

A `docker-compose.yml` is provided to spin up test databases instantly.

```bash
# 1. Start containers
docker compose up -d

# 2. Run a small batch test (Seeds ~10k rows + migrates)
npm run test:small

# 3. Run a medium batch test (Seeds ~100k rows + migrates)
npm run test:medium
```

---

## Quick Reference: npm Scripts

| Command | Description |
|---|---|
| `npm run pipeline` | Run all steps in sequence |
| `npm run test:small` | Benchmark with 10k rows |
| `npm run test:medium` | Benchmark with 100k rows |
| `npm run migrate` | Core ETL process |
| `npm run validate` | Run integrity checks |
| `npm run setup` | Create hypertable + staging |
| `npm run post-load` | Indexes + compression |
