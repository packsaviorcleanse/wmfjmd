// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { describe, expect, it } from "vitest";
import { pickDefaultBlueprint, pickDefaultRun, runDefaultsFromLoom } from "../demoDefaults";
import type { Loom } from "../loom";

// /api/runs is ordered newest-first (created_ms DESC) and does NOT include a report field.
const RUNS = [
  { run_id: "orphan_new", status: "running" },     // newest: a stale orphaned row
  { run_id: "stopped_1", status: "stopped" },
  { run_id: "completed_1", status: "completed" },
  { run_id: "failed_1", status: "failed" },
  { run_id: "completed_2", status: "completed" },
];

describe("pickDefaultRun", () => {
  it("returns null for an empty run list", () => {
    expect(pickDefaultRun([])).toBeNull();
  });

  it("skips a stale running run and picks the newest viewable one", () => {
    // A 'running' row after a hard kill never gets a report -> would render an empty page.
    expect(pickDefaultRun(RUNS)).toBe("stopped_1");
  });

  it("honours a restricted preferred-status list (Eval only evaluates completed runs)", () => {
    expect(pickDefaultRun(RUNS, ["completed"])).toBe("completed_1");
  });

  it("falls back to the newest run when nothing is viewable", () => {
    expect(pickDefaultRun([
      { run_id: "a", status: "running" },
      { run_id: "b", status: "failed" },
    ])).toBe("a");
  });

  it("does not depend on a report field that /api/runs never returns", () => {
    // regression: Eval filtered on `r.status === 'completed' && r.report` -> always empty.
    expect(pickDefaultRun([{ run_id: "c", status: "completed" }], ["completed"])).toBe("c");
  });

  it("treats halted as viewable — a circuit-breaker run carries a full report", () => {
    // halted is a normal-completion sub-state (backtestHistory.ts vocabulary), not a crash.
    expect(pickDefaultRun([
      { run_id: "orphan", status: "running" },
      { run_id: "halted_1", status: "halted" },
      { run_id: "completed_old", status: "completed" },
    ])).toBe("halted_1");
  });
});

describe("demo defaults", () => {
  it("prefers the profitable real OKX SOL smoke-test blueprint", () => {
    const gallery = [
      { id: "ema_cross_v1", name: "EMA Cross", source: "preset" },
      { id: "real_sol_breakout_demo_v1", name: "Real OKX SOL Breakout Demo", source: "preset" },
      { id: "agent_committee_v1", name: "Agent Committee", source: "preset" },
    ];

    expect(pickDefaultBlueprint(gallery)).toBe("real_sol_breakout_demo_v1");
  });

  it("derives run instrument, bar, and demo window from the selected loom", () => {
    const loom: Loom = {
      id: "real_sol_breakout_demo_v1",
      name: "Real SOL",
      nodes: [
        { id: "feed", type: "candle_feed", params: { inst: "SOL-USDT-SWAP", bar: "1m" } },
        { id: "risk", type: "risk_gate", params: {} },
      ],
      edges: [],
      meta: { demo_start_ms: 1782360720000, demo_end_ms: 1782447120000 },
    };

    expect(runDefaultsFromLoom(loom)).toEqual({
      inst: "SOL-USDT-SWAP",
      bar: "1m",
      start_ms: 1782360720000,
      end_ms: 1782447120000,
    });
  });

  it("falls back to the original BTC 1m demo defaults for blank looms", () => {
    expect(runDefaultsFromLoom({ id: "x", name: "x", nodes: [], edges: [], meta: {} }))
      .toEqual({ inst: "BTC-USDT-SWAP", bar: "1m" });
  });
});
