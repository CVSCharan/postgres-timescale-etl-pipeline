// ============================================================
// src/logger.ts — Structured Logging with Chalk
// ============================================================
import chalk from "chalk";

function timestamp(): string {
  return new Date().toISOString().slice(11, 19); // HH:MM:SS
}

export const logger = {
  info(msg: string, ...args: unknown[]) {
    console.log(`${chalk.cyan(`[${timestamp()}]`)} ${msg}`, ...args);
  },

  success(msg: string, ...args: unknown[]) {
    console.log(`${chalk.green(`[${timestamp()}] ✓`)} ${msg}`, ...args);
  },

  warn(msg: string, ...args: unknown[]) {
    console.warn(`${chalk.yellow(`[${timestamp()}] ⚠`)} ${msg}`, ...args);
  },

  error(msg: string, ...args: unknown[]) {
    console.error(`${chalk.red(`[${timestamp()}] ✗`)} ${msg}`, ...args);
  },

  section(title: string) {
    console.log(
      `\n${chalk.bold("━".repeat(60))}\n` +
        `${chalk.bold(`  ${title}`)}\n` +
        `${chalk.bold("━".repeat(60))}`
    );
  },

  table(data: Record<string, string | number>[]) {
    console.table(data);
  },

  summary(label: string, value: string | number) {
    console.log(`  ${chalk.bold(label.padEnd(22))} ${value}`);
  },

  blank() {
    console.log("");
  },

  /** Format a duration in ms to a human-readable string */
  formatDuration(ms: number): string {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return `${mins}m ${secs}s`;
  },

  /** Format a number with commas: 1234567 → "1,234,567" */
  formatNumber(n: number): string {
    return n.toLocaleString("en-US");
  },
};
