// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/ParamForm.test.tsx
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import ParamForm from "../ParamForm";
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

function clickButtonByText(view: HTMLElement, text: string): void {
  const btn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
  expect(btn, `button containing "${text}"`).toBeTruthy();
  act(() => { (btn as HTMLButtonElement).click(); });
}

const def: NodeDef = {
  type: "risk_gate", category: "risk", inputs: {}, outputs: {},
  title: "RiskGate", description: "", icon: "🛡️", cost: {},
  params: {
    max_leverage: { type: "float", widget: "number", required: false, advanced: false,
      unit: "", label: { en: "Max leverage" }, help: "", choices: [], min: 0, max: null, step: null, default: 0 },
    mode: { type: "str", widget: "select", required: false, advanced: false, unit: "",
      label: { en: "Mode" }, help: "", choices: [{ value: "risk", label: "risk" }, { value: "full", label: "full" }],
      min: null, max: null, step: null, default: "risk" },
  },
};

describe("ParamForm", () => {
  it("renders a number input and a select from the schema", () => {
    const view = render(createElement(ParamForm, { def, params: {}, onChange: () => {} }));

    const numberInput = view.querySelector<HTMLInputElement>("#pf-max_leverage");
    const selectInput = view.querySelector<HTMLSelectElement>("#pf-mode");
    expect(numberInput).toBeTruthy();
    expect(numberInput?.tagName).toBe("INPUT");
    expect(selectInput).toBeTruthy();
    expect(selectInput?.tagName).toBe("SELECT");
    expect(view.textContent).toContain("Max leverage");
    expect(view.textContent).toContain("Mode");
    // labels are associated with their controls via htmlFor/id
    expect(view.querySelector('label[for="pf-max_leverage"]')).toBeTruthy();
    expect(view.querySelector('label[for="pf-mode"]')).toBeTruthy();
  });

  it("shows an inline error when below min", () => {
    const view = render(createElement(ParamForm, { def, params: { max_leverage: -1 }, onChange: () => {} }));
    expect(view.textContent).toMatch(/≥ 0|min/i);
  });

  it("emits onChange with the updated param", () => {
    const onChange = vi.fn();
    const view = render(createElement(ParamForm, { def, params: {}, onChange }));

    typeInto(view.querySelector<HTMLInputElement>("#pf-max_leverage")!, "1");

    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ max_leverage: 1 }));
  });

  // Regression (review FIX 1): the raw-JSON escape hatch must not wipe params
  // when applied without editing. Previously the textarea was uncontrolled and
  // rawText stayed "" → apply parsed "{}" → onChange({}) → total data loss.
  it("raw-JSON apply without editing preserves the params (no data loss)", () => {
    setLang("en");   // 审计 W2：模式按钮已入词典——本用例锁 en 逐字不变
    const onChange = vi.fn();
    const original = { max_leverage: 3, mode: "full" };
    const view = render(createElement(ParamForm, { def, params: original, onChange }));

    clickButtonByText(view, "raw JSON");   // enter raw mode; seeds textarea from params
    // textarea is controlled and pre-seeded with the current params JSON
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea")!;
    expect(JSON.parse(textarea.value)).toEqual(original);

    clickButtonByText(view, "apply JSON"); // apply WITHOUT editing

    // onChange must round-trip the original params, never {}.
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(original);
    expect(onChange).not.toHaveBeenCalledWith({});
  });

  // Regression (review FIX 2): decimal / negative entry into a float field must
  // work. Previously coercing on every keystroke fed the parsed number back into
  // the controlled value, so "1." snapped to "1" and "1.5" was unreachable.
  it("accepts fractional and negative entry, emitting typed numbers", () => {
    const onChange = vi.fn();
    const view = render(createElement(ParamForm, { def, params: {}, onChange }));
    const input = view.querySelector<HTMLInputElement>("#pf-max_leverage")!;

    typeInto(input, "1.5");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ max_leverage: 1.5 }));

    typeInto(input, "0.02");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ max_leverage: 0.02 }));

    typeInto(input, "-1");
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ max_leverage: -1 }));
  });

  it("shows a localized alert (not hardcoded English) when raw JSON is invalid", () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    try {
      setLang("zh");
      const view = render(createElement(ParamForm, { def, params: {}, onChange: () => {} }));
      // 审计 W2：模式按钮也入了词典——zh 界面按中文文案找按钮。
      clickButtonByText(view, "原始 JSON");
      const textarea = view.querySelector<HTMLTextAreaElement>("textarea")!;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
        setter.call(textarea, "{ not valid json");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      clickButtonByText(view, "应用 JSON");
      expect(alertSpy).toHaveBeenCalledWith("JSON 格式有误");
      expect(view.textContent).toContain("← 表单");
    } finally {
      alertSpy.mockRestore();
      act(() => { setLang("zh"); });
    }
  });

  // 审计 W2：校验消息此前硬编码英文——required 一栏空着就立刻可见，必须随语言走。
  it("localizes the required validation message per UI language", () => {
    const reqDef: NodeDef = {
      ...def,
      params: {
        period: { type: "int", widget: "number", required: true, advanced: false,
          unit: "", label: { en: "Period" }, help: "", choices: [],
          min: null, max: null, step: null },
      },
    };
    setLang("zh");
    const zhView = render(createElement(ParamForm, { def: reqDef, params: {}, onChange: () => {} }));
    expect(zhView.textContent).toContain("必填");
    expect(zhView.textContent).not.toContain("required");
    act(() => { root?.unmount(); });
    container?.remove();
    setLang("en");
    const enView = render(createElement(ParamForm, { def: reqDef, params: {}, onChange: () => {} }));
    expect(enView.textContent).toContain("required");
    act(() => { setLang("zh"); });
  });

  it("keeps an in-progress '1.' visible without snapping to 1", () => {
    const onChange = vi.fn();
    const view = render(createElement(ParamForm, { def, params: {}, onChange }));
    const input = view.querySelector<HTMLInputElement>("#pf-max_leverage")!;

    typeInto(input, "1.");

    // the field still shows the in-progress "1." (draft), not a snapped "1"
    expect(input.value).toBe("1.");
    // …while onChange still emits a finite typed number
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ max_leverage: 1 }));
  });
});

