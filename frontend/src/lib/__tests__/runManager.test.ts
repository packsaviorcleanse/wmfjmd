// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/runManager.test.ts —— E-Task 2 并发回测运行的纯状态管理
import { describe, expect, it } from "vitest";
import {
  finishEntry,
  mergeRail,
  pickFocused,
  progressEntry,
  removeEntry,
  startRunEntry,
  type LiveRuns,
} from "../runManager";

describe("startRunEntry", () => {
  it("adds a running entry with the given startedMs and no bar/equity yet", () => {
    const s = startRunEntry({}, "r1", 1000);
    expect(s).toEqual({ r1: { status: "running", startedMs: 1000 } });
  });

  it("does not mutate the input state (fresh object)", () => {
    const s0: LiveRuns = {};
    const s1 = startRunEntry(s0, "r1", 1000);
    expect(s0).toEqual({});
    expect(s1).not.toBe(s0);
  });

  it("adding a second run leaves the first entry untouched", () => {
    const s1 = startRunEntry({}, "r1", 1000);
    const s2 = startRunEntry(s1, "r2", 2000);
    expect(s2).toEqual({
      r1: { status: "running", startedMs: 1000 },
      r2: { status: "running", startedMs: 2000 },
    });
    expect(s1).toEqual({ r1: { status: "running", startedMs: 1000 } });
  });
});

describe("progressEntry", () => {
  it("updates bar and equity on a running entry", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "r1", 42, 10500.5);
    expect(s1).toEqual({ r1: { status: "running", startedMs: 1000, bar: 42, equity: 10500.5 } });
  });

  it("updates bar without equity when equity is omitted", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "r1", 7);
    expect(s1).toEqual({ r1: { status: "running", startedMs: 1000, bar: 7 } });
  });

  it("does not mutate the input state (fresh object)", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "r1", 42, 100);
    expect(s0).toEqual({ r1: { status: "running", startedMs: 1000 } });
    expect(s1).not.toBe(s0);
  });

  it("preserves the last recorded equity when a later frame omits it", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "r1", 5, 100);
    const s2 = progressEntry(s1, "r1", 6);
    expect(s2).toEqual({ r1: { status: "running", startedMs: 1000, bar: 6, equity: 100 } });
  });

  it("still updates equity when a later frame provides an explicit new value", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "r1", 5, 100);
    const s2 = progressEntry(s1, "r1", 6, 250);
    expect(s2).toEqual({ r1: { status: "running", startedMs: 1000, bar: 6, equity: 250 } });
  });

  it("is a no-op (returns the same state) when the id is unknown", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "unknown", 42, 100);
    expect(s1).toBe(s0);
  });

  it("is a no-op (returns the same state) when the entry is no longer running (after finish)", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = finishEntry(s0, "r1", "done");
    const s2 = progressEntry(s1, "r1", 42, 100);
    expect(s2).toBe(s1);
  });
});

describe("finishEntry", () => {
  it("marks a running entry done, preserving bar/equity/startedMs", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = progressEntry(s0, "r1", 42, 100);
    const s2 = finishEntry(s1, "r1", "done");
    expect(s2).toEqual({ r1: { status: "done", startedMs: 1000, bar: 42, equity: 100 } });
  });

  it("marks a running entry error", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = finishEntry(s0, "r1", "error");
    expect(s1).toEqual({ r1: { status: "error", startedMs: 1000 } });
  });

  it("does not mutate the input state (fresh object)", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = finishEntry(s0, "r1", "done");
    expect(s0).toEqual({ r1: { status: "running", startedMs: 1000 } });
    expect(s1).not.toBe(s0);
  });
});

describe("removeEntry", () => {
  it("drops the given id, leaving other entries intact", () => {
    const s0 = startRunEntry(startRunEntry({}, "r1", 1000), "r2", 2000);
    const s1 = removeEntry(s0, "r1");
    expect(s1).toEqual({ r2: { status: "running", startedMs: 2000 } });
  });

  it("does not mutate the input state (fresh object)", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = removeEntry(s0, "r1");
    expect(s0).toEqual({ r1: { status: "running", startedMs: 1000 } });
    expect(s1).not.toBe(s0);
  });

  it("is harmless when the id is unknown", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    const s1 = removeEntry(s0, "unknown");
    expect(s1).toEqual(s0);
  });
});

describe("pickFocused", () => {
  it("returns null when there are no entries", () => {
    expect(pickFocused({})).toBeNull();
  });

  it("returns null when no entry is running (all finished)", () => {
    const s0 = finishEntry(startRunEntry({}, "r1", 1000), "r1", "done");
    expect(pickFocused(s0)).toBeNull();
  });

  it("returns the sole running entry", () => {
    const s0 = startRunEntry({}, "r1", 1000);
    expect(pickFocused(s0)).toBe("r1");
  });

  it("returns the running entry with the max startedMs among several", () => {
    let s: LiveRuns = startRunEntry({}, "r1", 1000);
    s = startRunEntry(s, "r2", 3000);
    s = startRunEntry(s, "r3", 2000);
    expect(pickFocused(s)).toBe("r2");
  });

  it("ignores finished entries even if they started most recently", () => {
    let s: LiveRuns = startRunEntry({}, "r1", 1000);
    s = startRunEntry(s, "r2", 3000);
    s = finishEntry(s, "r2", "done");
    expect(pickFocused(s)).toBe("r1");
  });

  it("tiebreaks by insertion order (last-inserted wins) when startedMs ties — documented, not contractually required", () => {
    let s: LiveRuns = startRunEntry({}, "r1", 1000);
    s = startRunEntry(s, "r2", 1000);
    expect(pickFocused(s)).toBe("r2");
  });
});

