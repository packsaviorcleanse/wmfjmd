// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PaCards } from "../live/PaCards";
import type { PaTrace } from "../../lib/paTrace";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

function render(pa: PaTrace, gateActive = true, lang: "zh" | "en" = "zh") {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(createElement(PaCards, { pa, lang, gateActive })); });
  return container;
}

const PA_LONG: PaTrace = {
  nodeId: "pa", eventIdx: 3,
  diagnosis: {
    cycle_position: "normal_channel", direction: "bullish", diagnosis_confidence: 75,
    detected_patterns: ["wedge"], key_signals: ["higher high"], gate_result: "proceed",
  },
  decision: {
    order_type: "突破单", order_direction: "做多", entry_price: 2010, stop_loss_price: 1990,
    take_profit_price: 2050, reasoning: "顺势通道回调突破", trade_confidence: 70, estimated_win_rate: 55,
  },
  terminal: { outcome: "trade" },
  futureBar: { direction: "bullish", probabilities: { bullish: 55, bearish: 30, neutral: 15 }, unpredictable: false },
  futureCycle: { cycle: "normal_channel", direction: "bullish", probabilities: { normal_channel: 40, broad_channel: 20, trending_tr: 12 }, unpredictable: false },
  strategyFiles: ["上涨通道交易策略.txt"],
  dataGate: null,
};

describe("PaCards", () => {
  it("labels a program-rejected order distinctly from a model wait", () => {
    // 校验层拒单（类别 c）：决策卡必须写明是「程序拒单」而非模型自己想等
    const view = render({
      ...PA_LONG,
      decision: { order_type: "不下单", order_direction: null, entry_price: null,
                  stop_loss_price: null, take_profit_price: null },
      terminal: { outcome: "reject" },
      validation: { category: "c", repairs: [], aliases: [],
                    coercions: ["trade_order_missing_fields→不下单"],
                    violations: ["stop_loss_price"] },
    });
    expect(view.textContent).toContain("程序拒单");
    expect(view.textContent).toContain("stop_loss_price");
  });

  it("labels unparseable model output (category d)", () => {
    const view = render({
      ...PA_LONG,
      decision: { order_type: "不下单", order_direction: null, entry_price: null,
                  stop_loss_price: null, take_profit_price: null },
      validation: { category: "d", repairs: [], aliases: [], coercions: [], violations: [] },
    });
    expect(view.textContent).toContain("模型输出无法解析");
  });

  it("notes silent repairs on an otherwise clean trade", () => {
    const view = render({
      ...PA_LONG,
      validation: { category: null, repairs: ["stage2:truncation_balanced"],
                    aliases: [], coercions: [], violations: [] },
    });
    expect(view.textContent).toContain("程序修复");
    expect(view.textContent).toContain("stage2:truncation_balanced");
  });

  it("shows no validation chip when the output was clean", () => {
    const view = render({
      ...PA_LONG,
      validation: { category: null, repairs: [], aliases: [], coercions: [], violations: [] },
    });
    expect(view.textContent).not.toContain("程序拒单");
    expect(view.textContent).not.toContain("程序修复");
    expect(view.textContent).not.toContain("模型输出无法解析");
  });

  it("renders diagnosis, decision, and future-expectation with a Chinese cycle label", () => {
    const view = render(PA_LONG);
    // 阶段一诊断
    expect(view.textContent).toContain("市场诊断");
    expect(view.textContent).toContain("正常通道");        // cyclePositionLabel(normal_channel, "zh")
    expect(view.textContent).toContain("wedge");
    // 阶段二决策
    expect(view.textContent).toContain("交易决策");
    expect(view.textContent).toContain("突破单");
    expect(view.textContent).toContain("做多");
    expect(view.textContent).toContain("2.00:1");           // R:R = |2050-2010|/|2010-1990|
    expect(view.textContent).toContain("顺势通道回调突破");
    // 未来预期
    expect(view.textContent).toContain("未来走势预期");
    expect(view.textContent).toContain("55%");              // next-bar bullish prob
  });

  // 审计 W2：周期值此前恒中文（CYCLE_ZH 无 EN 对应表）——EN 界面出现「Cycle 微型通道」。
  it("renders English cycle labels in the EN UI (diagnosis value + next-cycle chips)", () => {
    const view = render(PA_LONG, true, "en");
    expect(view.textContent).toContain("Normal channel");   // 诊断卡的周期值
    expect(view.textContent).toContain("Broad channel");    // 下一周期概率 chip
    expect(view.textContent).not.toContain("正常通道");
  });

  it("shows 'unpredictable' when the prediction is unpredictable", () => {
    const view = render({
      ...PA_LONG,
      futureBar: { direction: null, probabilities: null, unpredictable: true },
      futureCycle: { cycle: null, direction: null, probabilities: null, unpredictable: true },
    });
    expect(view.textContent).toContain("不可预测");
  });
});