// ── 审计（studio）：逃生舱只放行**对象** ──
// 修复前唯一的关卡是 JSON.parse 的 try/catch——语法没错就写进 node.data.params。
// null 会让回到表单视图的第一句 params[name] 抛（全站无错误边界 = 白屏）；数组/标量
// 当场不抛，但下一次改任何字段时 {...params} 会摊成索引垃圾，导出后编译器报一句
// "unknown param '0'"——一个用户从没敲过的参数名。
describe("ParamForm raw JSON — 形状关卡（audit）", () => {
  const applyRaw = (view: HTMLDivElement, text: string) => {
    clickButtonByText(view, "raw JSON");
    const textarea = view.querySelector<HTMLTextAreaElement>("textarea")!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    clickButtonByText(view, "apply JSON");
  };

  for (const bad of ["null", "[1, 2]", "42", '"nope"', "true"]) {
    it(`拒绝 ${bad}：不调 onChange、报形状错、留在原始模式`, () => {
      const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
      try {
        setLang("en");
        const onChange = vi.fn();
        const view = render(createElement(ParamForm,
          { def, params: { max_leverage: 3 }, onChange }));
        applyRaw(view, bad);

        expect(onChange).not.toHaveBeenCalled();
        expect(alertSpy).toHaveBeenCalledWith(
          "params must be a JSON object (not null, an array, or a scalar)");
        // 仍在原始模式：用户看得见自己那份文本，可以就地改，而不是被弹回表单
        expect(view.querySelector("textarea")).toBeTruthy();
      } finally {
        alertSpy.mockRestore();
        act(() => { setLang("zh"); });
      }
    });
  }

  it("对象照旧放行（关卡不许误伤逃生舱本身）", () => {
    setLang("en");
    const onChange = vi.fn();
    const view = render(createElement(ParamForm, { def, params: {}, onChange }));
    applyRaw(view, '{"max_leverage": 7, "mode": "full"}');
    expect(onChange).toHaveBeenCalledWith({ max_leverage: 7, mode: "full" });
    expect(view.querySelector("textarea")).toBeNull();   // 成功即回表单
    act(() => { setLang("zh"); });
  });
});

