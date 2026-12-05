// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/backtestCompare.test.ts —— D-Task 3 纯前端对比辅助
import { describe, expect, it } from "vitest";
import {
  diffMetrics,
  extractMetrics,
  fmtMetric,
  fmtMetricValue,
  windowPreset,
  type RunMetrics,
} from "../backtestCompare";

describe("extractMetrics", () => {
  it("reads the real PaperBroker summary keys and renames max_drawdown/num_trades", () => {
    const report = {
      summary: {
        net_pnl: 3383.4956,
        return_pct: 33.8,
        max_drawdown: 0.12,
        num_trades: 42,
        win_rate: 0.55,
        profit_factor: 1.8,
        halted: false,
        halt_reason: "",
      },
    };
    expect(extractMetrics(report)).toEqual({
      net_pnl: 3383.4956,
      return_pct: 33.8,
      max_dd: 0.12,
      trades: 42,
      win_rate: 0.55,
      profit_factor: 1.8,
      slippage_bps: undefined,
    });
  });

  it("carries slippage_bps through once the backend adds it to summary", () => {
    expect(extractMetrics({ summary: { slippage_bps: 5 } }).slippage_bps).toBe(5);
  });

  it("returns all-undefined metrics when summary is absent from the report", () => {
    expect(extractMetrics({})).toEqual({
      net_pnl: undefined,
      return_pct: undefined,
      max_dd: undefined,
      trades: undefined,
      win_rate: undefined,
      profit_factor: undefined,
      slippage_bps: undefined,
    });
  });

  it("returns all-undefined metrics for a null report (still running / no report yet)", () => {
    expect(extractMetrics(null)).toEqual({
      net_pnl: undefined,
      return_pct: undefined,
      max_dd: undefined,
      trades: undefined,
      win_rate: undefined,
      profit_factor: undefined,
      slippage_bps: undefined,
    });
  });

  it("treats non-numeric or sanitized-inf (null) summary values as undefined, not zero", () => {
    const report = { summary: { net_pnl: "n/a", profit_factor: null, num_trades: 3 } };
    expect(extractMetrics(report)).toMatchObject({
      net_pnl: undefined,
      profit_factor: undefined,
      trades: 3,
    });
  });
});

describe("diffMetrics", () => {
  it("computes base/other/delta for every metric when both sides are present", () => {
    const base: RunMetrics = { net_pnl: 100, trades: 10 };
    const other: RunMetrics = { net_pnl: 150, trades: 8 };
    const diff = diffMetrics(base, other);
    expect(diff.net_pnl).toEqual({ base: 100, other: 150, delta: 50 });
    expect(diff.trades).toEqual({ base: 10, other: 8, delta: -2 });
  });

  it("leaves delta undefined when the base side is missing", () => {
    const diff = diffMetrics({}, { net_pnl: 100 });
    expect(diff.net_pnl).toEqual({ base: undefined, other: 100, delta: undefined });
  });

  it("leaves delta undefined when the other side is missing", () => {
    const diff = diffMetrics({ net_pnl: 100 }, {});
    expect(diff.net_pnl).toEqual({ base: 100, other: undefined, delta: undefined });
  });

  it("covers every RunMetrics key even when both sides are empty", () => {
    const diff = diffMetrics({}, {});
    expect(Object.keys(diff).sort()).toEqual([
      "max_dd",
      "net_pnl",
      "profit_factor",
      "return_pct",
      "slippage_bps",
      "trades",
      "win_rate",
    ]);
    expect(diff.win_rate).toEqual({ base: undefined, other: undefined, delta: undefined });
  });
});

describe("windowPreset", () => {
  const catalog = { start_ms: 0, end_ms: 30 * 86_400_000 };

  it("computes the last 7 days for week", () => {
    expect(windowPreset("week", catalog)).toEqual({
      start_ms: 23 * 86_400_000,
      end_ms: 30 * 86_400_000,
    });
  });

  it("computes the last 30 days for month", () => {
    expect(windowPreset("month", catalog)).toEqual({
      start_ms: 0,
      end_ms: 30 * 86_400_000,
    });
  });

  it("returns the full catalog span for all", () => {
    expect(windowPreset("all", catalog)).toEqual({
      start_ms: 0,
      end_ms: 30 * 86_400_000,
    });
  });

  it("clamps the week start to catalog.start_ms when the catalog is shorter than 7 days", () => {
    const shortCatalog = { start_ms: 1_000_000, end_ms: 1_000_000 + 3 * 86_400_000 };
    expect(windowPreset("week", shortCatalog)).toEqual({
      start_ms: 1_000_000,
      end_ms: 1_000_000 + 3 * 86_400_000,
    });
  });

  it("clamps the month start to catalog.start_ms when the catalog is shorter than 30 days", () => {
    const shortCatalog = { start_ms: 1_000_000, end_ms: 1_000_000 + 3 * 86_400_000 };
    expect(windowPreset("month", shortCatalog)).toEqual({
      start_ms: 1_000_000,
      end_ms: 1_000_000 + 3 * 86_400_000,
    });
  });
});

