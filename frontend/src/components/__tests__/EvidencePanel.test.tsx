// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/EvidencePanel.test.tsx
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EvidencePanel } from "../backtest/EvidencePanel";
import { setLang } from "../../lib/i18n";

const mocks = vi.hoisted(() => ({
  getTrace: vi.fn(async (): Promise<unknown[]> => []),
  // W3（E5）：资产指纹随**报告**走，不在 trace 里——本面板自己去取那一份报告
  // （Backtest 页这一轮不动，故不走新 prop）。默认给一份无指纹的报告：指纹行
  // 因此整行不渲染，既有用例的文案断言一字不受影响。
  getRun: vi.fn(async (): Promise<Record<string, unknown>> => ({ report: {} })),
}));
vi.mock("../../lib/api", () => ({ getTrace: mocks.getTrace, getRun: mocks.getRun }));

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
async function waitFor(assertion: () => void) {
  const deadline = Date.now() + 1000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    await act(async () => { await Promise.resolve(); });
    try { assertion(); return; } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  throw lastError;
}
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove(); container = null; root = null;
  mocks.getTrace.mockClear();
  mocks.getRun.mockReset();
  mocks.getRun.mockImplementation(async () => ({ report: {} }));
  setLang("zh");
});

const PA_ROW = {
  event_idx: 5, ts: 5, node_id: "pa",
  inputs: { candle: { ts: 5 } },
  outputs: { signal: { as_of: 5, value: {
    side: "hold",
    node_trace: {
      kind: "pa_two_stage",
      validation: { category: null, repairs: [] },
      payload: {
        diagnosis: { cycle_position: "trading_range", direction: "neutral",
                     detected_patterns: [], key_signals: [] },
        decision: { order_type: "不下单", order_direction: null },
        next_bar_prediction: { direction: "neutral" },
        next_cycle_prediction: { cycle: "trading_range" },
        strategy_files: [],
      },
    },
  } } },
};

const COMMITTEE_ROW = {
  event_idx: 3, ts: 3, node_id: "committee",
  inputs: { candle: { ts: 3 } },
  outputs: { signal: { as_of: 3, value: {
    side: "long", rationale: "trend", confidence: 0.7,
    node_trace: { kind: "committee_roles", validation: { category: null, repairs: [] },
      payload: { roles: [
        { role: "strategist", side: "long", rationale: "breakout", confidence: 0.8 },
        { role: "risk", veto: false, concern: "spread", confidence: 0.6 },
        { role: "chair", side: "long", rationale: "agree", confidence: 0.7 },
      ] } },
  } } },
};

describe("EvidencePanel", () => {
  it("run 未完成时不拉 trace，显示回放中文案", () => {
    setLang("en");
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "running" }));
    expect(mocks.getTrace).not.toHaveBeenCalled();
    expect(view.textContent).toContain("Evidence appears when the replay finishes");
  });

  it("done 时渲染 PA 两阶段证据卡", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([PA_ROW]);
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));
    // 审计 W2：周期值随界面语言（此前恒中文，EN 界面混出「Cycle 交易区间」）。
    await waitFor(() => expect(view.textContent).toContain("Trading range"));
    expect(view.textContent).not.toContain("交易区间");
    expect(mocks.getTrace).toHaveBeenCalledWith("r1", undefined, undefined, 1200);
    expect(view.textContent).toContain("不下单");
  });

  it("zh 界面下 PA 周期值仍是中文（回归锁）", async () => {
    setLang("zh");
    mocks.getTrace.mockResolvedValueOnce([PA_ROW]);
    const view = render(createElement(EvidencePanel, { lang: "zh", runId: "r1", status: "done" }));
    await waitFor(() => expect(view.textContent).toContain("交易区间"));
  });

  it("done 时渲染委员会角色卡（带 role 标签）", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([COMMITTEE_ROW]);
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));
    await waitFor(() => expect(view.textContent).toContain("strategist"));
    expect(view.textContent).toContain("no veto");
    expect(view.textContent).toContain("chair");
  });

  // 审计 W2：角色标签与否决徽章走词典——zh 界面出中文。
  it("zh 界面下委员会角色标签与否决徽章是中文", async () => {
    setLang("zh");
    mocks.getTrace.mockResolvedValueOnce([COMMITTEE_ROW]);
    const view = render(createElement(EvidencePanel, { lang: "zh", runId: "r1", status: "done" }));
    await waitFor(() => expect(view.textContent).toContain("策略师"));
    expect(view.textContent).toContain("风控官");
    expect(view.textContent).toContain("主席");
    expect(view.textContent).toContain("无否决");
    expect(view.textContent).not.toContain("no veto");
  });

  it("无 LLM 证据时给空态引导", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([]);
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));
    await waitFor(() => expect(view.textContent).toContain("no LLM evidence"));
  });

  it("读取 trace 网络失败时报错——不得谎报为空证据态", async () => {
    setLang("en");
    mocks.getTrace.mockRejectedValueOnce(new Error("boom"));
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));
    await waitFor(() => expect(view.textContent).toContain("Failed to read the recorded trace"));
    expect(view.textContent).not.toContain("no LLM evidence");
  });
});

