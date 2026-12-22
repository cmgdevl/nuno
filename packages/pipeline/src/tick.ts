import { statSync } from "node:fs";
import { eq, gt, sql } from "drizzle-orm";
import { pendingBuyers, resolveFundingTree } from "@nuno/funding";
import { INDEXER_CURSOR, WINDOW_CURSOR, getCursor, indexBlocks, prune, setCursor } from "@nuno/indexer";
import { budgetLevel, incrementalRun, type Budget } from "@nuno/metrics";
import { publishAll, type PublisherEnv } from "@nuno/publisher";
import { AddressBook, MONAD_SECONDS_PER_BLOCK, RpcClient, getBlockNumber, scalar, sqliteSchema as s, type SqlDb } from "@nuno/shared";
import { blocksIn, health } from "./health.js";
import { infrastructure } from "./infra.js";
import { Nansen, type NansenOptions } from "./nansen.js";
import { nansenChecks } from "./nansen-checks.js";

/**
 * One pipeline run (`pnpm tick` locally, `tick.yml` on GitHub Actions). Every step
 * is bounded and cursor-based, so a run that stops early is continued by the next one.
 * Overlap is prevented by the workflow's concurrency group (`tick`, no cancel-in-progress).
 */
export const METRICS_CURSOR = "metrics";
/** Set (block = 1) when the DB file reaches the hard stop: tail stops inserting raw events. */
export const HARD_STOP_FLAG = "storage:hard_stop";
/** Blocks behind the chain after the last run, to tell catching up from falling behind. */
export const BEHIND_CURSOR = "health:behind";

export interface TickSettings {
  logsRange: number;
  backfillDays: number;
  minBuyers: number;
  budget: Budget;
  /**
   * Stop indexing after this long. A time limit, not a block limit: GitHub starts scheduled runs hours
   * apart, and a fixed 8,000 blocks per run left the data two months behind (Oct-Dec 2026).
   */
  indexBudgetMs: number;
  /** Optional cap on blocks per run (tests, debugging). */
  maxBlocksPerRun?: number;
  /** Max new buyers funding-resolved per run (~60 archive calls each incl. hops). */
  maxFundingPerRun: number;
  /** Parallel funding workers (the resolver shares in-flight lookups). Default 6. */
  fundingConcurrency?: number;
  /** Stop starting new buyers after this long, so the run stays inside the Actions timeout. Default 4 min. */
  fundingBudgetMs?: number;
  /** Max snapshots published per run (sequential txs). */
  maxPublishPerRun: number;
  publisher: PublisherEnv | null;
  /** Why `publisher` is null (reported as a warning). */
  publisherOff?: string;
  /** Publish only when the data is at most this many blocks old. Default 1 h. */
  maxPublishLagBlocks?: number;
  nansen: NansenOptions;
  /** Path of the SQLite file (for the size check); undefined for in-memory tests. */
  dbPath?: string;
}

export interface TickDeps {
  logsRpc: RpcClient;
  archiveRpc: RpcClient;
  /** Keeps a copy of the dataset before `reanchor` drops it from the live window. */
  archive?: () => Promise<void>;
}

const SAFE_LAG = 10;
const log = (msg: string) => console.log(msg);

/**
 * After an outage longer than the window, restart the window at the chain head instead of replaying
 * months of blocks. The gap is never indexed, so every token launched before the new start is pruned:
 * its later transfers are unknown and its balances would be wrong. Entities and funding are kept.
 */
export async function reanchor(db: SqlDb, cfg: Pick<TickSettings, "backfillDays" | "minBuyers">, tip: number, archive?: () => Promise<void>) {
  const start = Math.max(1, tip - blocksIn(cfg.backfillDays * 24));
  await archive?.();
  const pruned = await prune(db, { head: start, windowStartBlock: start, minBuyers: cfg.minBuyers, nowMs: Date.now() });
  await setCursor(db, WINDOW_CURSOR, start);
  await setCursor(db, INDEXER_CURSOR, start - 1);
  // updatedAt marks which resolved wallets the metrics have seen: move the block only.
  await db.update(s.cursors).set({ block: start - 1 }).where(eq(s.cursors.name, METRICS_CURSOR));
  return { start, prunedTokens: pruned.prunedTokens };
}