describe("fmtMetric", () => {
  it("renders an em dash for undefined", () => {
    expect(fmtMetric(undefined)).toBe("—");
  });

  it("renders zero bare", () => {
    expect(fmtMetric(0)).toBe("0");
  });

  it("keeps full 4dp precision without trailing-zero padding", () => {
    expect(fmtMetric(3383.4956)).toBe("3383.4956");
  });

  it("renders integers bare, no trailing .0000", () => {
    expect(fmtMetric(42)).toBe("42");
  });

  it("renders negative values", () => {
    expect(fmtMetric(-510.14)).toBe("-510.14");
  });

  it("trims trailing zeros produced by rounding", () => {
    expect(fmtMetric(1.5)).toBe("1.5");
    expect(fmtMetric(0.1)).toBe("0.1");
  });
});

// Fix E2：win_rate 在 summary 里是 0–1 小数，展示侧必须转百分比——0.5 渲染成
// "50.0%" 而非裸分数；其余指标格式原封不动走 fmtMetric。
describe("fmtMetricValue", () => {
  it("renders win_rate as a percentage (0.5 → 50.0%)", () => {
    expect(fmtMetricValue("win_rate", 0.5)).toBe("50.0%");
  });

  it("renders a zero win_rate honestly as 0.0%", () => {
    expect(fmtMetricValue("win_rate", 0)).toBe("0.0%");
  });

  it("renders negative win_rate deltas as signed percentage points", () => {
    expect(fmtMetricValue("win_rate", -0.05)).toBe("-5.0%");
  });

  it("keeps every other metric on the bare fmtMetric format", () => {
    expect(fmtMetricValue("net_pnl", 3383.4956)).toBe("3383.4956");
    expect(fmtMetricValue("trades", 42)).toBe("42");
    expect(fmtMetricValue("return_pct", 1.5)).toBe("1.5");
  });

  it("renders an em dash for undefined regardless of metric", () => {
    expect(fmtMetricValue("win_rate", undefined)).toBe("—");
    expect(fmtMetricValue("net_pnl", undefined)).toBe("—");
  });
});

// ── 审计 B（metric honesty）：max_drawdown 与 win_rate 同为 0–1 比率 ──────────
// PaperBroker.summary() 的 max_drawdown 是 (peak - v) / peak 的比率，而同一份 summary
// 里的 return_pct 早已 ×100 落库。此前只有 win_rate 被转百分比，于是"最大回撤 0.081"
// 与"收益率 % 4.12"并排（两个比率差 100 倍量纲），而 Eval 的 AblationTable /
// LeaderboardTable / FidelityLadder 全都按百分比渲染同一个字段。本文件是 Backtest 对比
// 表/摘要条、对比 CSV 与 Terminal SummaryCards 共用的唯一格式口径——四个消费方一起对上。
describe("fmtMetricValue — max_dd 单位（审计 B）", () => {
  it("renders max_dd as a percentage (0.081 → 8.1%)", () => {
    expect(fmtMetricValue("max_dd", 0.081)).toBe("8.1%");
  });

  it("renders a deeper drawdown and its delta in the same percentage unit", () => {
    expect(fmtMetricValue("max_dd", 0.213)).toBe("21.3%");
    // delta 也走同一条格式（对比表把 diff.delta 交给同一个函数）。
    expect(fmtMetricValue("max_dd", 0.132)).toBe("13.2%");
  });

  it("renders a zero drawdown honestly as 0.0%, not a bare 0", () => {
    expect(fmtMetricValue("max_dd", 0)).toBe("0.0%");
  });

  it("leaves win_rate untouched (no double conversion)", () => {
    expect(fmtMetricValue("win_rate", 0.5)).toBe("50.0%");
  });

  it("still renders an em dash for an absent drawdown", () => {
    expect(fmtMetricValue("max_dd", undefined)).toBe("—");
  });
});
