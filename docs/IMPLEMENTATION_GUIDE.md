# Implementation Guide

> Developer reference for the `postgres-timescale-etl-pipeline` codebase.
> Read [MIGRATION_STRATEGY.md](./MIGRATION_STRATEGY.md) first for the *why*. This document covers the *how*.

---

## 1. Technology Stack

| Component | Technology | Why |
|---|---|---|
| Runtime | **Bun** (or Node.js 18+) | Fast startup, native TypeScript |
| Language | **TypeScript** | Type safety, cross-platform |
| DB Driver | **pg** (node-postgres) | Industry standard PostgreSQL client |
| COPY Protocol | **pg-copy-streams** | Native COPY wire protocol as Node streams |
| Env Loading | **dotenv** | Loads `.env` into `process.env` |
| Styling | **chalk** | Vibrant, production-ready console logging |

### Why Not Prisma for ETL?

Prisma is excellent for app-level CRUD but adds 3–5x overhead for bulk. No COPY protocol, no streaming, 32k parameter limit per batch. `pg` + `pg-copy-streams` is the correct tool for millions of rows.

---

## 2. Dependency Graph

```
src/migrate.ts ────► src/config.ts ────► dotenv
       │                                    │
       │              src/db.ts ◄───────────┘
       │                │
       ▼                ▼
  pg-copy-streams      pg (Pool)
       │                │
       └───► src/logger.ts

src/validate.ts ───► src/config.ts
       │             src/db.ts
       └──────────►  src/logger.ts
```

`migrate.ts` and `validate.ts` are independent entry points sharing `config`, `db`, and `logger`.

### `scripts/run-sql.ts` — SQL Runner

**Purpose:** Executes `.sql` files using the `pg` driver, removing the need for an external `psql` binary.

