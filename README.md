# postgres-timescale-etl-pipeline

Production-grade ETL pipeline for migrating **PriceHistory OHLCV data** from a PostgreSQL (Prisma) source database to a **TimescaleDB** hypertable.

Built with TypeScript + `pg-copy-streams` for maximum throughput via PostgreSQL's native COPY protocol.

## Folder Structure

```
postgres-timescale-etl-pipeline/
├── .env.example                          ← Connection string template
├── package.json                          ← npm scripts
├── tsconfig.json                         ← TypeScript config
├── README.md                             ← This file
│
├── docs/
│   ├── MIGRATION_STRATEGY.md             ← Architecture + design decisions
│   ├── IMPLEMENTATION_GUIDE.md           ← Code walkthrough for developers
│   └── RUNBOOK.md                        ← Step-by-step execution guide
│
├── prisma/
│   ├── schema.prisma                     ← Prisma schema (target shape)
│   └── migrations/
│       └── 20260430_price_history_refactor/
│           └── migration.sql             ← Source DB schema migration
│
├── sql/                                  ← Raw SQL scripts (psql)
│   ├── 00-preflight.sql                  ← Source DB health checks
│   ├── 01-create-target.sql              ← TimescaleDB hypertable setup
│   ├── 03-validate.sql                   ← Data integrity validation (SQL)
│   └── 04-post-load.sql                  ← Indexes + compression
│
└── src/                                  ← TypeScript ETL application
    ├── config.ts                         ← Env + CLI arg parsing
    ├── logger.ts                         ← Structured logging
    ├── db.ts                             ← Connection pool management
    ├── migrate.ts                        ← Core ETL: COPY stream pipeline
    └── validate.ts                       ← Programmatic validation runner
```

## Prerequisites

- [Bun](https://bun.sh/) runtime (or Node.js 18+)
- (Optional) PostgreSQL client tools (`psql`) - *Now replaced by internal JS runner*
- Source database with existing `PriceHistory` + `Instrument` tables
- Target TimescaleDB instance with `timescaledb` extension
- (Optional) Docker Desktop for local testing

## Quick Start

```bash
# 1. Install dependencies
bun install

# 2. Copy and fill environment
cp .env.example .env
#    Set SOURCE_DATABASE_URL and TIMESCALE_DATABASE_URL

# 3. Run preflight checks (source DB)
npm run preflight

# 4. Set up TimescaleDB target (hypertable + staging)
npm run setup

# 5. Run migration (resumes on failure, skips duplicates)
npm run migrate

# 6. Validate data integrity
npm run validate

# 7. Apply Prisma schema migration to source DB
npx prisma migrate deploy

# 8. Post-load: indexes + compression
npm run post-load
```

### One-Command Pipeline

```bash
# Runs all steps sequentially (preflight → setup → migrate → validate → post-load)
npm run pipeline
```

## npm Scripts

| Script | Description |
|---|---|
| `npm run preflight` | Source DB health checks (row count, orphans, date range) |
| `npm run setup` | Create TimescaleDB hypertable, staging table, progress table |
| `npm run migrate` | **Core ETL** — COPY stream pipeline with deduplication |
| `npm run migrate:dry-run` | Preview row counts per month without moving data |
| `npm run validate` | Run 7 programmatic data integrity assertions |
| `npm run post-load` | Create indexes, enable compression, run ANALYZE |
| `npm run pipeline` | Run all steps in sequence |
| `npm run test:small` | Seed ~10k rows and run pipeline for local testing |
| `npm run test:medium` | Seed ~100k rows and run pipeline for load testing |
| `npm run typecheck` | TypeScript compilation check |

## CLI Options (migrate)

```bash
# Dry run — count only, no data movement
bun run src/migrate.ts --dry-run

# Concurrent migration (N workers, each with isolated staging table)
bun run src/migrate.ts --concurrency 4

# Migrate a specific date range
bun run src/migrate.ts --from 2023-01 --to 2023-12

# Combine options
bun run src/migrate.ts --from 2024-01 --to 2024-12 --concurrency 4
```

## Performance

| Volume | Sequential | 4x Concurrent |
|---|---|---|
| 1M rows | ~2 min | ~40s |
| 5M rows | ~8 min | ~2 min |
| 20M rows | ~30 min | ~8 min |

## Documentation

| Document | Audience | Contents |
|---|---|---|
| [Migration Strategy](docs/MIGRATION_STRATEGY.md) | Architects, tech leads | Architecture, schema delta, design decisions, hypertable design |
| [Implementation Guide](docs/IMPLEMENTATION_GUIDE.md) | Developers | File-by-file code walkthrough, dependency graph, error handling |
| [Runbook](docs/RUNBOOK.md) | DevOps, operators | Step-by-step execution, monitoring, troubleshooting, cron setup |

