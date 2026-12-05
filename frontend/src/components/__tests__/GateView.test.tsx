import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import GateView from "../GateView";
import { setLang } from "../../lib/i18n";
import type { Loom } from "../../lib/loom";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(el: ReactElement): string {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container.innerHTML;
}

beforeEach(() => { setLang("en"); });

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

describe("GateView", () => {
  it("renders the two-stage gate protocol instead of implementation node names", () => {
    const out = render(createElement(GateView));

    expect(out).toContain("Stage 1");
    expect(out).toContain("Diagnosis Gate");
    expect(out).toContain("Stage 2");
    expect(out).toContain("Order Validity Gate");
    expect(out).toContain("RiskGate Stamp");
    expect(out).toContain("Replay + Eval + Reflection");
    expect(out).not.toContain("ema");
    expect(out).not.toContain("atr");
  });

  it("renders a blueprint gateProtocol and focuses mapped graph nodes when clicked", () => {
    const focused: string[][] = [];
    const loom: Loom = {
      id: "committee_gate",
      name: "Committee Gate",
      nodes: [
        { id: "committee", type: "committee", params: {} },
        { id: "cite_gate", type: "require_citations", params: {} },
      ],
      edges: [],
      meta: {
        gateProtocol: {
          title: { en: "Live gate protocol", zh: "Live gate protocol" },
          subtitle: { en: "Rendered from loom metadata", zh: "Rendered from loom metadata" },
          evidence: { en: "bars + citations", zh: "bars + citations" },
          steps: [
            {
              id: "stage1",
              tone: "stage",
              eyebrow: { en: "Stage 1", zh: "Stage 1" },
              title: { en: "LLM Diagnosis", zh: "LLM Diagnosis" },
              body: { en: "committee reads market context", zh: "committee reads market context" },
              nodes: ["committee"],
            },
            {
              id: "gate1",
              tone: "gate",
              eyebrow: { en: "Gate 1", zh: "Gate 1" },
              title: { en: "Citation Gate", zh: "Citation Gate" },
              body: { en: "requires explicit evidence", zh: "requires explicit evidence" },
              nodes: ["cite_gate"],
            },
          ],
          sidecars: [],
          invariant: { en: "Only mapped nodes are focused.", zh: "Only mapped nodes are focused." },
        },
      },
    };

    render(createElement(GateView, { loom, onFocusNodes: (ids) => focused.push(ids) }));

    expect(container!.innerHTML).toContain("Live gate protocol");
    expect(container!.innerHTML).toContain("LLM Diagnosis");
    expect(container!.innerHTML).toContain("committee");
    expect(container!.innerHTML).toContain("Citation Gate");

    const button = Array.from(container!.querySelectorAll("button"))
      .find((el) => el.textContent?.includes("Citation Gate"));
    expect(button).toBeTruthy();
    act(() => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    expect(focused).toEqual([["cite_gate"]]);
  });

  it("ignores gateProtocol node references that are not present in the blueprint", () => {
    const focused: string[][] = [];
    const loom: Loom = {
      id: "stale_protocol",
      name: "Stale Protocol",
      nodes: [{ id: "risk", type: "risk_gate", params: {} }],
      edges: [],
      meta: {
        gateProtocol: {
          steps: [
            {
              id: "risk_gate",
              tone: "risk",
              title: { en: "RiskGate Stamp", zh: "RiskGate Stamp" },
              body: { en: "real node only", zh: "real node only" },
              nodes: ["risk", "ghost_node"],
            },
          ],
        },
      },
    };

    render(createElement(GateView, { loom, onFocusNodes: (ids) => focused.push(ids) }));

    expect(container!.innerHTML).toContain("risk");
    expect(container!.innerHTML).not.toContain("ghost_node");

    const button = container!.querySelector("button");
    expect(button).toBeTruthy();
    act(() => { button!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    expect(focused).toEqual([["risk"]]);
  });

  // ── 审计 W3（critic extra，验证后钉死）：点击 affordance 只在"handler 且映射
  // 都真实存在"时渲染——Backtest 不传 onFocusNodes、fallback 协议不显示节点映射，
  // 这两种形态下 StepCard 必须是纯 div：无 role=button、无 cursor-pointer/hover。
  it("renders inert cards (no button, no cursor) when no onFocusNodes handler exists — the Backtest shape", () => {
    const loom: Loom = {
      id: "committee_gate", name: "Committee Gate",
      nodes: [{ id: "committee", type: "committee", params: {} }],
      edges: [],
      meta: {
        gateProtocol: {
          steps: [{
            id: "stage1", tone: "stage",
            title: { en: "LLM Diagnosis", zh: "LLM Diagnosis" },
            body: { en: "committee reads market context", zh: "committee reads market context" },
            nodes: ["committee"],
          }],
        },
      },
    };

    render(createElement(GateView, { loom }));   // Backtest.tsx:2085 的调用形态

    expect(container!.querySelector("button")).toBeNull();
    expect(container!.innerHTML).not.toContain("cursor-pointer");
    // 节点映射照常展示（信息不删），只是不可点。
    expect(container!.innerHTML).toContain("committee");
  });

  // ── 审计 A（作用域诚实）：门控视图是 Studio 的默认视图，而**任何**没有
  // meta.gateProtocol 的蓝图（点一下「新建」得到的空画布就是）都会拿到这张模块级
  // 兜底协议图——七步 + 三条旁路，画得像是在描述用户自己的图。唯一的让步曾经只是
  // 隐掉节点芯片，屏幕上没有一个字说它是通用模板。
  it("labels the fallback protocol as a reference template when the blueprint declares none", () => {
    const loom: Loom = { id: "plain", name: "Plain", nodes: [], edges: [], meta: {} };
    render(createElement(GateView, { loom }));

    expect(container!.querySelector("[data-testid='gate-reference-notice']")).toBeTruthy();
    expect(container!.textContent).toContain("this blueprint declares no gate protocol of its own");
    // 兜底时不再顶着"两阶段门控交易协议"这种像是本图声明的标题。
    expect(container!.textContent).not.toContain("Two-stage gated trading protocol");
    expect(container!.textContent).toContain("Reference protocol");
  });

  it("localizes the reference notice", () => {
    setLang("zh");
    const loom: Loom = { id: "plain", name: "Plain", nodes: [], edges: [], meta: {} };
    render(createElement(GateView, { loom }));
    expect(container!.textContent).toContain("本蓝图未声明自己的门控协议");
    expect(container!.textContent).not.toContain("declares no gate protocol");
  });

  it("shows no reference notice — and keeps the blueprint's own title — when a protocol IS declared", () => {
    const loom: Loom = {
      id: "own", name: "Own",
      nodes: [{ id: "risk", type: "risk_gate", params: {} }],
      edges: [],
      meta: {
        gateProtocol: {
          title: { en: "My own protocol", zh: "My own protocol" },
          steps: [{
            id: "risk_gate", tone: "risk",
            title: { en: "RiskGate Stamp", zh: "RiskGate Stamp" },
            body: { en: "stamp", zh: "stamp" }, nodes: ["risk"],
          }],
        },
      },
    };
    render(createElement(GateView, { loom }));
    expect(container!.querySelector("[data-testid='gate-reference-notice']")).toBeNull();
    expect(container!.textContent).toContain("My own protocol");
    expect(container!.textContent).toContain("risk");   // 节点映射照常渲染
  });

  it("renders inert cards for the fallback protocol even WITH a handler — it has no shown node mappings", () => {
    const focused: string[][] = [];
    // 无 gateProtocol 的 loom → fallback 协议，showNodeMappings=false。
    const loom: Loom = {
      id: "plain", name: "Plain",
      nodes: [{ id: "ema", type: "ema", params: {} }],
      edges: [], meta: {},
    };

    render(createElement(GateView, { loom, onFocusNodes: (ids) => focused.push(ids) }));

    expect(container!.querySelector("button")).toBeNull();
    expect(container!.innerHTML).not.toContain("cursor-pointer");
    expect(focused).toEqual([]);
  });
});
