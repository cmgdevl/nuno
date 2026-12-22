import { budgetFromEnv } from "@nuno/metrics";
import { publisherFromEnv } from "@nuno/publisher/env";
import { config } from "@nuno/shared/node";
import type { TickSettings } from "./tick.js";

function num(name: string, fallback: number): number {
  const v = process.env[name]?.trim();
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got "${v}"`);
  return n;
}

/** Like `num`, but 0 is allowed (0 disables the rule). */
function nonNegative(name: string, fallback: number): number {
  const v = process.env[name]?.trim();
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${v}"`);
  return n;
}

/** Pipeline settings from env (GitHub Actions secrets/vars or a local .env). Secrets are never logged. */
export function settingsFromEnv(): TickSettings {
  // Falls back to deployments/monad-testnet.json, so an unset NUNO_FEED_ADDRESS cannot stop publishing unnoticed.
  const pub = publisherFromEnv();
  return {
    logsRange: config.logsRange,
    backfillDays: config.backfillDays,
    // Rule 5 is off (0) while storage is far under target: nad.fun tokens have 2-8 buyers and the
    // low-buyer tokens are the operator's, so pruning them deletes the evidence (user decision 2026-10-11).
    minBuyers: nonNegative("MIN_BUYERS", 0),
    budget: budgetFromEnv(process.env),
    indexBudgetMs: num("TICK_INDEX_SECONDS", 1_500) * 1000,
    maxBlocksPerRun: process.env.TICK_MAX_BLOCKS?.trim() ? num("TICK_MAX_BLOCKS", 1) : undefined,
    maxFundingPerRun: num("TICK_MAX_FUNDING", 25),
    fundingConcurrency: num("FUNDING_CONCURRENCY", 6),
    // Started funding trees run to completion after the deadline, so leave headroom in the job timeout.
    fundingBudgetMs: num("TICK_FUNDING_SECONDS", 240) * 1000,
    maxPublishPerRun: num("TICK_MAX_PUBLISH", 20),
    publisher: pub.env,
    publisherOff: pub.env ? undefined : pub.reason,
    nansen: { apiKey: process.env.NANSEN_API_KEY?.trim() || undefined, reserve: num("NANSEN_RESERVE", 3), maxCalls: num("NANSEN_MAX_CALLS_PER_RUN", 5) },
    dbPath: config.localDbPath,
  };
}