export async function tick(db: SqlDb, cfg: TickSettings, deps: TickDeps): Promise<Record<string, unknown>> {
  const book = new AddressBook(db);
  const { logsRpc, archiveRpc, archive } = deps;
  const out: Record<string, unknown> = {};
  // Per-step wall time (ms), so slow steps show up in the Actions log.
  const timings: Record<string, number> = {};
  let stepStart = Date.now();
  const step = (name: string) => {
    timings[name] = Date.now() - stepStart;
    stepStart = Date.now();
  };
  out.timings = timings;
  const runStartedAt = Date.now();

  const cursor = await getCursor(db, INDEXER_CURSOR);
  if (cursor === null) return { skipped: "no indexer cursor: run the backfill first" };

  // 0. Storage budget first: at the alarm, prune (+ VACUUM) before adding anything.
  const sizeBefore = await dbBytes(db, cfg.dbPath);
  const levelBefore = budgetLevel(sizeBefore, cfg.budget);
  if (levelBefore === "alarm" || levelBefore === "hard_stop") {
    console.error(`[storage] ${levelBefore.toUpperCase()}: DB is ${sizeBefore} bytes; pruning now`);
    out.alarmPrune = await dailyPrune(db, cfg);
  }
  const hardStop = budgetLevel(await dbBytes(db, cfg.dbPath), cfg.budget) === "hard_stop";
  await setCursor(db, HARD_STOP_FLAG, hardStop ? 1 : 0);

  step("storage");
  // 1. Tail (bounded). Skipped at the hard stop; metrics, publishing and the site keep running.
  let head = cursor;
  if (!hardStop) {
    const tip = (await getBlockNumber(logsRpc)) - SAFE_LAG;
    if (tip - head > blocksIn(cfg.backfillDays * 24)) {
      const r = await reanchor(db, cfg, tip, archive);
      log(`[tick] ${tip - head} blocks behind, more than the ${cfg.backfillDays}-day window: window restarted at ${r.start}`);
      out.reanchored = { from: head, ...r };
      head = r.start - 1;
    }
    const to = Math.min(tip, head + (cfg.maxBlocksPerRun ?? Infinity));
    if (to > head) {
      const deadline = Date.now() + cfg.indexBudgetMs;
      const from = head;
      try {
        out.indexed = await indexBlocks({ db, book, logsRpc, logsRange: cfg.logsRange, log }, from + 1, to, () => Date.now() >= deadline);
      } catch (err) {
        // The cursor marks complete chunks only. Keep what this run indexed instead of losing up to 25 min of work.
        if (((await getCursor(db, INDEXER_CURSOR)) ?? from) === from) throw err;
        out.indexError = (err as Error).message.slice(0, 300);
        log(`[tick] indexing stopped early: ${out.indexError as string}`);
      }
      head = (await getCursor(db, INDEXER_CURSOR)) ?? from;
    }
    // Asked again: the chain moves on while a long run indexes.
    out.behindBlocks = Math.max(0, (await getBlockNumber(logsRpc)) - SAFE_LAG - head);
  } else out.hardStop = true;

  step("index");
  // 2. Funding for new buyers (bounded; never-tried first).
  // Parallel and time-boxed: fresh V2 wallet chains can take ~1 min per buyer, and a run killed by
  // the job timeout never reaches "Save DB". Buyers not started stay pending for the next run.
  const buyers = await pendingBuyers({ db, book }, cfg.maxFundingPerRun);
  const fundingDeadline = Date.now() + (cfg.fundingBudgetMs ?? 4 * 60_000);
  let nextBuyer = 0;
  let funded = 0;
  await Promise.all(
    Array.from({ length: Math.min(cfg.fundingConcurrency ?? 6, buyers.length) }, async () => {
      while (nextBuyer < buyers.length && Date.now() < fundingDeadline) {
        const b = buyers[nextBuyer++]!;
        await resolveFundingTree({ db, book, rpc: archiveRpc, log }, b.trader, b.firstBuy - 1, 3);
        funded++;
      }
    }),
  );
  out.funded = funded;

  step("funding");
  // 3. Nansen hub/related-wallet checks (free-plan budget; cached forever). New infrastructure
  // labels feed the incremental run below.
  const nansen = new Nansen(db, book, { ...cfg.nansen, log });
  out.nansen = await nansenChecks(db, book, nansen, log);

  step("nansen");
  // 4. Incremental entities + metrics since the last completed metrics run. "Newly funded" is read
  // from the DB, so a run that failed after funding is picked up next time.
  let mc = (await db.select().from(s.cursors).where(eq(s.cursors.name, METRICS_CURSOR)))[0];
  if (!mc) {
    // No metrics cursor (e.g. right after an older backfill): everything up to `cursor` was covered
    // by the full run, so start from here instead of treating every resolved wallet as new.
    // Stamped with this run's start, so wallets resolved earlier in this run still count as new.
    await db.insert(s.cursors).values({ name: METRICS_CURSOR, block: cursor, updatedAt: runStartedAt });
    mc = (await db.select().from(s.cursors).where(eq(s.cursors.name, METRICS_CURSOR)))[0]!;
  }
  const newlyFunded = (await db.select({ id: s.wallets.id }).from(s.wallets).where(gt(s.wallets.resolvedAt, mc.updatedAt))).map((r) => r.id);
  if (head > mc.block || newlyFunded.length) {
    const run = await incrementalRun({ db, book, rpc: archiveRpc, infrastructure: await infrastructure(db, book), log }, mc.block, head, newlyFunded);
    await setCursor(db, METRICS_CURSOR, head);
    out.metrics = { tokens: run.tokens.length, newlyFunded: newlyFunded.length };
  }

  step("metrics");
  // 5. Publish changed snapshots (bounded; the publisher's policy decides per token).
  const lag = out.behindBlocks as number | undefined;
  if (cfg.publisher && (lag === undefined || lag > (cfg.maxPublishLagBlocks ?? blocksIn(1)))) {
    // The contract stamps publishedAt itself, so old numbers would look fresh to its readers.
    out.publishSkipped = lag === undefined ? "indexing did not run" : `${lag} blocks behind`;
  } else if (cfg.publisher) {
    const results = await publishAll({ db, book, ...cfg.publisher, log, maxPublishes: cfg.maxPublishPerRun });
    out.published = results.filter((r) => r.txHash).length;
    out.publishFailed = results.filter((r) => r.error).length;
  }

  step("publish");
  // 6. Record size, row counts and Nansen credits for this run.
  out.storage = await recordStorage(db, cfg, nansen.spent);
  step("record");
  out.health = health({
    behindBlocks: lag,
    // A restarted window has no comparable earlier lag: judge it from its own starting gap.
    previousBehind: out.reanchored ? blocksIn(cfg.backfillDays * 24) : await getCursor(db, BEHIND_CURSOR),
    hardStop,
    indexError: out.indexError as string | undefined,
    publisherOff: cfg.publisher ? undefined : cfg.publisherOff,
    publishFailed: out.publishFailed as number | undefined,
  });
  if (lag !== undefined) await setCursor(db, BEHIND_CURSOR, lag);
  return out;
}

