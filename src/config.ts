// ============================================================
// src/config.ts — Environment + CLI Configuration
// ============================================================
import "dotenv/config";

// ── Types ────────────────────────────────────────────────────────────────────
export interface MigrationConfig {
  sourceDsn: string;
  targetDsn: string;
  dryRun: boolean;
  fromMonth: string | null; // YYYY-MM (inclusive), null = auto-detect
  toMonth: string | null; // YYYY-MM (inclusive), null = auto-detect
  concurrency: number; // parallel month workers
}

// ── CLI Argument Parser ──────────────────────────────────────────────────────
function parseArgs(argv: string[]): Partial<MigrationConfig> {
  const args: Partial<MigrationConfig> = {};
  for (let i = 2; i < argv.length; i++) {
    switch (argv[i]) {
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--from":
        args.fromMonth = argv[++i];
        if (!args.fromMonth?.match(/^\d{4}-\d{2}$/)) {
          throw new Error(`Invalid --from format: ${args.fromMonth}. Expected YYYY-MM`);
        }
        break;
      case "--to":
        args.toMonth = argv[++i];
        if (!args.toMonth?.match(/^\d{4}-\d{2}$/)) {
          throw new Error(`Invalid --to format: ${args.toMonth}. Expected YYYY-MM`);
        }
        break;
      case "--concurrency":
        args.concurrency = parseInt(argv[++i], 10);
        if (isNaN(args.concurrency) || args.concurrency < 1) {
          throw new Error(`Invalid --concurrency: must be >= 1`);
        }
        break;
      default:
        throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

// ── Config Loader ────────────────────────────────────────────────────────────
export function loadConfig(): MigrationConfig {
  const sourceDsn = process.env.SOURCE_DATABASE_URL;
  const targetDsn = process.env.TIMESCALE_DATABASE_URL;

  if (!sourceDsn) {
    throw new Error("SOURCE_DATABASE_URL environment variable is required");
  }
  if (!targetDsn) {
    throw new Error("TIMESCALE_DATABASE_URL environment variable is required");
  }

  const cliArgs = parseArgs(process.argv);

  return {
    sourceDsn,
    targetDsn,
    dryRun: cliArgs.dryRun ?? false,
    fromMonth: cliArgs.fromMonth ?? null,
    toMonth: cliArgs.toMonth ?? null,
    concurrency: cliArgs.concurrency ?? 1,
  };
}
