import type { Loom } from "./loom";

export const PREFERRED_DEMO_BLUEPRINT_ID = "real_sol_breakout_demo_v1";

export type GalleryItem = { id: string; name: string; source: string };
export type RunDefaults = {
  inst: string;
  bar: string;
  start_ms?: number;
  end_ms?: number;
};

export function pickDefaultBlueprint(gallery: GalleryItem[]): string | null {
  return gallery.find((g) => g.id === PREFERRED_DEMO_BLUEPRINT_ID)?.id
    ?? gallery.find((g) => g.source === "preset")?.id
    ?? gallery[0]?.id
    ?? null;
}

export type RunListItem = { run_id: string; status?: string };

/** Runs that actually carry a report, so a page can render something for them.
 * `halted` is a normal-completion sub-state (circuit breaker) with a full report
 * — see backtestHistory.ts's status vocabulary — not a crash. */
export const VIEWABLE_RUN_STATUSES = ["completed", "stopped", "halted"] as const;

/**
 * Choose which run a page should select by default.
 *
 * `/api/runs` is ordered newest-first and **does not include a report field**, so callers
 * must not filter on `run.report`. A run left at `running` by a hard kill never produces a
 * report, and picking it renders an empty page — so prefer the newest *viewable* run and
 * only fall back to the newest overall when nothing is viewable.
 */
export function pickDefaultRun(
  runs: RunListItem[],
  preferred: readonly string[] = VIEWABLE_RUN_STATUSES,
): string | null {
  return runs.find((run) => run.status !== undefined && preferred.includes(run.status))?.run_id
    ?? runs[0]?.run_id
    ?? null;
}

export function runDefaultsFromLoom(loom: Loom): RunDefaults {
  const feed = loom.nodes.find((node) => node.type === "candle_feed");
  const inst = typeof feed?.params.inst === "string"
    ? feed.params.inst
    : "BTC-USDT-SWAP";
  const bar = typeof feed?.params.bar === "string"
    ? feed.params.bar
    : "1m";
  const start = loom.meta?.demo_start_ms;
  const end = loom.meta?.demo_end_ms;
  return {
    inst,
    bar,
    ...(typeof start === "number" ? { start_ms: start } : {}),
    ...(typeof end === "number" ? { end_ms: end } : {}),
  };
}