**Features:**
- Filters out `psql` meta-commands (lines starting with `\`).
- Strips SQL comments (lines starting with `--`).
- Handles basic statement splitting by `;`.
- Provides graceful error handling for "already exists" DDL errors.

### `scripts/benchmark.ts` — Load Testing

**Purpose:** Generates high-volume mock data for testing the pipeline at scale.

**Parameters:**
- `small`: Seeds ~10,000 rows.
- `medium`: Seeds ~100,000 rows.
- Uses 1-minute intervals to maximize row density per month.

---

## 3. Source Code Walkthrough

### `src/config.ts` — Configuration Layer

Loads env vars + CLI args into a typed `MigrationConfig`:

```typescript
interface MigrationConfig {
  sourceDsn: string;        // SOURCE_DATABASE_URL
  targetDsn: string;        // TIMESCALE_DATABASE_URL
  dryRun: boolean;          // --dry-run
  fromMonth: string | null; // --from YYYY-MM (null = auto-detect)
  toMonth: string | null;   // --to YYYY-MM (null = auto-detect)
  concurrency: number;      // --concurrency N (default: 1)
}
```

**Flow:** `dotenv/config` side-effect → `parseArgs(process.argv)` → `loadConfig()` validates required vars → returns frozen config.

**Design:** CLI args override auto-detected values. `--from 2024-01` takes priority over source DB range.

---

### `src/logger.ts` — Structured Logging

Zero-dependency logger with ANSI colours, timestamps, and formatting:

| Method | Example Output | Use Case |
|---|---|---|
| `logger.info(msg)` | `[14:23:05] Running sequentially...` | Progress |
| `logger.success(msg)` | `[14:23:06] ✓ 2024-01: 50,000 inserted` | Completed step |
| `logger.warn(msg)` | `[14:23:06] ⚠ 3 months skipped` | Non-blocking warning |
| `logger.error(msg)` | `[14:23:06] ✗ Migration failed` | Errors |
| `logger.section(title)` | `━━━ Step 1: Discover Range ━━━` | Phase headers |
| `logger.formatDuration(ms)` | `"2m 34s"` | Human durations |
| `logger.formatNumber(n)` | `"1,234,567"` | Comma-separated |

Uses raw ANSI escape codes — works on macOS, Linux, Windows Terminal, PowerShell.

---

### `src/db.ts` — Connection Pool Management

**Two singleton pools:**

| Pool | Max Connections | Rationale |
|---|---|---|
| Source | 5 | Read-only. Don't starve production app |
| Target | 10 | Write-heavy. Supports concurrent workers |

**Lifecycle:**

```
createPools(src, tgt)  →  health check both  →  verify TimescaleDB extension
getSourcePool()        →  return singleton or throw
getTargetPool()        →  return singleton or throw
closePools()           →  end both pools  →  set null
```

**Graceful shutdown:** SIGINT/SIGTERM caught → `closePools()` → exit 0. Prevents connection leaks on Ctrl+C.

---

### `src/migrate.ts` — Core ETL Engine ⭐

The most important file. Orchestrates the entire migration.

#### Date Utilities (lines 41–60)

Pure JavaScript date arithmetic — **no OS dependency**, no shell, no `date` command:

```typescript
function addMonths(dateStr: string, n: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}
```

#### `discoverDateRange(config)` (lines 63–87)

Queries source for earliest/latest `ohlcDate` via `DATE_TRUNC('month', ...)`. Returns range + total row count. CLI overrides applied here.

#### `getCompletedMonths()` (lines 90–101)

Reads `migration_progress` table → returns `Set<string>` of done months (e.g. `"2024-01"`). Wrapped in try/catch for first-run safety.

#### `migrateMonth(month, dryRun)` (lines 104–231) — The Core Pipeline

**Phase A: Create isolated staging table**

```typescript
const stagingTable = `staging_${month.replace("-", "_")}`;
await targetClient.query(`CREATE TEMP TABLE ... ON COMMIT PRESERVE ROWS`);
```

Each worker gets a session-scoped temp table. Two concurrent workers never conflict.

**Phase B: COPY stream (performance-critical)**

```typescript
const sourceStream = sourceClient.query(copyStreams.to(copyFromQuery));
const targetStream = targetClient.query(copyStreams.from(copyToQuery));
await pipeline(sourceStream, targetStream);
```

How this works:
1. `copyStreams.to()` → source sends `COPY TO STDOUT` → readable stream of CSV rows
2. `copyStreams.from()` → target receives `COPY FROM STDIN` → writable stream accepting CSV
3. `pipeline()` connects them with **automatic backpressure** — if target is slow, source pauses

The COPY query does JOIN + type cast inline:

```sql
SELECT i.symbol, ph.open::DECIMAL(20,4), ...
FROM "PriceHistory" ph
JOIN "Instrument" i ON i.id = ph."instrumentId"
WHERE ph."ohlcDate" >= '2024-01-01' AND ph."ohlcDate" < '2024-02-01'
```

**Phase C: INSERT with deduplication**

```sql
INSERT INTO price_history SELECT * FROM staging_2024_01
ON CONFLICT (symbol, "ohlcDate", interval) DO NOTHING
RETURNING 1
```

CTE with `RETURNING 1` counts actual inserts vs skipped conflicts.

**Phase D: Record progress**

Upserts into `migration_progress`. Enables resume — crashed runs skip completed months.

#### `runMigration()` (lines 234–272) — Concurrency Control

**Bounded parallelism** using `Promise.race`:

```typescript
const executing = new Set<Promise<void>>();
for (const month of pendingMonths) {
  const task = migrateMonth(month, dryRun);
  executing.add(task);
  if (executing.size >= concurrency) await Promise.race(executing);
}
await Promise.all(executing);
```

At most N months in-flight. When one finishes, next starts immediately.

---

### `src/validate.ts` — Data Integrity Assertions

7 independent checks, each returning `{ name, passed, detail }`:

| # | Check | Query | Fail Condition |
|---|---|---|---|
| 1 | Row Count Match | `COUNT(*)` both | `target < source` |
| 2 | No Duplicates | `GROUP BY HAVING > 1` | Any duplicates |
| 3 | Price Sanity | `WHERE high < low OR price < 0` | Any violation |
| 4 | Symbol Coverage | `COUNT(DISTINCT symbol)` both | `target < source` |
| 5 | Null Distribution | `COUNT FILTER (WHERE IS NULL)` | Never (informational) |
| 6 | Migration Progress | `COUNT(*)` migration_progress | 0 months |
| 7 | Hypertable Chunks | `timescaledb_information.chunks` | 0 chunks |

**CI-friendly:** Exits with code 1 on any failure.

---

## 4. SQL Scripts

| Script | Target DB | Purpose |
|---|---|---|
| `00-preflight.sql` | Source | Row count, orphan check, date range, symbol distribution, disk size |
| `01-create-target.sql` | TimescaleDB | Create hypertable (1-month chunks), UNLOGGED staging table, progress table |
| `03-validate.sql` | TimescaleDB | SQL-based validation (complementary to `validate.ts`) |
| `04-post-load.sql` | TimescaleDB | Covering indexes, compression (8–12x), ANALYZE |

---

## 5. Data Flow

```
Phase 0          Phase 1          Phase 2           Phase 3          Phase 4         Phase 5
Preflight        Setup            Migrate           Validate         Schema          Post-load
(Source DB)      (Target DB)      (Both DBs)        (Both DBs)       (Source DB)     (Target DB)

psql 00-pre..    psql 01-cre..    bun migrate.ts    bun validate.ts  prisma migrate  psql 04-post..
     │                │                │                  │               │               │
     ▼                ▼                ▼                  ▼               ▼               ▼
  Validate        Create           Stream data       Assert 7         ALTER TABLE     Indexes +
  source data     hypertable +     month-by-month    integrity        (drop id,       compression
                  staging +        via COPY           checks          instrumentId)
                  progress table   protocol                           Add composite PK
```

---

## 6. Error Handling & Recovery

| Scenario | What Happens | Recovery |
|---|---|---|
| **COPY stream fails mid-transfer** | `pipeline()` throws, temp table dropped, month NOT recorded | Re-run: month retried from scratch |
| **INSERT fails after COPY** | Staging data lost (temp table), progress NOT updated | Re-run: `ON CONFLICT DO NOTHING` skips any partial rows |
| **Connection failure** | `createPools()` health check fails before any data movement | Fix DSN, re-run |
| **Ctrl+C / SIGTERM** | SIGINT handler calls `closePools()`, in-flight aborted, incomplete month not recorded | Re-run: resumes from next incomplete month |
| **Disk full on target** | INSERT fails, month not recorded | Free space, re-run |

---

## 7. Extending the Pipeline

### Add a validation check

1. Write `async function checkFoo(): Promise<CheckResult>` in `validate.ts`
2. Add to `validators` array
3. Done — runs with `npm run validate`

### Migrate another table

1. Copy `sql/01-create-target.sql` → modify DDL for new hypertable
2. Create `src/migrate-quote-ticks.ts` following same pattern
3. Add script: `"migrate:quotes": "bun run src/migrate-quote-ticks.ts"`

### Continuous ingestion (post-migration)

```bash
# Cron: nightly, loads current month, skips existing rows
0 2 * * * cd /path/to/repo && bun run src/migrate.ts --from $(date +%Y-%m) --to $(date +%Y-%m)
```

`ON CONFLICT DO NOTHING` makes this safe at any frequency.