// ── 裁定 E·id19（option B）：继承自注册表默认 vs 作者显式设定 ──────────────────
// 为什么这组用例存在：addNode 播的是 `params: {}`，flowToLoom 原样导出，真正的默认合并
// 发生在后端 registry.create_instance 的实例化那一刻。所以一个填得满满当当的表单里，
// 那些从没被点过的字段在 .loom 里**一个字都没有**——注册表默认一改，每一张没碰过该字段
// 的存档蓝图都被静默重新参数化。表单此前把两者画得一模一样，等于替作者认领了他没签过
// 的字。这里锁住的就是"看得出区别"，以及"首次编辑即晋升"。
describe("ParamForm — 继承标记（裁定 E·id19）", () => {
  const badge = (view: HTMLElement, name: string) =>
    view.querySelector(`[data-testid='param-inherited-${name}']`);

  it("键不在 params 里的字段挂继承徽章，且值仍显示即将生效的默认", () => {
    setLang("en");
    const view = render(createElement(ParamForm, { def, params: {}, onChange: () => {} }));
    // 两个字段都没被作者写过 → 都是继承
    expect(badge(view, "max_leverage")).toBeTruthy();
    expect(badge(view, "mode")).toBeTruthy();
    expect(badge(view, "max_leverage")!.textContent).toContain("inherited");
    // 值照旧可读（它确实是会生效的那个数）——徽章说的是"没写进文件"，不是"没有值"
    expect(view.querySelector<HTMLInputElement>("#pf-max_leverage")!.value).toBe("0");
    act(() => { setLang("zh"); });
  });

  it("作者显式写过的字段不挂徽章——哪怕值恰好等于注册表默认", () => {
    setLang("en");
    // 0 正是 max_leverage 的 spec.default：判据必须是**键在不在**，不是值等不等于默认。
    // 作者显式把它设成 0 是一次真实的作者行为，不能被降级成"继承"。
    const view = render(createElement(ParamForm,
      { def, params: { max_leverage: 0 }, onChange: () => {} }));
    expect(badge(view, "max_leverage")).toBeNull();
    expect(badge(view, "mode")).toBeTruthy();      // 这个仍未被写过
    act(() => { setLang("zh"); });
  });

  it("首次编辑即晋升为作者值：徽章随之消失（无需额外机制）", () => {
    setLang("en");
    let params: Record<string, unknown> = {};
    const onChange = vi.fn((next: Record<string, unknown>) => { params = next; });
    const view = render(createElement(ParamForm, { def, params, onChange }));
    expect(badge(view, "max_leverage")).toBeTruthy();

    typeInto(view.querySelector<HTMLInputElement>("#pf-max_leverage")!, "3");
    // set() 把键写进 params —— 这就是"晋升"的全部机制
    expect(onChange).toHaveBeenCalled();
    expect("max_leverage" in params).toBe(true);

    // 以晋升后的 params 重渲染：该字段不再是继承
    act(() => { root!.render(createElement(ParamForm, { def, params, onChange })); });
    expect(badge(view, "max_leverage")).toBeNull();
    expect(badge(view, "mode")).toBeTruthy();      // 没碰过的那个不受影响
    act(() => { setLang("zh"); });
  });

  it("中文界面用中文徽章（不留英文漏字）", () => {
    setLang("zh");
    const view = render(createElement(ParamForm, { def, params: {}, onChange: () => {} }));
    expect(badge(view, "mode")!.textContent).toContain("继承自默认");
  });
});
