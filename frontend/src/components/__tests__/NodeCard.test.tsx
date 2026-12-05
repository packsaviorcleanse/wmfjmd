// free signals: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReactFlowProvider } from "@xyflow/react";
import NodeCard from "../NodeCard";
import { setLang } from "../../lib/i18n";
import { loomToFlow, type NodeDef } from "../../lib/loom";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(el: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(createElement(ReactFlowProvider, null, el)); });
  return container;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  setLang("zh");
});

const committeeDef: NodeDef = {
  type: "committee",
  category: "agent",
  inputs: { candle: "candle", atr: "series" },
  outputs: { signal: "signal" },
  params: {},
  cost: {},
  title: "Committee",
  description: "",
  icon: "",
};

describe("NodeCard params", () => {
  it("collapses long node params until explicitly expanded", () => {
    setLang("en");   // 审计 W2：chrome 词已入词典——本用例锁 en 逐字不变
    const longPersona = "an aggressive momentum trader with a very long committed persona";
    const view = render(createElement(NodeCard, {
      id: "committee",
      type: "loomNode",
      selected: false,
      dragging: false,
      selectable: true,
      deletable: true,
      draggable: true,
      zIndex: 0,
      isConnectable: true,
      positionAbsoluteX: 0,
      positionAbsoluteY: 0,
      data: {
        def: committeeDef,
        params: {
          atr_mult: 2,
          context_window: 12,
          strategist_persona: longPersona,
          risk_persona: "risk-tolerant officer",
          chair_persona: "decisive chair",
        },
      },
    }));

    expect(view.textContent).toContain("5 params");
    expect(view.textContent).toContain("strategist_persona");
    expect(view.textContent).not.toContain(longPersona);

    const toggle = view.querySelector("button[aria-label='Toggle node params']");
    expect(toggle).not.toBeNull();
    act(() => { (toggle as HTMLButtonElement).click(); });

    expect(view.textContent).toContain(longPersona);
  });

  // 审计 W2：params/hide/摘要/悬停提示 此前是硬编码英文——zh 画布必须出中文。
  it("localizes the params chip, summary, and tooltips in zh", () => {
    setLang("zh");
    const view = render(createElement(NodeCard, {
      ...baseNodeProps,
      data: { def: committeeDef, params: { atr_mult: 2 } },
    }));

    expect(view.textContent).toContain("参数");
    expect(view.textContent).toContain("1 个参数");
    expect(view.textContent).not.toContain("1 params");
    expect(view.querySelector("button[aria-label='切换节点参数']")).not.toBeNull();
    expect(view.querySelector("button[title='查看参数']")).not.toBeNull();
    expect(view.querySelector("button[title='断点']")).not.toBeNull();
  });

  it("shows the zh no-params placeholder when the node has none", () => {
    setLang("zh");
    const view = render(createElement(NodeCard, {
      ...baseNodeProps,
      data: { def: committeeDef, params: {} },
    }));
    expect(view.textContent).toContain("无参数");
    expect(view.textContent).not.toContain("no params");
  });
});

const baseNodeProps = {
  id: "committee", type: "loomNode", selected: false, dragging: false,
  selectable: true, deletable: true, draggable: true, zIndex: 0,
  isConnectable: true, positionAbsoluteX: 0, positionAbsoluteY: 0,
};

describe("NodeCard breakpoint dot", () => {
  it("arms the breakpoint when the dot is clicked (unlocked)", () => {
    setLang("en");   // 圆点 title 已入词典——en 保持 'breakpoint' 逐字
    const onToggle = vi.fn();
    const view = render(createElement(NodeCard, {
      ...baseNodeProps,
      data: { def: committeeDef, params: {}, onToggleBreakpoint: onToggle },
    }));
    const dot = view.querySelector("button[title='breakpoint']") as HTMLButtonElement;
    expect(dot).toBeTruthy();
    expect(dot.disabled).toBe(false);
    act(() => { dot.click(); });
    expect(onToggle).toHaveBeenCalledWith("committee");
  });

  it("locks the dot (disabled + honest tip, no toggle) when the run started with no breakpoints", () => {
    const onToggle = vi.fn();
    const view = render(createElement(NodeCard, {
      ...baseNodeProps,
      data: { def: committeeDef, params: {}, breakpointLocked: true,
              breakpointLockedTip: "set breakpoints before the run starts",
              onToggleBreakpoint: onToggle },
    }));
    const dot = view.querySelector("button[title='set breakpoints before the run starts']") as HTMLButtonElement;
    expect(dot).toBeTruthy();
    expect(dot.disabled).toBe(true);
    act(() => { dot.click(); });
    expect(onToggle).not.toHaveBeenCalled();   // arming is honestly refused, not faked
  });
});

// ── 审计（studio）：白屏那一半的落点 ──
// 崩的那一句是这里的 Object.keys(d.params)，但修的是上游唯一的咽喉 loomToFlow
//（三条上画布的路都经它；NodeCard 自己**照旧**要求 params 在场，这是它的契约，
// 不在这一轮里放宽）。所以这条锁的是"归一化的产物喂进来能活"，而不是
// "NodeCard 能吞下 undefined"——后者若哪天成立，是另一个决定。
describe("NodeCard — 最小合法蓝图经归一化后渲染得动（audit）", () => {
  it("省略 params 的节点渲染得与显式 params:{} 逐字相同（修复前这里 TypeError → 全站白屏）", () => {
    setLang("en");
    const defs = { committee: committeeDef };
    const mk = (node: unknown) => loomToFlow(
      { id: "x", name: "x", nodes: [node], edges: [], meta: {} } as never, defs).nodes[0].data;

    const omitted = render(createElement(NodeCard,
      { ...baseNodeProps, data: mk({ id: "committee", type: "committee" }) as never }));
    const omittedText = omitted.textContent;
    act(() => { root?.unmount(); });
    container?.remove();

    const explicit = render(createElement(NodeCard,
      { ...baseNodeProps, data: mk({ id: "committee", type: "committee", params: {} }) as never }));
    expect(omittedText).toBe(explicit.textContent);
    expect(omittedText).toContain("no params");
  });
});
