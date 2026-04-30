// ============================================================
// src/db.ts — PostgreSQL Connection Pool Management
// ============================================================
import pg from "pg";
import { logger } from "./logger.js";

const { Pool } = pg;

let sourcePool: pg.Pool | null = null;
let targetPool: pg.Pool | null = null;

/**
 * Create and verify connection pools for both source and target databases.
 * Pools are singletons — safe to call multiple times.
 */
export async function createPools(sourceDsn: string, targetDsn: string) {
  // ── Source pool (read-only, optimised for COPY streaming) ──────────────
  sourcePool = new Pool({
    connectionString: sourceDsn,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: "etl-pipeline-source",
  });

  // ── Target pool (write, optimised for COPY + INSERT) ──────────────────
  targetPool = new Pool({
    connectionString: targetDsn,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: "etl-pipeline-target",
  });

  // ── Health check ──────────────────────────────────────────────────────
  try {
    const srcResult = await sourcePool.query("SELECT current_database() AS db, version() AS version");
    logger.success(`Source DB connected: ${srcResult.rows[0].db}`);
  } catch (err) {
    throw new Error(`Source DB connection failed: ${(err as Error).message}`);
  }

  try {
    const tgtResult = await targetPool.query("SELECT current_database() AS db, version() AS version");
    logger.success(`Target DB connected: ${tgtResult.rows[0].db}`);

    // Verify TimescaleDB extension
    const tsCheck = await targetPool.query(
      "SELECT installed_version FROM pg_available_extensions WHERE name = 'timescaledb'"
    );
    if (tsCheck.rows.length === 0 || !tsCheck.rows[0].installed_version) {
      logger.warn("TimescaleDB extension not installed on target. Run sql/01-create-target.sql first.");
    } else {
      logger.success(`TimescaleDB ${tsCheck.rows[0].installed_version} detected`);
    }
  } catch (err) {
    throw new Error(`Target DB connection failed: ${(err as Error).message}`);
  }

  return { source: sourcePool, target: targetPool };
}

/** Get the source connection pool (must call createPools first) */
export function getSourcePool(): pg.Pool {
  if (!sourcePool) throw new Error("Source pool not initialised. Call createPools() first.");
  return sourcePool;
}

/** Get the target connection pool (must call createPools first) */
export function getTargetPool(): pg.Pool {
  if (!targetPool) throw new Error("Target pool not initialised. Call createPools() first.");
  return targetPool;
}

/** Gracefully close all connection pools */
export async function closePools(): Promise<void> {
  const ops: Promise<void>[] = [];
  if (sourcePool) ops.push(sourcePool.end());
  if (targetPool) ops.push(targetPool.end());
  await Promise.all(ops);
  sourcePool = null;
  targetPool = null;
  logger.info("All database connections closed");
}

// ── Graceful shutdown ────────────────────────────────────────────────────────
function handleShutdown(signal: string) {
  logger.warn(`Received ${signal}. Closing connections...`);
  closePools().then(() => process.exit(0));
}

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));
