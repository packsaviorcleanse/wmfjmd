import { afterEach, describe, expect, it } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DecisionCycle } from "../live/DecisionCycle";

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
});

const base = {
  lang: "en" as const,
  streaming: true,
  seal: "pending" as const,
  barsSeen: 3,
  lastBarTs: 1_700_000_000_000,
  barMs: 300_000,
  candleStateLabel: "Candle state: closed",
  nextAnalysisLabel: "Next LLM: bar #4",
  lastAnalysisLabel: "Last analysis: -" as string | null,
  narrative: { title: "t", body: "b", path: "feed -> ema", fill: "no fill yet" },
};

const steps = (v: HTMLElement) =>
  Array.from(v.querySelector("[data-testid='cycle-steps']")!.children);

describe("DecisionCycle — the five-step strip declares its scope", () => {
  // 审计 A：`thinking` 只可能来自 ctx.progress，全后端唯一的调用者是 PaAgent；
  // 八张随包预设里有五张没有 pa_agent 节点。在那些蓝图上「诊断」「决策」两步永远
  // 停在 todo，面板于是宣称了一个自己并不具备的作用域。
  it("drops the diagnose/decide steps entirely for a blueprint with no pa_agent node", () => {
    const v = render(createElement(DecisionCycle, { ...base, hasPaAgent: false }));
    expect(steps(v)).toHaveLength(3);
    expect(v.textContent).not.toContain("diagnose");
    expect(v.textContent).not.toContain("decide");
    expect(v.textContent).not.toContain("stage 1");
    expect(v.textContent).toContain("nodes ran");
    expect(v.textContent).toContain("execute");
  });

  it("uses a headline that does not imply a pending LLM stage on a non-PA blueprint", () => {
    const v = render(createElement(DecisionCycle, { ...base, hasPaAgent: false }));
    expect(v.textContent).toContain("running the blueprint on each closed bar");
    expect(v.textContent).not.toContain("waiting for close");
  });

  it("advances the generic strip to its last step once a fill is sealed", () => {
    const v = render(createElement(DecisionCycle,
      { ...base, hasPaAgent: false, seal: "sealed" as const }));
    const cells = steps(v);
    expect(cells).toHaveLength(3);
    // 最后一步 active（Step 用 live-dot 标记当前步）。
    expect(cells[2].querySelector(".live-dot")).toBeTruthy();
    expect(cells[0].querySelector(".live-dot")).toBeFalsy();
  });

  it("keeps the existing five-step behaviour and active index for a PA blueprint", () => {
    const v = render(createElement(DecisionCycle, {
      ...base, hasPaAgent: true, thinking: { nodeId: "pa", stage: "decision" },
    }));
    const cells = steps(v);
    expect(cells).toHaveLength(5);
    expect(v.textContent).toContain("diagnose");
    expect(v.textContent).toContain("decide");
    expect(cells[2].querySelector(".live-dot")).toBeTruthy();   // stage "decision" → 第 3 步
  });

  // ── 审计复审：三步版的中间那一步不许结构上永远选不到 ──────────────────────────
  // 此前非 PA 的 active 是 `seal === "sealed" ? 2 : streaming ? 0 : -1`，值域 {-1, 0, 2}
  // ——索引 1（"nodes ran" / 节点执行）永远选不上，于是它在 active <= 0 时恒为 todo：
  // 一条流了 200 根棒、面板上两行之上正印着 `bar #200` 的会话，第 2 步却写着"待办"。
  // 那正是这段改动的文件头注释自己要消灭的话（"在那些蓝图上两步永远停在 todo"），
  // 换了个蓝图重演一遍。判据用的是那条注释自己要求的信号：barsSeen（任何蓝图都产生）。
  it("marks the middle step active once bars have actually streamed (it was permanently todo)", () => {
    const v = render(createElement(DecisionCycle,
      { ...base, hasPaAgent: false, barsSeen: 200, seal: "pending" as const }));
    const cells = steps(v);
    expect(cells).toHaveLength(3);
    // 回归点：此前这里是 cells[0]（收线）在 active，中间那一步 todo。
    expect(cells[1].querySelector(".live-dot")).toBeTruthy();
    expect(cells[0].querySelector(".live-dot")).toBeFalsy();
    // 第 1 步因此是 done（已经走过），不再和第 2 步一样是 todo。
    expect(cells[0].className).not.toContain("bg-ledger/40");
    expect(cells[1].className).toContain("border-verdigris");
  });

  it("before the first bar the strip still sits on 'bar close' (no work has happened yet)", () => {
    const v = render(createElement(DecisionCycle,
      { ...base, hasPaAgent: false, barsSeen: 0, seal: "pending" as const }));
    const cells = steps(v);
    expect(cells[0].querySelector(".live-dot")).toBeTruthy();
    expect(cells[1].querySelector(".live-dot")).toBeFalsy();
  });

  it("a stopped session lights nothing (regression lock)", () => {
    const v = render(createElement(DecisionCycle,
      { ...base, hasPaAgent: false, streaming: false, barsSeen: 200 }));
    for (const cell of steps(v)) expect(cell.querySelector(".live-dot")).toBeFalsy();
  });

  // 审计 A：侧栏解说没开时不该出现"上次分析: -"——那条读的是只有侧栏会填的数组。
  it("omits the last-analysis line entirely when the label is null", () => {
    const v = render(createElement(DecisionCycle,
      { ...base, hasPaAgent: true, lastAnalysisLabel: null }));
    expect(v.textContent).not.toContain("Last analysis");
    expect(v.textContent).toContain("Next LLM");
  });
});
