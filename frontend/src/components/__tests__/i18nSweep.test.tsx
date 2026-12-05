// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/i18nSweep.test.tsx —— 审计 W2：硬编码英文清扫
// 此前一批组件把 UI 字面量写死英文，zh 界面混出英文（词典明明在场）。这里为每个
// 转换过的小组件各锁一对 zh/en 断言：zh 界面出中文、en 界面逐字保持既有英文。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import ErrorPanel from "../ErrorPanel";
import TradesTable from "../TradesTable";
import { CommitteeRoleCard } from "../CommitteeRoles";
import { DecisionCycle } from "../live/DecisionCycle";
import { LiveAnalysisCards, LiveBarTape } from "../live";
import { buildLiveBarTape } from "../../lib/liveDesk";
import { setLang } from "../../lib/i18n";
import type { CommitteeRole } from "../../lib/insights";
import type { Fill } from "../CandleChart";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(el: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  setLang("zh");
});

/** 同一元素先 zh 后 en 各渲染一次，返回两份 textContent。 */
function renderBoth(make: () => ReactElement): { zh: string; en: string } {
  setLang("zh");
  const zhView = render(make());
  const zh = zhView.textContent ?? "";
  act(() => { root?.unmount(); });
  container?.remove();
  setLang("en");
  const enView = render(make());
  const en = enView.textContent ?? "";
  return { zh, en };
}

describe("i18n sweep — ErrorPanel", () => {
  it("panel heading follows the UI language", () => {
    const errors = [{ code: "TYPE_MISMATCH", message: "boom" }];
    const { zh, en } = renderBoth(() =>
      createElement(ErrorPanel, { errors, onFocus: vi.fn() }));
    expect(zh).toContain("编译错误");
    expect(zh).not.toContain("compile errors");
    expect(en).toContain("compile errors");
  });
});

describe("i18n sweep — TradesTable", () => {
  it("column headers follow the UI language (fill values stay machine words)", () => {
    const fills: Fill[] = [{ ts: 1_700_000_000_000, side: "buy", qty: 1, price: 2, fee: 0.01, tag: "entry" }];
    const { zh, en } = renderBoth(() => createElement(TradesTable, { fills }));
    for (const h of ["时间", "方向", "数量", "价格", "手续费", "标签"]) expect(zh).toContain(h);
    for (const h of ["time", "side", "qty", "price", "fee", "tag"]) expect(en).toContain(h);
    // 值仍是机器词：买卖方向原样（两种语言一致）。
    expect(zh).toContain("buy");
  });

  it("labels epoch-relative fixture fills without claiming 1970 market evidence", () => {
    const fills: Fill[] = [{ ts: 7_920_000, side: "buy", qty: 1, price: 2, fee: 0.01, tag: "entry" }];
    const { zh, en } = renderBoth(() => createElement(TradesTable, { fills }));
    expect(en).toContain("relative T+2h 12m");
    expect(en).not.toContain("1970");
    expect(zh).not.toContain("1970");
  });
});

describe("i18n sweep — CommitteeRoleCard", () => {
  // 形状推断（inferCommitteeRole）：首=策略师、带 veto=风控官、末=主席。
  const trace: CommitteeRole[] = [
    { side: "long", rationale: "breakout", confidence: 0.8 },
    { veto: false, concern: "spread", confidence: 0.6 },
    { side: "long", rationale: "agree", confidence: 0.7 },
  ];
  const cards = () => createElement("div", null,
    trace.map((role, i) => createElement(CommitteeRoleCard, { key: i, role, idx: i, trace })));

  it("role headers and the veto badge follow the UI language", () => {
    const { zh, en } = renderBoth(cards);
    for (const s of ["策略师", "风控官", "主席", "无否决"]) expect(zh).toContain(s);
    expect(zh).not.toContain("no veto");
    for (const s of ["strategist", "risk officer", "chair", "no veto"]) expect(en).toContain(s);
  });
});

