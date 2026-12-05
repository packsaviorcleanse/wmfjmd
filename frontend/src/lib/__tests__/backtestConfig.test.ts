// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { describe, expect, it } from "vitest";
import {
  buildBacktestRunBody,
  configFromRunParams,
  initialBacktestConfig,
  newSplitGroupId,
  replayCandlesForCursor,
  speedFromPlaybackMs,
  splitWindow,
  SPLIT_RATIOS,
  type BacktestConfig,
  type MarketWindow,
} from "../backtestConfig";
import type { Loom } from "../loom";

const loom: Loom = {
  id: "demo",
  name: "Demo",
  nodes: [{ id: "feed", type: "candle_feed", params: { inst: "SOL-USDT-SWAP", bar: "1m" } }],
  edges: [],
  meta: { demo_start_ms: 1_000, demo_end_ms: 4_000 },
};

const catalog: MarketWindow[] = [
  { inst: "BTC-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 9_000, count: 10 },
  { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 500, end_ms: 5_500, count: 6 },
];

describe("backtest config", () => {
  it("uses the current blueprint feed and demo window when available", () => {
    expect(initialBacktestConfig(loom, catalog)).toMatchObject({
      inst: "SOL-USDT-SWAP",
      bar: "1m",
      start_ms: 1_000,
      end_ms: 4_000,
      cash: 10_000,
      fee_rate: 0.0005,
      speed: "4x",
    });
  });

  it("falls back to the first market catalog window when the blueprint has no demo window", () => {
    const blank: Loom = { id: "blank", name: "Blank", nodes: [], edges: [], meta: {} };

    expect(initialBacktestConfig(blank, catalog)).toMatchObject({
      inst: "BTC-USDT-SWAP",
      bar: "1m",
      start_ms: 0,
      end_ms: 9_000,
    });
  });

  it("builds an explicit run body from the selected backtest controls", () => {
    const config = initialBacktestConfig(loom, catalog);

    expect(buildBacktestRunBody(loom, config, ["risk"])).toMatchObject({
      blueprint: loom,
      inst: "SOL-USDT-SWAP",
      bar: "1m",
      start_ms: 1_000,
      end_ms: 4_000,
      cash: 10_000,
      fee_rate: 0.0005,
      playback_ms: 20,
      ws_wait_ms: 300,
      breakpoints: ["risk"],
      mode: "backtest",
    });
  });

  it("defaults slippage_bps to 0 and forwards a custom value into the run body (D-Task 4)", () => {
    const config = initialBacktestConfig(loom, catalog);
    expect(config.slippage_bps).toBe(0);
    expect(buildBacktestRunBody(loom, config, [])).toMatchObject({ slippage_bps: 0 });

    const withSlippage = { ...config, slippage_bps: 12 };
    expect(buildBacktestRunBody(loom, withSlippage, [])).toMatchObject({ slippage_bps: 12 });
  });

  it("reveals candles up to the active cursor while a run is streaming", () => {
    const candles = [
      { ts: 1, open: 1, high: 2, low: 1, close: 2, volume: 10 },
      { ts: 2, open: 2, high: 3, low: 1, close: 1, volume: 10 },
      { ts: 3, open: 1, high: 4, low: 1, close: 4, volume: 10 },
    ];

    expect(replayCandlesForCursor(candles, undefined)).toHaveLength(3);
    expect(replayCandlesForCursor(candles, 1)).toEqual(candles.slice(0, 2));
    expect(replayCandlesForCursor(candles, 99)).toEqual(candles);
  });
});

// ── F2：按行重跑要还原那条 run 自己的发射配置（不是表单里的当前值）───────────
describe("configFromRunParams (F2 rerun with frozen params)", () => {
  const fallback: BacktestConfig = {
    inst: "BTC-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 9_000,
    cash: 10_000, fee_rate: 0.0005, slippage_bps: 0, speed: "4x",
  };

  it("maps playback_ms back to its speed tier, falling back on unknown values", () => {
    expect(speedFromPlaybackMs(80)).toBe("1x");
    expect(speedFromPlaybackMs(20)).toBe("4x");
    expect(speedFromPlaybackMs(0)).toBe("instant");
    expect(speedFromPlaybackMs(37, "1x")).toBe("1x");
    expect(speedFromPlaybackMs(undefined, "instant")).toBe("instant");
  });

  it("restores every launch field from the stored params, ignoring the current form", () => {
    const cfg = configFromRunParams({
      inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 111, end_ms: 222,
      cash: 777, fee_rate: 0.002, slippage_bps: 9, playback_ms: 80,
      // 非配置字段照旧无视（blueprint 已被后端剔除，breakpoints/mode 由 build 决定）
      mode: "backtest", breakpoints: [],
    }, fallback);
    expect(cfg).toEqual({
      inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 111, end_ms: 222,
      cash: 777, fee_rate: 0.002, slippage_bps: 9, speed: "1x",
    });
    // 回到 POST body 时窗口/成本原样出门。
    expect(buildBacktestRunBody(loom, cfg, [])).toMatchObject({
      inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 111, end_ms: 222,
      cash: 777, fee_rate: 0.002, slippage_bps: 9, playback_ms: 80,
    });
  });

  it("omits the window keys entirely when the run stored none (live-shaped params)", () => {
    const cfg = configFromRunParams({ inst: "SOL-USDT-SWAP", bar: "1m" }, fallback);
    expect(cfg).not.toHaveProperty("start_ms");
    expect(cfg).not.toHaveProperty("end_ms");
    // 缺失的成本项才退回当前表单值——不臆造后端默认。
    expect(cfg).toMatchObject({ cash: 10_000, fee_rate: 0.0005, slippage_bps: 0, speed: "4x" });
  });

  it("falls back field-by-field for an empty/absent params blob — but never invents a window", () => {
    const { start_ms: _s, end_ms: _e, ...windowless } = fallback;
    // 窗口是"这条 run 跑过哪一段"的事实，不是可借用的表单默认——params 没给就不给，
    // 让后端按数据集边界跑，而不是把当前表单的窗口冒充成那条 run 的窗口。
    expect(configFromRunParams(undefined, fallback)).toEqual(windowless);
    expect(configFromRunParams({}, fallback)).toEqual(windowless);
  });
});

// ── Package 3：训练/验证切分的边界算术（发射一对 run 的唯一真源）─────────────
describe("splitWindow (Package 3 train/valid boundary)", () => {
  it("cuts at an exact millisecond: train ends 1ms before valid starts, no bar in both", () => {
    // 70/30 于 [0, 1000]：boundary = 0 + floor(1000*0.7) = 700。
    expect(splitWindow(0, 1_000, 0.7)).toEqual({ trainEnd: 699, validStart: 700 });
    // 边界是**闭合互补**的：两段的毫秒集合无交集、无空隙。
    const s = splitWindow(0, 1_000, 0.7)!;
    expect(s.validStart - s.trainEnd).toBe(1);
  });

  it("honours every offered ratio, anchored on the window's own start", () => {
    expect(splitWindow(1_000, 3_000, 0.5)).toEqual({ trainEnd: 1_999, validStart: 2_000 });
    expect(splitWindow(1_000, 3_000, 0.8)).toEqual({ trainEnd: 2_599, validStart: 2_600 });
    // 三档比例都算得出边界（选择器不会摆一个必然失败的选项）。
    for (const ratio of SPLIT_RATIOS) {
      expect(splitWindow(0, 120_000, ratio)).not.toBeNull();
    }
  });

  it("floors the boundary instead of rounding — the train side never borrows a millisecond", () => {
    // diff=10、ratio=0.7 → 7（不是 7.0000001 也不是 round 到 7）；trainEnd=6。
    expect(splitWindow(0, 10, 0.7)).toEqual({ trainEnd: 6, validStart: 7 });
    // diff=3、ratio=0.5 → floor(1.5)=1。
    expect(splitWindow(0, 3, 0.5)).toEqual({ trainEnd: 0, validStart: 1 });
  });

  it("refuses degenerate windows instead of cutting an empty segment", () => {
    expect(splitWindow(undefined, 1_000, 0.7)).toBeNull();
    expect(splitWindow(0, undefined, 0.7)).toBeNull();
    expect(splitWindow(Number.NaN, 1_000, 0.7)).toBeNull();
    expect(splitWindow(0, Number.POSITIVE_INFINITY, 0.7)).toBeNull();
    // 零长与倒置窗口：无从切分（页面另有 windowInvalid 提示）。
    expect(splitWindow(500, 500, 0.5)).toBeNull();
    expect(splitWindow(900, 100, 0.5)).toBeNull();
    // 太短：1ms 窗口按任何比例都会切出一个空段——回 null，而不是发一对必然零棒的 run。
    expect(splitWindow(0, 1, 0.5)).toBeNull();
    expect(splitWindow(0, 1, 0.7)).toBeNull();
  });
});

describe("buildBacktestRunBody (Package 3 split declaration)", () => {
  const cfg = initialBacktestConfig(loom, catalog);

  it("omits both split keys entirely when no declaration is passed (byte-identical body)", () => {
    const body = buildBacktestRunBody(loom, cfg, []);
    expect(body).not.toHaveProperty("split_role");
    expect(body).not.toHaveProperty("split_group");
  });

  it("puts split_role/split_group into the actual body fields (RunIn drops undeclared keys)", () => {
    const body = buildBacktestRunBody(loom, cfg, [], { role: "valid", group: "sp_abc_123" });
    expect(body).toMatchObject({ split_role: "valid", split_group: "sp_abc_123" });
    // 其余字段一字未改——切分只是多带两个键。
    expect(body).toMatchObject({ inst: "SOL-USDT-SWAP", bar: "1m", mode: "backtest" });
  });
});

describe("newSplitGroupId", () => {
  it("stays inside the [A-Za-z0-9_-] charset and does not repeat", () => {
    const a = newSplitGroupId();
    const b = newSplitGroupId();
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(b).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a).not.toBe(b);
  });
});
