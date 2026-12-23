"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

function ago(iso: string, now: number): string {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** Older than this is shown as out of date. */
const STALE_MS = 6 * 3_600_000;

/**
 * How old the data is, on every page. The age is that of the last indexed block, not of the page build, and is
 * computed in the browser: it keeps growing when the pipeline or the deploys stop. The dataset switch appears
 * only when a historical set exists.
 */
export function FreshnessBar({
  sourceBlock,
  sourceTime,
  frozen,
  window,
  contrastLabel,
}: {
  sourceBlock: number;
  /** Time of the last indexed block; null when it could not be read at export. */
  sourceTime: string | null;
  /** A finished study: shown with its dates instead of an age. */
  frozen: boolean;
  window: string | null;
  contrastLabel: string | null;
}) {
  const path = usePathname();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const stale = !frozen && (sourceTime === null || (now !== null && now - Date.parse(sourceTime) > STALE_MS));
  const historical = path.startsWith("/contrast");
  return (
    <div className="border-b border-[var(--line)] bg-[var(--surface)]">
      <div className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2 text-xs text-[var(--muted)] sm:px-6 lg:px-8">
        <p className="tabular">
          <span className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle ${stale ? "bg-[var(--unknown)]" : "bg-[var(--organic)]"}`} aria-hidden="true" />
          {frozen ? (
            <>
              <strong className="font-medium text-[var(--text)]">Finished study, no longer updated.</strong> nad.fun tokens launched {window} · data to block{" "}
              <span className="mono text-[var(--text)]">{sourceBlock.toLocaleString("en-US")}</span>
            </>
          ) : (
            <>
          {stale ? <strong className="font-medium text-[var(--text)]">Out of date. </strong> : null}
          Data as of block <span className="mono text-[var(--text)]">{sourceBlock.toLocaleString("en-US")}</span>
          {" · "}
          {sourceTime === null ? (
            "age unknown"
          ) : (
            <time dateTime={sourceTime} title={sourceTime}>{now === null ? sourceTime.slice(0, 16).replace("T", " ") + " UTC" : ago(sourceTime, now)}</time>
          )}
          {window ? <> · window: {window}</> : null}
            </>
          )}
        </p>
        {contrastLabel ? (
          <div role="group" aria-label="Dataset" className="inline-flex rounded-md border border-[var(--line)] p-0.5">
            <Link href="/" aria-current={!historical ? "page" : undefined} className={`rounded px-2.5 py-1 ${!historical ? "bg-[var(--panel)] font-medium text-[var(--text)]" : ""}`}>
              Live (last 7 days)
            </Link>
            <Link href="/contrast/" aria-current={historical ? "page" : undefined} className={`rounded px-2.5 py-1 ${historical ? "bg-[var(--panel)] font-medium text-[var(--text)]" : ""}`}>
              Historical contrast ({contrastLabel})
            </Link>
          </div>
        ) : null}
      </div>
    </div>
  );
}
