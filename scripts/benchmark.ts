import { Client } from 'pg';
import { randomUUID } from 'crypto';
import { logger } from '../src/logger';

const SOURCE_DB = process.env.SOURCE_DATABASE_URL || "postgresql://user:password@localhost:5434/source_db";

async function benchmarkSeed(rowsPerInstrument: number, instrumentCount: number = 5) {
  const client = new Client({ connectionString: SOURCE_DB });
  await client.connect();

  logger.section(`Benchmarking Seed: ${rowsPerInstrument * instrumentCount} rows`);

  // Ensure tables exist
  await client.query(`
    CREATE TABLE IF NOT EXISTS "Instrument" (
      "id" TEXT PRIMARY KEY,
      "symbol" TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS "PriceHistory" (
      "id" TEXT PRIMARY KEY,
      "instrumentId" TEXT NOT NULL REFERENCES "Instrument"("id"),
      "open" DOUBLE PRECISION NOT NULL,
      "high" DOUBLE PRECISION NOT NULL,
      "low" DOUBLE PRECISION NOT NULL,
      "close" DOUBLE PRECISION NOT NULL,
      "volume" INTEGER NOT NULL,
      "ohlcDate" TIMESTAMPTZ NOT NULL,
      "interval" TEXT NOT NULL,
      UNIQUE("instrumentId", "ohlcDate", "interval")
    );
  `);

  await client.query(`TRUNCATE "PriceHistory", "Instrument" CASCADE;`);

  const instruments = Array.from({ length: instrumentCount }).map((_, i) => ({
    id: randomUUID(),
    symbol: `TEST_${i}`
  }));

  for (const inst of instruments) {
    await client.query(`INSERT INTO "Instrument" ("id", "symbol") VALUES ($1, $2)`, [inst.id, inst.symbol]);
  }

  const startDate = new Date('2010-01-01T00:00:00Z');
  
  await client.query("BEGIN");
  let totalSeeded = 0;

  for (const inst of instruments) {
    let currentPrice = 100;
    for (let i = 0; i < rowsPerInstrument; i++) {
      const date = new Date(startDate);
      date.setUTCMinutes(date.getUTCMinutes() + i); // 1-minute intervals to stack lots of rows

      const open = currentPrice;
      const high = open * 1.01;
      const low = open * 0.99;
      const close = open;
      const volume = 1000;

      await client.query(
        `INSERT INTO "PriceHistory" ("id", "instrumentId", "open", "high", "low", "close", "volume", "ohlcDate", "interval")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), inst.id, open, high, low, close, volume, date, '1m']
      );
      totalSeeded++;
      
      if (totalSeeded % 10000 === 0) {
        logger.info(`Seeded ${totalSeeded} rows...`);
      }
    }
  }

  await client.query("COMMIT");
  logger.success(`Seeded ${totalSeeded} rows for benchmarking.`);
  await client.end();
}

const size = process.argv[2] || 'small';
const rows = size === 'medium' ? 20000 : 2000; // rows per instrument (5 instruments total)

benchmarkSeed(rows).catch(err => {
  logger.error("Benchmark seeding failed", err);
  process.exit(1);
});
