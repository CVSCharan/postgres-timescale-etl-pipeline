import { Client } from 'pg';
import fs from 'fs';
import path from 'path';
import { logger } from '../src/logger';

async function runSqlFile(dsn: string, filePath: string) {
  const client = new Client({ connectionString: dsn });
  await client.connect();

  const sql = fs.readFileSync(path.resolve(filePath), 'utf8');
  
  // Split by semicolon and filter out psql meta-commands and comments
  const statements = sql
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0)
    .map(s => s.split('\n').filter(line => !line.trim().startsWith('\\') && !line.trim().startsWith('--')).join('\n'))
    .filter(s => s.trim().length > 0);

  for (const statement of statements) {
    try {
      await client.query(statement);
    } catch (err) {
      // Ignore "already exists" errors for setup
      if (!(err as any).message.includes('already exists')) {
        logger.error(`Error executing statement: ${statement.slice(0, 50)}...`);
        logger.error((err as Error).message);
      }
    }
  }

  await client.end();
}

const dsn = process.argv[2];
const file = process.argv[3];

if (!dsn || !file) {
  console.error("Usage: bun run scripts/run-sql.ts <DSN> <SQL_FILE>");
  process.exit(1);
}

runSqlFile(dsn, file).catch(err => {
  console.error(err);
  process.exit(1);
});
