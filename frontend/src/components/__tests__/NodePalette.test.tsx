// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/NodePalette.test.tsx
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import NodePalette from "../NodePalette";
import { setLang } from "../../lib/i18n";
import type { NodeDef } from "../../lib/loom";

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

// Type a full string into a controlled input the way React observes it:
// set via the native value setter (bypassing React's value tracker) then fire
// a bubbling "input" event (React's onChange for text inputs listens on "input").
function typeInto(input: HTMLInputElement, text: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const mk = (type: string, title: string): NodeDef => ({
  type, category: "indicator", inputs: {}, outputs: {}, params: {}, cost: {},
  title: { en: title }, description: { en: `${title} desc` }, icon: "📈",
});
const defs = { ema: mk("ema", "EMA"), atr: mk("atr", "ATR") };

describe("NodePalette", () => {
  it("filters by search query", () => {
    const view = render(createElement(NodePalette, { defs, onAdd: () => {} }));

    const input = Array.from(view.querySelectorAll("input")).find(
      (i) => /search|搜索/i.test(i.placeholder),
    );
    expect(input, "search input").toBeTruthy();

    typeInto(input as HTMLInputElement, "atr");

    expect(view.textContent).not.toContain("EMA");
    expect(view.textContent).toContain("ATR");
  });

  // —— 沙箱徽标（T4）——
  // 「哪些是热注册进来的自定义节点」今天只有前端自己知道：GET /api/nodes 的序列化
  // 白名单没带后端 NodeDef 的 sandboxed 字段。所以徽标取两个来源的并，且两边都缺
  // 时**一个都不标**——给内置节点乱扣沙箱帽子比不标更糟。
  it("chips the types this session registered, and leaves built-ins unchipped", () => {
    const view = render(createElement(NodePalette, {
      defs, onAdd: () => {}, sandboxedTypes: new Set(["atr"]) }));

    expect(view.querySelector("[data-testid='sandbox-chip-atr']")).toBeTruthy();
    expect(view.querySelector("[data-testid='sandbox-chip-ema']")).toBeNull();
  });

  it("lights the chip from the serialized def flag once the backend carries it", () => {
    const view = render(createElement(NodePalette, {
      defs: { ...defs, custom_z: { ...mk("custom_z", "Custom Z"), sandboxed: true } },
      onAdd: () => {} }));

    expect(view.querySelector("[data-testid='sandbox-chip-custom_z']")).toBeTruthy();
    expect(view.querySelector("[data-testid='sandbox-chip-ema']")).toBeNull();
  });

  it("chips nothing when neither source says sandboxed", () => {
    const view = render(createElement(NodePalette, { defs, onAdd: () => {} }));

    expect(view.querySelector("[data-testid^='sandbox-chip-']")).toBeNull();
  });

  // 审计 W2：分区标题此前裸吐注册表类目（英文机器词）——zh 界面出中文，
  // en 保持机器词逐字；词表外类目原样透传。
  it("localizes category section headers in zh and keeps en byte-identical", () => {
    setLang("zh");
    const zhView = render(createElement(NodePalette, {
      defs: { ...defs, oddball: { ...mk("oddball", "Oddball"), category: "exotic" } },
      onAdd: () => {} }));
    expect(zhView.textContent).toContain("指标");     // indicator → 指标
    expect(zhView.textContent).toContain("exotic");   // 词表外类目原样
    act(() => { root?.unmount(); });
    container?.remove();

    setLang("en");
    const enView = render(createElement(NodePalette, { defs, onAdd: () => {} }));
    expect(enView.textContent).toContain("indicator");
    expect(enView.textContent).not.toContain("指标");
  });

  it("calls onAdd with the node type", () => {
    const onAdd = vi.fn();
    const view = render(createElement(NodePalette, { defs, onAdd }));

    const emaBtn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("EMA"));
    expect(emaBtn, "EMA row button").toBeTruthy();
    act(() => { (emaBtn as HTMLButtonElement).click(); });

    expect(onAdd).toHaveBeenCalledWith("ema");
  });

  // ── S8（missing-UI W1）：成本芯片——/api/nodes 早就序列化了 cost，行上如实展示 ──
  it("chips deterministic nodes and LLM nodes from the serialized cost, nothing when unknown", () => {
    setLang("en");
    const view = render(createElement(NodePalette, {
      defs: {
        det: { ...mk("det", "Det Node"),
          cost: { deterministic: true, llm_calls_per_bar: 0, latency_class: "fast" } },
        llm: { ...mk("llm", "LLM Node"),
          cost: { deterministic: false, llm_calls_per_bar: 2, latency_class: "llm" } },
        mystery: { ...mk("mystery", "Mystery"), cost: { unknown: true } },
      },
      onAdd: () => {} }));

    expect(view.querySelector("[data-testid='cost-chip-det']")?.textContent).toBe("deterministic");
    expect(view.querySelector("[data-testid='cost-chip-llm']")?.textContent).toBe("LLM ×2/bar · llm");
    // cost 说不清成本的节点一个芯片都不挂——不替没证据的节点打包票
    expect(view.querySelector("[data-testid='cost-chip-mystery']")).toBeNull();
  });

  // review NOTE：deterministic 与 llm_calls_per_bar 是两个独立声明（后端逐字序列化）。
  // 0 次 LLM 调用不等于确定性——读时钟/掷骰子/碰外部状态的节点都可能是 0 次。
  // 明写的 deterministic:false 必须压过推断，绝不替作者改口。
  it("respects a declared deterministic:false even at 0 llm calls, and infers only when absent", () => {
    setLang("en");
    const view = render(createElement(NodePalette, {
      defs: {
        declared_false: { ...mk("declared_false", "Clock Node"),
          cost: { llm_calls_per_bar: 0, deterministic: false } },
        inferred: { ...mk("inferred", "Pure Node"), cost: { llm_calls_per_bar: 0 } },
      },
      onAdd: () => {} }));

    expect(view.querySelector("[data-testid='cost-chip-declared_false']")).toBeNull();
    expect(view.querySelector("[data-testid='cost-chip-inferred']")?.textContent)
      .toBe("deterministic");
  });

  it("localizes the deterministic chip in zh", () => {
    setLang("zh");
    const view = render(createElement(NodePalette, {
      defs: { det: { ...mk("det", "Det"), cost: { deterministic: true } } },
      onAdd: () => {} }));
    expect(view.querySelector("[data-testid='cost-chip-det']")?.textContent).toBe("确定性");
  });

  // ── S4（missing-UI W1）：沙箱行长出移除控件；内置行没有；移除不误触 onAdd ──
  it("offers a remove control on sandboxed rows only, and it does not trigger onAdd", () => {
    const onAdd = vi.fn();
    const onRemove = vi.fn();
    const view = render(createElement(NodePalette, {
      defs, onAdd, onRemove, sandboxedTypes: new Set(["atr"]) }));

    expect(view.querySelector("[data-testid='remove-node-atr']")).toBeTruthy();
    expect(view.querySelector("[data-testid='remove-node-ema']")).toBeNull();   // 内置无控件

    act(() => { (view.querySelector("[data-testid='remove-node-atr']") as HTMLButtonElement).click(); });
    expect(onRemove).toHaveBeenCalledWith("atr");
    expect(onAdd).not.toHaveBeenCalled();
  });

  it("grows no remove control at all when onRemove is not provided", () => {
    const view = render(createElement(NodePalette, {
      defs, onAdd: () => {}, sandboxedTypes: new Set(["atr"]) }));
    expect(view.querySelector("[data-testid^='remove-node-']")).toBeNull();
  });
});