describe("i18n sweep — DecisionCycle", () => {
  const props = (lang: "zh" | "en") => ({
    lang, streaming: false, seal: "idle" as const, barsSeen: 3, hasPaAgent: true,
    barMs: 300_000, candleStateLabel: "x", nextAnalysisLabel: "n", lastAnalysisLabel: "l",
    narrative: { title: "t", body: "b", path: "p", fill: "f" },
  });

  it("the llm-cadence eyebrow follows the UI language", () => {
    const zhView = render(createElement(DecisionCycle, props("zh")));
    expect(zhView.textContent).toContain("LLM 节奏");
    expect(zhView.textContent).not.toContain("llm cadence");
    act(() => { root?.unmount(); });
    container?.remove();
    const enView = render(createElement(DecisionCycle, props("en")));
    expect(enView.textContent).toContain("llm cadence");
  });
});

describe("i18n sweep — LiveBarTape (review leftover)", () => {
  // 当前棒角标此前是硬编码 "current"。
  const candles = [
    { ts: 1_700_000_000_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
    { ts: 1_700_000_300_000, open: 1.5, high: 2.5, low: 1, close: 2, volume: 12 },
  ];
  const rows = buildLiveBarTape(candles, candles[1].ts, 6);

  it("localizes the current-bar corner badge per lang prop", () => {
    const zhView = render(createElement(LiveBarTape, { rows, label: "实时 Bar Tape", lang: "zh" }));
    expect(zhView.textContent).toContain("当前");
    expect(zhView.textContent).not.toContain("current");
    act(() => { root?.unmount(); });
    container?.remove();
    const enView = render(createElement(LiveBarTape, { rows, label: "Live bar tape", lang: "en" }));
    expect(enView.textContent).toContain("current");
  });
});

describe("i18n sweep — LiveAnalysisCards", () => {
  const rows = [{
    event_idx: 1, prompt_hash: "abcdef123456", model: "spark-x1", bar_ts: 1_700_000_000_000,
    input_summary: { recent_candles: [{}, {}], drawdown: 0.01, risk_outputs: {}, reflection_memory: {} },
    output: { market_state: "ranging", confidence: 0.5 },
  }];

  it("evidence grid labels follow the lang prop", () => {
    const zhView = render(createElement(LiveAnalysisCards, { rows, label: "LLM 实时分析", lang: "zh" }));
    for (const s of ["模型", "置信度", "回撤", "提示词", "上下文 2 根"]) {
      expect(zhView.textContent).toContain(s);
    }
    expect(zhView.textContent).not.toContain("ctx 2 bars");
    act(() => { root?.unmount(); });
    container?.remove();
    const enView = render(createElement(LiveAnalysisCards, { rows, label: "LLM live analysis", lang: "en" }));
    for (const s of ["model", "confidence", "dd", "prompt", "ctx 2 bars"]) {
      expect(enView.textContent).toContain(s);
    }
  });

  it("turns raw offline-replay failures into bilingual recovery guidance", () => {
    const failed = [{
      ...rows[0],
      output: {
        market_state: "offline replay miss",
        risk_reason: "No recording found in offline mode",
        suggestion: "Switch to live LLM mode",
      },
    }];
    const zhView = render(createElement(LiveAnalysisCards, { rows: failed, label: "LLM 实时分析", lang: "zh" }));
    expect(zhView.textContent).toContain("离线录制未命中");
    expect(zhView.textContent).toContain("明确切到实时 LLM 后重试");
    expect(zhView.textContent).not.toContain("offline replay miss");
    act(() => { root?.unmount(); });
    container?.remove();
    const enView = render(createElement(LiveAnalysisCards, { rows: failed, label: "LLM live analysis", lang: "en" }));
    expect(enView.textContent).toContain("Offline recording unavailable");
    expect(enView.textContent).toContain("explicitly switch to live LLM and retry");
  });
});
