// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import RunPicker, { type RunPickerItem } from "../RunPicker";
import { statusChipClass } from "../../lib/backtestHistory";
import { setLang } from "../../lib/i18n";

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

const runs: RunPickerItem[] = [
  { run_id: "run-alpha-111111", blueprint_id: "real_sol_breakout_demo_v1", status: "completed" },
  { run_id: "run-beta-222222", blueprint_id: "agent_committee_v1", status: "failed" },
  { run_id: "run-gamma-333333", blueprint_id: "agent_committee_v1", status: "running" },
];

describe("RunPicker", () => {
  it("shows the selected run summary without expanding every run into the page", () => {
    setLang("en");
    const view = render(createElement(RunPicker, {
      runs,
      selectedId: "run-alpha-111111",
      label: "Run",
      onSelect: vi.fn(),
    }));

    expect(view.textContent).toContain("Run");
    expect(view.textContent).toContain("3 runs");
    expect(view.textContent).toContain("completed");
    expect(view.textContent).toContain("real_sol_breakout_demo_v1");
    expect(view.querySelectorAll("button").length).toBe(0);
    expect(view.querySelectorAll("option").length).toBe(3);
  });

  // 审计 W2：计数与 unknown 兜底走词典——zh 界面不再混出 "runs"/"unknown blueprint"。
  it("localizes the runs counter and the unknown-blueprint fallback in zh", () => {
    setLang("zh");
    const view = render(createElement(RunPicker, {
      runs: [{ run_id: "run-noblueprint-666666" }],
      selectedId: "run-noblueprint-666666",
      label: "回测运行",
      onSelect: vi.fn(),
    }));

    expect(view.textContent).toContain("1 个运行");
    expect(view.textContent).not.toContain("1 runs");
    expect(view.textContent).toContain("未知蓝图");
    // 下拉行里的 blueprint/status 兜底也走词典。
    expect(view.querySelector("option")?.textContent).toContain("未知");
  });

  it("notifies when a different run is selected", () => {
    const onSelect = vi.fn();
    const view = render(createElement(RunPicker, {
      runs,
      selectedId: "run-alpha-111111",
      label: "Run",
      onSelect,
    }));

    const select = view.querySelector("select")!;
    act(() => {
      select.value = "run-beta-222222";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onSelect).toHaveBeenCalledWith("run-beta-222222");
  });

  // 状态词表与 Backtest 历史轨对齐（backtestHistory.ts STATUS_CLASS）：stopped 是
  // 操作员的主动决定，不许落到 unknown 灰色兜底。
  it("gives a stopped run its deliberate slate chip instead of unknown-gray", () => {
    const view = render(createElement(RunPicker, {
      runs: [{ run_id: "run-stopped-444444", blueprint_id: "bp", status: "stopped" }],
      selectedId: "run-stopped-444444",
      label: "Run",
      onSelect: vi.fn(),
    }));

    const chip = Array.from(view.querySelectorAll("span"))
      .find((s) => s.textContent === "stopped")!;
    expect(chip.className).toContain(statusChipClass("stopped"));
    expect(chip.className).toContain("text-slate-300");
  });

  it("gives a paused run the same blue chip family as running", () => {
    const view = render(createElement(RunPicker, {
      runs: [{ run_id: "run-paused-555555", blueprint_id: "bp", status: "paused" }],
      selectedId: "run-paused-555555",
      label: "Run",
      onSelect: vi.fn(),
    }));

    const chip = Array.from(view.querySelectorAll("span"))
      .find((s) => s.textContent === "paused")!;
    expect(chip.className).toContain(statusChipClass("paused"));
    expect(chip.className).toContain("text-loom-blue");
  });
});

// ── missing-UI W3（T2）：107+ 行的库里找到"我刚才那一发" ──────────────────────
// 此前选择器只给 短id · 蓝图 · 状态，没有备注、没有日期、没有筛选：一百多行的下拉
// 里认人全靠记 id 尾巴。增列 + 文本筛选，且既有键盘/选择行为一字不动。
describe("RunPicker — W3 filter, label & date (T2)", () => {
  const many = [
    { run_id: "run-alpha-111111", blueprint_id: "sol_breakout", status: "completed",
      label: "morning sweep", created_ms: 1_700_000_000_000 },
    { run_id: "run-beta-222222", blueprint_id: "agent_committee_v1", status: "failed",
      label: "ablation:no_rag", created_ms: 1_700_003_600_000 },
    { run_id: "run-gamma-333333", blueprint_id: "agent_committee_v1", status: "running" },
  ];

  it("puts the label, date and status on the option and on the selected summary", () => {
    setLang("en");
    const view = render(createElement(RunPicker, {
      runs: many, selectedId: "run-alpha-111111", label: "Run", onSelect: vi.fn(),
    }));

    const first = view.querySelectorAll("option")[0];
    expect(first.textContent).toContain("sol_breakout");
    expect(first.textContent).toContain("completed");
    expect(first.textContent).toContain("morning sweep");
    expect(first.textContent).toContain("2023-11-14 22:13");
    expect(view.querySelector("[data-testid='run-picker-label']")!.textContent)
      .toContain("morning sweep");
    expect(view.querySelector("[data-testid='run-picker-time']")!.textContent)
      .toContain("2023-11-14 22:13");
  });

  it("leaves a dateless row's time blank instead of inventing one", () => {
    const view = render(createElement(RunPicker, {
      runs: many, selectedId: "run-gamma-333333", label: "Run", onSelect: vi.fn(),
    }));
    expect(view.querySelector("[data-testid='run-picker-time']")).toBeNull();
    expect(view.querySelector("[data-testid='run-picker-label']")).toBeNull();
  });

  it("narrows the options by id, blueprint or label — and counts honestly", () => {
    setLang("en");
    const view = render(createElement(RunPicker, {
      runs: many, selectedId: "run-alpha-111111", label: "Run", onSelect: vi.fn(),
    }));
    expect(view.querySelectorAll("option").length).toBe(3);
    expect(view.textContent).toContain("3 runs");

    const filter = view.querySelector("[data-testid='run-filter']") as HTMLInputElement;
    const type = (value: string) => act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(filter, value);
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });

    type("committee");                       // 蓝图命中两行
    expect(view.textContent).toContain("2/3 runs");
    // 选中项（不在命中集里）仍被保留在选项里——select 绝不谎报"什么都没选"。
    const values = Array.from(view.querySelectorAll("option")).map((o) => o.value);
    expect(values).toContain("run-alpha-111111");
    expect(values).toContain("run-beta-222222");
    expect(values).toContain("run-gamma-333333");

    type("no_rag");                          // 备注命中一行
    expect(view.textContent).toContain("1/3 runs");
    type("222222");                          // id 尾巴命中一行
    expect(view.textContent).toContain("1/3 runs");
  });

  it("says so when nothing matches (rather than an oddly-empty dropdown)", () => {
    setLang("en");
    const view = render(createElement(RunPicker, {
      runs: many, selectedId: "run-alpha-111111", label: "Run", onSelect: vi.fn(),
    }));
    const filter = view.querySelector("[data-testid='run-filter']") as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(filter, "zzz-nothing");
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });

    expect(view.querySelector("[data-testid='run-filter-empty']")).toBeTruthy();
    expect(view.textContent).toContain("no run matches");
    expect(view.textContent).toContain("0/3 runs");
  });

  it("still selects normally while a filter is active (no regression)", () => {
    const onSelect = vi.fn();
    const view = render(createElement(RunPicker, {
      runs: many, selectedId: "run-alpha-111111", label: "Run", onSelect,
    }));
    const filter = view.querySelector("[data-testid='run-filter']") as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(filter, "committee");
      filter.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const select = view.querySelector("select")!;
    act(() => {
      select.value = "run-beta-222222";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSelect).toHaveBeenCalledWith("run-beta-222222");
  });
});