describe("mergeRail", () => {
  it("attaches a live entry to a row matched by run_id", () => {
    const rows = [{ run_id: "r1", name: "Run 1" }];
    const live = startRunEntry({}, "r1", 1000);
    const merged = mergeRail(rows, live);
    expect(merged).toEqual([{ run_id: "r1", name: "Run 1", live: { status: "running", startedMs: 1000 } }]);
  });

  it("falls back to matching row.id when run_id is absent", () => {
    const rows = [{ id: "r1", name: "Run 1" }];
    const live = startRunEntry({}, "r1", 1000);
    const merged = mergeRail(rows, live);
    expect(merged[0].live).toEqual({ status: "running", startedMs: 1000 });
  });

  it("prefers run_id over id when both are present", () => {
    const rows = [{ run_id: "r1", id: "other", name: "Run 1" }];
    const live = startRunEntry({}, "r1", 1000);
    const merged = mergeRail(rows, live);
    expect(merged[0].live).toEqual({ status: "running", startedMs: 1000 });
  });

  it("leaves live undefined when no live entry matches the row", () => {
    const rows = [{ run_id: "r1", name: "Run 1" }];
    const merged = mergeRail(rows, {});
    expect(merged[0].live).toBeUndefined();
  });

  it("leaves rows otherwise unchanged (all original fields preserved)", () => {
    const rows = [{ run_id: "r1", name: "Run 1", metrics: { net_pnl: 42 } }];
    const merged = mergeRail(rows, {});
    expect(merged[0].name).toBe("Run 1");
    expect(merged[0].metrics).toEqual({ net_pnl: 42 });
  });

  it("does not mutate the input rows array or its elements", () => {
    const rows = [{ run_id: "r1", name: "Run 1" }];
    const live = startRunEntry({}, "r1", 1000);
    const merged = mergeRail(rows, live);
    expect(rows[0]).toEqual({ run_id: "r1", name: "Run 1" });
    expect(merged).not.toBe(rows);
    expect(merged[0]).not.toBe(rows[0]);
  });

  it("handles multiple rows, matching each independently", () => {
    const rows = [{ run_id: "r1" }, { run_id: "r2" }, { run_id: "r3" }];
    let live: LiveRuns = startRunEntry({}, "r1", 1000);
    live = startRunEntry(live, "r3", 2000);
    const merged = mergeRail(rows, live);
    expect(merged[0].live?.startedMs).toBe(1000);
    expect(merged[1].live).toBeUndefined();
    expect(merged[2].live?.startedMs).toBe(2000);
  });
});

// ── 审计 B（run lifecycle honesty）：断连是第四个终态 ────────────────────────
// socket 掉了不等于 run 失败——后端那条 run 还在照常迭代 candles（bridge.stopped() 只由
// 显式 {"cmd":"stop"} 置真）。此前 onClose 把它记成 error：一条健康的 run 同时被标成
// 失败、又因为轨上只按 running 合成乐观行而整行消失（既停不掉也看不见）。
//
// 审计复审（这段话此前会误导读者，故写清）：**这一组不是那次修复的回归锁**。
// runManager.ts 那半边的改动是纯类型的（`"done" | "error"` → 加上 `"disconnected"`，
// finishEntry 的函数体一字未动；progressEntry / pickFocused 本来就只按
// `status !== "running"` 判断，此前对任意字符串的行为完全相同）。所以：
//  · 把 runManager.ts 外科式回退到修复前，`vitest run` 下这四条照旧全绿——真正抓住它的
//    是 `tsc -b`（项目自己的构建门禁），回退后这个文件本身就报 5 处类型错；
//  · **行为**那半边（onClose 记 disconnected 而不是 error、行上诚实禁用的 停止）由
//    Backtest.test.tsx 的渲染用例锁着（data-disconnected / 不含 "failed" / 停止禁用）。
// 这四条的正向价值仍在：它们钉住 disconnected **在运行时**保留 bar/equity/startedMs、
// 不是 error、会截断 progressEntry、且不被 pickFocused 选中——将来谁在 progressEntry 里
// 给 "error" 开特例、或让 pickFocused 回落到非 running 条目，这里会当场红。
describe("finishEntry — disconnected（审计 B；类型侧由 tsc 锁，行为侧由 Backtest.test.tsx 锁）", () => {
  it("keeps the entry present and non-running, preserving bar/equity/startedMs", () => {
    let s: LiveRuns = startRunEntry({}, "r1", 1000);
    s = progressEntry(s, "r1", 40, 10_123.45);
    const out = finishEntry(s, "r1", "disconnected");
    expect(out.r1).toBeDefined();
    expect(out.r1.status).toBe("disconnected");
    expect(out.r1.bar).toBe(40);
    expect(out.r1.equity).toBe(10_123.45);
    expect(out.r1.startedMs).toBe(1000);
  });

  it("is not labelled as an error (the run may well still be running server-side)", () => {
    const s = finishEntry(startRunEntry({}, "r1", 1000), "r1", "disconnected");
    expect(s.r1.status).not.toBe("error");
  });

  it("stops further progress events (same rule as done/error)", () => {
    const s = finishEntry(startRunEntry({}, "r1", 1000), "r1", "disconnected");
    expect(progressEntry(s, "r1", 99, 1)).toBe(s);
  });

  it("is skipped by pickFocused — a dropped socket feeds nothing", () => {
    let s: LiveRuns = startRunEntry({}, "r1", 1000);
    s = startRunEntry(s, "r2", 2000);
    s = finishEntry(s, "r2", "disconnected");
    expect(pickFocused(s)).toBe("r1");
    expect(pickFocused(finishEntry(s, "r1", "disconnected"))).toBeNull();
  });
});
