import { MONAD_SECONDS_PER_BLOCK } from "@nuno/shared";

/**
 * Turns one run's result into problems that must be seen. A run can finish "successfully" while the data
 * falls further behind the chain or nothing is published, so tick.yml fails the job on any error here.
 */
export const blocksIn = (hours: number): number => Math.round((hours * 3600) / MONAD_SECONDS_PER_BLOCK);

/** Above this lag after a run, the run reports a problem. */
export const MAX_LAG_HOURS = 6;

export interface HealthInput {
  /** Blocks still missing after this run; undefined when indexing did not run. */
  behindBlocks?: number;
  /** The same number after the previous run; null when unknown. */
  previousBehind: number | null;
  hardStop?: boolean;
  /** Indexing stopped early on this error, after some progress. */
  indexError?: string;
  /** Why publishing is off, when it is. */
  publisherOff?: string;
  publishFailed?: number;
}

export function health(h: HealthInput): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (h.hardStop) errors.push("storage hard stop: no new blocks are indexed");
  if (h.behindBlocks !== undefined && h.behindBlocks > blocksIn(MAX_LAG_HOURS)) {
    const hours = Math.round((h.behindBlocks * MONAD_SECONDS_PER_BLOCK) / 3600);
    const text = `data is ${hours} h behind the chain (${h.behindBlocks} blocks)`;
    // Closing the gap is expected after an outage; standing still or losing ground is a failure.
    if (h.previousBehind !== null && h.behindBlocks < h.previousBehind) warnings.push(`${text}, catching up`);
    else errors.push(`${text} and not catching up`);
  }
  if (h.indexError) warnings.push(`indexing stopped early: ${h.indexError.replace(/\s+/g, " ")}`);
  if (h.publisherOff) warnings.push(`on-chain publishing is off: ${h.publisherOff}`);
  if (h.publishFailed) errors.push(`${h.publishFailed} snapshot(s) failed to publish (check the publisher wallet's balance)`);
  return { errors, warnings };
}
