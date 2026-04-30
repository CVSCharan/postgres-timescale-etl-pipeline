import { Client } from 'pg';
import { randomUUID } from 'crypto';

const SOURCE_DB = "postgresql://user:password@localhost:5432/source_db";

async function seed() {
  console.log("Connecting to Source DB...");
  const client = new Client({ connectionString: SOURCE_DB });
  await client.connect();

  console.log("Creating tables (simulating old Prisma schema)...");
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

  console.log("Truncating existing data...");
  await client.query(`TRUNCATE "PriceHistory", "Instrument" CASCADE;`);

  console.log("Seeding Instruments...");
  const instruments = [
    { id: randomUUID(), symbol: 'AAPL' },
    { id: randomUUID(), symbol: 'MSFT' },
    { id: randomUUID(), symbol: 'GOOGL' },
    { id: randomUUID(), symbol: 'AMZN' },
    { id: randomUUID(), symbol: 'TSLA' },
  ];

  for (const inst of instruments) {
    await client.query(
      `INSERT INTO "Instrument" ("id", "symbol") VALUES ($1, $2)`,
      [inst.id, inst.symbol]
    );
  }

  console.log("Seeding PriceHistory (2 years of daily data per instrument)...");
  const startDate = new Date('2022-01-01T00:00:00Z');
  const daysToSeed = 730; // 2 years

  await client.query("BEGIN");
  let rowsSeeded = 0;

  for (const inst of instruments) {
    let currentPrice = 100 + Math.random() * 50;
    for (let i = 0; i < daysToSeed; i++) {
      const date = new Date(startDate);
      date.setUTCDate(date.getUTCDate() + i);

      const open = currentPrice;
      const high = open * (1 + Math.random() * 0.05);
      const low = open * (1 - Math.random() * 0.05);
      const close = low + Math.random() * (high - low);
      const volume = Math.floor(Math.random() * 1000000);
      currentPrice = close;

      await client.query(
        `INSERT INTO "PriceHistory" ("id", "instrumentId", "open", "high", "low", "close", "volume", "ohlcDate", "interval")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [randomUUID(), inst.id, open, high, low, close, volume, date, '1d']
      );
      rowsSeeded++;
    }
  }

  await client.query("COMMIT");
  console.log(`✅ Seeded ${rowsSeeded} historical price records.`);

  await client.end();
}

seed().catch(err => {
  console.error("Seeding failed:", err);
  process.exit(1);
});