// ── 审计 W3（misleading-copy）：终态死局的 run 不再挂"回放中…完成时呈现" ──
// failed/interrupted（后端词表）与 error:*（WS 词表）的 run 永远不会再落报告或
// 轨迹——等待文案是一句永远兑现不了的承诺，换成诚实的"不会有证据"。
describe("EvidencePanel · 终态死局（审计 W3）", () => {
  it.each(["failed", "interrupted", "error: compile failed"])(
    "says no evidence will ever arrive for status %s (en)", (status) => {
      setLang("en");
      const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status }));
      expect(view.querySelector("[data-testid='evidence-no-evidence']")).toBeTruthy();
      expect(view.textContent).toContain("no replay evidence will ever arrive");
      expect(view.textContent).not.toContain("Evidence appears when the replay finishes");
      expect(mocks.getTrace).not.toHaveBeenCalled();
    });

  it("says it in Chinese too, without the 回放中 claim", () => {
    const view = render(createElement(EvidencePanel, { lang: "zh", runId: "r1", status: "failed" }));
    expect(view.textContent).toContain("不会再有回放证据");
    expect(view.textContent).not.toContain("回放中");
  });

  it("keeps the honest waiting copy for a genuinely running replay", () => {
    setLang("en");
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "running" }));
    expect(view.querySelector("[data-testid='evidence-pending']")).toBeTruthy();
    expect(view.textContent).toContain("Evidence appears when the replay finishes");
  });
});

// ── missing-UI W3（E5）：资产指纹随报告走，两条证据落点共用同一件 ──────────────
// Backtest 的证据页签与 Terminal 的 run 详情由此都拿到出处证据；缺席即整行不渲染。
describe("EvidencePanel · 资产指纹（W3 · E5）", () => {
  const sha = "d".repeat(64);

  it("renders the report's fingerprints alongside the LLM evidence", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([COMMITTEE_ROW]);
    mocks.getRun.mockResolvedValueOnce({
      report: { asset_manifest: { "alphaloom/nodes/pa/playbook.md": sha } } });
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));

    await waitFor(() => expect(view.querySelector("[data-testid='asset-manifest']")).toBeTruthy());
    await act(async () => {
      (view.querySelector("[data-testid='asset-manifest-toggle']") as HTMLElement).click();
    });
    const entry = view.querySelector("[data-testid='asset-manifest-entry']")!;
    expect(entry.textContent).toContain("alphaloom/nodes/pa/playbook.md");
    expect(entry.textContent).toContain("dddddddd");
  });

  it("still shows fingerprints for a blueprint that leaves no LLM evidence", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([]);
    mocks.getRun.mockResolvedValueOnce({
      report: { asset_manifest: { "alphaloom/nodes/pa/playbook.md": sha } } });
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));

    await waitFor(() => expect(view.textContent).toContain("no LLM evidence"));
    expect(view.querySelector("[data-testid='asset-manifest']")).toBeTruthy();
  });

  it("renders no provenance row when the report carries no manifest", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([COMMITTEE_ROW]);
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));

    await waitFor(() => expect(view.textContent).toContain("strategist"));
    expect(view.querySelector("[data-testid='asset-manifest']")).toBeNull();
  });

  it("stays silent (no error noise) when the run detail itself cannot be read", async () => {
    setLang("en");
    mocks.getTrace.mockResolvedValueOnce([COMMITTEE_ROW]);
    mocks.getRun.mockRejectedValueOnce(new Error("HTTP 500"));
    const view = render(createElement(EvidencePanel, { lang: "en", runId: "r1", status: "done" }));

    await waitFor(() => expect(view.textContent).toContain("strategist"));
    expect(view.querySelector("[data-testid='asset-manifest']")).toBeNull();
    expect(view.textContent).not.toContain("HTTP 500");
  });
});