describe("PaCards data gate (warmup / preflight)", () => {
  // 2026-07-12 用户实测：冷启动预热期，占位阶段卡显示"周期位置 未知"+
  // "模型输出无法解析"——但这两条路径根本没调过模型。闸门期必须端出
  // 真实原因和进度，不许再放占位话术。
  const GATE_BASE: PaTrace = {
    ...PA_LONG,
    diagnosis: {
      cycle_position: "unknown", direction: "neutral",
      detected_patterns: [], key_signals: [],
    },
    decision: {
      order_type: "不下单", order_direction: null, entry_price: null,
      stop_loss_price: null, take_profit_price: null,
      reasoning: "数据闸门未通过（已收盘K线数量 2 根不足 20 根，数据不足以分析。），未调用模型，程序合成观望。",
    },
    futureBar: null, futureCycle: null, validation: null,
  };

  it("renders honest preflight progress instead of the placeholder stage cards", () => {
    const view = render({
      ...GATE_BASE,
      dataGate: { kind: "preflight", failedCheck: "bar_count_lt_20",
                  message: "已收盘K线数量 2 根不足 20 根，数据不足以分析。",
                  barsSeen: 2, barsRequired: 20 },
    });
    expect(view.textContent).toContain("数据闸门");
    expect(view.textContent).toContain("数据不足");
    expect(view.textContent).toContain("已收盘 K 线 2/20 根");
    expect(view.textContent).toContain("未调用模型");
    // 占位话术与假"未知"诊断都不许出现
    expect(view.textContent).not.toContain("模型输出无法解析");
    expect(view.textContent).not.toContain("周期位置");
  });

  it("renders warmup seeding as a normal transient state", () => {
    const view = render({
      ...GATE_BASE,
      dataGate: { kind: "warmup", failedCheck: null, message: null,
                  barsSeen: 12, barsRequired: 20 },
    });
    expect(view.textContent).toContain("预热播种中");
    expect(view.textContent).toContain("已收盘 K 线 12/20 根");
    expect(view.textContent).not.toContain("模型输出无法解析");
  });

  it("switches to 'warmup complete' once seeding meets the requirement", () => {
    // 播种 30 根 ≥ 需求 20 根、但首根实时棒还没收盘：写"播种中 30/20"是
    // 另一种失真——必须切换成"预热完成 · 等待首根实时收盘"。
    const view = render({
      ...GATE_BASE,
      dataGate: { kind: "warmup", failedCheck: null, message: null,
                  barsSeen: 30, barsRequired: 20 },
    });
    expect(view.textContent).toContain("预热完成");
    expect(view.textContent).toContain("已播种 30 根历史 K 线");
    expect(view.textContent).not.toContain("30/20");
  });

  it("hides the count progress for non-count preflight failures", () => {
    // 坏 OHLC / 指标 NaN：bars_seen 可能已 ≥ required，显示"25/20 达标即分析"
    // 自相矛盾——真实原因走 message，计数一律不出。
    const view = render({
      ...GATE_BASE,
      dataGate: { kind: "preflight", failedCheck: "indicators_all_nan",
                  message: "EMA20/ATR14 全为 NaN，指标未预热。",
                  barsSeen: 25, barsRequired: 20 },
    });
    expect(view.textContent).toContain("数据不足");
    expect(view.textContent).toContain("EMA20/ATR14 全为 NaN");
    expect(view.textContent).not.toContain("25/20");
    expect(view.textContent).not.toContain("已收盘 K 线");
  });

  it("drops the auto-analyze promise once the session has ended", () => {
    // 终态会话（gateActive=false）：不能再承诺"数据达标后自动开始分析"。
    const view = render({
      ...GATE_BASE,
      dataGate: { kind: "preflight", failedCheck: "bar_count_lt_20",
                  message: "已收盘K线数量 5 根不足 20 根。", barsSeen: 5, barsRequired: 20 },
    }, /* gateActive */ false);
    expect(view.textContent).toContain("会话已在数据闸门处结束");
    expect(view.textContent).not.toContain("自动开始两阶段分析");
    expect(view.textContent).not.toContain("自动开始");
  });

  it("keeps the full stage cards when there is no data gate", () => {
    const view = render(PA_LONG);
    expect(view.textContent).not.toContain("数据闸门");
    expect(view.textContent).toContain("市场诊断");
  });
});
