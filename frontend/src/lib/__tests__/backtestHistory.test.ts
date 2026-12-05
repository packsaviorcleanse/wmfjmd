// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/backtestHistory.test.ts —— D-Task 4 纯前端辅助
import { describe, expect, it } from "vitest";
import {
  csvCell,
  filterRunsForBlueprint,
  isLiveSessionRow,
  isValidWindow,
  MAX_COMPARE,
  runFileTag,
  shortRunId,
  statusChipClass,
  toCsv,
  toggleCompareSelection,
  type RunListRow,
} from "../backtestHistory";

describe("filterRunsForBlueprint", () => {
  const rows: RunListRow[] = [
    { run_id: "a", blueprint_id: "bp1", status: "completed", created_ms: 3 },
    { run_id: "b", blueprint_id: "bp2", status: "completed", created_ms: 2 },
    { run_id: "c", blueprint_id: "bp1", status: "running", created_ms: 1 },
  ];

  it("keeps only rows for the given blueprint, preserving server order", () => {
    expect(filterRunsForBlueprint(rows, "bp1")).toEqual([rows[0], rows[2]]);
  });

  it("caps the result at the given limit", () => {
    const many: RunListRow[] = Array.from({ length: 15 }, (_, i) => ({
      run_id: `r${i}`, blueprint_id: "bp1",
    }));
    expect(filterRunsForBlueprint(many, "bp1", 10)).toHaveLength(10);
  });

  it("returns an empty list for a blank blueprint id", () => {
    expect(filterRunsForBlueprint(rows, "")).toEqual([]);
  });
});

describe("isValidWindow", () => {
  it("treats an undefined edge as valid (no manual override yet)", () => {
    expect(isValidWindow(undefined, 100)).toBe(true);
    expect(isValidWindow(100, undefined)).toBe(true);
  });

  it("accepts start <= end", () => {
    expect(isValidWindow(100, 200)).toBe(true);
    expect(isValidWindow(100, 100)).toBe(true);
  });

  it("rejects start > end", () => {
    expect(isValidWindow(200, 100)).toBe(false);
  });
});

describe("toggleCompareSelection", () => {
  it("adds an unselected run", () => {
    expect(toggleCompareSelection([], "a")).toEqual(["a"]);
  });

  it("removes an already-selected run", () => {
    expect(toggleCompareSelection(["a", "b"], "a")).toEqual(["b"]);
  });

  // 扫参：上限 3→4——4 取值的一轮扫参要能整批勾进对比。
  it("accepts a 4th pick and ignores a 5th once the cap (4) is reached", () => {
    expect(toggleCompareSelection(["a", "b", "c"], "d")).toEqual(["a", "b", "c", "d"]);
    expect(toggleCompareSelection(["a", "b", "c", "d"], "e")).toEqual(["a", "b", "c", "d"]);
  });

  it("honors a custom max", () => {
    expect(toggleCompareSelection(["a"], "b", 1)).toEqual(["a"]);
  });
});

describe("shortRunId", () => {
  it("returns short ids unchanged", () => {
    expect(shortRunId("abc123")).toBe("abc123");
  });

  it("truncates long ids to the trailing 6 chars", () => {
    expect(shortRunId("0123456789abcdef")).toBe("…abcdef");
  });
});

describe("statusChipClass", () => {
  it("gives distinct classes for each known status", () => {
    const statuses = ["completed", "failed", "halted", "running", "stopped", "interrupted"];
    const classes = statuses.map((s) => statusChipClass(s));
    expect(new Set(classes).size).toBe(statuses.length);
  });

  // stopped 是操作员的主动决定（liveDesk 同样给 slate 调）——不该落到 unknown 的
  // 灰色兜底里。
  it("colors stopped as a deliberate slate chip, not the unknown fallback", () => {
    expect(statusChipClass("stopped")).toBe("border-slate-500/40 bg-slate-500/10 text-slate-300");
    expect(statusChipClass("stopped")).not.toBe(statusChipClass(undefined));
  });

  it("falls back to a neutral class for unknown/missing status", () => {
    expect(statusChipClass(undefined)).toBe("border-edge bg-bg/40 text-slate-400");
    expect(statusChipClass("weird")).toBe("border-edge bg-bg/40 text-slate-400");
  });
});

// —— missing-UI W2：导出（文件名短 id + CSV 序列化）——
describe("runFileTag", () => {
  it("keeps short ids whole and tails long ones WITHOUT the ellipsis", () => {
    expect(runFileTag("run-1")).toBe("run-1");
    expect(runFileTag("2f0c9a11-8b7e-4d55-9f21-abcdef012345")).toBe("012345");
    // 屏上的短 id 带 …，文件名里不能带——两者刻意分开。
    expect(runFileTag("run-abcdef01")).not.toContain("…");
    expect(shortRunId("run-abcdef01")).toContain("…");
  });
});

describe("csvCell / toCsv", () => {
  it("quotes only the cells that need it and doubles inner quotes", () => {
    expect(csvCell("buy")).toBe("buy");
    expect(csvCell(1.5)).toBe("1.5");
    expect(csvCell("risk,gate")).toBe('"risk,gate"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
  });

  it("renders null/undefined as empty cells, not the words null/undefined", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(toCsv([["a", null], [undefined, 0]])).toBe("a,\n,0");
  });

  it("joins rows into a header-first CSV document", () => {
    expect(toCsv([["ts", "side"], [0, "buy"], [60_000, "sell"]]))
      .toBe("ts,side\n0,buy\n60000,sell");
  });
});

// ── 审计 B（run taxonomy）：实盘会话与回测共用 runs 表 ───────────────────────
// live.py 把每场实盘会话写进同一张 runs 表、带同一个 blueprint_id，列表行也就与回测行
// 完全同形。唯一的判别位是落库 params 的 mode——后端 prune 就是照它跳过实盘行的
// （app.py 的 _is_live_session），而前端此前从不读它。
describe("isLiveSessionRow", () => {
  const row = (params_json?: string | null) => ({ run_id: "r1", params_json });

  it("recognises a live session by params.mode (mirrors _is_live_session)", () => {
    expect(isLiveSessionRow(row('{"mode":"live","inst":"BTC-USDT-SWAP"}'))).toBe(true);
  });

  it("treats a backtest row (no mode / other mode) as not live", () => {
    expect(isLiveSessionRow(row('{"inst":"BTC-USDT-SWAP","start_ms":0}'))).toBe(false);
    expect(isLiveSessionRow(row('{"mode":"backtest"}'))).toBe(false);
  });

  it("defaults to false on a missing, empty or corrupt params_json — half a test is no test", () => {
    expect(isLiveSessionRow(row(undefined))).toBe(false);
    expect(isLiveSessionRow(row(null))).toBe(false);
    expect(isLiveSessionRow(row("   "))).toBe(false);
    expect(isLiveSessionRow(row("{not json"))).toBe(false);
    // 形状不对（数组/标量）同样不下结论。
    expect(isLiveSessionRow(row('["live"]'))).toBe(false);
    expect(isLiveSessionRow(row('"live"'))).toBe(false);
  });
});

// 上限导出（审计 B）：轨上的勾选框要据它把"点了也不生效"的复选框如实禁用。
describe("MAX_COMPARE", () => {
  it("is the cap toggleCompareSelection actually enforces", () => {
    let ids: string[] = [];
    for (let i = 0; i < MAX_COMPARE + 2; i += 1) ids = toggleCompareSelection(ids, `r${i}`);
    expect(ids.length).toBe(MAX_COMPARE);
  });
});
