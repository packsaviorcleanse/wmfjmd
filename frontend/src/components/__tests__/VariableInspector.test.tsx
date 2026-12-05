// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/VariableInspector.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import VariableInspector from "../VariableInspector";
import { setLang } from "../../lib/i18n";
import type { NodeDef } from "../../lib/loom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const def = (type: string, title: string): NodeDef => ({
  type, category: "indicator", inputs: {}, outputs: {}, params: {}, cost: {},
  title: { en: title }, description: "", icon: "📈",
});
const NODES = [{ id: "ema", def: def("ema", "EMA") }, { id: "feed", def: def("candle_feed", "Feed") }];

let host: HTMLDivElement; let root: Root;
beforeEach(() => { setLang("en"); });
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const render = (ui: React.ReactElement) => act(() => root.render(ui));

describe("VariableInspector", () => {
  it("renders a row per node with title and port values", () => {
    render(<VariableInspector values={{ ema: { value: 12.3456789 } }} nodes={NODES}
                              paused={null} breakpoints={new Set()}
                              onRemoveBreakpoint={() => {}} onCmd={() => {}} />);
    expect(host.textContent).toContain("EMA");
    expect(host.textContent).toContain("value");
    expect(host.textContent).toContain("12.3457"); // number formatting (4 dp)
  });

  it("highlights the paused node, shows its inputs, and step/resume call onCmd", () => {
    const onCmd = vi.fn();
    render(<VariableInspector values={{}} nodes={NODES}
                              paused={{ node_id: "ema", ts: 42, inputs: { candle: { close: 1 } } }}
                              breakpoints={new Set()} onRemoveBreakpoint={() => {}} onCmd={onCmd} />);
    expect(host.querySelector('[data-paused="ema"]')).toBeTruthy();
    expect(host.textContent).toContain('"close": 1');
    const btn = [...host.querySelectorAll("button")].find((b) => b.textContent?.match(/step/i));
    expect(btn).toBeTruthy();
    act(() => { btn!.click(); });
    expect(onCmd).toHaveBeenCalledWith("step");
  });

  it("lists breakpoints and removes one", () => {
    const onRemove = vi.fn();
    render(<VariableInspector values={{}} nodes={NODES} paused={null}
                              breakpoints={new Set(["ema"])}
                              onRemoveBreakpoint={onRemove} onCmd={() => {}} />);
    const rm = [...host.querySelectorAll("button")].find((b) => b.getAttribute("data-bp") === "ema");
    expect(rm).toBeTruthy();
    act(() => { rm!.click(); });
    expect(onRemove).toHaveBeenCalledWith("ema");
  });
});