/** File size of the DB (after a checkpoint), or page bytes for in-memory DBs. */
export async function dbBytes(db: SqlDb, path?: string): Promise<number> {
  if (path) {
    try {
      return statSync(path).size;
    } catch {
      /* not created yet */
    }
  }
  return scalar(db, sql`select page_count * page_size from pragma_page_count(), pragma_page_size()`);
}

const TABLES = ["addresses", "tokens", "curve_trades", "transfers", "dex_swaps", "wallets", "funding_edges", "link_evidence", "entity_members", "token_metrics", "snapshots", "nansen_cache", "labels"];

export async function recordStorage(db: SqlDb, cfg: Pick<TickSettings, "budget" | "dbPath">, nansenCreditsSpent: number) {
  const bytes = await dbBytes(db, cfg.dbPath);
  const rowCounts: Record<string, number> = {};
  for (const t of TABLES) rowCounts[t] = await scalar(db, sql.raw(`select count(*) from ${t}`));
  await db.insert(s.storageStats).values({ at: Date.now(), bytes, rowCounts: JSON.stringify(rowCounts), nansenCreditsSpent });
  return { bytes, level: budgetLevel(bytes, cfg.budget), nansenCreditsSpent };
}

/** Prune tokens outside the window or below MIN_BUYERS and old snapshots, then VACUUM. */
export async function dailyPrune(db: SqlDb, cfg: Pick<TickSettings, "backfillDays" | "minBuyers">): Promise<Record<string, unknown>> {
  const head = (await getCursor(db, INDEXER_CURSOR)) ?? 0;
  const windowStart = Math.max((await getCursor(db, WINDOW_CURSOR)) ?? 0, head - Math.round((cfg.backfillDays * 86_400) / MONAD_SECONDS_PER_BLOCK));
  const r = await prune(db, { head, windowStartBlock: windowStart, minBuyers: cfg.minBuyers, nowMs: Date.now() });
  await db.run(sql`vacuum`);
  return { ...r, vacuumed: true };
}
