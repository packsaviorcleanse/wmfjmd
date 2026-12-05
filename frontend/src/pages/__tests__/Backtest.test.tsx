// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import Backtest from "../Backtest";
import { setLang } from "../../lib/i18n";
import { formatDateTime } from "../../lib/formatLocale";
import { RuntimeModeContext } from "../../lib/runtimeModeContext";
import type { RuntimeMode } from "../../lib/api";
import type { Loom, NodeDef, ParamSpecJSON } from "../../lib/loom";
import { compileLoom, deleteMarketDataset, deleteRun, fetchMarketData, getBlueprint, getCandles,
         getMarketCatalog, getNodes, getRun, importMarketData, labelRun, listBlueprints,
         listMarketDatasets, listRuns, pruneRuns } from "../../lib/api";

vi.mock("../../components/CandleChart", () => ({
  default: ({ candles }: { candles: unknown[] }) =>
    createElement("div", { "data-testid": "backtest-candles", "data-count": candles.length }),
}));
vi.mock("../../components/EquityChart", () => ({
  default: ({ curve }: { curve: unknown[] }) =>
    createElement("div", { "data-testid": "backtest-equity", "data-count": curve.length }),
}));

const mocks = vi.hoisted(() => {
  const blueprint: Loom = {
    id: "agent_committee_v1",
    name: "Agent Committee",
    nodes: [{ id: "feed", type: "candle_feed", params: { inst: "SOL-USDT-SWAP", bar: "1m" } }],
    edges: [],
    meta: { demo_start_ms: 0, demo_end_ms: 120_000 },
  };
  // 蓝图参数扫描（Package 2）用的节点注册表 —— GET /api/nodes 的 NodeDef[] 形状，
  // 每个 param 是一份 ParamSpecJSON。故意混入 str/bool/带 choices 的数值参数：
  // 扫参选择器只该列出无 choices 的 int/float。
  const p = (over: Partial<ParamSpecJSON>): ParamSpecJSON => ({
    type: "int", widget: "number", default: 1, required: false, advanced: false,
    unit: "", label: "", help: "", choices: [], min: null, max: null, step: null,
    ...over,
  });
  const nodeDefs: NodeDef[] = [
    { type: "candle_feed", category: "data", inputs: {}, outputs: {},
      params: {
        inst: p({ type: "str", widget: "text", default: "SOL-USDT-SWAP" }),
        bar: p({ type: "str", widget: "text", default: "1m" }),
        limit: p({ type: "int", default: 1000, min: 1, max: 5000, label: { en: "Limit", zh: "上限" } }),
      },
      cost: {}, title: "Candle feed", description: "", icon: "" },
    { type: "ema", category: "indicator", inputs: {}, outputs: {},
      params: {
        period: p({ type: "int", default: 14, min: 2, max: 400, unit: "bar",
                    label: { en: "Period", zh: "周期" }, help: { en: "lookback", zh: "回看" } }),
        alpha: p({ type: "float", default: 0.2, min: 0, max: 1 }),
        source: p({ type: "str", widget: "text", default: "close" }),
        enabled: p({ type: "bool", widget: "toggle", default: true }),
        mode: p({ type: "int", widget: "select", default: 1,
                  choices: [{ value: "1", label: "one" }, { value: "2", label: "two" }] }),
      },
      cost: {}, title: "EMA", description: "", icon: "" },
  ];
  // 同 id（历史轨按 blueprint_id 过滤）但多一个 ema 节点的蓝图——扫参用例覆写
  // getBlueprint 指向它。
  const sweepBlueprint: Loom = {
    ...blueprint,
    nodes: [...blueprint.nodes, { id: "ema", type: "ema", params: { period: 14 } }],
  };
  return {
    blueprint,
    nodeDefs,
    sweepBlueprint,
    runCounter: 0,
    // Fix 2（review）：每次调用给一个不同的 run_id（run-1, run-2, ...）——单跑场景下
    // 这仍然总是先给出 "run-1"，既有单跑测试不用改；并发测试靠这个区分两路。
    startRun: vi.fn(async (_body: Record<string, unknown>) => {
      mocks.runCounter += 1;
      return { run_id: `run-${mocks.runCounter}` };
    }),
    // socket/socketCallback/socketCloseCallback：单数别名，永远指向"最近一次
    // openRunSocket 调用"那一路——既有单跑测试全靠它，原样保留、不用改。
    // sockets/callbacks：按 run_id 建的 map，Fix 2 的并发测试用它分别拿到两路
    // 各自独立的 socket 对象/回调，用来证明彼此互不影响。
    socket: { send: vi.fn(), close: vi.fn() },
    socketCallback: undefined as undefined | ((ev: Record<string, unknown>) => void),
    socketCloseCallback: undefined as undefined | (() => void),
    sockets: new Map<string, { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }>(),
    callbacks: new Map<string, (ev: Record<string, unknown>) => void>(),
  };
});

vi.mock("../../lib/api", () => ({
  listBlueprints: vi.fn(async () => [
    { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
  ]),
  getBlueprint: vi.fn(async () => mocks.blueprint),
  // Package 2：扫参块首次展开时懒取的节点注册表（ParamSpec 的来源）。
  getNodes: vi.fn(async () => mocks.nodeDefs),
  getMarketCatalog: vi.fn(async () => [
    { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000, count: 3 },
  ]),
  getCandles: vi.fn(async () => [
    { ts: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
    { ts: 60_000, open: 1.5, high: 2.5, low: 1, close: 2, volume: 11 },
  ]),
  startRun: mocks.startRun,
  getRun: vi.fn(async () => ({ report: { fills: [], equity_curve: [], warmup_warning: true } })),
  listRuns: vi.fn(async () => [] as Record<string, any>[]),
  labelRun: vi.fn(async () => ({ ok: true })),
  compileLoom: vi.fn(async () => ({
    ok: true, errors: [],
    certificate: { llm_calls_per_bar: 2, daily_token_ceiling: 1_179_648,
                   worst_latency_class: "llm", deterministic_ratio: 0.875,
                   warmup_bars: 20, est_input_chars_per_bar: {},
                   input_estimate_complete: true,
                   est_input_tokens_per_bar_ceiling: 0, daily_token_ceiling_total: 0 },
    order: ["feed", "committee", "risk", "exec"],
    warnings: [{ code: "WARMUP_WINDOW", message: "context_bars=5 below warmup" }],
  })),
  getStatus: vi.fn(async () => ({ llm_mode: "offline", model: "spark-x1" })),
  getTrace: vi.fn(async () => []),
  // F-Task 2：数据 block —— 拉取（OKX 回补）与 CSV 导入端点，默认成功返回。
  fetchMarketData: vi.fn(async () => ({ inserted: 120, start_ms: 0, end_ms: 7_140_000 })),
  importMarketData: vi.fn(async () => ({ inserted: 2 })),
  // W3：库存管理端点——默认空清单/零删除，各用例按需覆写。
  listMarketDatasets: vi.fn(async () => ({ datasets: [] as {
    inst: string; bar: string; count: number; start_ms: number; end_ms: number }[] })),
  deleteMarketDataset: vi.fn(async () => ({ deleted: 0 })),
  // missing-UI W2：run 生命周期端点——按行删除（DELETE /api/runs/{id}）与批量
  // 清理（POST /api/runs/prune）。默认成功，各用例按需覆写成 409/422。
  deleteRun: vi.fn(async (runId: string) => ({ deleted: runId, recording_removed: false })),
  pruneRuns: vi.fn(async () => ({ deleted_count: 0 })),
}));
vi.mock("../../lib/ws", () => ({
  // Fix 2（review）：每路 run 拿到自己独立的 socket 对象（而不是共享同一个单例）——
  // 按 run_id 存进 sockets/callbacks map；单数别名仍然跟着"最近一次调用"走，保持
  // 既有单跑测试的写法不用改。
  openRunSocket: vi.fn((runId: string, cb: (ev: Record<string, unknown>) => void,
                       onClose?: () => void) => {
    const socket = { send: vi.fn(), close: vi.fn() };
    mocks.sockets.set(runId, socket);
    mocks.callbacks.set(runId, cb);
    mocks.socket = socket;
    mocks.socketCallback = cb;
    mocks.socketCloseCallback = onClose;
    return socket;
  }),
}));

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
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

// Type a full string into a controlled input the way React observes it (same
// recipe as ParamForm.test.tsx): set via the native value setter (bypassing
// React's value tracker) then fire a bubbling "input" event.
function typeInto(input: HTMLInputElement, text: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const DEFAULT_GET_RUN = async () => ({ report: { fills: [], equity_curve: [], warmup_warning: true } });
// W1/W2/W3 用例会覆写这些工厂默认——afterEach 与 getRun 同纪律复位，防泄漏。
const DEFAULT_GET_CANDLES = async () => [
  { ts: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
  { ts: 60_000, open: 1.5, high: 2.5, low: 1, close: 2, volume: 11 },
];
const DEFAULT_CATALOG = async () => [
  { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000, count: 3 },
];
const DEFAULT_BLUEPRINTS = async () => [
  { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
];
// Package 3 的"验证段够长"用例要把证书 warmup_bars 压低——编译 mock 因此也进
// afterEach 的复位名单（与其它工厂默认同纪律，防泄漏）。
const DEFAULT_COMPILE = async () => ({
  ok: true, errors: [] as { code: string; message: string }[],
  certificate: { llm_calls_per_bar: 2, daily_token_ceiling: 1_179_648,
                 worst_latency_class: "llm", deterministic_ratio: 0.875,
                 warmup_bars: 20, est_input_chars_per_bar: {},
                 input_estimate_complete: true,
                 est_input_tokens_per_bar_ceiling: 0, daily_token_ceiling_total: 0 },
  order: ["feed", "committee", "risk", "exec"],
  warnings: [{ code: "WARMUP_WINDOW", message: "context_bars=5 below warmup" }],
});

// Select 变更：与 typeInto 同配方——原生 setter 绕开 React 的 value tracker，
// 再派发冒泡 change 事件（React 对 select 监听的是 change）。
function selectInto(select: HTMLSelectElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

// 命令栏市场选择器：选项里带 *-SWAP 标的的那个（蓝图选择器带蓝图 id，周期选择
// 器带 1m/5m…，数据 block 的 bar 选择器同样只有周期）。
function marketSelect(view: HTMLElement): HTMLSelectElement {
  return Array.from(view.querySelectorAll("select")).find((s) =>
    Array.from((s as HTMLSelectElement).options).some((o) => o.value.includes("-SWAP")),
  ) as HTMLSelectElement;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  mocks.startRun.mockClear();
  mocks.runCounter = 0;
  mocks.socket.send.mockClear();
  mocks.socket.close.mockClear();
  mocks.socketCallback = undefined;
  mocks.socketCloseCallback = undefined;
  mocks.sockets.clear();
  mocks.callbacks.clear();
  // D-Task 4 添加的 listRuns/getRun/labelRun 覆写只应活在各自测试里——复位默认值,
  // 避免一个用例的 mockResolvedValue/mockImplementation 泄漏进下一个用例。
  vi.mocked(listRuns).mockReset();
  vi.mocked(listRuns).mockImplementation(async () => []);
  vi.mocked(getRun).mockReset();
  vi.mocked(getRun).mockImplementation(DEFAULT_GET_RUN);
  vi.mocked(labelRun).mockReset();
  vi.mocked(labelRun).mockImplementation(async () => ({ ok: true }));
  vi.mocked(fetchMarketData).mockReset();
  vi.mocked(fetchMarketData).mockImplementation(async () => ({ inserted: 120, start_ms: 0, end_ms: 7_140_000 }));
  vi.mocked(importMarketData).mockReset();
  vi.mocked(importMarketData).mockImplementation(async () => ({ inserted: 2 }));
  // W1/W2/W3 各自覆写过的默认——一并复位，防止 mockResolvedValue* 泄漏进下一个用例。
  vi.mocked(getCandles).mockReset();
  vi.mocked(getCandles).mockImplementation(DEFAULT_GET_CANDLES);
  vi.mocked(getMarketCatalog).mockReset();
  vi.mocked(getMarketCatalog).mockImplementation(DEFAULT_CATALOG);
  vi.mocked(listBlueprints).mockReset();
  vi.mocked(listBlueprints).mockImplementation(DEFAULT_BLUEPRINTS);
  // Package 2：扫参用例覆写 getBlueprint（多节点蓝图）/ getNodes——与其它工厂默认
  // 同纪律复位，防泄漏。
  vi.mocked(getBlueprint).mockReset();
  vi.mocked(getBlueprint).mockImplementation(async () => mocks.blueprint);
  vi.mocked(getNodes).mockReset();
  vi.mocked(getNodes).mockImplementation(async () => mocks.nodeDefs);
  vi.mocked(listMarketDatasets).mockReset();
  vi.mocked(listMarketDatasets).mockImplementation(async () => ({ datasets: [] }));
  vi.mocked(deleteMarketDataset).mockReset();
  vi.mocked(deleteMarketDataset).mockImplementation(async () => ({ deleted: 0 }));
  vi.mocked(compileLoom).mockReset();
  vi.mocked(compileLoom).mockImplementation(DEFAULT_COMPILE);
  // missing-UI W2：生命周期端点的覆写（409 / 422 / 计数）同纪律复位，防泄漏。
  vi.mocked(deleteRun).mockReset();
  vi.mocked(deleteRun).mockImplementation(async (runId: string) =>
    ({ deleted: runId, recording_removed: false }));
  vi.mocked(pruneRuns).mockReset();
  vi.mocked(pruneRuns).mockImplementation(async () => ({ deleted_count: 0 }));
  setLang("zh");
});

describe("Backtest page", () => {
  it("owns historical backtest controls and starts a backtest run", async () => {
    setLang("en");
    const view = render(createElement(Backtest));

    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    expect(view.textContent).toContain("Historical experiment");
    expect(view.textContent).toContain("Agent Committee");
    expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("2");
    expect(view.querySelectorAll("input[type='datetime-local']").length).toBeGreaterThanOrEqual(2);

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start"));
    expect(start).toBeTruthy();

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(mocks.startRun).toHaveBeenCalledTimes(1);
    expect(mocks.startRun.mock.calls[0][0]).toMatchObject({
      blueprint: expect.objectContaining({ id: "agent_committee_v1" }),
      inst: "SOL-USDT-SWAP",
      bar: "1m",
      start_ms: 0,
      end_ms: 120_000,
      mode: "backtest",
    });
  });
});

describe("Backtest page (desk-isomorphic)", () => {
  it("命令栏：编译后证书进 ProofHeader，warnings 出琥珀角标", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    // ProofHeader 的证明目标与证书数字
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expect(view.textContent).toContain("2 llm/bar");
    expect(view.textContent).toContain("warmup 20 bars");
    expect(view.textContent).toContain("⚠ 1");
  });

  it("▶ 开始（verdigris）发起 run 并且 SETUP 自动折叠；done 后展开", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    expect(start.className).toContain("verdigris");
    // SETUP 默认展开：能看到 datetime 输入
    expect(view.querySelectorAll("input[type='datetime-local']").length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startRun).toHaveBeenCalledTimes(1);
    // running → 折叠
    await waitFor(() =>
      expect(view.querySelectorAll("input[type='datetime-local']").length).toBe(0));
    // done → 展开
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() =>
      expect(view.querySelectorAll("input[type='datetime-local']").length).toBeGreaterThanOrEqual(2));
  });

  it("盖章：running 无成交=pending；首成交→sealed；done 零成交→不下单", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("awaiting seal"));
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 0, ts: 0, equity: 10_000,
        fills: [{ ts: 0, side: "buy", qty: 1, price: 1.5, tag: "entry" }] });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("SEALED"));
  });

  it("done 无成交→⟦不下单⟧（ProofHeader blocked 态）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      mocks.socketCallback?.({ type: "done" });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("no order"));
  });

  it("done + warmup_warning=true 显示 ochre 预热警示", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("warmup 20"));
    expect(view.textContent).toContain("bias window");
  });

  it("回放游标：running 时 K 线图只喂已回放的棒（迁移自 BacktestLab 测试）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("2"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 0, ts: 0, equity: 10_000, fills: [] });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("1"));
    expect(view.textContent).toContain("replaying");
  });

  it("速度切换不清空 run 证据链：running 中点速度按钮不重置回放状态/已回放证据", async () => {
    setLang("en");
    const api = await import("../../lib/api");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 0, ts: 0, equity: 10_000, fills: [] });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("1"));
    expect(view.textContent).toContain("replaying");

    const instant = Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Instant")!;
    // F1 之后这一下点击落在**已禁用**的按钮上（playback_ms 发射时就冻结了，运行中
    // 改速度是谎）——本用例的原始不变量不变：碰速度组不该清空回放状态或已回放证据。
    expect((instant as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      instant.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(view.textContent).toContain("replaying");
    expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("1");

    await act(async () => {
      mocks.socketCallback?.({ type: "done" });
      await Promise.resolve();
    });
    // 证据链未被打断：done 后仍会去拉 trace
    await waitFor(() => expect(api.getTrace).toHaveBeenCalled());
  });

  it("running 中 ▶ 不再禁用（E-Task 3：并发运行，running 不阻塞开跑）；速度段选在 ReplayCycle", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start")) as HTMLButtonElement;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // SETUP 自动折叠是 running 态的信号；▶ 本身不再因 running 被禁用——
    // 只有编译失败/非法窗口/空蓝图才会禁用它（E-Task 3 需求 3）。
    await waitFor(() =>
      expect(view.querySelectorAll("input[type='datetime-local']").length).toBe(0));
    expect(start.disabled).toBe(false);
    const speedButtons = Array.from(view.querySelectorAll("button"))
      .filter((b) => ["1x", "4x", "Instant"].includes(b.textContent ?? ""));
    expect(speedButtons).toHaveLength(3);
  });

  it("证据页签：done 后渲染 PA 证据（mock trace）", async () => {
    setLang("en");
    (await import("../../lib/api")).getTrace
      // @ts-expect-error mock
      .mockResolvedValue([{
        event_idx: 1, ts: 1, node_id: "pa",
        inputs: { candle: { ts: 1 } },
        outputs: { signal: { as_of: 1, value: { side: "hold", node_trace: {
          kind: "pa_two_stage", validation: { category: null, repairs: [] },
          payload: { diagnosis: { cycle_position: "spike", direction: "bearish",
                                  detected_patterns: [], key_signals: [] },
                     decision: { order_type: "不下单", order_direction: null },
                     strategy_files: [] } } } } },
      }]);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    // 审计 W2：周期值随界面语言（cyclePositionLabel）——en 页面出英文标签
    // （"spike" → "Spike"）；zh 侧由 PaCards.test 锁 "正常通道"。
    await waitFor(() => expect(view.textContent).toContain("Spike"));
    expect(view.textContent).not.toContain("尖峰");
  });

  it("门控页签渲染 GateView；页脚有 Terminal 链接", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const gates = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Gates")!;
    await act(async () => {
      gates.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // Terminal 路由是 hash 前缀匹配（App.tsx），带 ?run= 预选时 href 不再精确等于
    // "#/terminal"——用前缀选择器。
    const link = view.querySelector("a[href^='#/terminal']");
    expect(link?.textContent).toContain("Terminal");
  });
});

describe("Backtest page — D-Task 4 (history / compare / rerun / windows / slippage / honest status)", () => {
  it("① 历史轨：按 blueprint_id 客户端过滤、≤10 行；无 report 的行只显状态，不崩溃", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-old-0001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_700_000_000_000, label: null, error: null },
      { run_id: "run-other-01", blueprint_id: "other-blueprint", status: "completed",
        created_ms: 1_700_000_000_500, label: null, error: null },
      { run_id: "run-running1", blueprint_id: "agent_committee_v1", status: "running",
        created_ms: 1_700_000_001_000, label: "live one", error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => {
      if (id === "run-old-0001") return { report: { summary: { net_pnl: 321.5 } } };
      if (id === "run-running1") return { report: undefined };
      return DEFAULT_GET_RUN();
    });

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("live one"));
    expect(view.textContent).toContain("321.5");
    expect(view.textContent).toContain("completed");
    expect(view.textContent).toContain("running");
    // other-blueprint 的行永远不该出现——过滤在客户端完成。
    expect(view.textContent).not.toContain("run-other-01");
  });

  it("② 内联改名：点标签编辑；Enter 经 label 端点保存并更新列表；Esc 放弃改动", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-rename001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({ report: { summary: { net_pnl: 5 } } }));

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("5"));

    const labelButton = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("…"))!;
    expect(labelButton).toBeTruthy();
    act(() => { labelButton.click(); });

    const input = view.querySelector('input[aria-label="rename run"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    typeInto(input, "Best config");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });

    await waitFor(() => expect(view.textContent).toContain("Best config"));
    expect(labelRun).toHaveBeenCalledWith("run-rename001", "Best config");

    // Reopen and abandon with Esc — the saved label must survive untouched.
    const renamed = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Best config"))!;
    act(() => { renamed.click(); });
    const input2 = view.querySelector('input[aria-label="rename run"]') as HTMLInputElement;
    typeInto(input2, "discarded");
    act(() => {
      input2.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(view.textContent).toContain("Best config");
    expect(view.textContent).not.toContain("discarded");
  });

  it("③ 对比：仅 completed 行可勾选（上限 3）；渲染堆叠权益小图 + 相对首选基线的 diff 表", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-base00001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 3_000, label: "Base", error: null },
      { run_id: "run-other0002", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 2_000, label: "Other", error: null },
      { run_id: "run-fail00003", blueprint_id: "agent_committee_v1", status: "failed",
        created_ms: 1_000, label: null, error: "boom" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => {
      if (id === "run-base00001") {
        return { report: { summary: { net_pnl: 100, num_trades: 10, win_rate: 0.5 },
                            equity_curve: [[0, 10_000], [60_000, 10_100]] } };
      }
      if (id === "run-other0002") {
        return { report: { summary: { net_pnl: 150, num_trades: 8, win_rate: 0.6 },
                            equity_curve: [[0, 10_000], [60_000, 10_150]] } };
      }
      return { report: undefined, error: "boom" };
    });

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Base"));
    expect(view.textContent).toContain("Other");

    // Only the two completed rows get a compare checkbox — the failed row does not.
    const checkboxes = () => Array.from(view.querySelectorAll("input[type='checkbox']")) as HTMLInputElement[];
    await waitFor(() => expect(checkboxes()).toHaveLength(2));

    act(() => { checkboxes()[0].click(); }); // Base selected first -> baseline
    act(() => { checkboxes()[1].click(); }); // Other selected second

    await waitFor(() => expect(view.textContent).toContain("baseline"));
    const table = view.querySelector("table");
    expect(table).toBeTruthy();
    expect(table!.textContent).toContain("100"); // Base net_pnl (raw baseline column)
    expect(table!.textContent).toContain("+50"); // Other net_pnl delta vs Base (150-100)
    expect(table!.textContent).toContain("-2");  // Other trades delta vs Base (8-10)
    // Fix E2：win rate 以百分比渲染——基线列 50.0%，对比列 60.0% (+10.0%)，不再是
    // 裸分数 0.5/0.6。
    expect(table!.textContent).toContain("50.0%");
    expect(table!.textContent).toContain("60.0%");
    expect(table!.textContent).toContain("+10.0%");
    expect(table!.textContent).not.toContain("0.6"); // 未格式化的裸分数不该出现
  });

  it("④ 重跑：一键用当前 config 再走一次既有 run 流程（不切页）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const rerun = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Rerun"))!;
    expect(rerun).toBeTruthy();
    await act(async () => {
      rerun.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startRun).toHaveBeenCalledTimes(1);
  });

  it("⑤ 窗口档按钮设置 start/end；手动倒置窗口显示内联提示并禁用开始/重跑", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expect(view.textContent).not.toContain("Invalid window");

    const allBtn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "Full range")!;
    expect(allBtn).toBeTruthy();
    act(() => { allBtn.click(); });
    // 目录窗口 start_ms=0/end_ms=120_000 直接落回 config，不该冒出非法提示。
    expect(view.textContent).not.toContain("Invalid window");

    const [startInput] = Array.from(
      view.querySelectorAll("input[type='datetime-local']"),
    ) as HTMLInputElement[];
    typeInto(startInput, "2000-01-01T00:00");

    await waitFor(() => expect(view.textContent).toContain("Invalid window: start is after end"));
    const startBtn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    const rerunBtn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Rerun"))!;
    expect((startBtn as HTMLButtonElement).disabled).toBe(true);
    expect((rerunBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it("⑥ 滑点字段：SETUP 数字输入默认 0，写入的值随 buildBacktestRunBody 一起下发", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const slippageInput = view.querySelector('input[aria-label="slippage-bps"]') as HTMLInputElement;
    expect(slippageInput).toBeTruthy();
    expect(slippageInput.value).toBe("0");

    typeInto(slippageInput, "8");
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startRun.mock.calls[0][0]).toMatchObject({ slippage_bps: 8 });
  });

  it("⑦ 诚实状态：halted 显示熔断原因；failed 显示落库的 error 串（而非裸 chip）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;

    vi.mocked(getRun).mockImplementationOnce(async () => ({
      report: { fills: [], equity_curve: [], warmup_warning: false,
                summary: { halted: true, halt_reason: "drawdown_limit" } },
    }));
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("Circuit-broken: drawdown_limit"));

    // Rerun and fail: the ws message is generic, but the stored error is the real diagnosis.
    vi.mocked(getRun).mockImplementationOnce(async () => ({ error: "RuntimeError: node boom exploded" }));
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      mocks.socketCallback?.({ type: "error", message: "compile failed" });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("RuntimeError: node boom exploded"));
  });
});

describe("Backtest page — E-Task 3 (concurrent runs / live rail / honest 429)", () => {
  it("429（并发上限）：POST 失败走既有内联错误展示，不重试", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    mocks.startRun.mockRejectedValueOnce(
      Object.assign(new Error("too many active runs; wait for one to finish"), { status: 429 }));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("too many active runs"));
    expect(mocks.startRun).toHaveBeenCalledTimes(1);
  });

  it("新开的 run 立即出现在历史轨为 live 行（乐观占位，无需等 refreshHistory）；按行 停止 发 stop 命令", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expect(view.textContent).toContain("No runs yet for this blueprint");
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // run-1（mock 固定的 run_id）在自己 done/error 之前，historyRows 里还没有它——
    // 乐观合成的 live 行必须让它立刻出现，而不是等 refreshHistory。
    await waitFor(() => expect(view.textContent).toContain("run-1"));
    expect(view.textContent).not.toContain("No runs yet for this blueprint");
    // 没有对比勾选框：live 行不允许勾选对比。
    expect(view.querySelectorAll("input[type='checkbox']")).toHaveLength(0);
    // 命令栏一个 Stop + 历史轨这条 live 行自己的按行 Stop —— 两个。
    const stopButtons = Array.from(view.querySelectorAll("button")).filter((b) => b.textContent === "Stop");
    expect(stopButtons).toHaveLength(2);
    await act(async () => {
      stopButtons[stopButtons.length - 1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(mocks.socket.send).toHaveBeenCalledWith("stop");
  });

  it("live 行点标签聚焦而非改名：不应打开重命名输入框", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));
    const label = Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "run-1")!;
    // async act：W1 起 focusRun 会为聚焦 run 拉取 K 线——冲掉这笔异步写，消 act 警告。
    await act(async () => { label.click(); await Promise.resolve(); });
    expect(view.querySelector('input[aria-label="rename run"]')).toBeNull();
  });

  it("done 后：live 行从进度态换成 refreshHistory 落地的普通历史行，socket 被关闭", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    expect(mocks.socket.close).toHaveBeenCalled();
    // 命令栏那个 Stop 还在（focused 状态用它），但历史轨里针对这一行的按行 Stop
    // 消失了——它已经不是 live 行。
    await waitFor(() => {
      const stopButtons = Array.from(view.querySelectorAll("button")).filter((b) => b.textContent === "Stop");
      expect(stopButtons).toHaveLength(1);
    });
  });

  it("Fix 1（review）：done 之后、refreshHistory 落地之前——WS 词表(done)不会冒充后端状态渲染成一行", async () => {
    setLang("en");
    // 让 listRuns 永久 pending，直到我们手动放行——精确卡在 finishEntry（同步）
    // 之后、refreshHistory 落地（异步）之前那个窗口，不靠计时器赌时序。
    let releaseListRuns: ((rows: Record<string, any>[]) => void) | undefined;
    vi.mocked(listRuns).mockImplementation(
      () => new Promise((resolve) => { releaseListRuns = resolve; }));

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));

    await act(async () => {
      mocks.socketCallback?.({ type: "done" });
      await Promise.resolve();
    });
    // finishEntry 已经同步落地（liveRuns["run-1"].status 从 running 变成 done），但
    // refreshHistory 还卡在 listRuns() 里没回来——historyRows 依旧是 []。这一刻不该
    // 有任何一行顶着 WS 的 "done" 冒充后端状态渲染出来（review 指出的 bug：
    // statusChipClass 会落灰、对比勾选框也不出现，两边词表对不上）——乐观行应该
    // 整个消失，直到 refreshHistory 补上真实的后端状态。
    // Fix C 之后主图表头部的归属 chip 会合法地提到 run-1（图表确实还展示着它），
    // 所以"不冒充状态"的断言收窄到历史轨区块本身。
    const rail = () => Array.from(view.querySelectorAll("section"))
      .find((s) => s.textContent?.includes("Run history"))!;
    expect(rail().textContent).not.toContain("run-1");
    expect(view.textContent).toContain("No runs yet for this blueprint");
    expect(view.querySelectorAll("input[type='checkbox']")).toHaveLength(0);

    // 放行 refreshHistory：真实的后端状态（completed）落地后这一行正常出现，对比
    // 勾选框也回来了——证明不是永久消失，只是那个中间窗口不该冒充状态。
    releaseListRuns?.([
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: Date.now(), label: null, error: null },
    ]);
    await waitFor(() => expect(view.textContent).toContain("completed"));
    expect(rail().textContent).toContain("run-1");
    expect(view.querySelectorAll("input[type='checkbox']")).toHaveLength(1);
  });

  it("Fix 2（review）：并发发起两路——各自独立的 socket，两行各自进度，焦点跟随最新一次发起", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;

    // 第一路：run-1。
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));
    await act(async () => {
      mocks.callbacks.get("run-1")?.({ type: "bar", idx: 3, ts: 3_000, equity: 10_100, fills: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("bar 3"));

    // ▶ 不再因 running 被禁用（E-Task 3 需求 3）——第二次点击立刻发起第二路 run-2，
    // 用的是一个和 run-1 完全不同的 socket 对象/回调。
    expect((start as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-2"));
    expect(view.textContent).toContain("run-1"); // 两路并发，第一路的 live 行还在。
    expect(mocks.callbacks.get("run-1")).toBeDefined();
    expect(mocks.callbacks.get("run-2")).toBeDefined();
    expect(mocks.callbacks.get("run-1")).not.toBe(mocks.callbacks.get("run-2"));
    expect(mocks.sockets.get("run-1")).not.toBe(mocks.sockets.get("run-2"));

    await act(async () => {
      mocks.callbacks.get("run-2")?.({ type: "bar", idx: 7, ts: 7_000, equity: 20_200, fills: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("bar 7"));
    // 两行各自的进度都还在——run-1 停在它最后一次收到的 bar 3，没被 run-2 的事件覆盖。
    expect(view.textContent).toContain("bar 3");
    expect(view.textContent).toContain("bar 7");
    // 焦点跟在"最近一次发起"（run-2）——它的这一个 bar 事件把 focused equity 曲线
    // 推到 1 个点。
    expect(view.querySelector("[data-testid='backtest-equity']")?.getAttribute("data-count")).toBe("1");

    // run-1 不再聚焦：它后续的事件只更新它自己在历史轨里的那一行（bar 3 → bar 9），
    // 绝不碰主图表——run-2 的聚焦 equity 曲线点数保持不变。
    await act(async () => {
      mocks.callbacks.get("run-1")?.({ type: "bar", idx: 9, ts: 9_000, equity: 10_900, fills: [] });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("bar 9"));
    expect(view.textContent).toContain("bar 7"); // run-2 那一行没被 run-1 的事件影响。
    expect(view.querySelector("[data-testid='backtest-equity']")?.getAttribute("data-count")).toBe("1");
  });
});

describe("Backtest page — refreshHistory 竞态（latest-wins 合并）", () => {
  it("两路并发 done：旧 refreshHistory 的迟到写入不覆盖最新一次已落地的历史行", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;

    // 发起两路并发 run（run-1、run-2）——各自 done 时都会 fire 一次 refreshHistory。
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-2"));

    // 手动放行的 listRuns：每次调用都挂起，直到测试端 resolve——精确控制两次
    // 飞行中 refreshHistory 的落地顺序，不靠计时器赌时序（与 Fix 1 测试同手法）。
    const pendingListRuns: Array<(rows: Record<string, any>[]) => void> = [];
    vi.mocked(listRuns).mockImplementation(
      () => new Promise((resolve) => { pendingListRuns.push(resolve); }));
    vi.mocked(getRun).mockImplementation(async (id: string) => ({
      status: "completed", report: { summary: { net_pnl: id === "run-2" ? 222 : 111 } },
    }));

    // run-1 先 done（旧调用 A）、run-2 后 done（新调用 B）——两次 refreshHistory 交错在飞。
    await act(async () => { mocks.callbacks.get("run-1")?.({ type: "done" }); await Promise.resolve(); });
    await act(async () => { mocks.callbacks.get("run-2")?.({ type: "done" }); await Promise.resolve(); });
    expect(pendingListRuns).toHaveLength(2);

    // 新调用 B 先落地：完整快照——两条都 completed（含最新完成的 run-2）。
    pendingListRuns[1]([
      { run_id: "run-2", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 2_000, label: "fresh-two", error: null },
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "fresh-one", error: null },
    ]);
    await waitFor(() => expect(view.textContent).toContain("fresh-two"));
    expect(view.textContent).toContain("fresh-one");

    // 旧调用 A 最后落地：陈旧快照——缺最新完成的 run-2，run-1 还顶着 stale 标签。
    // 没有 latest-wins 合并时，这次迟到写入（skeleton + enriched 两笔）会盖掉 B 已
    // 落地的行：run-2 从轨上消失、stale 标签冒出来——正是 last-write-wins 竞态。
    pendingListRuns[0]([
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "stale-one", error: null },
    ]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(view.textContent).toContain("fresh-two");
    expect(view.textContent).toContain("fresh-one");
    expect(view.textContent).not.toContain("stale-one");
  });
});

describe("Backtest page — F-Task 2 (数据 block: OKX backfill + CSV import)", () => {
  it("拉取：调用 fetchMarketData（inst/bar/数量取自本区块输入），成功后展示 N 已写入并刷新市场目录", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    const instInput = view.querySelector('input[placeholder="BTC-USDT-SWAP"]') as HTMLInputElement;
    typeInto(instInput, "BTC-USDT");
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Fetch")!;
    const catalogCallsBefore = vi.mocked(getMarketCatalog).mock.calls.length;

    await act(async () => {
      fetchButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 审计 B：`inserted` 数的是写入行数（store 用 INSERT OR REPLACE），不是新增行数——
    // 文案随之改成"已写入 / 同 ts 被覆盖"，并把响应里本来就带着的窗口一并报出来。
    await waitFor(() =>
      expect(view.textContent).toContain("120 candles written (existing timestamps overwritten)"));
    expect(view.textContent).not.toContain("120 candles inserted");
    expect(fetchMarketData).toHaveBeenCalledWith({ inst: "BTC-USDT", bar: "1m", max_candles: 1000 });
    expect(vi.mocked(getMarketCatalog).mock.calls.length).toBeGreaterThan(catalogCallsBefore);
  });

  it("拉取：标的为空时点击展示提示，不发请求", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Fetch")!;

    await act(async () => {
      fetchButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(view.textContent).toContain("Instrument required");
    expect(fetchMarketData).not.toHaveBeenCalled();
  });

  it("拉取：网络/OKX 错误（502 detail）内联展示，不崩溃其它命令栏状态", async () => {
    setLang("en");
    vi.mocked(fetchMarketData).mockRejectedValueOnce(
      Object.assign(new Error("OKX fetch failed: network"), { status: 502 }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const instInput = view.querySelector('input[placeholder="BTC-USDT-SWAP"]') as HTMLInputElement;
    typeInto(instInput, "BTC-USDT");
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Fetch")!;

    await act(async () => {
      fetchButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("OKX fetch failed: network"));
  });

  it("CSV 导入：parseCsvCandles 解析成功后调用 importMarketData，展示 N 已写入并刷新市场目录", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const instInput = view.querySelector('input[placeholder="BTC-USDT-SWAP"]') as HTMLInputElement;
    typeInto(instInput, "ETH-USDT");
    const fileInput = view.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["ts,open,high,low,close\n0,1,2,0.5,1.5\n"], "candles.csv", { type: "text/csv" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });

    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    // CSV 导入与 OKX 回补写的是同一条 INSERT OR REPLACE，共用同一句话（导入响应不带
    // 窗口，故只有前半句）。
    await waitFor(() =>
      expect(view.textContent).toContain("2 candles written (existing timestamps overwritten)"));
    expect(importMarketData).toHaveBeenCalledWith({
      inst: "ETH-USDT", bar: "1m",
      candles: [{ ts: 0, open: 1, high: 2, low: 0.5, close: 1.5 }],
    });
  });

  it("CSV 导入：解析失败时展示 parser 的首个坏行错误，不调用 importMarketData", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const instInput = view.querySelector('input[placeholder="BTC-USDT-SWAP"]') as HTMLInputElement;
    typeInto(instInput, "ETH-USDT");
    const fileInput = view.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["ts,open,high,low,close\n0,-1,2,0.5,1.5\n"], "bad.csv", { type: "text/csv" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });

    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("row 0"));
    expect(importMarketData).not.toHaveBeenCalled();
  });
});

describe("Backtest page — UX round (dead controls / summary strip / focus visibility)", () => {
  it("Fix A：命令栏没有 单步/继续（本页 run 恒零断点，永远不会 pause）；停止与速度组保留", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const texts = Array.from(view.querySelectorAll("button")).map((b) => b.textContent);
    expect(texts).not.toContain("Step");
    expect(texts).not.toContain("Resume");
    expect(texts).toContain("Stop");
    // 速度段选（ReplayCycle）原样保留。
    expect(texts.filter((t) => ["1x", "4x", "Instant"].includes(t ?? ""))).toHaveLength(3);
  });

  it("Fix B：done 后渲染摘要条——win rate 以百分比示人，slippage_bps 自述随行", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    // 开跑前没有摘要条——它只属于"有落库 summary 的已完成 run"。
    expect(view.querySelector('[data-testid="run-summary"]')).toBeNull();
    vi.mocked(getRun).mockImplementationOnce(async () => ({
      report: { fills: [], equity_curve: [], warmup_warning: false,
                summary: { net_pnl: 123.45, return_pct: 1.23, max_drawdown: 0.1,
                           num_trades: 8, win_rate: 0.5, profit_factor: 1.75,
                           slippage_bps: 8 } },
    }));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.querySelector('[data-testid="run-summary"]')).toBeTruthy());
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("123.45");
    expect(view.querySelector('[data-testid="summary-return_pct"]')?.textContent).toContain("1.23");
    // 审计 B：max_drawdown 与 win_rate 同为 0–1 比率（paper.py），展示侧一起转百分比——
    // 此前"最大回撤 0.1"就摆在"收益率 % 1.23"旁边，两个比率差 100 倍量纲。
    expect(view.querySelector('[data-testid="summary-max_dd"]')?.textContent).toContain("10.0%");
    expect(view.querySelector('[data-testid="summary-trades"]')?.textContent).toContain("8");
    expect(view.querySelector('[data-testid="summary-win_rate"]')?.textContent).toContain("50.0%");
    expect(view.querySelector('[data-testid="summary-profit_factor"]')?.textContent).toContain("1.75");
    expect(view.querySelector('[data-testid="summary-slippage_bps"]')?.textContent).toContain("8 bps");
  });

  it("Fix B：零成交 run 摘要卡诚实归零——win rate 显 —；slippage_bps 缺失时卡片不臆造", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    vi.mocked(getRun).mockImplementationOnce(async () => ({
      report: { fills: [], equity_curve: [], warmup_warning: false,
                summary: { net_pnl: 0, return_pct: 0, max_drawdown: 0,
                           num_trades: 0, win_rate: 0, profit_factor: null } },
    }));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.querySelector('[data-testid="run-summary"]')).toBeTruthy());
    // 卡片照常出现、值是诚实的 0——不因"空跑"而藏起整条摘要。
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("0");
    expect(view.querySelector('[data-testid="summary-trades"]')?.textContent).toContain("0");
    // trades=0 时 win rate 是 0/0——显 —，不显误导性的 0.0%。
    const winRate = view.querySelector('[data-testid="summary-win_rate"]')?.textContent ?? "";
    expect(winRate).toContain("—");
    expect(winRate).not.toContain("%");
    // sanitize 后的 null profit_factor → —，不臆造数字。
    expect(view.querySelector('[data-testid="summary-profit_factor"]')?.textContent).toContain("—");
    // 后端没给 slippage_bps——整张卡不出现，而不是编一个 0 bps。
    expect(view.querySelector('[data-testid="summary-slippage_bps"]')).toBeNull();
  });

  it("Fix C：focused 行高亮 + 主图表头部 chip 标注归属；done 落地后仍保持（含命名）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    // 开跑前：无 focused 行、无归属 chip。
    expect(view.querySelector('[data-focused="true"]')).toBeNull();
    expect(view.textContent).not.toContain("run run-");
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // live 行（乐观占位）就是 focused 行——带高亮标记；主图表头部出现短 id chip。
    await waitFor(() =>
      expect(view.querySelector('[data-focused="true"]')?.textContent).toContain("run-1"));
    expect(view.textContent).toContain("run run-1");

    // done 落地成普通历史行后：焦点标注不消失——图表仍展示这条 run 的结果；
    // 已命名的 run，chip 一并展示 label。
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "My run", error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", report: { summary: { net_pnl: 5 } },
    }));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("run run-1 · My run"));
    expect(view.querySelector('[data-focused="true"]')?.textContent).toContain("My run");
  });

  it("陈旧 getRun 护栏（review blocking）：焦点易主后，旧聚焦 run 迟到的 done 报告不污染主区", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;

    // 两路并发：run-1 先发起，run-2 后发起并成为 focused（焦点跟随最新发起）。
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run run-2"));

    // focused 的 run-2 done——它的 getRun 手动挂起（与 refreshHistory 竞态测试同
    // 手法），精确卡出"报告仍在飞、用户已切走焦点"的窗口。
    let releaseGetRun: ((r: Record<string, unknown>) => void) | undefined;
    vi.mocked(getRun).mockImplementationOnce(
      () => new Promise((resolve) => { releaseGetRun = resolve; }));
    await act(async () => {
      mocks.callbacks.get("run-2")?.({ type: "done" });
      await Promise.resolve();
    });

    // 用户点仍在跑的 run-1 那行——focusRun 清空主区，chip 归属改为 run-1。
    const label1 = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "run-1")!;
    await act(async () => { label1.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("run run-1"));

    // run-2 迟到的报告此刻才落地——焦点已易主，必须整体放弃写入。
    releaseGetRun?.({
      report: { fills: [{ ts: 0, side: "buy", qty: 1, price: 1.5, tag: "stale" }],
                equity_curve: [[0, 10_000], [60_000, 10_100]], warmup_warning: true,
                summary: { net_pnl: 999, num_trades: 3, win_rate: 0.5 } },
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // 主区仍是 run-1 的（空）状态：无摘要条、无权益曲线、无预热警示，chip 不回跳。
    expect(view.querySelector('[data-testid="run-summary"]')).toBeNull();
    expect(view.querySelector("[data-testid='backtest-equity']")?.getAttribute("data-count")).toBe("0");
    expect(view.textContent).not.toContain("bias window");
    expect(view.textContent).toContain("run run-1");
    expect(view.textContent).not.toContain("run run-2");
  });

  // W1 契约替换：旧用例断言"改配置清空主区 + chip 消失"（a7dfe7c 的模型——结果
  // 属于 config 表单）。模型已刻意换成 run-centric：结果属于 RUN，config 只是发射
  // 台——同一操作现在断言 chip/摘要条/成交全部原样保留。
  it("W1：done 后编辑 config——chip、摘要条、成交与 focused 高亮全部保留（证据不随配置销毁）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { fills: [{ ts: 0, side: "buy", qty: 1, price: 1.5, tag: "entry" }],
                equity_curve: [[0, 10_000], [60_000, 10_050]], warmup_warning: false,
                summary: { net_pnl: 42, num_trades: 1, win_rate: 1 } },
    }));
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.querySelector('[data-testid="run-summary"]')).toBeTruthy());
    await waitFor(() => expect(view.querySelector('[data-focused="true"]')).toBeTruthy());
    expect(view.textContent).toContain("run run-1");
    expect(view.textContent).toContain("Fills · 1");

    // done 后 SETUP 自动展开——改滑点走 updateConfig（任一 config 编辑入口等价）。
    const slippageInput = view.querySelector('input[aria-label="slippage-bps"]') as HTMLInputElement;
    typeInto(slippageInput, "5");

    // 新契约：config 编辑只动发射台——聚焦 run 的证据（chip/strip/fills/高亮）寸步不移。
    expect(view.textContent).toContain("run run-1");
    expect(view.querySelector('[data-testid="run-summary"]')).toBeTruthy();
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("42");
    expect(view.textContent).toContain("Fills · 1");
    expect(view.querySelector('[data-focused="true"]')).toBeTruthy();
  });
});

describe("Backtest page — W1 (run-centric results / reopen historical runs)", () => {
  it("W1.4：点历史 completed 行体重开——getRun 载回报告、按该 run 参数取 K 线，chip 与高亮归属它", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-hist0001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      params: { inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 111, end_ms: 999 },
      report: { fills: [{ ts: 0, side: "buy", qty: 1, price: 1.5, tag: "entry" }],
                equity_curve: [[0, 10_000], [60_000, 10_050]], warmup_warning: false,
                summary: { net_pnl: 50, num_trades: 1, win_rate: 1 } },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector('[data-run-row="run-hist0001"]')).toBeTruthy());
    // 重开前：无归属 chip、无摘要条。
    expect(view.textContent).not.toContain("run …st0001");
    expect(view.querySelector('[data-testid="run-summary"]')).toBeNull();

    const row = view.querySelector('[data-run-row="run-hist0001"]') as HTMLElement;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 报告落回主区：摘要条 + 成交 + 归属 chip + focused 高亮。
    await waitFor(() => expect(view.querySelector('[data-testid="run-summary"]')).toBeTruthy());
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("50");
    expect(view.textContent).toContain("run …st0001");
    expect(view.querySelector('[data-focused="true"]')?.getAttribute("data-run-row")).toBe("run-hist0001");
    expect(view.textContent).toContain("Fills · 1");
    // K 线按该 run 的落库参数取（getRun 的 params）——不是 config 预览窗口。
    expect(getCandles).toHaveBeenCalledWith("DOGE-USDT-SWAP", "5m",
      { start: 111, end: 999, limit: 5000 });
  });

  it("W1.4：无 report 的 failed 行重开——聚焦 + 诚实空态（无摘要条），error 展示保留", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-fail0001", blueprint_id: "agent_committee_v1", status: "failed",
        created_ms: 1_000, label: null, error: "RuntimeError: node boom exploded" },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "failed", error: "RuntimeError: node boom exploded",
      params: { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000 },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector('[data-run-row="run-fail0001"]')).toBeTruthy());
    const row = view.querySelector('[data-run-row="run-fail0001"]') as HTMLElement;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("run …il0001"));
    expect(view.querySelector('[data-focused="true"]')?.getAttribute("data-run-row")).toBe("run-fail0001");
    // 诚实空态：不伪造摘要条/成交；落库 error 串照亮。
    expect(view.querySelector('[data-testid="run-summary"]')).toBeNull();
    expect(view.textContent).toContain("RuntimeError: node boom exploded");
  });

  it("W1 陈旧护栏：重开 A 后紧接重开 B——A 迟到的报告与 K 线整体放弃写入，B 的视图不被污染", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-aaaa0001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 2_000, label: "A", error: null },
      { run_id: "run-bbbb0002", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "B", error: null },
    ]);
    // 手动放行的 getRun/getCandles（与既有竞态测试同手法）：按 run_id/inst 建挂起
    // 队列，精确控制"B 先落地、A 最后落地"的交错，不靠计时器赌时序。
    const pendingGetRun = new Map<string, Array<(r: Record<string, unknown>) => void>>();
    vi.mocked(getRun).mockImplementation((id: string) =>
      new Promise((resolve) => {
        const list = pendingGetRun.get(id) ?? [];
        list.push(resolve as (r: Record<string, unknown>) => void);
        pendingGetRun.set(id, list);
      }));
    const releaseGetRun = async (id: string, payload: Record<string, unknown>) => {
      await act(async () => {
        for (const resolve of pendingGetRun.get(id) ?? []) resolve(payload);
        pendingGetRun.set(id, []);
        await Promise.resolve();
      });
    };
    type CandleRowT = { ts: number; open: number; high: number; low: number; close: number; volume: number };
    const pendingCandles = new Map<string, Array<(rows: CandleRowT[]) => void>>();
    vi.mocked(getCandles).mockImplementation((inst: string) =>
      new Promise((resolve) => {
        const list = pendingCandles.get(inst) ?? [];
        list.push(resolve as (rows: CandleRowT[]) => void);
        pendingCandles.set(inst, list);
      }));
    const releaseCandles = async (inst: string, rows: CandleRowT[]) => {
      await act(async () => {
        for (const resolve of pendingCandles.get(inst) ?? []) resolve(rows);
        pendingCandles.set(inst, []);
        await Promise.resolve();
      });
    };
    const mkCandle = (i: number): CandleRowT =>
      ({ ts: i * 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 });

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector('[data-run-row="run-aaaa0001"]')).toBeTruthy());

    // 重开 A：它的 getRun 在飞。
    await act(async () => {
      (view.querySelector('[data-run-row="run-aaaa0001"]') as HTMLElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // A 的报告先落地（此刻仍聚焦 A）——它的 K 线转入在飞。
    await releaseGetRun("run-aaaa0001", {
      status: "completed",
      params: { inst: "AAA-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 100 },
      report: { fills: [], equity_curve: [], summary: { net_pnl: 111, num_trades: 1, win_rate: 1 } },
    });
    await waitFor(() =>
      expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("111"));

    // 立刻重开 B——焦点易主；B 的报告与 K 线相继落地。
    await act(async () => {
      (view.querySelector('[data-run-row="run-bbbb0002"]') as HTMLElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await releaseGetRun("run-bbbb0002", {
      status: "completed",
      params: { inst: "BBB-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 100 },
      report: { fills: [], equity_curve: [], summary: { net_pnl: 222, num_trades: 2, win_rate: 0.5 } },
    });
    await releaseCandles("BBB-USDT-SWAP", [mkCandle(0), mkCandle(1)]);
    await waitFor(() =>
      expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("2"));
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("222");
    expect(view.textContent).toContain("run …bb0002");

    // A 的 K 线最后才落地（3 根）——焦点已是 B，护栏必须整体放弃这笔陈旧写入。
    await releaseCandles("AAA-USDT-SWAP", [mkCandle(0), mkCandle(1), mkCandle(2)]);
    expect(view.querySelector("[data-testid='backtest-candles']")?.getAttribute("data-count")).toBe("2");
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).toContain("222");
    expect(view.textContent).toContain("run …bb0002");
    // 主区摘要条不含 A 的 111——轨上 A 行照常显示自己的 111（那是历史轨的合法归属）。
    expect(view.querySelector('[data-testid="summary-net_pnl"]')?.textContent).not.toContain("111");
  });
});

describe("Backtest page — W2 (market pin survives blueprint switch)", () => {
  it("W2：手选 DOGE 后切蓝图——市场/窗口沿用并出提示；用蓝图默认 一键回退", async () => {
    setLang("en");
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    vi.mocked(getMarketCatalog).mockResolvedValue([
      { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000, count: 3 },
      { inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 600_000, count: 50 },
    ]);

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expect(marketSelect(view).value).toBe("SOL-USDT-SWAP");

    // 命令栏手选 DOGE → pin。
    selectInto(marketSelect(view), "DOGE-USDT-SWAP");
    await waitFor(() => expect(marketSelect(view).value).toBe("DOGE-USDT-SWAP"));

    // 切蓝图：pinned 市场仍在目录——沿用 DOGE·5m，不悄悄重置回蓝图默认 SOL·1m。
    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");
    await waitFor(() => expect(view.textContent).toContain("keeping your DOGE-USDT-SWAP · 5m"));
    expect(marketSelect(view).value).toBe("DOGE-USDT-SWAP");
    expect(view.textContent).toContain("Blueprint default SOL-USDT-SWAP · 1m");

    // 一键回退：清 pin、config 重新从蓝图默认 derive——提示消失。
    const revert = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Use blueprint default")!;
    await act(async () => { revert.click(); await Promise.resolve(); });
    await waitFor(() => expect(marketSelect(view).value).toBe("SOL-USDT-SWAP"));
    expect(view.textContent).not.toContain("keeping your");
  });
});

describe("Backtest page — W3 (dataset inventory in the 数据 block)", () => {
  it("W3：库存懒加载——首次展开才拉清单；删除经 confirm 点名 inst+bar，清单与市场目录一并刷新", async () => {
    setLang("zh");
    vi.mocked(listMarketDatasets)
      .mockResolvedValueOnce({ datasets: [
        { inst: "SOL-USDT-SWAP", bar: "1m", count: 120, start_ms: 0, end_ms: 86_400_000 },
        { inst: "DOGE-USDT-SWAP", bar: "5m", count: 50, start_ms: 0, end_ms: 600_000 },
      ] })
      .mockResolvedValue({ datasets: [
        { inst: "SOL-USDT-SWAP", bar: "1m", count: 120, start_ms: 0, end_ms: 86_400_000 },
      ] });
    vi.mocked(deleteMarketDataset).mockResolvedValue({ deleted: 50 });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    // 懒加载：展开前不拉清单。
    expect(listMarketDatasets).not.toHaveBeenCalled();

    const inventoryToggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.startsWith("库存"))!;
    await act(async () => { inventoryToggle.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("120 根"));
    expect(listMarketDatasets).toHaveBeenCalledTimes(1);
    expect(view.textContent).toContain("库存 2");
    expect(view.textContent).toContain("DOGE-USDT-SWAP · 5m · 50 根");

    // 删除 DOGE 行：confirm 点名 inst+bar → POST → 清单 + 目录一并刷新。
    const catalogCallsBefore = vi.mocked(getMarketCatalog).mock.calls.length;
    const deleteButtons = Array.from(
      view.querySelectorAll('[data-testid="dataset-inventory"] button'))
      .filter((b) => b.textContent === "删除");
    expect(deleteButtons).toHaveLength(2);
    await act(async () => {
      deleteButtons[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0][0])).toContain("DOGE-USDT-SWAP · 5m");
    expect(deleteMarketDataset).toHaveBeenCalledWith("DOGE-USDT-SWAP", "5m");
    await waitFor(() => expect(view.textContent).toContain("已删除 50 根"));
    await waitFor(() => expect(view.textContent).not.toContain("DOGE-USDT-SWAP · 5m · 50 根"));
    expect(listMarketDatasets).toHaveBeenCalledTimes(2);
    expect(vi.mocked(getMarketCatalog).mock.calls.length).toBeGreaterThan(catalogCallsBefore);
    expect(view.textContent).toContain("库存 1");
    confirmSpy.mockRestore();
  });

  it("W3：取消 confirm 则不发删除请求", async () => {
    setLang("zh");
    vi.mocked(listMarketDatasets).mockResolvedValue({ datasets: [
      { inst: "SOL-USDT-SWAP", bar: "1m", count: 120, start_ms: 0, end_ms: 86_400_000 },
    ] });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    const inventoryToggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.startsWith("库存"))!;
    await act(async () => { inventoryToggle.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("120 根"));

    const deleteButton = Array.from(
      view.querySelectorAll('[data-testid="dataset-inventory"] button'))
      .find((b) => b.textContent === "删除")!;
    await act(async () => {
      deleteButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(deleteMarketDataset).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("W3：删除当前选中的数据集——市场选择回落到目录首项并清掉 W2 pin", async () => {
    setLang("zh");
    vi.mocked(getMarketCatalog)
      .mockResolvedValueOnce([
        { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000, count: 3 },
        { inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 600_000, count: 50 },
      ])
      .mockResolvedValue([
        { inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 600_000, count: 50 },
      ]);
    vi.mocked(listMarketDatasets)
      .mockResolvedValueOnce({ datasets: [
        { inst: "SOL-USDT-SWAP", bar: "1m", count: 3, start_ms: 0, end_ms: 120_000 },
        { inst: "DOGE-USDT-SWAP", bar: "5m", count: 50, start_ms: 0, end_ms: 600_000 },
      ] })
      .mockResolvedValue({ datasets: [
        { inst: "DOGE-USDT-SWAP", bar: "5m", count: 50, start_ms: 0, end_ms: 600_000 },
      ] });
    vi.mocked(deleteMarketDataset).mockResolvedValue({ deleted: 3 });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    // 蓝图默认 SOL·1m 与目录精确匹配——当前选中即将被删的数据集。
    await waitFor(() => expect(marketSelect(view).value).toBe("SOL-USDT-SWAP"));

    const inventoryToggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.startsWith("库存"))!;
    await act(async () => { inventoryToggle.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("SOL-USDT-SWAP · 1m"));

    const deleteButtons = Array.from(
      view.querySelectorAll('[data-testid="dataset-inventory"] button'))
      .filter((b) => b.textContent === "删除");
    await act(async () => {
      deleteButtons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(deleteMarketDataset).toHaveBeenCalledWith("SOL-USDT-SWAP", "1m");
    // 刷新后的目录已无 SOL·1m——市场选择回落到目录首项 DOGE·5m。
    await waitFor(() => expect(marketSelect(view).value).toBe("DOGE-USDT-SWAP"));
    confirmSpy.mockRestore();
  });

  // ── 审计（backtest）：派生周期下删掉 1m 底料 ──
  // 目录里的非 1m 窗口是后端从 1m 底料**现合成的**（sqlite_source.catalog），库存列表
  // 却只列物理存在的 (inst,bar)。选着 SOL·5m 去删 SOL·1m 时，被删行的 bar 与当前 bar
  // 不相等——旧判据 (wasSelected && !stillExists) 整个不触发，可 5m 已随底料一起蒸发：
  // 指令栏还指着一个不存在的市场，预览零行，而 ▶ 开始 仍可点，于是能起一发跑了 0 根棒、
  // 却以 completed 落库进历史与对比的"真实"空跑。
  it("审计：选着派生的 5m 删掉 1m 底料——市场同样回落到目录首项", async () => {
    setLang("zh");
    // 蓝图默认就落在派生窗口 SOL·5m 上（目录里有精确匹配 → initialBacktestConfig 取它）。
    vi.mocked(getBlueprint).mockImplementation(async () => ({
      ...mocks.blueprint,
      nodes: [{ id: "feed", type: "candle_feed", params: { inst: "SOL-USDT-SWAP", bar: "5m" } }],
    }));
    vi.mocked(getMarketCatalog)
      .mockResolvedValueOnce([
        { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000, count: 3 },
        // 合成窗口：物理上并不存在，随 1m 底料一起生灭
        { inst: "SOL-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 120_000, count: 1 },
        { inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 600_000, count: 50 },
      ])
      .mockResolvedValue([
        { inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 600_000, count: 50 },
      ]);
    // 库存只列物理存在的组：SOL 只有 1m 一行，没有 5m 行可删。
    vi.mocked(listMarketDatasets)
      .mockResolvedValueOnce({ datasets: [
        { inst: "SOL-USDT-SWAP", bar: "1m", count: 3, start_ms: 0, end_ms: 120_000 },
        { inst: "DOGE-USDT-SWAP", bar: "5m", count: 50, start_ms: 0, end_ms: 600_000 },
      ] })
      .mockResolvedValue({ datasets: [
        { inst: "DOGE-USDT-SWAP", bar: "5m", count: 50, start_ms: 0, end_ms: 600_000 },
      ] });
    vi.mocked(deleteMarketDataset).mockResolvedValue({ deleted: 3 });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    await waitFor(() => expect(marketSelect(view).value).toBe("SOL-USDT-SWAP"));

    const inventoryToggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.startsWith("库存"))!;
    await act(async () => { inventoryToggle.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("SOL-USDT-SWAP · 1m"));
    // 前提坐实：库存里根本没有 SOL·5m 这一行——它只活在合成目录里
    //（指令栏/ProofHeader 里那句 "SOL-USDT-SWAP · 5m" 正是当前选中的市场，故只查库存面板）。
    expect(view.querySelector('[data-testid="dataset-inventory"]')!.textContent)
      .not.toContain("SOL-USDT-SWAP · 5m");

    const deleteButtons = Array.from(
      view.querySelectorAll('[data-testid="dataset-inventory"] button'))
      .filter((b) => b.textContent === "删除");
    await act(async () => {
      deleteButtons[0].dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(deleteMarketDataset).toHaveBeenCalledWith("SOL-USDT-SWAP", "1m");

    // 回归点：断言必须落在 **config 自己**上，不能看 <select>.value——选项列表里没有
    // SOL 时浏览器会退回第 0 项，于是选择器"看着"已经是 DOGE，而 config 仍钉在
    // SOL·5m 上（这正是这个 bug 最难看见的地方）。ProofHeader 的市场行直接渲染
    // `${config.inst} · ${config.bar}`，是这一页唯一诚实的探针。
    await waitFor(() => expect(view.textContent).toContain("DOGE-USDT-SWAP · 5m"));
    expect(view.textContent).not.toContain("SOL-USDT-SWAP · 5m");
    confirmSpy.mockRestore();
  });
});

describe("Backtest page — param sweep (扫参：批量发射 / 自动命名 / 自动对比)", () => {
  // 展开 SETUP 里默认折叠的扫参块。按 aria-label 定位而非文案 "expand"：Package 3
  // 之后 SETUP 里有两个默认折叠的块（训练/验证切分 与 扫参），按文案会抓到先出现
  // 的那一个。
  function expandSweep(view: HTMLElement): void {
    const toggle = view.querySelector("button[data-testid='sweep-toggle']") as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    act(() => { toggle.click(); });
  }

  it("扫参①：3 个滑点取值→3 次 POST 各带覆写的 slippage_bps，3 次 slip= 标签，焦点跟最后一路", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    expandSweep(view);
    const valuesInput = view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement;
    expect(valuesInput.value).toBe("0, 5, 15, 25"); // 设计钉死的默认预填
    typeInto(valuesInput, "5, 15, 25");
    const startSweep = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep") as HTMLButtonElement;
    expect(startSweep.disabled).toBe(false);
    await act(async () => {
      startSweep.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(3));
    expect(mocks.startRun.mock.calls.map((c) => (c[0] as { slippage_bps: number }).slippage_bps))
      .toEqual([5, 15, 25]);
    await waitFor(() => expect(labelRun).toHaveBeenCalledTimes(3));
    expect(vi.mocked(labelRun).mock.calls).toEqual([
      ["run-1", "slip=5"], ["run-2", "slip=15"], ["run-3", "slip=25"],
    ]);
    // 三条乐观 live 行都在轨上；焦点跟随最新发射（run-3）；进度线在证明层可见。
    expect(view.textContent).toContain("run-1");
    expect(view.textContent).toContain("run run-3");
    expect(view.textContent).toContain("sweeping 0/3 done");
    // 扫参进行中：启动钮转为禁用（同一时刻只许一轮）。
    expect(startSweep.disabled).toBe(true);
  });

  it("扫参②：第 3 路 429→停止后续发射，内联 并发已满 2/3 提示，前两路不受影响", async () => {
    setLang("en");
    mocks.startRun
      .mockResolvedValueOnce({ run_id: "run-1" })
      .mockResolvedValueOnce({ run_id: "run-2" })
      .mockRejectedValueOnce(Object.assign(
        new Error("too many active runs; wait for one to finish"), { status: 429 }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    expandSweep(view);
    typeInto(view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement, "5, 15, 25");
    const startSweep = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep")!;
    await act(async () => {
      startSweep.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 第 3 次 POST 被 429 拒——不再有第 4 次（无重试）。
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(view.textContent).toContain("concurrency full: launched 2/3"));
    expect(view.textContent).toContain("too many active runs");
    // 前两路照常在跑：各自 socket 已开，乐观行在轨上；第三路从未发射。
    expect(mocks.callbacks.get("run-1")).toBeDefined();
    expect(mocks.callbacks.get("run-2")).toBeDefined();
    expect(mocks.callbacks.get("run-3")).toBeUndefined();
    expect(view.textContent).toContain("run-1");
    expect(view.textContent).toContain("run-2");
    expect(view.textContent).toContain("sweeping 0/2 done");
    expect(vi.mocked(labelRun).mock.calls).toEqual([["run-1", "slip=5"], ["run-2", "slip=15"]]);
  });

  it("扫参③：全部终态→显式 refreshHistory 后按后端词表挑 completed 整批勾进对比（error 的排除）", async () => {
    setLang("en");
    // 手动放行的 listRuns（挂起队列）：卡住 finalize 的显式刷新，证明对比写入发生
    // 在刷新落地之后、且读的是后端词表（completed/failed），不是 WS 的 done/error。
    const parked: Array<(rows: Record<string, any>[]) => void> = [];
    vi.mocked(listRuns).mockImplementation(() => new Promise((res) => parked.push(res)));
    vi.mocked(getRun).mockImplementation(async (id: string) =>
      id === "run-2"
        ? { status: "failed", error: "boom" }
        : { status: "completed", report: { summary: { net_pnl: 1 } } });

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expandSweep(view);
    typeInto(view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement, "5, 15, 25");
    const startSweep = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep")!;
    await act(async () => {
      startSweep.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(3));

    // WS 词表全终态：run-1 done、run-2 error、run-3 done。
    await act(async () => { mocks.callbacks.get("run-1")?.({ type: "done" }); await Promise.resolve(); });
    await act(async () => {
      mocks.callbacks.get("run-2")?.({ type: "error", message: "boom" });
      await Promise.resolve();
    });
    await act(async () => { mocks.callbacks.get("run-3")?.({ type: "done" }); await Promise.resolve(); });

    // finalize 的刷新仍被卡住——此刻不许提前写 compareIds。
    expect(view.querySelectorAll("input[type='checkbox']:checked")).toHaveLength(0);
    await waitFor(() => expect(view.textContent).toContain("sweeping 3/3 done"));

    // 放行全部挂起的 listRuns（done 回调的 fire-and-forget + finalize 的显式刷新——
    // latest-wins 由 refreshSeq 决定，只有最后的 finalize 落地）。
    const rows = [
      { run_id: "run-3", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 3_000, label: "slip=25", error: null },
      { run_id: "run-2", blueprint_id: "agent_committee_v1", status: "failed",
        created_ms: 2_000, label: "slip=15", error: "boom" },
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "slip=5", error: null },
    ];
    await act(async () => {
      for (const release of parked) release(rows);
      await Promise.resolve();
    });

    // completed 的 run-1/run-3 自动勾上；failed 的 run-2 被排除（连勾选框都没有）。
    await waitFor(() =>
      expect(view.querySelectorAll("input[type='checkbox']:checked")).toHaveLength(2));
    const checkedLabels = (Array.from(
      view.querySelectorAll("input[type='checkbox']:checked")) as HTMLInputElement[])
      .map((c) => c.getAttribute("aria-label"));
    expect(checkedLabels).toEqual(expect.arrayContaining(["compare run-1", "compare run-3"]));
    // tracker 撤下（进度线消失），对比面板出现。
    expect(view.textContent).not.toContain("sweeping");
    await waitFor(() => expect(view.textContent).toContain("baseline"));
  });

  it("扫参④：finalize 在飞时切蓝图→tracker 清空，迟到的刷新靠身份校验放弃，不写 compareIds", async () => {
    setLang("en");
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    const parked: Array<(rows: Record<string, any>[]) => void> = [];
    vi.mocked(listRuns).mockImplementation(() => new Promise((res) => parked.push(res)));
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", report: { summary: { net_pnl: 1 } },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expandSweep(view);
    typeInto(view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement, "5, 15");
    const startSweep = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep")!;
    await act(async () => {
      startSweep.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(2));

    // 两路都终态→finalize 启动、其 listRuns 挂起在飞。
    await act(async () => { mocks.callbacks.get("run-1")?.({ type: "done" }); await Promise.resolve(); });
    await act(async () => { mocks.callbacks.get("run-2")?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("sweeping 2/2 done"));

    // 切蓝图：closeAllSockets 同站清空 tracker——进度线立即撤下。
    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");
    await waitFor(() => expect(view.textContent).not.toContain("sweeping"));

    // 放行全部挂起的 listRuns——迟到的 finalize 靠身份校验（sweepRef 已清）放弃：
    // 行可以落地（勾选框出现），但一个都不许被自动勾上。
    const rows = [
      { run_id: "run-2", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 2_000, label: "slip=15", error: null },
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "slip=5", error: null },
    ];
    await act(async () => {
      for (const release of parked) release(rows);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.querySelectorAll("input[type='checkbox']:checked")).toHaveLength(0);
    expect(view.textContent).not.toContain("baseline");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Package 2 —— 蓝图参数扫描（ParamSpec 驱动的选择器 / 每路 arm 各自变异的 loom）。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — blueprint param sweep (扫参覆盖蓝图参数)", () => {
  const sweepToggle = (view: HTMLElement): HTMLButtonElement =>
    view.querySelector("[data-testid='sweep-toggle']") as HTMLButtonElement;
  const openSweep = (view: HTMLElement) => { act(() => { sweepToggle(view).click(); }); };
  const paramSelect = (view: HTMLElement): HTMLSelectElement =>
    view.querySelector("select[aria-label='sweep-param']") as HTMLSelectElement;
  const valuesInput = (view: HTMLElement): HTMLInputElement =>
    view.querySelector("input[aria-label='sweep-values']") as HTMLInputElement;
  const startSweepBtn = (view: HTMLElement): HTMLButtonElement =>
    Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep") as HTMLButtonElement;
  // POST body 里那张蓝图的 ema.period——每一路 arm 都该是各自独立的一份。
  const postedPeriod = (call: number): unknown => {
    const body = mocks.startRun.mock.calls[call][0] as { blueprint: Loom };
    return body.blueprint.nodes.find((n) => n.id === "ema")?.params.period;
  };

  async function renderWithSweepBlueprint(): Promise<HTMLDivElement> {
    vi.mocked(getBlueprint).mockImplementation(async () => mocks.sweepBlueprint);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    return view;
  }

  it("P2①：选择器按 optgroup 列出蓝图的数值参数（str/bool/带 choices 的排除）", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBeGreaterThan(3));

    expect(Array.from(paramSelect(view).options).map((o) => o.value)).toEqual([
      "slippage_bps", "fee_rate", "cash",
      "bp:feed.limit", "bp:ema.period", "bp:ema.alpha",
    ]);
    // 排除项：str（source/inst/bar）、bool（enabled）、带 choices 的 int（mode）。
    const values = Array.from(paramSelect(view).options).map((o) => o.value);
    for (const excluded of ["bp:ema.source", "bp:ema.enabled", "bp:ema.mode", "bp:feed.inst"]) {
      expect(values).not.toContain(excluded);
    }
    const groups = Array.from(paramSelect(view).querySelectorAll("optgroup"))
      .map((g) => g.getAttribute("label"));
    expect(groups).toEqual(["Cost params", "Blueprint params"]);
    // 选项文案是 节点.参数；title 带 label/单位/范围（ParamSpec 的真实边界）。
    const period = Array.from(paramSelect(view).options).find((o) => o.value === "bp:ema.period")!;
    expect(period.textContent).toBe("ema.period");
    expect(period.title).toContain("Period");
    expect(period.title).toContain("bar");
    expect(period.title).toContain("2");
    expect(period.title).toContain("400");
  });

  it("P2②：节点注册表懒取——首次展开才拉，再开合不重复拉", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    expect(getNodes).not.toHaveBeenCalled();

    openSweep(view);
    await waitFor(() => expect(getNodes).toHaveBeenCalledTimes(1));
    openSweep(view);  // 折叠
    openSweep(view);  // 再展开
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    expect(getNodes).toHaveBeenCalledTimes(1);
  });

  it("P2③：换参数即按 ParamSpec 默认值预填；用户改过的取值不被覆盖", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    expect(valuesInput(view).value).toBe("0, 5, 15, 25");

    // default=14, min=2, max=400 → [7, 14, 28, 56]
    selectInto(paramSelect(view), "bp:ema.period");
    await waitFor(() => expect(valuesInput(view).value).toBe("7, 14, 28, 56"));

    // 手改过之后再换参数：保留用户输入，不被新参数的建议冲掉。
    typeInto(valuesInput(view), "10, 20");
    selectInto(paramSelect(view), "bp:ema.alpha");
    await waitFor(() => expect(paramSelect(view).value).toBe("bp:ema.alpha"));
    expect(valuesInput(view).value).toBe("10, 20");
  });

  it("P2④：int 参数拒非整数取值并点名该 token（发射钮同步禁用）", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");

    typeInto(valuesInput(view), "10, 12.5, 20");
    await waitFor(() =>
      expect(view.textContent).toContain('sweep value must be an integer: "12.5"'));
    expect(startSweepBtn(view).disabled).toBe(true);

    // 超出 spec 上界（max=400）：原样点名，走既有的"取值超界"文案。
    typeInto(valuesInput(view), "10, 900");
    await waitFor(() => expect(view.textContent).toContain('sweep value out of range: "900"'));
  });

  it("P2⑤：3 个 ema.period 取值 → 3 次 POST 各带**各自变异**的 loom，cfg 一字未改，标签 ema.period=", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");
    typeInto(valuesInput(view), "10, 20, 40");

    await act(async () => {
      startSweepBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(3));

    // 每一路 arm 的蓝图各自独立（深拷贝）：三份 body 的 period 各不相同。
    expect([postedPeriod(0), postedPeriod(1), postedPeriod(2)]).toEqual([10, 20, 40]);
    // 画布上的蓝图没被改（仍是 14）——变异只发生在发出去的那份拷贝上。
    expect(mocks.sweepBlueprint.nodes.find((n) => n.id === "ema")?.params.period).toBe(14);
    // cfg 一字未改：三路的窗口/成本与单跑完全一致。
    for (const call of mocks.startRun.mock.calls) {
      expect(call[0]).toMatchObject({
        inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000,
        cash: 10_000, fee_rate: 0.0005, slippage_bps: 0, mode: "backtest",
      });
    }
    await waitFor(() => expect(labelRun).toHaveBeenCalledTimes(3));
    expect(vi.mocked(labelRun).mock.calls).toEqual([
      ["run-1", "ema.period=10"], ["run-2", "ema.period=20"], ["run-3", "ema.period=40"],
    ]);
    expect(view.textContent).toContain("sweeping 0/3 done");
  });

  it("P2⑥：中途被编译拒（4xx）→ 停止后续取值，如实展示服务端 detail，不重试", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");
    typeInto(valuesInput(view), "10, 20, 40");

    mocks.startRun
      .mockResolvedValueOnce({ run_id: "run-1" })
      .mockRejectedValueOnce(Object.assign(
        new Error("param 'period'=20 above max 400"), { status: 422 }));

    await act(async () => {
      startSweepBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("sweep stopped: launched 1/3"));
    expect(view.textContent).toContain("param 'period'=20 above max 400");
    // 第三个取值从未发射（无重试）；第一路照常在跑。
    expect(mocks.startRun).toHaveBeenCalledTimes(2);
    expect(mocks.callbacks.get("run-1")).toBeDefined();
    expect(vi.mocked(labelRun).mock.calls).toEqual([["run-1", "ema.period=10"]]);
  });

  it("P2⑦：切到没有该节点的蓝图 → 陈旧选择复位回滑点（不拿悬空 nodeId 发射）", async () => {
    setLang("en");
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    vi.mocked(getBlueprint).mockImplementation(async (id: string) =>
      (id === "other_bp_v1" ? mocks.blueprint : mocks.sweepBlueprint));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");
    expect(paramSelect(view).value).toBe("bp:ema.period");

    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");

    // 新蓝图没有 ema 节点：选项列表重新推导，选择复位、预填回成本参数的默认。
    await waitFor(() => expect(paramSelect(view).value).toBe("slippage_bps"));
    expect(Array.from(paramSelect(view).options).map((o) => o.value))
      .toEqual(["slippage_bps", "fee_rate", "cash", "bp:feed.limit"]);
    expect(valuesInput(view).value).toBe("0, 5, 15, 25");
  });

  it("P2⑧：扫参 arm 的按行 ↻ 重跑发的是该 arm 冻结的**变异后**蓝图", async () => {
    setLang("en");
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");
    typeInto(valuesInput(view), "10, 20");
    await act(async () => {
      startSweepBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(2));

    // 后端落库的冻结蓝图 = 这一路 POST 出去的那份（period=10）——原样喂回 getRun。
    const frozen = (mocks.startRun.mock.calls[0][0] as { blueprint: Loom }).blueprint;
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: "ema.period=10", error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", blueprint: frozen,
      params: { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000,
                cash: 10_000, fee_rate: 0.0005, slippage_bps: 0, playback_ms: 20 },
      report: { fills: [], equity_curve: [[0, 10_000]], summary: { net_pnl: 1 } },
    }));
    await act(async () => { mocks.callbacks.get("run-1")?.({ type: "done" }); await Promise.resolve(); });
    await act(async () => { mocks.callbacks.get("run-2")?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() =>
      expect(view.querySelector("[aria-label='rerun run-1']")).toBeTruthy());

    await act(async () => {
      (view.querySelector("[aria-label='rerun run-1']") as HTMLButtonElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve(); await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(3));
    // 重跑发的是冻结的变异蓝图（period=10），不是画布上的 14。
    expect(postedPeriod(2)).toBe(10);
    expect(view.querySelector("[data-testid='rerun-note']")).toBeNull();
    // review FOLD 1：复现继承源行标签 + ↻——否则轨上只剩短 id，"这是哪一路"当场丢失。
    await waitFor(() =>
      expect(vi.mocked(labelRun).mock.calls.at(-1)).toEqual(["run-3", "ema.period=10 ↻"]));
  });

  it("P2⑨：发射循环中途切蓝图 → 剩余取值当场收手（不拿旧蓝图闭包继续 POST）", async () => {
    setLang("en");
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    vi.mocked(getBlueprint).mockImplementation(async (id: string) =>
      (id === "other_bp_v1" ? mocks.blueprint : mocks.sweepBlueprint));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");
    typeInto(valuesInput(view), "10, 20, 40");

    // 第一路的 POST 挂起在飞——发射循环卡在 await 上。
    const parked: Array<(v: { run_id: string }) => void> = [];
    mocks.startRun.mockImplementationOnce(() => new Promise((res) => { parked.push(res); }));
    await act(async () => {
      startSweepBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(parked).toHaveLength(1);

    // 切蓝图：closeAllSockets 同站摘下 tracker（进度线撤下）。
    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");

    // 放行第一路：循环回到顶部发现 tracker 已易主 → 后面两个取值一个都不发。
    await act(async () => { parked[0]({ run_id: "run-1" }); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(mocks.startRun).toHaveBeenCalledTimes(1);
    expect(mocks.callbacks.get("run-2")).toBeUndefined();
    // tracker 已撤下：进度线不再渲染，迟到的 finalize 也没有可写的对象。
    //（此刻 SETUP 已被"开跑即折叠"收起，扫参块不在 DOM 里——发射数才是这条
    // 不变量的证据。）
    expect(view.textContent).not.toContain("sweeping");
  });

  it("P2⑩：推不出建议取值 → 中性提示而非红色报错；用户一输入就恢复正常校验", async () => {
    setLang("en");
    // spec 没有数值默认值（required 型参数）——[d/2, d, d*2, d*4] 无从谈起。
    vi.mocked(getNodes).mockImplementation(async () => mocks.nodeDefs.map((d) =>
      (d.type !== "ema" ? d : {
        ...d,
        params: { ...d.params, period: { ...d.params.period, default: undefined } },
      })));
    const view = await renderWithSweepBlueprint();
    openSweep(view);
    await waitFor(() => expect(paramSelect(view).options.length).toBe(6));
    selectInto(paramSelect(view), "bp:ema.period");

    await waitFor(() => expect(valuesInput(view).value).toBe(""));
    expect(view.textContent).toContain("No suggested values for this param");
    expect(view.textContent).not.toContain("at least 2 after dedupe");
    expect(startSweepBtn(view).disabled).toBe(true);

    // 用户一动手就是正常校验（红字点名坏 token），中性提示让位。
    typeInto(valuesInput(view), "abc, 20");
    await waitFor(() => expect(view.textContent).toContain('invalid sweep value: "abc"'));
    expect(view.textContent).not.toContain("No suggested values for this param");
  });

  it("P2⑪：蓝图尚未载入时不下'没有可扫参数'的结论", async () => {
    setLang("en");
    // 蓝图列表为空 → blueprint 停在 EMPTY；注册表照常可取。
    vi.mocked(listBlueprints).mockResolvedValue([]);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("Backtest Lab"));
    openSweep(view);
    await waitFor(() => expect(getNodes).toHaveBeenCalledTimes(1));
    expect(view.textContent).not.toContain("No numeric blueprint params to sweep");
  });
});

describe("Backtest page — review fold (reopen progress / error guard / warmup denominator)", () => {
  it("review #1：重开 completed 行——进度取报告 equity_curve 长度（5/10），不是 0 也不虚报满窗", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-prog0001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    // runner.py 保证 equity_curve 长度 == 已处理棒数——halted/stopped 少于窗口棒数
    // 时它就是诚实的进度来源（窗口 10 根、只跑了 5 根）。
    const curve: [number, number][] =
      Array.from({ length: 5 }, (_, i) => [i * 60_000, 10_000 + i * 10]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      params: { inst: "PRG-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 600_000 },
      report: { fills: [], equity_curve: curve,
                summary: { net_pnl: 40, num_trades: 0, win_rate: 0 } },
    }));
    vi.mocked(getCandles).mockImplementation(async (inst: string) =>
      inst === "PRG-USDT-SWAP"
        ? Array.from({ length: 10 }, (_, i) =>
            ({ ts: i * 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 }))
        : DEFAULT_GET_CANDLES());

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector('[data-run-row="run-prog0001"]')).toBeTruthy());
    await act(async () => {
      (view.querySelector('[data-run-row="run-prog0001"]') as HTMLElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 进度（Metric 与 ReplayCycle 同文案）= 5 / 10——报告在场时不再停在 0。
    await waitFor(() => expect(view.textContent).toContain("5 / 10"));
    expect(view.textContent).not.toContain("0 / 10");
    // equity Metric 同步取曲线末点，不再空着 "-"。
    expect(view.textContent).toContain("10040.00");
  });

  it("review #2：WS error 分支的 getRun 有焦点护栏——重开他行后，迟到的落库 error 不污染新焦点", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-hist0001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    // run-1（WS 发起的那条）的 getRun 手动挂起；历史行的 getRun 即时返回报告。
    const pendingErrorGetRun: Array<(r: Record<string, unknown>) => void> = [];
    vi.mocked(getRun).mockImplementation((id: string) => {
      if (id === "run-1") {
        return new Promise((resolve) => {
          pendingErrorGetRun.push(resolve as (r: Record<string, unknown>) => void);
        });
      }
      return Promise.resolve({
        status: "completed",
        params: { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000 },
        report: { fills: [], equity_curve: [[0, 10_000]],
                  summary: { net_pnl: 7, num_trades: 0, win_rate: 0 } },
      });
    });

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector('[data-run-row="run-hist0001"]')).toBeTruthy());

    // 发起 run-1 并让它 WS error——error 分支的补拉 getRun 被卡在飞行中。
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      mocks.socketCallback?.({ type: "error", message: "compile failed" });
      await Promise.resolve();
    });
    expect(pendingErrorGetRun).toHaveLength(1);

    // 焦点易主：重开历史行——主区归属它、摘要落地。
    await act(async () => {
      (view.querySelector('[data-run-row="run-hist0001"]') as HTMLElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run …st0001"));

    // run-1 迟到的落库 error 此刻才落地——焦点已易主，必须整体放弃写入。
    await act(async () => {
      pendingErrorGetRun[0]({ error: "RuntimeError: stale boom" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(view.textContent).not.toContain("RuntimeError: stale boom");
    expect(view.textContent).toContain("run …st0001");
  });

  it("review #4：重开 run 的预热横幅分母用报告冻结的证书 warmup_bars，而非当前编译证书", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-warm0001", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      params: { inst: "SOL-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 600_000 },
      report: { fills: [], equity_curve: [[0, 10_000]], warmup_warning: true,
                certificate: { warmup_bars: 7 },
                summary: { net_pnl: 0, num_trades: 0, win_rate: 0 } },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector('[data-run-row="run-warm0001"]')).toBeTruthy());
    await act(async () => {
      (view.querySelector('[data-run-row="run-warm0001"]') as HTMLElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 横幅分母 = 该 run 报告冻结的 7；当前编译证书的 20 只出现在 ProofHeader
    //（"warmup 20 bars"），不再进横幅（"< warmup 20"）。
    await waitFor(() => expect(view.textContent).toContain("< warmup 7"));
    expect(view.textContent).not.toContain("< warmup 20");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Quick-wins round — F1 speed honest-disable / F2 per-row frozen rerun /
// F4 targeted backfill / F5 history show-more / F6 lie-detector deep link.
// ─────────────────────────────────────────────────────────────────────────────
const speedButtons = (view: HTMLElement): HTMLButtonElement[] =>
  Array.from(view.querySelectorAll("button"))
    .filter((b) => ["1x", "4x", "Instant"].includes(b.textContent ?? "")) as HTMLButtonElement[];

const startBtn = (view: HTMLElement): HTMLButtonElement =>
  Array.from(view.querySelectorAll("button"))
    .find((b) => b.textContent?.includes("Start")) as HTMLButtonElement;

describe("Backtest page — F1 (replay speed is honestly disabled mid-run)", () => {
  it("F1：回放中速度组禁用 + 局部提示；done 后恢复可点", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    // idle：三档全可点，没有锁定提示。
    expect(speedButtons(view)).toHaveLength(3);
    expect(speedButtons(view).every((b) => !b.disabled)).toBe(true);
    expect(view.querySelector("[data-testid='replay-speed-locked']")).toBeNull();

    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // running：playback_ms 已冻结进 POST——控件跟着说实话。
    await waitFor(() => expect(speedButtons(view).every((b) => b.disabled)).toBe(true));
    expect(view.querySelector("[data-testid='replay-speed-locked']")?.textContent)
      .toContain("changes apply to the next run");

    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(speedButtons(view).every((b) => !b.disabled)).toBe(true));
    expect(view.querySelector("[data-testid='replay-speed-locked']")).toBeNull();
  });

  it("F1：锁定期间点 Instant 不改配置——下一次发射仍按开跑前选好的档发 playback_ms", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(speedButtons(view).every((b) => b.disabled)).toBe(true));

    const zero = speedButtons(view).find((b) => b.textContent === "Instant")!;
    await act(async () => {
      zero.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });

    // 再发一次：仍是默认 4x（20ms/bar），锁定期间那一下点击没有偷偷改 config。
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startRun.mock.calls[1][0]).toMatchObject({ playback_ms: 20 });
  });
});

describe("Backtest page — F2 (per-row rerun with that run's frozen params + blueprint)", () => {
  const FROZEN_LOOM = {
    id: "agent_committee_v1", name: "Frozen Committee",
    nodes: [{ id: "feed", type: "candle_feed", params: { inst: "DOGE-USDT-SWAP", bar: "5m" } }],
    edges: [], meta: {},
  };
  const FROZEN_PARAMS = {
    inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 111_000, end_ms: 222_000,
    cash: 777, fee_rate: 0.002, slippage_bps: 9, playback_ms: 80,
  };
  const historyRow = {
    run_id: "run-frozen01", blueprint_id: "agent_committee_v1", status: "completed",
    created_ms: 1_700_000_000_000, label: null, error: null,
  };

  it("F2：行内 ↻ 用该 run 冻结的参数与蓝图发射（不是表单里的当前配置）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([historyRow]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", params: FROZEN_PARAMS, blueprint: FROZEN_LOOM,
      report: { fills: [], equity_curve: [[0, 10_000]],
                summary: { net_pnl: 3, num_trades: 1, win_rate: 1 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='rerun run-frozen01']")).toBeTruthy());

    const rerun = view.querySelector("[aria-label='rerun run-frozen01']") as HTMLButtonElement;
    await act(async () => {
      rerun.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve(); await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalled());
    expect(mocks.startRun.mock.calls[0][0]).toMatchObject({
      blueprint: expect.objectContaining({ name: "Frozen Committee" }),
      inst: "DOGE-USDT-SWAP", bar: "5m", start_ms: 111_000, end_ms: 222_000,
      cash: 777, fee_rate: 0.002, slippage_bps: 9, playback_ms: 80,
      mode: "backtest", breakpoints: [],
    });
    // 表单的当前坐标（SOL-USDT-SWAP · 1m · cash 10000）没有被带出门。
    expect((mocks.startRun.mock.calls[0][0] as Record<string, unknown>).inst)
      .not.toBe("SOL-USDT-SWAP");
    // 冻结蓝图在手 → 没有降级提示。
    expect(view.querySelector("[data-testid='rerun-note']")).toBeNull();
    // review FOLD 1：源行本来就没有标签——不给复现编造一个名字。
    expect(labelRun).not.toHaveBeenCalled();
    // stopPropagation：↻ 没有顺带触发行体的"重开历史 run"（那会把该 run 的摘要条
    // 画回主区，而重跑刚刚把主区清成了新 run 的空态）。
    expect(view.querySelector("[data-testid='run-summary']")).toBeNull();
  });

  it("F2：旧记录无冻结蓝图——退回当前画布蓝图并给出诚实提示，参数仍取自该 run", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([historyRow]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", params: FROZEN_PARAMS, blueprint: null,
      report: { fills: [], equity_curve: [] },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='rerun run-frozen01']")).toBeTruthy());

    await act(async () => {
      (view.querySelector("[aria-label='rerun run-frozen01']") as HTMLButtonElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve(); await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalled());
    expect(mocks.startRun.mock.calls[0][0]).toMatchObject({
      // 当前画布蓝图（mock 的 Agent Committee），但窗口/成本是该 run 冻结的那套。
      blueprint: expect.objectContaining({ name: "Agent Committee" }),
      inst: "DOGE-USDT-SWAP", bar: "5m", cash: 777, slippage_bps: 9,
    });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='rerun-note']")?.textContent)
        .toContain("no frozen blueprint"));
  });

  it("F2：live 行没有 ↻（只有按行 停止）；表头 重跑 仍是当前配置语义", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.querySelector('[data-run-row="run-1"]')).toBeTruthy());
    expect(view.querySelector("[aria-label='rerun run-1']")).toBeNull();

    const header = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("↻ Rerun")) as HTMLButtonElement;
    expect(header.title).toContain("current config");
  });
});

describe("Backtest page — F4 (targeted historical backfill: end_ms)", () => {
  it("F4：填了截止时间就带 end_ms；留空则不带（既往行为原样）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    const instInput = view.querySelector("input[placeholder='BTC-USDT-SWAP']") as HTMLInputElement;
    typeInto(instInput, "DOGE-USDT-SWAP");
    const fetchBtn = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Fetch") as HTMLButtonElement;

    // ① 留空：不带 end_ms。
    await act(async () => {
      fetchBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(fetchMarketData).toHaveBeenCalled());
    expect(fetchMarketData).toHaveBeenLastCalledWith(
      { inst: "DOGE-USDT-SWAP", bar: "1m", max_candles: 1000 });

    // ② 填了截止时间：带上 end_ms（datetime-local 按本地时区解析）。
    const endInput = view.querySelector("input[aria-label='fetch-end']") as HTMLInputElement;
    expect(endInput).toBeTruthy();
    typeInto(endInput, "2026-01-02T03:04");
    await act(async () => {
      fetchBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(vi.mocked(fetchMarketData).mock.calls.length).toBe(2));
    expect(fetchMarketData).toHaveBeenLastCalledWith({
      inst: "DOGE-USDT-SWAP", bar: "1m", max_candles: 1000,
      end_ms: new Date("2026-01-02T03:04").getTime(),
    });
  });
});

describe("Backtest page — F5 (history rail show-more)", () => {
  const manyRows = Array.from({ length: 14 }, (_, i) => ({
    run_id: `run-hist-${String(i).padStart(2, "0")}`,
    blueprint_id: "agent_committee_v1", status: "completed",
    created_ms: 1_700_000_000_000 - i, label: null, error: null,
  }));

  it("F5：默认仍是 10 行；显示更多 展开到全部（≤50），收起 回到 10", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue(manyRows);
    const view = render(createElement(Backtest));

    await waitFor(() => expect(view.querySelectorAll("[data-run-row]").length).toBe(10));
    const toggle = () =>
      view.querySelector("[data-testid='history-show-more']") as HTMLButtonElement;
    expect(toggle().textContent).toContain("Show more");

    await act(async () => {
      toggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.querySelectorAll("[data-run-row]").length).toBe(14));
    expect(toggle().textContent).toContain("Show less");
    // 展开出来的更早的行照样可勾选对比 / 可重跑（此前它们根本不存在于页面上）。
    expect(view.querySelector("[aria-label='compare run-hist-13']")).toBeTruthy();
    expect(view.querySelector("[aria-label='rerun run-hist-13']")).toBeTruthy();

    await act(async () => {
      toggle().dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.querySelectorAll("[data-run-row]").length).toBe(10));
  });

  it("F5：轨未装满默认上限时不摆 显示更多（没有更多可显示）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue(manyRows.slice(0, 3));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelectorAll("[data-run-row]").length).toBe(3));
    expect(view.querySelector("[data-testid='history-show-more']")).toBeNull();
  });
});

describe("Backtest page — F6 (lie-detector deep link)", () => {
  it("F6：聚焦 run 有落库报告时出现 #/eval?run= 直达链接；无报告时不亮", async () => {
    setLang("en");
    vi.mocked(getRun).mockImplementation(async () => ({
      report: { fills: [], equity_curve: [[0, 10_000]],
                summary: { net_pnl: 12, num_trades: 2, win_rate: 0.5 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    // 还没有 run：只有 Terminal 链接。
    expect(view.querySelector("[data-testid='open-eval']")).toBeNull();

    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // running（尚无报告）：仍不亮——链一个没有可重放成交序列的 run 只是把死路推给下一页。
    expect(view.querySelector("[data-testid='open-eval']")).toBeNull();

    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(view.querySelector("[data-testid='open-eval']")).toBeTruthy());
    expect(view.querySelector("[data-testid='open-eval']")?.getAttribute("href"))
      .toBe("#/eval?run=run-1");
    // 既有的 Terminal 深链原样并存。
    expect(view.querySelector("a[href='#/terminal?run=run-1']")).toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Package 3 —— 训练/验证切分（一次发射一对 run，把验证段送进记分卡的 valid_report）。
// 默认坐标：蓝图 demo 窗 [0, 120_000]，70/30 → boundary = floor(120000*0.7) = 84_000，
// 故 trainEnd=83_999 / validStart=84_000；默认 K 线只有 ts 0 与 60_000 两根，全在
// 训练段，验证段 0 根 < 证书 warmup_bars=20 → 预热警示默认可见。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — Package 3 (train/valid split launch)", () => {
  const splitToggle = (view: HTMLElement): HTMLButtonElement =>
    view.querySelector("button[data-testid='split-toggle']") as HTMLButtonElement;
  const openSplit = (view: HTMLElement) => { act(() => { splitToggle(view).click(); }); };
  const enableBox = (view: HTMLElement): HTMLInputElement =>
    view.querySelector("input[aria-label='split-enable']") as HTMLInputElement;
  const ratioSelect = (view: HTMLElement): HTMLSelectElement =>
    view.querySelector("select[aria-label='split-ratio']") as HTMLSelectElement;
  const sweepToggle = (view: HTMLElement): HTMLButtonElement =>
    view.querySelector("button[data-testid='sweep-toggle']") as HTMLButtonElement;
  const startSweepBtn = (view: HTMLElement): HTMLButtonElement =>
    Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep") as HTMLButtonElement;

  // 勾上"启用"：checkbox 直接 .click()——默认行为翻转 checked 并派发 click，React
  // 的受控 checkbox 正是靠它派生 onChange（同 RTL 的 fireEvent.click 配方）。
  const arm = (view: HTMLElement) => {
    act(() => { enableBox(view).click(); });
  };
  // 开跑会把 SETUP 自动折叠（spec 决策 3）——切分/扫参块都住在 SETUP 里，发射之后
  // 要先把 SETUP 展开才谈得上它们。折叠态下唯一显示 "expand" 的就是 SETUP 自己。
  const expandSetup = (view: HTMLElement) => {
    const toggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "expand") as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    act(() => { toggle.click(); });
  };

  it("P3①：切分块默认折叠——展开后有比例选择器（三档）与诚实边界预览", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    // 默认折叠：块内的控件一个都不在 DOM 里（展开 ≠ 启用，见下一条）。
    expect(view.querySelector("[data-testid='split-block']")).toBeNull();
    expect(ratioSelect(view)).toBeNull();

    openSplit(view);
    await waitFor(() => expect(view.querySelector("[data-testid='split-block']")).toBeTruthy());
    expect(Array.from(ratioSelect(view).options).map((o) => o.textContent))
      .toEqual(["70/30", "80/20", "50/50"]);
    expect(ratioSelect(view).value).toBe("0.7");

    // 预览行：真实边界（validStart 的本地时间）+ 两段的近似棒数（按 K 线真实 ts 归段）。
    const preview = view.querySelector("[data-testid='split-preview']")!;
    expect(preview.textContent).toContain("train ~2 bars");
    expect(preview.textContent).toContain("valid ~0 bars");
    expect(preview.textContent).toContain(formatDateTime(84_000, "en"));
    // 只是展开，还没启用：证明层不该出现"将发一对"的提示。
    expect(view.querySelector("[data-testid='split-armed']")).toBeNull();
  });

  it("P3②：比例改 50/50 → 边界与两段棒数随之重算（不是固定文案）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(view.querySelector("[data-testid='split-preview']")).toBeTruthy());

    selectInto(ratioSelect(view), "0.5");
    // 50/50 于 [0, 120_000] → boundary=60_000：ts=60_000 那根落进**验证段**
    //（[boundary, end]，边界棒归验证——与 splitWindow 的闭合互补一致）。
    await waitFor(() => expect(view.querySelector("[data-testid='split-preview']")?.textContent)
      .toContain("train ~1 bars"));
    expect(view.querySelector("[data-testid='split-preview']")?.textContent)
      .toContain("valid ~1 bars");
  });

  it("P3③：启用后 开始 发射一对——两段各自窗口 + split_role/split_group（同组号）+ 自动命名，焦点跟训练段", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);
    // 启用即在证明层常驻提示（SETUP 开跑自动折叠后这件事仍必须可见）。
    await waitFor(() => expect(view.querySelector("[data-testid='split-armed']")?.textContent)
      .toContain("Start launches a train/valid pair"));

    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(2));
    const trainBody = mocks.startRun.mock.calls[0][0] as Record<string, unknown>;
    const validBody = mocks.startRun.mock.calls[1][0] as Record<string, unknown>;
    // 训练段先出门 [start, boundary)，验证段随后 [boundary, end]——毫秒级不重叠。
    expect(trainBody).toMatchObject({ start_ms: 0, end_ms: 83_999, split_role: "train" });
    expect(validBody).toMatchObject({ start_ms: 84_000, end_ms: 120_000, split_role: "valid" });
    // 同一组号（客户端生成，字符集限死），两段其余发射参数一字未改。
    expect(trainBody.split_group).toBe(validBody.split_group);
    expect(String(trainBody.split_group)).toMatch(/^[A-Za-z0-9_-]+$/);
    for (const key of ["inst", "bar", "cash", "fee_rate", "slippage_bps", "playback_ms", "mode"]) {
      expect(validBody[key]).toEqual(trainBody[key]);
    }
    // 自动命名：轨上一眼分得出哪条是训练段、哪条是验证段。
    await waitFor(() => expect(labelRun).toHaveBeenCalledTimes(2));
    expect(vi.mocked(labelRun).mock.calls).toEqual([
      ["run-1", "train 70%"], ["run-2", "valid 30%"],
    ]);
    // 焦点跟随**训练段**（发射顺序上验证段更晚，但主叙事是训练段）。
    expect(view.textContent).toContain("run run-1");
    expect(view.textContent).not.toContain("run run-2");
    expect(view.querySelector("[data-run-row='run-1'][data-focused='true']")).toBeTruthy();
    expect(view.querySelector("[data-run-row='run-2'][data-focused='true']")).toBeNull();
    // 两路各自的 socket 都开着（一对是两条真 run，不是一条带两个窗口）。
    expect(mocks.callbacks.get("run-1")).toBeDefined();
    expect(mocks.callbacks.get("run-2")).toBeDefined();
  });

  it("P3④：未启用时 开始 仍是单跑——body 里一个 split 键都没有（回归锁）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(1));
    const body = mocks.startRun.mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("split_role");
    expect(body).not.toHaveProperty("split_group");
    expect(body).toMatchObject({ start_ms: 0, end_ms: 120_000 });
  });

  it("P3⑤：验证段棒数 < 证书预热期 → 琥珀警示（验证段自含预热）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);

    // 默认：验证段 0 根 < 证书 warmup_bars=20。
    await waitFor(() => expect(view.querySelector("[data-testid='split-warmup-warn']")).toBeTruthy());
    const warn = view.querySelector("[data-testid='split-warmup-warn']")!;
    expect(warn.textContent).toContain("valid segment ~0 bars < warmup 20");
    expect(warn.textContent).toContain("carries its own warmup");
  });

  it("P3⑥：验证段够长时不出警示（不是恒亮的装饰）", async () => {
    setLang("en");
    // 30 根 K 线均匀铺满窗口 → 50/50 切出 15 根验证段；把证书预热期压到 5。
    vi.mocked(getCandles).mockImplementation(async () =>
      Array.from({ length: 30 }, (_, i) => ({
        ts: i * 4_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 })));
    vi.mocked(compileLoom).mockImplementation(async () => ({
      ok: true, errors: [],
      certificate: { llm_calls_per_bar: 2, daily_token_ceiling: 1, worst_latency_class: "llm",
                     deterministic_ratio: 0.875, warmup_bars: 5, est_input_chars_per_bar: {},
                     input_estimate_complete: true, est_input_tokens_per_bar_ceiling: 0,
                     daily_token_ceiling_total: 0 },
      order: ["feed"], warnings: [],
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(view.querySelector("[data-testid='split-preview']")).toBeTruthy());
    selectInto(ratioSelect(view), "0.5");

    await waitFor(() => expect(view.querySelector("[data-testid='split-preview']")?.textContent)
      .toContain("valid ~15 bars"));
    expect(view.querySelector("[data-testid='split-warmup-warn']")).toBeNull();
  });

  it("P3⑦：窗口倒置（切不动）→ 预览如实说切不了，不摆一条假边界", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(view.querySelector("[data-testid='split-preview']")).toBeTruthy());

    // 手动把开始时间推到结束之后（既有 windowInvalid 路径）。
    const startInput = Array.from(
      view.querySelectorAll("input[type='datetime-local']"))[0] as HTMLInputElement;
    typeInto(startInput, "2100-01-01T00:00");

    await waitFor(() => expect(view.querySelector("[data-testid='split-no-window']")).toBeTruthy());
    expect(view.querySelector("[data-testid='split-preview']")).toBeNull();
    expect(view.querySelector("[data-testid='split-no-window']")?.textContent)
      .toContain("cannot be split");

    // 勾着"启用"也不等于就能切：证明层的横幅换成如实的那一句（开始 只会发一条），
    // 不摆一个"将发一对"的空头承诺。
    arm(view);
    await waitFor(() =>
      expect(view.querySelector("[data-testid='split-armed-no-window']")).toBeTruthy());
    expect(view.querySelector("[data-testid='split-armed']")).toBeNull();
    expect(view.querySelector("[data-testid='split-armed-no-window']")?.textContent)
      .toContain("Start will launch a single run");
  });

  it("P3⑧：互斥（切分 → 扫参）——启用切分即禁用扫参启动，并给出唯一理由", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    act(() => { sweepToggle(view).click(); });
    await waitFor(() => expect(startSweepBtn(view)).toBeTruthy());
    expect(startSweepBtn(view).disabled).toBe(false);

    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);

    await waitFor(() => expect(startSweepBtn(view).disabled).toBe(true));
    expect(view.querySelector("[data-testid='sweep-blocked-by-split']")?.textContent)
      .toContain("only one at a time");
    // 点了也不发（按钮禁用 + runSweep 保险丝）。
    await act(async () => {
      startSweepBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startRun).not.toHaveBeenCalled();
  });

  it("P3⑨：互斥（扫参 → 切分）——一轮扫参在飞时禁用切分启用钮，理由同一条", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    act(() => { sweepToggle(view).click(); });
    typeInto(view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement, "5, 15");
    await act(async () => {
      startSweepBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.textContent).toContain("sweeping 0/2 done"));

    // 首路发射把 SETUP 折叠了——展开回来才看得到切分块。
    expandSetup(view);
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    expect(enableBox(view).disabled).toBe(true);
    expect(view.querySelector("[data-testid='split-blocked-by-sweep']")?.textContent)
      .toContain("only one at a time");
  });

  it("P3⑩：验证段发射失败（429）→ 训练段照常在跑，如实说这一对只发出了一半", async () => {
    setLang("en");
    mocks.startRun
      .mockResolvedValueOnce({ run_id: "run-1" })
      .mockRejectedValueOnce(Object.assign(
        new Error("too many active runs; wait for one to finish"), { status: 429 }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(view.querySelector("[data-testid='split-launch-error']")).toBeTruthy());
    const err = view.querySelector("[data-testid='split-launch-error']")!;
    expect(err.textContent).toContain("Only half the split launched");
    expect(err.textContent).toContain("too many active runs");
    // 训练段没有被这条错误连坐：焦点、socket、乐观行都还在。
    expect(mocks.callbacks.get("run-1")).toBeDefined();
    expect(view.textContent).toContain("run run-1");
    expect(view.querySelector("[data-run-row='run-1'][data-focused='true']")).toBeTruthy();
    expect(vi.mocked(labelRun).mock.calls).toEqual([["run-1", "train 70%"]]);
  });

  it("P3⑪：训练段就被拒 → 这一对完全没发生，走既有内联错误（无残对提示）", async () => {
    setLang("en");
    mocks.startRun.mockRejectedValueOnce(Object.assign(
      new Error("too many active runs; wait for one to finish"), { status: 429 }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("too many active runs"));
    expect(mocks.startRun).toHaveBeenCalledTimes(1);
    expect(view.querySelector("[data-testid='split-launch-error']")).toBeNull();
    expect(labelRun).not.toHaveBeenCalled();
  });

  it("P3⑬（FOLD 1）：预览取数被截断（≥5000 根）→ 只报边界 + 中性说明，绝不亮断言式预热警示", async () => {
    setLang("en");
    // getCandles 的 limit 是 5000 且**升序截断**：一个月的 1m 数据只会回到最早的
    // 5000 根，窗口后半段一根都没有。据它归段会得出"训练 ~5000 / 验证 ~0"，再据这个
    // 0 亮起"验证段不足以出信号"——两个数字都与事实无关。
    // 照真实截断的形状造：5000 根全落在窗口**前半段**（ts ≤ 49_990 < 边界 84_000）——
    // 修复前这会得出 训练 ~5000 / 验证 ~0，并据那个 0 亮起琥珀警示。
    vi.mocked(getCandles).mockImplementation(async () =>
      Array.from({ length: 5_000 }, (_, i) => ({
        ts: i * 10, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 })));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);

    // 边界是纯算术，照旧给出（它不依赖 K 线）。
    await waitFor(() => expect(view.querySelector("[data-testid='split-preview']")).toBeTruthy());
    const preview = view.querySelector("[data-testid='split-preview']")!;
    expect(preview.textContent).toContain(formatDateTime(84_000, "en"));
    // 棒数一个都不报——不拿截断样本报假数字。
    expect(preview.textContent).not.toContain("train ~");
    expect(preview.textContent).not.toContain("valid ~");
    // 改说一句中性的"数不清"，而不是一条断言式警示。
    expect(view.querySelector("[data-testid='split-bars-unknown']")?.textContent)
      .toContain("per-segment bar counts cannot be estimated");
    expect(view.querySelector("[data-testid='split-warmup-warn']")).toBeNull();
  });

  it("P3⑭（FOLD 2）：两次 POST 之间切蓝图 → 验证段绝不从死闭包发出去", async () => {
    setLang("en");
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    // 训练段的 POST 挂起：期间切蓝图（closeAllSockets 推进发射世代号）。
    let releaseTrain: ((r: { run_id: string }) => void) | undefined;
    mocks.startRun.mockImplementationOnce(() => new Promise((res) => { releaseTrain = res; }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(1));

    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");

    // 训练段迟到落地：世代号已变 → 当场收手（不打标签、不发验证段、不接管焦点）。
    await act(async () => { releaseTrain?.({ run_id: "run-1" }); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(mocks.startRun).toHaveBeenCalledTimes(1);
    expect(mocks.callbacks.get("run-2")).toBeUndefined();
    expect(labelRun).not.toHaveBeenCalled();
  });

  it("P3⑮（FOLD 3）：训练段在验证段 POST 落地前就跑完 → 不把它硬写回运行中", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-1", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    let releaseValid: ((r: { run_id: string }) => void) | undefined;
    mocks.startRun
      .mockResolvedValueOnce({ run_id: "run-1" })
      .mockImplementationOnce(() => new Promise((res) => { releaseValid = res; }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(2));

    // instant 回放：训练段在验证段的 POST 还没回来时就已经 done（WS 的 done 此刻
    // 到达，那一刻它确实是焦点，报告已被正常画进主区）。
    await act(async () => { mocks.callbacks.get("run-1")?.({ type: "done" }); await Promise.resolve(); });
    // 验证段这才落地——焦点交接绝不能把一条已完成的 run 硬写成 running/bar -1
    // （WS 的 done 早已过去，再没有人来纠正它）。
    await act(async () => { releaseValid?.({ run_id: "run-2" }); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(view.querySelector("[data-run-row='run-1'][data-focused='true']")).toBeNull();
    expect(view.textContent).not.toContain("run run-1");
    // 主区留在验证段（它的 WS 仍在喂）——诚实且自我纠正；训练段在轨上点一下就能重开。
    expect(view.querySelector("[data-run-row='run-2'][data-focused='true']")).toBeTruthy();
  });

  it("P3⑯（FOLD 7）：按行 ↻ 重跑一条切分 arm → body 里没有 split_role/split_group", async () => {
    setLang("en");
    // 该 run 冻结的 params 里带着切分声明（它是一对里的训练段）。
    const armParams = {
      inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 83_999,
      cash: 10_000, fee_rate: 0.0005, slippage_bps: 0, playback_ms: 20,
      split_role: "train", split_group: "sp_kx91_7ab3c0d1",
    };
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-arm01", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_700_000_000_000, label: "train 70%", error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", params: armParams, blueprint: mocks.blueprint,
      report: { fills: [], equity_curve: [[0, 10_000]], summary: { net_pnl: 1 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='rerun run-arm01']")).toBeTruthy());

    await act(async () => {
      (view.querySelector("[aria-label='rerun run-arm01']") as HTMLButtonElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve(); await Promise.resolve();
    });

    await waitFor(() => expect(mocks.startRun).toHaveBeenCalled());
    const body = mocks.startRun.mock.calls[0][0] as Record<string, unknown>;
    // 窗口/成本仍是该 arm 冻结的那一套……
    expect(body).toMatchObject({ start_ms: 0, end_ms: 83_999 });
    // ……但单独重跑一条并不构成一对：组号不许被继承（否则 Eval 里同组三条，配对成谜）。
    expect(body).not.toHaveProperty("split_role");
    expect(body).not.toHaveProperty("split_group");
  });

  it("P3⑫：切分发射的中文文案（启用提示 + 两段标签）", async () => {
    setLang("zh");
    const view = render(createElement(Backtest));
    // zh 下证明层的成本证书标题（"llm/bar" 只在 en 文案里）。
    await waitFor(() => expect(view.textContent).toContain("成本证书"));
    openSplit(view);
    await waitFor(() => expect(enableBox(view)).toBeTruthy());
    arm(view);
    await waitFor(() => expect(view.querySelector("[data-testid='split-armed']")?.textContent)
      .toContain("切分已启用"));
    // zh 下命令栏的主行动按钮是 "▶ 开始"（startBtn 找的是英文 "Start"）。
    const startZh = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("开始")) as HTMLButtonElement;
    await act(async () => {
      startZh.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(labelRun).toHaveBeenCalledTimes(2));
    expect(vi.mocked(labelRun).mock.calls).toEqual([
      ["run-1", "训练 70%"], ["run-2", "验证 30%"],
    ]);
  });
});

// —— 审计 W1（dead-UI majors）：命令栏 停止 的诚实禁用 + LLM 徽章消费运行模式 context ——
describe("Backtest page — 审计 W1 (honest Stop / live LLM badge)", () => {
  const cmdStop = (view: HTMLElement) => Array.from(view.querySelectorAll("button"))
    .filter((b) => b.textContent === "Stop")[0] as HTMLButtonElement;

  it("断连后命令栏 停止 如实禁用（socket 已摘，唯一停止通道不存在）；有 socket 时照常发 stop", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const start = Array.from(view.querySelectorAll("button")).find((b) => b.textContent?.includes("Start"))!;
    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("run-1"));

    // 既有 socket 路径不回归：running + 活 socket → 可用，点击真的发 WS stop。
    expect(cmdStop(view).disabled).toBe(false);
    await act(async () => {
      cmdStop(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.socket.send).toHaveBeenCalledWith("stop");

    // 意外断开：onClose → status=disconnected 且 socket 从 map 摘除。
    await act(async () => { mocks.socketCloseCallback?.(); await Promise.resolve(); });
    await waitFor(() => {
      const stop = cmdStop(view);
      expect(stop.disabled).toBe(true);                                 // 不再假装能停
      expect(stop.title).toContain("cannot be stopped from here");      // 并说明为什么
    });
  });

  // A③（owner ruling ids 21/62）：这条用例此前钉的是**限制**——"本页从未有过它的
  // socket，所以 停止 只能诚实禁用"。重挂载重连之后那个前提不再成立：轨上仍是
  // running 的行会被重连，于是 停止 是真的能用（不是假装能用）。honest-disable 那半
  // 边并没有失去覆盖——上一条用例仍然经 onClose→disconnected 钉着它。
  it("A③：跨会话/F5 后仍是 running 的历史行被重连——停止 因此真的可用", async () => {
    setLang("en");
    vi.mocked(listRuns).mockImplementation(async () => [
      { run_id: "ghost-1", blueprint_id: "agent_committee_v1", status: "running",
        created_ms: 1_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "running", report: { fills: [], equity_curve: [] },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("ghost-1"));

    // 重连本身：本页为这条 running 行开了一路 /ws/runs socket。
    await waitFor(() => expect(mocks.sockets.has("ghost-1")).toBe(true));

    // 行体点击聚焦，命令栏 停止 因此指向一条**真的握着通道**的 run。
    const row = view.querySelector("[data-run-row='ghost-1']")!;
    await act(async () => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(cmdStop(view).disabled).toBe(false));

    // 点下去是真的经这条重连的 socket 发出 {"cmd":"stop"}。
    await act(async () => {
      cmdStop(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.sockets.get("ghost-1")!.send).toHaveBeenCalledWith("stop");
  });

  // 重连**不**是一条无差别的 running 扫描：实盘会话（live.py 写进同一张 runs 表、
  // 同一个 blueprint_id）的实时通道是 /ws/live/<id>，拿 /ws/runs/ 去连是连错门。
  it("A③：实盘会话的 running 行不被 /ws/runs 重连", async () => {
    setLang("en");
    vi.mocked(listRuns).mockImplementation(async () => [
      { run_id: "live-sess-1", blueprint_id: "agent_committee_v1", status: "running",
        created_ms: 1_000, label: null, error: null,
        params_json: JSON.stringify({ mode: "live" }) },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "running", report: { fills: [], equity_curve: [] },
    }));
    const view = render(createElement(Backtest));
    // 轨上的 id 是缩写的（shortRunId）——按行属性等这一行落地。
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='live-sess-1']")).not.toBeNull());
    // 给重连 effect 足够的机会跑（轨已落地）——它必须**没有**为这一行开 socket。
    await act(async () => { await Promise.resolve(); });
    expect(mocks.sockets.has("live-sess-1")).toBe(false);
  });

  it("LLM 徽章消费 App 的运行模式 context——头部切换即刷新，不再定格 mount 快照", async () => {
    setLang("en");
    const withMode = (mode: RuntimeMode): ReactElement => createElement(
      RuntimeModeContext.Provider,
      { value: { llmMode: mode, refresh: () => {} } },
      createElement(Backtest),
    );
    const view = render(withMode("offline"));
    await waitFor(() => expect(view.textContent).toContain("LLM offline"));

    // App 头部切到 实时：不换路由、不重挂载——徽章必须跟着 context 走。
    act(() => { root!.render(withMode("live")); });
    await waitFor(() => {
      expect(view.textContent).toContain("LLM live");
      expect(view.textContent).not.toContain("LLM offline");
    });

    // 三态文案不变：无LLM 显示 LLM none。
    act(() => { root!.render(withMode("none")); });
    await waitFor(() => expect(view.textContent).toContain("LLM none"));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 审计 W3 —— cash 扫参预填 / 未发射的重跑话术 / 改名失败内联可见。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — 审计 W3 (cash prefill / rerun copy / rename failure)", () => {
  function expandSweep(view: HTMLElement): void {
    const toggle = view.querySelector("button[data-testid='sweep-toggle']") as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    act(() => { toggle.click(); });
  }

  it("W3：切到 资金 的扫参预填按当前 config.cash 推导——页面不再自我红牌", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    expandSweep(view);

    const param = view.querySelector("select[aria-label='sweep-param']") as HTMLSelectElement;
    selectInto(param, "cash");
    const values = view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement;
    // config.cash 默认 10000 → 半/原/双/四倍，全部落在 cash>0 的开下界之内。
    expect(values.value).toBe("5000, 10000, 20000, 40000");
    expect(view.textContent).not.toContain("out of range");
    const startSweep = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep") as HTMLButtonElement;
    expect(startSweep.disabled).toBe(false);

    // review SHOULD-FIX 1：费率也按当前 config.fee_rate（默认 0.0005）推导
    // ×{0,1,2,4}——共享默认在比率量纲下是 0%~2500% 的手续费。
    selectInto(param, "fee_rate");
    expect(values.value).toBe("0, 0.0005, 0.001, 0.002");
    expect(view.textContent).not.toContain("out of range");

    // 滑点预填逐字节不变（回归锁）——换回去仍是设计钉死的那串。
    selectInto(param, "slippage_bps");
    expect(values.value).toBe("0, 5, 15, 25");
    await act(async () => { await Promise.resolve(); });
  });

  it("review NOTE 7：error:* 收场的 停止 tooltip 说 run 已失败，而不是「没有实时通道」", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.socketCallback).toBeTruthy());
    await act(async () => {
      mocks.socketCallback?.({ type: "error", message: "boom" });
      await Promise.resolve();
    });

    const stop = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Stop") as HTMLButtonElement;
    await waitFor(() => expect(stop.disabled).toBe(true));
    expect(stop.title).toContain("already ended in an error");
    expect(stop.title).not.toContain("no live link");
  });

  it("review NOTE 7：断连的 停止 tooltip 保持「没有实时通道」的话术（另一分支不动）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await act(async () => {
      startBtn(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.socketCloseCallback).toBeTruthy());
    await act(async () => {
      mocks.socketCloseCallback?.();
      await Promise.resolve();
    });

    const stop = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "Stop") as HTMLButtonElement;
    await waitFor(() => expect(stop.disabled).toBe(true));
    expect(stop.title).toContain("no live link");
    expect(stop.title).not.toContain("already ended in an error");
  });

  it("W3：旧记录无冻结蓝图且画布为空——说「没发射」，不冒充已重跑", async () => {
    setLang("en");
    // 画布空：同 id 但零节点的蓝图（历史轨仍按 blueprint_id 过滤得到该行）。
    vi.mocked(getBlueprint).mockImplementation(async () =>
      ({ ...mocks.blueprint, nodes: [], edges: [] }));
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-legacy01", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_700_000_000_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", params: { inst: "DOGE-USDT-SWAP", bar: "5m" }, blueprint: null,
      report: { fills: [], equity_curve: [] },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='rerun run-legacy01']")).toBeTruthy());

    await act(async () => {
      (view.querySelector("[aria-label='rerun run-legacy01']") as HTMLButtonElement)
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve(); await Promise.resolve();
    });

    await waitFor(() =>
      expect(view.querySelector("[data-testid='rerun-error']")).toBeTruthy());
    const text = view.querySelector("[data-testid='rerun-error']")!.textContent!;
    expect(text).toContain("nothing to launch");
    expect(text).toContain("no rerun was started");
    // 旧话术断言"已用当前画布上的蓝图重跑"——这个分支里它是谎言，不得出现。
    expect(text).not.toContain("reran with the blueprint");
    expect(view.querySelector("[data-testid='rerun-note']")).toBeNull();
    expect(mocks.startRun).not.toHaveBeenCalled();
  });

  it("W3：改名输入带 maxLength=120（镜像 RunLabelIn），失败内联可见并留在编辑态", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-rename404", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 1_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({ report: { summary: { net_pnl: 5 } } }));
    vi.mocked(labelRun).mockRejectedValue(
      Object.assign(new Error("run not found"), { status: 404 }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("5"));

    const labelButton = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("…"))!;
    act(() => { labelButton.click(); });

    const input = view.querySelector('input[aria-label="rename run"]') as HTMLInputElement;
    expect(input.maxLength).toBe(120);        // 超长直接打不进去，而不是发出去吃 422
    typeInto(input, "New name");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(view.querySelector("[data-testid='rename-error']")).toBeTruthy());
    expect(view.querySelector("[data-testid='rename-error']")!.textContent)
      .toContain("run not found");
    // 编辑态保留（可改可重试），失败的改动没有写进本地列表。
    expect(view.querySelector('input[aria-label="rename run"]')).toBeTruthy();
    expect(labelRun).toHaveBeenCalledWith("run-rename404", "New name");

    // Esc 放弃后错误行一并撤下——它描述的编辑已不存在。
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(view.querySelector("[data-testid='rename-error']")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// missing-UI W2 —— B1 批量停止 / B2 run 生命周期（按行删除 + 批量清理）/
// B3 导出（成交 CSV · 报告 JSON · 对比 CSV）/ B4 完整 run id 复制 / B5 清空对比。
// 语言统一用 en：startBtn 按 "Start" 找命令栏按钮（既有 helper 的约定）。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — missing-UI W2 (batch stop / lifecycle / exports)", () => {
  const q = (view: HTMLElement, id: string) =>
    view.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
  const click = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  };
  // Blob 内容读回（jsdom 的 Blob 没有 .text()）——与 LiveDesk 的导出用例同配方。
  const blobText = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
  // 下载三件套的桩：createObjectURL 收 Blob；<a>.click() 在 jsdom 里会撞
  // "navigation not implemented"，所以接管 anchor 自己的 click（不是
  // HTMLElement.prototype——那会连同用例里的复选框 .click() 一起吞掉），
  // 顺手把 download 文件名留给断言。
  function stubDownloads() {
    const blobs: Blob[] = [];
    const names: string[] = [];
    const createUrl = vi.fn((b: Blob) => { blobs.push(b); return "blob:x"; });
    const revokeUrl = vi.fn();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = createUrl;
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeUrl;
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    return { blobs, names, revokeUrl, restore: () => clickSpy.mockRestore() };
  }

  // ── B1：批量停止 ──────────────────────────────────────────────────────────
  it("B1：三路并发 → 全部停止 给每一路的 socket 各发一次 stop（不关 socket、不改状态）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    for (let i = 0; i < 3; i += 1) await click(startBtn(view));
    await waitFor(() => expect(mocks.sockets.size).toBe(3));
    await waitFor(() => expect(q(view, "stop-all-runs")).toBeTruthy());
    expect(q(view, "stop-all-runs")!.textContent).toContain("Stop all 3");

    await click(q(view, "stop-all-runs")!);

    for (const id of ["run-1", "run-2", "run-3"]) {
      expect(mocks.sockets.get(id)!.send).toHaveBeenCalledWith("stop");
      // 诚实收场：socket 不被关掉——每条 run 由它自己的 done/error/onClose 落地。
      expect(mocks.sockets.get(id)!.close).not.toHaveBeenCalled();
    }
    // 状态没有被抢先改成假终态：三行仍在轨上。
    expect(view.querySelectorAll("[data-run-row]").length).toBe(3);
  });

  it("B1：只有一路在跑时没有 全部停止（行内 停止 已经够用）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await waitFor(() => expect(mocks.sockets.size).toBe(1));
    expect(q(view, "stop-all-runs")).toBeNull();
  });

  // ── B2a：按行删除 ─────────────────────────────────────────────────────────
  const doneRow = (over: Record<string, unknown> = {}) => ({
    run_id: "run-del01", blueprint_id: "agent_committee_v1", status: "completed",
    created_ms: 1_700_000_000_000, label: "kept", error: null, ...over,
  });

  it("B2a：× 经 confirm 点名后删除该 run 并刷新轨；焦点落在它身上时证据整批撤下", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([doneRow()]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { fills: [], equity_curve: [[0, 10_000]],
                summary: { net_pnl: 5, num_trades: 1, win_rate: 1 } },
    }));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-del01']")).toBeTruthy());

    // 先重开这条 run（成为焦点，摘要条与归属 chip 都画出来了）。
    await click(view.querySelector("[data-run-row='run-del01']")!);
    await waitFor(() => expect(q(view, "run-summary")).toBeTruthy());
    expect(q(view, "focused-run-chip")).toBeTruthy();

    // 删除后轨为空——refreshHistory 拉到的新列表里已经没有它。
    vi.mocked(listRuns).mockResolvedValue([]);
    await click(view.querySelector("[aria-label='delete run-del01']")!);

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(String(confirmSpy.mock.calls[0][0])).toContain("kept");   // 点名标签
    expect(deleteRun).toHaveBeenCalledWith("run-del01");
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='run-del01']")).toBeNull());
    // 幽灵焦点清理：归属 chip 与摘要条都不该留在屏幕上。
    expect(q(view, "focused-run-chip")).toBeNull();
    expect(q(view, "run-summary")).toBeNull();
    expect(q(view, "run-delete-error")).toBeNull();
    confirmSpy.mockRestore();
  });

  it("B2a：取消 confirm 不发删除请求", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([doneRow()]);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-del01']")).toBeTruthy());

    await click(view.querySelector("[aria-label='delete run-del01']")!);

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(deleteRun).not.toHaveBeenCalled();
    expect(view.querySelector("[data-run-row='run-del01']")).toBeTruthy();
    confirmSpy.mockRestore();
  });

  it("B2a：409 run_active → 内联翻成人话，行照旧留在轨上", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([doneRow()]);
    vi.mocked(deleteRun).mockRejectedValue(
      Object.assign(new Error("run_active"), { status: 409 }));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-del01']")).toBeTruthy());

    await click(view.querySelector("[aria-label='delete run-del01']")!);

    await waitFor(() => expect(q(view, "run-delete-error")).toBeTruthy());
    expect(q(view, "run-delete-error")!.textContent).toContain("still running");
    expect(view.querySelector("[data-run-row='run-del01']")).toBeTruthy();
    confirmSpy.mockRestore();
  });

  it("B2a：live 行没有 ×（后端 DELETE 对活体只会 409——不摆必然失败的控件）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-1']")).toBeTruthy());
    expect(view.querySelector("[aria-label='delete run-1']")).toBeNull();
  });

  // ── B2b：批量清理 ─────────────────────────────────────────────────────────
  const mixedRows = [
    { run_id: "run-ok", blueprint_id: "agent_committee_v1", status: "completed",
      created_ms: 3, label: null, error: null },
    { run_id: "run-fail", blueprint_id: "agent_committee_v1", status: "failed",
      created_ms: 2, label: null, error: "boom" },
    { run_id: "run-intr", blueprint_id: "agent_committee_v1", status: "interrupted",
      created_ms: 1, label: null, error: null },
  ];

  it("B2b：清理按钮报出 失败+中断 的条数，confirm 后按白名单 prune 并如实报后端条数", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue(mixedRows);
    vi.mocked(pruneRuns).mockResolvedValue({ deleted_count: 7 });
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(q(view, "prune-runs")).toBeTruthy());
    expect(q(view, "prune-runs")!.textContent).toContain("Clear failed/interrupted 2");

    vi.mocked(listRuns).mockResolvedValue([mixedRows[0]]);
    await click(q(view, "prune-runs")!);

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(pruneRuns).toHaveBeenCalledWith(["failed", "interrupted"]);
    // 库级清理的真实条数（7）大于本蓝图轨上的 2——报后端给的那个数，不拿本地计数冒充。
    await waitFor(() => expect(q(view, "prune-result")!.textContent).toContain("Cleared 7 runs"));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-fail']")).toBeNull());
    confirmSpy.mockRestore();
  });

  it("B2b：一条失败/中断都没有时不摆清理按钮", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([mixedRows[0]]);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-ok']")).toBeTruthy());
    expect(q(view, "prune-runs")).toBeNull();
  });

  it("B2b：取消 confirm 不发 prune 请求", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue(mixedRows);
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(q(view, "prune-runs")).toBeTruthy());

    await click(q(view, "prune-runs")!);

    expect(pruneRuns).not.toHaveBeenCalled();
    expect(q(view, "prune-result")).toBeNull();
    confirmSpy.mockRestore();
  });

  // ── B3a：成交 CSV（全量，不是面板里的最近 8 条）────────────────────────────
  it("B3a：成交 CSV 导出报告里的**全部**成交（12 条），不是面板显示的最近 8 条", async () => {
    setLang("en");
    const many = Array.from({ length: 12 }, (_, i) => ({
      ts: i * 60_000, side: i % 2 ? "sell" : "buy", qty: 0.5 + i,
      price: 100 + i, fee: 0.01, tag: i === 3 ? "risk,gate" : `t${i}`,
    }));
    vi.mocked(getRun).mockImplementation(async () => ({
      report: { fills: many, equity_curve: [[0, 10_000]],
                summary: { net_pnl: 1, num_trades: 12, win_rate: 0.5 } },
    }));
    const dl = stubDownloads();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(q(view, "export-fills-csv")).toBeTruthy());
    // 面板本身只画最近 8 条——按钮上的数字如实说导出的是 12 条。
    expect(q(view, "export-fills-csv")!.textContent).toContain("12");

    await click(q(view, "export-fills-csv")!);

    const lines = (await blobText(dl.blobs[0])).split("\n");
    expect(lines[0]).toBe("ts,side,qty,price,fee,tag");
    expect(lines.length).toBe(13);                       // 表头 + 12 行全量
    expect(lines[1]).toBe("0,buy,0.5,100,0.01,t0");
    // CSV 转义：含逗号的 tag 被加引号，而不是把一行拆成两列。
    expect(lines[4]).toBe('180000,sell,3.5,103,0.01,"risk,gate"');
    expect(dl.names[0]).toBe("alphaloom_run-1_trades.csv");
    dl.restore();
  });

  // ── B3a review（browser-verified）：窗口内计数 vs 全量计数的差要上屏 ──────────
  // 实测现场：重开的历史 run 报告有 56 笔成交，最后一笔的 ts 落在已载入 K 线窗口
  // 之外——面板 "成交 · 55" 与导出按钮 "成交 CSV 56" 并排，两个数都对，屏幕上却
  // 没有一个字说它们为什么不同。默认 K 线只有 ts 0 与 60_000 两根，把一笔成交放在
  // ts 120_000 就复现同一形状（窗口内 2 / 全部 3）。
  it("B3a review：末笔成交落在已载入窗口之外 → 面板并排给出窗口内与全量两个数，理由进 hover", async () => {
    setLang("en");
    vi.mocked(getRun).mockImplementation(async () => ({
      report: {
        fills: [
          { ts: 0, side: "buy", qty: 1, price: 100, fee: 0, tag: "a" },
          { ts: 60_000, side: "sell", qty: 1, price: 101, fee: 0, tag: "b" },
          // 已载入窗口（末根 K 线 ts=60_000）之外的那一笔。
          { ts: 120_000, side: "buy", qty: 1, price: 102, fee: 0, tag: "c" },
        ],
        equity_curve: [[0, 10_000]],
        summary: { net_pnl: 1, num_trades: 3, win_rate: 0.5 },
      },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(q(view, "export-fills-csv")).toBeTruthy());

    // 两个数并排、彼此说明白：窗口内 2，全量 3——不用悬停就看得出谁是子集。
    await waitFor(() => expect(q(view, "fills-count")!.textContent).toBe("Fills · 2 / 3 total"));
    expect(q(view, "export-fills-csv")!.textContent).toContain("3");
    // 理由（窗口/回放位置）在两处 hover 上是同一句，且不再只提"最近 8 条"。
    const reason = "only fills inside the loaded candle window";
    expect(q(view, "fills-count")!.getAttribute("title")).toContain(reason);
    expect(q(view, "export-fills-csv")!.getAttribute("title")).toContain(reason);
    expect(q(view, "export-fills-csv")!.getAttribute("title")).toContain("mid-replay");
    // 谁数的是什么都没变：列表仍然只画窗口内的那两笔。
    expect(view.textContent).not.toContain("Fills · 3 /");
  });

  it("B3a review：两个计数相同时不加限定（不制造一个不存在的差）", async () => {
    setLang("en");
    vi.mocked(getRun).mockImplementation(async () => ({
      report: {
        fills: [
          { ts: 0, side: "buy", qty: 1, price: 100, fee: 0, tag: "a" },
          { ts: 60_000, side: "sell", qty: 1, price: 101, fee: 0, tag: "b" },
        ],
        equity_curve: [[0, 10_000]],
        summary: { net_pnl: 1, num_trades: 2, win_rate: 0.5 },
      },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(q(view, "export-fills-csv")).toBeTruthy());

    await waitFor(() => expect(q(view, "fills-count")!.textContent).toBe("Fills · 2"));
    expect(q(view, "fills-count")!.getAttribute("title")).toBeNull();
    expect(view.textContent).not.toContain("total");
  });

  // ── B3b：报告 JSON ────────────────────────────────────────────────────────
  it("B3b：报告 JSON 导出取回来那一份原样（含 summary 之外的键）", async () => {
    setLang("en");
    const report = {
      fills: [{ ts: 0, side: "buy", qty: 1, price: 100, fee: 0, tag: "x" }],
      equity_curve: [[0, 10_000]],
      certificate: { warmup_bars: 20 },
      summary: { net_pnl: 42, num_trades: 1, win_rate: 1 },
    };
    vi.mocked(getRun).mockImplementation(async () => ({ report }));
    const dl = stubDownloads();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(q(view, "export-report-json")).toBeTruthy());

    await click(q(view, "export-report-json")!);

    expect(JSON.parse(await blobText(dl.blobs[0]))).toEqual(report);
    expect(dl.names[0]).toBe("alphaloom_run-1_report.json");
    dl.restore();
  });

  // ── B3c / B5：对比表导出与清空 ────────────────────────────────────────────
  const compareRowsFixture = [
    { run_id: "run-cmp-a", blueprint_id: "agent_committee_v1", status: "completed",
      created_ms: 2, label: "A", error: null },
    { run_id: "run-cmp-b", blueprint_id: "agent_committee_v1", status: "completed",
      created_ms: 1, label: "B", error: null },
  ];
  const compareReports: Record<string, Record<string, unknown>> = {
    "run-cmp-a": { summary: { net_pnl: 10, return_pct: 1, max_drawdown: 2,
                              num_trades: 4, win_rate: 0.5, profit_factor: 1.5 } },
    "run-cmp-b": { summary: { net_pnl: -3, return_pct: -0.3, max_drawdown: 5,
                              num_trades: 2, win_rate: 0.25, profit_factor: 0.8 } },
  };

  async function renderWithCompare(): Promise<HTMLDivElement> {
    vi.mocked(listRuns).mockResolvedValue(compareRowsFixture);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({
      status: "completed", report: compareReports[id] ?? null,
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='compare run-cmp-a']")).toBeTruthy());
    for (const id of ["run-cmp-a", "run-cmp-b"]) {
      await act(async () => {
        (view.querySelector(`[aria-label='compare ${id}']`) as HTMLInputElement).click();
        await Promise.resolve();
      });
    }
    await waitFor(() => expect(view.querySelector("table")).toBeTruthy());
    return view;
  }

  it("B3c：对比 CSV 的表头是已选运行、每行是屏上的一条指标（数值与表格同一格式）", async () => {
    setLang("en");
    const dl = stubDownloads();
    const view = await renderWithCompare();
    await waitFor(() => expect(q(view, "export-compare-csv")).toBeTruthy());

    await click(q(view, "export-compare-csv")!);

    const lines = (await blobText(dl.blobs[0])).split("\n");
    expect(lines[0]).toBe("metric,A,B");
    expect(lines[1]).toBe("Net PnL,10,-3");
    expect(lines[5]).toBe("Win rate,50.0%,25.0%");   // 与表格同一条 fmtMetricValue
    expect(lines.length).toBe(8);                    // 表头 + 7 条可见指标行
    expect(lines[7]).toBe("Slippage bps,—,—");       // 后端没给就如实留白，不臆造 0
    expect(dl.names[0]).toBe("alphaloom_compare.csv");
    dl.restore();
  });

  it("B5：清空 一次撤下全部对比勾选（勾选为空时不出现）", async () => {
    setLang("en");
    const view = await renderWithCompare();
    expect(q(view, "compare-clear")).toBeTruthy();

    await click(q(view, "compare-clear")!);

    await waitFor(() => expect(view.querySelector("table")).toBeNull());
    expect(q(view, "compare-clear")).toBeNull();
    expect((view.querySelector("[aria-label='compare run-cmp-a']") as HTMLInputElement).checked)
      .toBe(false);
  });

  // ── B4：完整 run id 复制 ──────────────────────────────────────────────────
  it("B4：归属 chip 点一下把**完整** run id 写进剪贴板（title 也是完整 id），并闪一次 copied", async () => {
    setLang("en");
    const writeText = vi.fn(async (_s: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await waitFor(() => expect(q(view, "focused-run-chip")).toBeTruthy());

    const chip = q(view, "focused-run-chip")!;
    expect(chip.getAttribute("title")).toBe("run-1");
    await click(chip);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("run-1"));
    await waitFor(() => expect(q(view, "focused-run-chip")!.textContent).toContain("copied"));
  });

  it("B4：历史行的短 id 按钮只补 title（既有的改名语义不变，不被复制夺走）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([doneRow({ label: null })]);
    const writeText = vi.fn(async (_s: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-del01']")).toBeTruthy());

    const labelBtn = Array.from(view.querySelectorAll("[data-run-row='run-del01'] button"))
      .find((b) => b.textContent?.includes("del01")) as HTMLButtonElement;
    expect(labelBtn.getAttribute("title")).toBe("run-del01");

    await click(labelBtn);
    // 既有语义：进入改名编辑态，剪贴板一字未写。
    expect(view.querySelector('input[aria-label="rename run"]')).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 审计 B（wave B）—— 进度的真相 / 回撤量纲与方向 / 终态词表 / 发射原子性 /
// run 分类 / 对比勾选的出路 / 断连 / 只换周期不丢窗口。
// 语言统一用 en（startBtn 的既有约定）。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — 审计 B（run-progress truth & terminal-status honesty）", () => {
  const q = (view: HTMLElement, id: string) =>
    view.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
  const click = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  };
  const blobText = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
  function stubDownloads() {
    const blobs: Blob[] = [];
    const names: string[] = [];
    (URL as unknown as { createObjectURL: unknown }).createObjectURL =
      vi.fn((b: Blob) => { blobs.push(b); return "blob:x"; });
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    return { blobs, names, restore: () => clickSpy.mockRestore() };
  }

  // 5000 根 = 取数上限（后端 clamp 也是 5000）。装满即意味着**升序截断**：手里这批只
  // 覆盖窗口最早的一段，它的长度不是这个窗口的棒数。
  const CAPPED = Array.from({ length: 5000 }, (_, i) => ({
    ts: i * 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }));

  // ── #20：取数被截断时，分母不可知 ────────────────────────────────────────
  it("审计 B：K 线取满 5000 上限时进度分母写 ?（不拿截断样本冒充总棒数）", async () => {
    setLang("en");
    vi.mocked(getCandles).mockImplementation(async () => CAPPED);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));

    // 一条 20850 根的窗口跑到第 5731 根：游标是 WS 自己报的真实 idx。
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 5730, ts: 5730 * 60_000, equity: 10_042 });
      await Promise.resolve();
    });

    await waitFor(() => expect(q(view, "progress-metric")!.textContent).toContain("5731 / ?"));
    // 此前这里是 5000 / 5000 —— 一个 100% 完成的谎。
    expect(q(view, "progress-metric")!.textContent).not.toContain("5000 / 5000");
    expect(q(view, "progress-metric")!.getAttribute("title"))
      .toContain("total bar count is unknown");
  });

  it("审计 B：分母不可知时回放环的进度条留白（indeterminate），不画满格", async () => {
    setLang("en");
    vi.mocked(getCandles).mockImplementation(async () => CAPPED);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 5730, ts: 5730 * 60_000, equity: 10_042 });
      await Promise.resolve();
    });

    await waitFor(() => {
      const fill = q(view, "replay-progress")!;
      expect(fill.getAttribute("data-indeterminate")).toBe("true");
      expect((fill as HTMLElement).style.width).toBe("0%");
    });
    expect(q(view, "replay-cursor")!.textContent).toContain("/ ?");
  });

  it("审计 B：图表在第 5000 根之后不再跟随——这件事自己上屏解释", async () => {
    setLang("en");
    vi.mocked(getCandles).mockImplementation(async () => CAPPED);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    await waitFor(() => expect(q(view, "candles-truncated")).toBeTruthy());
    expect(q(view, "candles-truncated")!.textContent)
      .toContain("earliest 5000 bars");
    // K线徽章写 ≥N（它是下界），hover 说明上限与截断方向。
    expect(q(view, "candles-badge")!.textContent).toContain("candles ≥5000");
    expect(q(view, "candles-badge")!.getAttribute("title")).toContain("5000");
  });

  it("审计 B：ProofHeader 不再拿截断的窗口棒数折算 token（退回按日口径）", async () => {
    setLang("en");
    vi.mocked(getCandles).mockImplementation(async () => CAPPED);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    // 窗口口径（"window ≤N tok"）需要一个可信的 windowBars——数不清就不传，
    // ProofHeader 自会退回它的按日形态。
    await waitFor(() => expect(view.textContent).toContain("/day"));
  });

  it("审计 B：没撞上限时分母仍是真实棒数（回归锁）", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 1, ts: 60_000, equity: 10_000 });
      await Promise.resolve();
    });
    // 默认 mock 给 2 根。
    await waitFor(() => expect(q(view, "progress-metric")!.textContent).toContain("2 / 2"));
    expect(q(view, "progress-metric")!.getAttribute("title")).toBeNull();
    expect(q(view, "candles-truncated")).toBeNull();
    expect(q(view, "candles-badge")!.textContent).toContain("candles 2");
  });

  // ── 审计复审：0 根 K 线也是"数不清"，而且理由不同 ──────────────────────────────
  // "数得清就报数，数不清就承认数不清"此前只把 >= 5000 当成数不清，于是 length 0 变成
  // 一个**确定的总数 0**，`Math.min(0, bar+1)` 再把一个真实游标夹成 0：一条真跑了 300
  // 根的 halted run 读成 `progress 0 / 0` 加一条空进度条，与"这条 run 一根棒都没跑"
  // （runBars === 0 的琥珀提示）在屏上无从分辨。0 根 K 线是可达的：数据集在 run 之后被
  // 删、端点失败、落库 params 缺 inst/bar，loadRunCandles 的守卫与 .catch 都写 []。
  it("审计复审：K 线一根都没取回来但 run 自己有证据时，分母写 ?（不是一个确定的 0）", async () => {
    setLang("en");
    vi.mocked(getCandles).mockImplementation(async () => { throw new Error("dataset gone"); });
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));

    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 299, ts: 299 * 60_000, equity: 10_042 });
      await Promise.resolve();
    });

    // 回归点：此前是 "0 / 0"（真实游标 299 被 Math.min(0, 300) 夹掉）。
    await waitFor(() => expect(q(view, "progress-metric")!.textContent).toContain("300 / ?"));
    expect(q(view, "progress-metric")!.textContent).not.toContain("0 / 0");
    // 理由要说对：这不是"被 5000 上限截断"。
    const title = q(view, "progress-metric")!.getAttribute("title") ?? "";
    expect(title).toContain("None of this run's candles could be loaded");
    expect(title).not.toContain("5000 cap");
    // 回放环也一并承认数不清。
    await waitFor(() => {
      expect(q(view, "replay-cursor")!.textContent).toContain("/ ?");
      expect(q(view, "replay-progress")!.getAttribute("data-indeterminate")).toBe("true");
    });
  });

  it("审计复审：发射台上一个真的空窗口仍然如实写 0 / 0（不是数不清）", async () => {
    setLang("en");
    vi.mocked(getCandles).mockImplementation(async () => []);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    // 一根棒都没流过：没有任何反证，0 就是 0——这时说"数不清"才是撒谎。
    await waitFor(() => expect(q(view, "progress-metric")!.textContent).toContain("0 / 0"));
    expect(q(view, "progress-metric")!.getAttribute("title")).toBeNull();
  });

  // ── #24：被按停的 run 不再被宣布为 done，也不再被盖 ⟦不下单⟧ ────────────
  it("审计 B：done 帧后以落库终态为准——stopped 的 run 说 stopped，且零成交不盖 ⟦不下单⟧", async () => {
    setLang("en");
    // 后端 service.py 三分终态并落库；WS 的 done 帧里没有这个字段，getRun 才有。
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "stopped",
      report: { fills: [], equity_curve: [[0, 10_000]], warmup_warning: false,
                summary: { net_pnl: 0, num_trades: 0, win_rate: 0 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));

    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });

    await waitFor(() => expect(view.textContent).toContain("stopped"));
    // 回放环的头部不再说"已完成"。
    expect(view.textContent).not.toContain("replaying");
    // ⟦no order⟧ 是一句关于**整个窗口**的判决——一条第 40 根就被按停的 run 不配它。
    expect(view.textContent).not.toContain("no order");
  });

  // forward-compat 锁：**今天** /ws/runs 的 done 帧不带 status（api/service.py 只发
  // {type:"done", report}；带 status 的是 /ws/live 的实盘 worker，而 LiveDesk 才连那条）。
  // 所以这条分支现在不可达，用例是"后端哪天加了这个字段，前端立刻生效"的锁。
  //
  // 审计复审：原版把 getRun 也 mock 成 halted，于是**两条**路都会把屏幕写成 halted
  // ——把 `ev.status` 那条分支整段换成常量 "done" 它照旧通过（已实测），它其实只是
  // 上一条兄弟用例（读回落库终态）的一个换了状态词的副本。现在 getRun 挂着不落地，
  // 屏上出现 halted 的唯一来源就只剩 done 帧里那个字段；随后再让 getRun 以**不同的**
  // 状态词落地，把"落库状态才是终审"一并钉住。
  it("审计 B：done 帧带 status 时立刻采信（forward-compat），落库状态仍是终审", async () => {
    setLang("en");
    // 一次 done 会引出**两笔** getRun（终审这一笔 + refreshHistory 逐行那一笔），
    // 所以攒下每一笔的 resolve，到时候一起放。
    const pendingGetRun: ((v: unknown) => void)[] = [];
    vi.mocked(getRun).mockImplementation(
      () => new Promise((res) => { pendingGetRun.push(res as never); }) as never);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));

    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "halted" });
      await Promise.resolve();
    });

    // 终审那笔 getRun 还挂着——此刻屏上的 halted 只可能来自 done 帧里的 status。
    await waitFor(() => expect(view.textContent).toContain("halted"));
    expect(view.textContent).not.toContain("no order");

    // 落库状态到货且与帧里的字不同：落库那个赢（唯一真源）。
    await act(async () => {
      const settled = { status: "completed",
                        report: { fills: [], equity_curve: [[0, 10_000]],
                                  summary: { net_pnl: 0, num_trades: 0 } } };
      for (const res of pendingGetRun.splice(0)) res(settled);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).not.toContain("halted"));
  });

  it("审计 B：真正跑完整窗的零成交 run 仍然诚实盖 ⟦不下单⟧（回归锁）", async () => {
    setLang("en");
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { fills: [], equity_curve: [[0, 10_000]], summary: { net_pnl: 0, num_trades: 0 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });

    await waitFor(() => expect(view.textContent).toContain("no order"));
  });

  // ── #25：重开一条 stopped/halted 的历史 run ──────────────────────────────
  const terminalRow = (status: string) => ({
    run_id: `run-${status}`, blueprint_id: "agent_committee_v1", status,
    created_ms: 1_700_000_000_000, label: status, error: null,
  });

  it("审计 B：重开 halted / stopped 的历史 run——头部说它的真话，不再是「未启动」", async () => {
    for (const status of ["halted", "stopped"]) {
      setLang("en");
      vi.mocked(listRuns).mockResolvedValue([terminalRow(status)]);
      vi.mocked(getRun).mockImplementation(async () => ({
        status,
        report: { fills: [], equity_curve: [[0, 10_000], [60_000, 10_010]],
                  summary: { net_pnl: 10, num_trades: 0 } },
      }));
      const view = render(createElement(Backtest));
      await waitFor(() =>
        expect(view.querySelector(`[data-run-row='run-${status}']`)).toBeTruthy());

      await click(view.querySelector(`[data-run-row='run-${status}']`)!);

      await waitFor(() => expect(view.textContent)
        .toContain(status === "halted" ? "halted (circuit break)" : "stopped"));
      // 证据就在下面摊着，头部却曾经写着"未启动"。
      expect(view.textContent).not.toContain("idle");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("审计 B：completed 的历史 run 仍渲染 done（映射没有被改坏）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([terminalRow("completed")]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { fills: [], equity_curve: [[0, 10_000]], summary: { net_pnl: 1, num_trades: 0 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='run-completed']")).toBeTruthy());
    await click(view.querySelector("[data-run-row='run-completed']")!);
    await waitFor(() => expect(view.textContent).toContain("done"));
  });

  // ── #26：被打回的发射不许销毁上一条 run 的证据 ───────────────────────────
  it("审计 B：429 打回时上一条 run 的证据全部留在屏上，错误另起一行", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([terminalRow("completed")]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { fills: [{ ts: 0, side: "buy", qty: 1, price: 2, fee: 0.01, tag: "entry" }],
                equity_curve: [[0, 10_000]],
                summary: { net_pnl: 123.45, num_trades: 1, win_rate: 1 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='run-completed']")).toBeTruthy());
    await click(view.querySelector("[data-run-row='run-completed']")!);
    await waitFor(() => expect(q(view, "run-summary")).toBeTruthy());

    mocks.startRun.mockRejectedValueOnce(
      Object.assign(new Error("too many active runs"), { status: 429 }));
    await click(startBtn(view));

    // 摘要条、成交、归属 chip 都还在——它们描述的那条 run 一个字节都没变。
    await waitFor(() => expect(q(view, "launch-error")).toBeTruthy());
    expect(q(view, "launch-error")!.textContent).toContain("too many active runs");
    expect(q(view, "run-summary")).toBeTruthy();
    expect(view.textContent).toContain("123.45");
    expect(q(view, "focused-run-chip")!.textContent).toContain("completed");
    // 状态 Metric 不再被一次没有发生的发射改写成 error。
    expect(view.textContent).not.toContain("error: too many active runs");
  });

  it("审计 B：发射成功时上一条 run 的证据照旧让位（成功路径不变）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([terminalRow("completed")]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { fills: [{ ts: 0, side: "buy", qty: 1, price: 2, fee: 0.01, tag: "entry" }],
                equity_curve: [[0, 10_000]],
                summary: { net_pnl: 123.45, num_trades: 1, win_rate: 1 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='run-completed']")).toBeTruthy());
    await click(view.querySelector("[data-run-row='run-completed']")!);
    await waitFor(() => expect(q(view, "run-summary")).toBeTruthy());

    await click(startBtn(view));

    await waitFor(() => expect(q(view, "run-summary")).toBeNull());
    expect(q(view, "launch-error")).toBeNull();
  });

  // ── #31：socket 掉了 ≠ run 失败 ──────────────────────────────────────────
  it("审计 B：socket 断开后那一行仍在轨上、不标错，且停止键如实禁用", async () => {
    setLang("en");
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-1']")).toBeTruthy());
    const listCallsBefore = vi.mocked(listRuns).mock.calls.length;

    await act(async () => { mocks.socketCloseCallback?.(); await Promise.resolve(); });

    // 行还在（此前它整行消失：乐观行只按 running 合成）。
    const row = view.querySelector("[data-run-row='run-1']")!;
    expect(row.getAttribute("data-disconnected")).toBe("true");
    expect(row.textContent).toContain("disconnected");
    // 不是 error：后端那条 run 可能还在跑。
    expect(row.textContent).not.toContain("failed");
    const stop = row.querySelector("[aria-label='stop run-1']") as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    expect(stop.getAttribute("title")).toContain("cannot be stopped from here");
    // 后端那一行仍是 running——立刻刷一次轨，别等别的 run 跑完才顺带刷到。
    expect(vi.mocked(listRuns).mock.calls.length).toBeGreaterThan(listCallsBefore);
  });

  // ── #30：只换周期不该丢掉手设的窗口 ──────────────────────────────────────
  it("审计 B：只换周期保留手设窗口；换标的仍整段重置（刻意的不对称）", async () => {
    setLang("en");
    // 30 天的 1m 底料 + 它的派生 5m（sqlite_source.catalog 给派生周期**同样的**边界），
    // 外加一个窗口完全不重叠的第二标的。
    const DAY = 86_400_000;
    const END = 1_700_000_000_000;
    vi.mocked(getMarketCatalog).mockImplementation(async () => [
      { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: END - 30 * DAY, end_ms: END, count: 43_200 },
      { inst: "SOL-USDT-SWAP", bar: "5m", start_ms: END - 30 * DAY, end_ms: END, count: 8_640 },
      { inst: "BTC-USDT-SWAP", bar: "1m", start_ms: END - 90 * DAY, end_ms: END - 60 * DAY,
        count: 43_200 },
    ]);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    // SETUP 的窗口输入是前两个 datetime-local（另一个是数据区块的 fetch-end）。
    const datetimes = () => Array.from(
      view.querySelectorAll<HTMLInputElement>("input[type='datetime-local']"))
      .filter((i) => i.getAttribute("aria-label") !== "fetch-end");
    const fullStart = datetimes()[0].value;
    // 用 最近一周 档取一段真正的子窗口（值本身随测试机时区变，故只断言"与全量边界不同"）。
    await click(Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Last week")!);
    const pinnedStart = datetimes()[0].value;
    const pinnedEnd = datetimes()[1].value;
    expect(pinnedStart).not.toBe(fullStart);

    // 1m → 5m：只换分辨率，窗口必须留着（catalog 给派生周期同样的边界，夹紧是 no-op）。
    const barSelect = Array.from(view.querySelectorAll("select"))
      .find((s) => Array.from(s.options).some((o) => o.value === "5m"))!;
    selectInto(barSelect as HTMLSelectElement, "5m");

    await waitFor(() => expect((barSelect as HTMLSelectElement).value).toBe("5m"));
    expect(datetimes()[0].value).toBe(pinnedStart);
    expect(datetimes()[1].value).toBe(pinnedEnd);

    // 换标的：整段重置到新市场边界（部分重叠夹紧会塌成退化区间，那是另一个 bug 的形状）。
    selectInto(marketSelect(view), "BTC-USDT-SWAP");
    await waitFor(() => expect(datetimes()[0].value).not.toBe(pinnedStart));
  });

  // ── #28：写入 ≠ 新增，且窗口要报出来 ────────────────────────────────────
  it("审计 B：回补成功行报出响应自带的窗口（此前被整个丢掉）", async () => {
    setLang("en");
    vi.mocked(fetchMarketData).mockImplementation(async () => ({
      inserted: 1000, start_ms: 0, end_ms: 59_940_000 }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const instInput = view.querySelector('input[placeholder="BTC-USDT-SWAP"]') as HTMLInputElement;
    typeInto(instInput, "BTC-USDT-SWAP");
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Fetch")!;

    await click(fetchButton);

    await waitFor(() => expect(view.textContent).toContain("1000 candles written"));
    expect(view.textContent).toContain("window");
    expect(view.textContent).not.toContain("1000 candles inserted");
  });

  // ── #23：对比表的量纲与方向 ─────────────────────────────────────────────
  const cmpRow = (id: string, label: string, created: number) => ({
    run_id: id, blueprint_id: "agent_committee_v1", status: "completed",
    created_ms: created, label, error: null,
  });

  async function renderCompareForDirection(): Promise<HTMLDivElement> {
    vi.mocked(listRuns).mockResolvedValue([
      cmpRow("run-base", "BASE", 2), cmpRow("run-arm", "ARM", 1)]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({
      status: "completed",
      report: { summary: id === "run-base"
        ? { net_pnl: 100, return_pct: 4.12, max_drawdown: 0.081, num_trades: 10,
            win_rate: 0.6, profit_factor: 1.8, slippage_bps: 0 }
        : { net_pnl: 40, return_pct: 1.5, max_drawdown: 0.213, num_trades: 12,
            win_rate: 0.5, profit_factor: 1.1, slippage_bps: 25 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='compare run-base']")).toBeTruthy());
    for (const id of ["run-base", "run-arm"]) {
      await act(async () => {
        (view.querySelector(`[aria-label='compare ${id}']`) as HTMLInputElement).click();
        await Promise.resolve();
      });
    }
    await waitFor(() => expect(view.querySelector("table")).toBeTruthy());
    return view;
  }

  it("审计 B：回撤以百分比示人，且变深的 delta 穿红（不再与净利变多同穿绿）", async () => {
    setLang("en");
    const view = await renderCompareForDirection();
    const ddRow = Array.from(view.querySelectorAll("tr"))
      .find((tr) => tr.textContent?.includes("Max DD"))!;

    expect(ddRow.textContent).toContain("8.1%");     // 基线
    expect(ddRow.textContent).toContain("21.3%");    // 更深的那条
    expect(ddRow.textContent).toContain("+13.2%");
    const delta = Array.from(ddRow.querySelectorAll("span"))
      .find((s) => s.textContent?.includes("+13.2%"))!;
    expect(delta.className).toContain("text-loom-red");
    expect(delta.className).not.toContain("text-loom-green");
  });

  it("审计 B：回撤变浅的 delta 穿绿（方向表两侧都要成立）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      cmpRow("run-base", "BASE", 2), cmpRow("run-arm", "ARM", 1)]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({
      status: "completed",
      report: { summary: id === "run-base"
        ? { net_pnl: 100, max_drawdown: 0.213, num_trades: 10, win_rate: 0.6 }
        : { net_pnl: 40, max_drawdown: 0.081, num_trades: 10, win_rate: 0.6 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='compare run-base']")).toBeTruthy());
    for (const id of ["run-base", "run-arm"]) {
      await act(async () => {
        (view.querySelector(`[aria-label='compare ${id}']`) as HTMLInputElement).click();
        await Promise.resolve();
      });
    }
    await waitFor(() => expect(view.querySelector("table")).toBeTruthy());

    const ddRow = Array.from(view.querySelectorAll("tr"))
      .find((tr) => tr.textContent?.includes("Max DD"))!;
    const delta = Array.from(ddRow.querySelectorAll("span"))
      .find((s) => s.textContent?.includes("-13.2%"))!;
    expect(delta.className).toContain("text-loom-green");
  });

  it("审计 B：净利的极性不变；成交数与滑点 bps 的 delta 无好坏色", async () => {
    setLang("en");
    const view = await renderCompareForDirection();

    const rowOf = (label: string) => Array.from(view.querySelectorAll("tr"))
      .find((tr) => tr.textContent?.startsWith(label))!;
    // 净利变少 → 红（既有极性）。
    const pnlDelta = Array.from(rowOf("Net PnL").querySelectorAll("span"))
      .find((s) => s.textContent?.includes("-60"))!;
    expect(pnlDelta.className).toContain("text-loom-red");

    // 成交数（无好坏）与滑点（用户自己选的成本档）都不许穿绿/红。
    for (const label of ["Trades", "Slippage bps"]) {
      const deltas = Array.from(rowOf(label).querySelectorAll("span"))
        .filter((s) => /[(+-]/.test(s.textContent ?? ""));
      expect(deltas.length).toBeGreaterThan(0);
      for (const d of deltas) {
        expect(d.className).not.toContain("text-loom-green");
        expect(d.className).not.toContain("text-loom-red");
      }
    }
  });

  it("审计 B：对比 CSV 的回撤与屏上一字不差（百分比串）", async () => {
    setLang("en");
    const dl = stubDownloads();
    const view = await renderCompareForDirection();
    await click(q(view, "export-compare-csv")!);

    const lines = (await blobText(dl.blobs[0])).split("\n");
    expect(lines.find((l) => l.startsWith("Max DD"))).toBe("Max DD,8.1%,21.3%");
    dl.restore();
  });

  // ── #27：勾选落在视图外时的出路 ─────────────────────────────────────────
  const manyRows = (n: number) => Array.from({ length: n }, (_, i) => ({
    run_id: `run-${String(i).padStart(2, "0")}`, blueprint_id: "agent_committee_v1",
    status: "completed", created_ms: 2_000_000_000_000 - i, label: `R${i}`, error: null,
  }));

  it("审计 B：勾选被收起后 清空 仍在场，并如实报出视图外的勾选数", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue(manyRows(14));
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", report: { summary: { net_pnl: 1, num_trades: 1 } } }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(q(view, "history-show-more")).toBeTruthy());

    // 展开到 50 行，勾选排名 11–14 的四条（默认视图只有前 10 行）。
    await click(q(view, "history-show-more")!);
    await waitFor(() =>
      expect(view.querySelector("[aria-label='compare run-13']")).toBeTruthy());
    for (const id of ["run-10", "run-11", "run-12", "run-13"]) {
      await act(async () => {
        (view.querySelector(`[aria-label='compare ${id}']`) as HTMLInputElement).click();
        await Promise.resolve();
      });
    }
    // 收起：四个勾全部落到视图外。
    await click(q(view, "history-show-more")!);
    await waitFor(() =>
      expect(view.querySelector("[aria-label='compare run-13']")).toBeNull());

    // 出路仍在（此前它藏在"对比表已成形"的条件里，一起消失了）。
    expect(q(view, "compare-clear")).toBeTruthy();
    expect(q(view, "compare-out-of-view")!.textContent).toContain("4 selected run(s)");
    expect(q(view, "compare-out-of-view")!.textContent).toContain("Show more");

    await click(q(view, "compare-clear")!);
    await waitFor(() => expect(q(view, "compare-out-of-view")).toBeNull());
    // 名额松开后可见行的复选框重新可用。
    expect((view.querySelector("[aria-label='compare run-00']") as HTMLInputElement).disabled)
      .toBe(false);
  });

  it("审计 B：勾满 4 个后未勾的复选框如实禁用并说明上限", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue(manyRows(6));
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", report: { summary: { net_pnl: 1, num_trades: 1 } } }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='compare run-00']")).toBeTruthy());

    for (const id of ["run-00", "run-01", "run-02", "run-03"]) {
      await act(async () => {
        (view.querySelector(`[aria-label='compare ${id}']`) as HTMLInputElement).click();
        await Promise.resolve();
      });
    }

    const fifth = view.querySelector("[aria-label='compare run-04']") as HTMLInputElement;
    await waitFor(() => expect(fifth.disabled).toBe(true));
    expect(fifth.getAttribute("title")).toContain("at most 4");
    // 已勾的那些仍可取消（否则就是另一个死控件）。
    expect((view.querySelector("[aria-label='compare run-00']") as HTMLInputElement).disabled)
      .toBe(false);
  });

  // ── #22：实盘会话在回测轨上的身份与安全 ─────────────────────────────────
  const liveRow = (over: Record<string, unknown> = {}) => ({
    run_id: "run-live01", blueprint_id: "agent_committee_v1", status: "completed",
    created_ms: 1_700_000_000_000, label: "live sess", error: null,
    params_json: JSON.stringify({ mode: "live", inst: "BTC-USDT-SWAP", bar: "1m",
                                  cash: 10_000, fee_rate: 0.0005 }),
    ...over,
  });

  it("审计 B：实盘会话行带 LIVE 标，且没有「用冻结参数重跑」这颗键", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([liveRow()]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", report: { summary: { net_pnl: 3, num_trades: 2 } } }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='run-live01']")).toBeTruthy());

    expect(q(view, "live-session-chip-run-live01")).toBeTruthy();
    expect(q(view, "live-session-chip-run-live01")!.textContent).toContain("LIVE");
    // ↻ 不再是一颗会静默发出全量数据集回测的按钮。
    expect(view.querySelector("[aria-label='rerun run-live01']")).toBeNull();
    expect(q(view, "rerun-blocked-run-live01")!.getAttribute("title"))
      .toContain("carry no backtest window");
  });

  it("审计 B：删除实盘会话的 confirm 点名它自己的分析库（不可再生）", async () => {
    setLang("en");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    vi.mocked(listRuns).mockResolvedValue([liveRow()]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed", report: { summary: { net_pnl: 3, num_trades: 2 } } }));
    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[aria-label='delete run-live01']")).toBeTruthy());

    await click(view.querySelector("[aria-label='delete run-live01']")!);

    expect(String(confirmSpy.mock.calls[0][0])).toContain("live_<id>.sqlite");
    expect(String(confirmSpy.mock.calls[0][0])).toContain("cannot be regenerated");
    confirmSpy.mockRestore();
  });

  it("审计 B：失败的实盘会话不算进批量清理的计数（后端本就跳过它）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      liveRow({ run_id: "run-live-failed", status: "failed" }),
      { run_id: "run-bt-failed", blueprint_id: "agent_committee_v1", status: "failed",
        created_ms: 1, label: null, error: "boom" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({
      status: id === "run-live-failed" ? "failed" : "failed", report: null }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(q(view, "prune-runs")).toBeTruthy());

    // 两条 failed 行，但只有回测那一条真的可清理。
    expect(q(view, "prune-runs")!.textContent).toContain("Clear failed/interrupted 1");
  });

  it("审计 B：prune 返回 0 但跳过了实盘会话时，把「为什么是 0」说出来", async () => {
    setLang("en");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-bt-failed", blueprint_id: "agent_committee_v1", status: "failed",
        created_ms: 1, label: null, error: "boom" },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({ status: "failed", report: null }));
    vi.mocked(pruneRuns).mockResolvedValue(
      { deleted_count: 0, deleted: [], skipped_live_sessions: 2 } as never);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(q(view, "prune-runs")).toBeTruthy());

    await click(q(view, "prune-runs")!);

    await waitFor(() => expect(q(view, "prune-result")).toBeTruthy());
    expect(q(view, "prune-result")!.textContent).toContain("Cleared 0 runs");
    expect(q(view, "prune-result")!.textContent).toContain("2 live session(s) skipped");
    confirmSpy.mockRestore();
  });

  // ── SummaryCards / 摘要条的 bars=0 诚实空态（后端半边：report.bars）────────
  it("审计 B：bars=0 的 completed run 的全零指标不冒充结果", async () => {
    setLang("en");
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { bars: 0, fills: [], equity_curve: [],
                summary: { net_pnl: 0, return_pct: 0, max_drawdown: 0, num_trades: 0,
                           win_rate: 0, profit_factor: 0 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });

    await waitFor(() => expect(q(view, "run-zero-bars")).toBeTruthy());
    expect(q(view, "run-zero-bars")!.textContent).toContain("processed 0 bars");
    // 卡片本身照旧渲染（证据不藏）。
    expect(q(view, "run-summary")).toBeTruthy();
  });

  it("审计 B：真的跑过棒的 run 不出这条空态（回归锁）", async () => {
    setLang("en");
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: { bars: 4000, fills: [], equity_curve: [],
                summary: { net_pnl: 0, num_trades: 0, win_rate: 0 } },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await click(startBtn(view));
    await act(async () => { mocks.socketCallback?.({ type: "done" }); await Promise.resolve(); });

    await waitFor(() => expect(q(view, "run-summary")).toBeTruthy());
    expect(q(view, "run-zero-bars")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A③（owner ruling ids 21/62）—— 离开本页 = detach，不是 kill。
//   · 卸载：running 的 run 只 close（**不**发 stop）；停在断点上的仍 stop+close。
//   · 重挂载：轨上仍是 running 的行重连一路 socket（停止 因此重新可用）。
//   · 切蓝图：那一刀是故意的（run 属于蓝图）——照旧 stop 掉每一路。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — A③ (detach on leave, re-attach on return)", () => {
  const clickEl = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  };

  function expandSweepBlock(view: HTMLElement): void {
    const toggle = view.querySelector("button[data-testid='sweep-toggle']") as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    act(() => { toggle.click(); });
  }

  /** 经扫参一次发出 4 路并发 run（扫参取值上限正好 4 个）。 */
  async function launchFourArms(view: HTMLElement): Promise<void> {
    expandSweepBlock(view);
    typeInto(view.querySelector('input[aria-label="sweep-values"]') as HTMLInputElement,
             "5, 15, 25, 35");
    const startSweep = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent === "Start sweep") as HTMLButtonElement;
    await act(async () => {
      startSweep.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(4));
  }

  it("A③：卸载时 3 running + 1 paused —— 只有 paused 那条收到 stop，四条全部 close", async () => {
    setLang("en");
    sessionStorage.clear();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await launchFourArms(view);

    // run-3 命中断点停住（其余三条照常在跑）。paused 记账对**非聚焦** run 也生效——
    // 这正是不能读 runState.status（只描述聚焦那一条）的原因。
    await act(async () => {
      mocks.callbacks.get("run-3")?.({ type: "paused", node_id: "ema", ts: 0 });
      await Promise.resolve();
    });

    act(() => { root?.unmount(); });

    // running 的三条：一个 stop 都没发出去——后端照常跑完并落一份**完整**报告。
    for (const id of ["run-1", "run-2", "run-4"]) {
      expect(mocks.sockets.get(id)!.send).not.toHaveBeenCalled();
    }
    // paused 的那条：stop 照发（它一根棒都没再产出，停它什么都不销毁；detach 它
    // 反而会让一个没人 resume 的 worker 槽永久阻塞在 _gate.wait 上）。
    expect(mocks.sockets.get("run-3")!.send).toHaveBeenCalledWith("stop");
    // 四条一律 close：不留悬空连接（既有 T6 纪律不变）。
    for (const id of ["run-1", "run-2", "run-3", "run-4"]) {
      expect(mocks.sockets.get(id)!.close).toHaveBeenCalled();
    }
    container?.remove();
  });

  it("A③：断点 resume 后又流起棒的 run 回到 detach 一侧（paused 记账被 bar 事件撤销）", async () => {
    setLang("en");
    sessionStorage.clear();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await clickEl(startBtn(view));
    await waitFor(() => expect(mocks.sockets.has("run-1")).toBe(true));

    // 停住 → 再流起来（step/resume 之后后端不发 resumed 帧，bar 就是判据）。
    await act(async () => {
      mocks.callbacks.get("run-1")?.({ type: "paused", node_id: "ema", ts: 0 });
      await Promise.resolve();
    });
    await act(async () => {
      mocks.callbacks.get("run-1")?.({ type: "bar", idx: 1, ts: 60_000, equity: 10_000 });
      await Promise.resolve();
    });

    act(() => { root?.unmount(); });
    expect(mocks.sockets.get("run-1")!.send).not.toHaveBeenCalled();
    expect(mocks.sockets.get("run-1")!.close).toHaveBeenCalled();
    container?.remove();
  });

  it("A③：切蓝图仍然 stop 掉每一路（run 属于蓝图——这一刀是故意的）", async () => {
    setLang("en");
    sessionStorage.clear();
    vi.mocked(listBlueprints).mockImplementation(async () => [
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await clickEl(startBtn(view));
    await waitFor(() => expect(mocks.sockets.has("run-1")).toBe(true));

    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");

    await waitFor(() => expect(mocks.sockets.get("run-1")!.send).toHaveBeenCalledWith("stop"));
    expect(mocks.sockets.get("run-1")!.close).toHaveBeenCalled();
  });

  it("A③：重挂载只为 running 的行重连——终态行一律不连", async () => {
    setLang("en");
    sessionStorage.clear();
    vi.mocked(listRuns).mockImplementation(async () => [
      { run_id: "still-running", blueprint_id: "agent_committee_v1", status: "running",
        created_ms: 4_000, label: null, error: null },
      { run_id: "was-completed", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 3_000, label: null, error: null },
      { run_id: "was-stopped", blueprint_id: "agent_committee_v1", status: "stopped",
        created_ms: 2_000, label: null, error: null },
      { run_id: "was-failed", blueprint_id: "agent_committee_v1", status: "failed",
        created_ms: 1_000, label: null, error: "boom" },
    ]);
    vi.mocked(getRun).mockImplementation(async (runId: string) => ({
      // 落库状态与列表行一致（refreshHistory 的 enrich 会用它覆写）。
      status: runId === "still-running" ? "running"
        : runId === "was-completed" ? "completed"
          : runId === "was-stopped" ? "stopped" : "failed",
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() =>
      expect(view.querySelector("[data-run-row='still-running']")).not.toBeNull());
    await waitFor(() => expect(mocks.sockets.has("still-running")).toBe(true));

    // 终态的三行一条 socket 都不许开（重放它们的 event_log 毫无意义）。
    expect(mocks.sockets.has("was-completed")).toBe(false);
    expect(mocks.sockets.has("was-stopped")).toBe(false);
    expect(mocks.sockets.has("was-failed")).toBe(false);
    expect(mocks.sockets.size).toBe(1);
  });

  // ── 审计复审：重连闸门必须**按蓝图**记账 ───────────────────────────────────────
  // 此前是一个全局布尔（didReattach），由挂载时**恰好**载入的那张蓝图烧掉——而挂载
  // 永远载入 pickDefaultBlueprint（本页不持久化蓝图选择）。于是在非默认蓝图 B 上开跑、
  // 切页签（detach，run 在后端继续）、再回来：挂载落在默认蓝图 A，A 的轨上只要有过
  // 任何一条历史行闸门就被烧掉且无物可连；再选回 B 时 B 那条 running 行永远拿不到
  // socket。后端停 run 的唯一通道就是这条 WS，那条 run 于是真的停不掉。
  it("A③：重连按蓝图记账——切到另一张蓝图时它的 running 行也重连", async () => {
    setLang("en");
    sessionStorage.clear();
    vi.mocked(listBlueprints).mockImplementation(async () => [
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    vi.mocked(getBlueprint).mockImplementation(async (id: string) =>
      ({ ...mocks.blueprint, id }));
    vi.mocked(listRuns).mockImplementation(async () => [
      // 默认蓝图 A 的轨**非空但全是终态**：此前正是这一条烧掉了全局闸门。
      { run_id: "a-done", blueprint_id: "agent_committee_v1", status: "completed",
        created_ms: 3_000, label: null, error: null },
      { run_id: "b-running", blueprint_id: "other_bp_v1", status: "running",
        created_ms: 4_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async (runId: string) => ({
      status: runId === "b-running" ? "running" : "completed",
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='a-done']")).not.toBeNull());
    expect(mocks.sockets.size).toBe(0);          // A 的轨上没有 running，连无可连

    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");

    await waitFor(() => expect(view.querySelector("[data-run-row='b-running']")).not.toBeNull());
    // 回归点：此前这里永远是 false。
    await waitFor(() => expect(mocks.sockets.has("b-running")).toBe(true));
  });

  it("A③：已经重连过的蓝图不会被第二次切回时重连（切蓝图 stop 掉的东西不许被拽回来）", async () => {
    setLang("en");
    sessionStorage.clear();
    vi.mocked(listBlueprints).mockImplementation(async () => [
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    vi.mocked(getBlueprint).mockImplementation(async (id: string) =>
      ({ ...mocks.blueprint, id }));
    vi.mocked(listRuns).mockImplementation(async () => [
      { run_id: "a-running", blueprint_id: "agent_committee_v1", status: "running",
        created_ms: 4_000, label: null, error: null },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "running", report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(Backtest));
    await waitFor(() => expect(mocks.sockets.has("a-running")).toBe(true));
    const first = mocks.sockets.get("a-running")!;

    const blueprintSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(blueprintSelect, "other_bp_v1");
    await waitFor(() => expect(first.send).toHaveBeenCalledWith("stop"));

    selectInto(blueprintSelect, "agent_committee_v1");
    await waitFor(() => expect(view.querySelector("[data-run-row='a-running']")).not.toBeNull());
    // 切回来**不**重连：那条 run 是本页刚刚亲手 stop 掉的（1113-1115 的有意决定）。
    expect(mocks.sockets.get("a-running")).toBe(first);
    expect(first.close).toHaveBeenCalled();
  });

  // 审计复审：本页没有 socket 的 running 行此前末列**什么都不渲染**（最后一个分支的
  // 条件是 `row.status !== "running"`）——用户看到一行写着"运行中"、却连一颗禁用的
  // 停止都没有的行。实盘会话行是最常见的一例：它的通道是 /ws/live，重连循环有意跳过。
  it("A③：running 但本页没有实时通道的行给一颗诚实禁用的 停止（此前整格空白）", async () => {
    setLang("en");
    sessionStorage.clear();
    vi.mocked(listRuns).mockImplementation(async () => [
      { run_id: "live-sess", blueprint_id: "agent_committee_v1", status: "running",
        created_ms: 4_000, label: null, error: null,
        params_json: JSON.stringify({ mode: "live", inst: "SOL-USDT-SWAP", bar: "1m" }) },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "running", report: { fills: [], equity_curve: [] },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='live-sess']")).not.toBeNull());
    // 实盘会话行不该被 /ws/runs 连（连错了门）——回归锁。
    expect(mocks.sockets.has("live-sess")).toBe(false);

    const stop = view.querySelector<HTMLButtonElement>("[data-testid='stop-nosocket-live-sess']")!;
    expect(stop).not.toBeNull();
    expect(stop.disabled).toBe(true);
    expect(stop.title).toContain("cannot be stopped from here");
  });

  it("A③：detach 作废的扫参对比在重挂载后如实上屏（不静默丢），可撤下且只说一次", async () => {
    setLang("en");
    sessionStorage.clear();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await launchFourArms(view);

    // 离开本页：arm 都活着（detach），但自动对比作废了。
    act(() => { root?.unmount(); });
    container?.remove();

    // 回到本页：那句话必须在，并且点名是几路。
    const again = render(createElement(Backtest));
    await waitFor(() =>
      expect(again.querySelector("[data-testid='sweep-dropped']")).not.toBeNull());
    const note = again.querySelector("[data-testid='sweep-dropped']")!.textContent ?? "";
    expect(note).toContain("4-arm sweep");
    expect(note).toContain("still finished and was stored");

    // 撤下控件（读过就不必一直占着证明层）。
    await clickEl(again.querySelector("[data-testid='sweep-dropped-dismiss']")!);
    expect(again.querySelector("[data-testid='sweep-dropped']")).toBeNull();

    // 便签是**读一次即删**：再挂载一次不该重复弹同一句话。
    act(() => { root?.unmount(); });
    container?.remove();
    const third = render(createElement(Backtest));
    await waitFor(() => expect(third.textContent).toContain("llm/bar"));
    expect(third.querySelector("[data-testid='sweep-dropped']")).toBeNull();
  });

  // ── 审计复审（NOTE）：发射器自己开的那一路也要过世代号 ──────────────────────────
  // POST 是一个 await，卸载/切蓝图完全可能落在它中间。releaseAllSockets 只能关**已经在**
  // socks 里的连接，所以恢复执行后无条件 attachRunSocket 会给一个已卸载的实例开一路真
  // WebSocket 并塞进那个死闭包的 socks——本页再也关不到它，而下一次挂载的重连会为同一条
  // run 开第二路（后端因此注册两个队列、每个事件扇出两份）。切分路径的两处检查已经是这个
  // 纪律，只是没覆盖发射器自己开的那一路。收手时**不**发 stop：卸载语义就是 detach。
  it("A③：POST 在飞时卸载 → 不再开那一路 socket（detach 语义，不发 stop）", async () => {
    setLang("en");
    sessionStorage.clear();
    let releasePost!: () => void;
    mocks.startRun.mockImplementationOnce(() => new Promise((res) => {
      releasePost = () => res({ run_id: "run-inflight" });
    }) as never);

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await clickEl(startBtn(view));
    await waitFor(() => expect(mocks.startRun).toHaveBeenCalledTimes(1));
    expect(mocks.sockets.has("run-inflight")).toBe(false);

    // 切页签：卸载清理跑掉了，而 POST 还在飞。
    act(() => { root?.unmount(); });
    container?.remove();

    await act(async () => { releasePost(); await Promise.resolve(); });
    // 回归点：此前这里会开出一路谁也关不掉的 socket。
    expect(mocks.sockets.has("run-inflight")).toBe(false);
    // 那条 run 留在后端跑完（detach），本页一个 stop 都没发。
    expect(mocks.socket.send).not.toHaveBeenCalledWith("stop");
  });

  // ── 审计复审：便签是**先比对、后撤键** ─────────────────────────────────────────
  // 此前 consumeDroppedSweep 读到即删，而调用它的 effect 删完之后才拿 blueprintId 去比
  // ——重挂载被强制载入 pickDefaultBlueprint（本页不持久化蓝图选择），于是在非默认蓝图 B
  // 上扫参后离开再回来，effect 第一次以 A 的身份跑就把 B 的便签吃掉了：那四路 arm 照常
  // 跑完落库，用户从头到尾不知道自己的自动对比被作废。正是同文件 724-732 引的 owner
  // 裁定明令禁止的"静默丢"。
  it("A③：在非默认蓝图上扫参 → 回来落在默认蓝图 → 那句话不被吃掉，选回去仍在", async () => {
    setLang("en");
    sessionStorage.clear();
    vi.mocked(listBlueprints).mockImplementation(async () => [
      { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
      { id: "other_bp_v1", name: "Other Blueprint", meta: {}, source: "builtin" },
    ]);
    vi.mocked(getBlueprint).mockImplementation(async (id: string) =>
      ({ ...mocks.sweepBlueprint, id }));

    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    const bpSelect = Array.from(view.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(bpSelect, "other_bp_v1");
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));
    await launchFourArms(view);

    act(() => { root?.unmount(); });
    container?.remove();

    // 重挂载：强制落在默认蓝图 A。便签描述的是 B，所以**这里不该上屏**……
    const again = render(createElement(Backtest));
    await waitFor(() => expect(again.textContent).toContain("llm/bar"));
    expect(again.querySelector("[data-testid='sweep-dropped']")).toBeNull();

    // ……但也**不该被删掉**。选回 B，那句话必须还在。
    const bpAgain = Array.from(again.querySelectorAll("select")).find((s) =>
      Array.from((s as HTMLSelectElement).options).some((o) => o.value === "other_bp_v1"),
    ) as HTMLSelectElement;
    selectInto(bpAgain, "other_bp_v1");
    await waitFor(() =>
      expect(again.querySelector("[data-testid='sweep-dropped']")).not.toBeNull());
    expect(again.querySelector("[data-testid='sweep-dropped']")!.textContent)
      .toContain("4-arm sweep");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F-CSV（owner ruling id29 option B）—— 间隔不符要**问**，不硬拦、不改用户的选择。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — F-CSV (bar-spacing confirm on import)", () => {
  /** 表头 + N 行，间隔 stepMs。 */
  function csv(stepMs: number, rows: number): string {
    const lines = ["ts,open,high,low,close"];
    for (let i = 0; i < rows; i++) lines.push(`${i * stepMs},1,2,0.5,1.5`);
    return lines.join("\n") + "\n";
  }

  async function importCsv(view: HTMLElement, text: string): Promise<void> {
    const instInput = view.querySelector('input[placeholder="BTC-USDT-SWAP"]') as HTMLInputElement;
    typeInto(instInput, "ETH-USDT");
    const fileInput = view.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([text], "candles.csv", { type: "text/csv" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
  }

  it("F-CSV：1H 间隔的文件配 1m 选择 —— confirm 点名两个值，取消则一条都不发", async () => {
    setLang("en");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    await importCsv(view, csv(3_600_000, 4));   // 1H 间隔，dataBar 默认 1m

    // FileReader 的 onload 是异步的——等 confirm 真的被问出来（同步断言会抢跑，
    // 而抢跑过去的那一问会落到下一个用例的 spy 上）。
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    const asked = confirmSpy.mock.calls[0][0] as string;
    expect(asked).toContain("1H");              // 测到的间隔
    expect(asked).toContain("1m");              // 用户选中的周期
    // 取消 = 一条都不发（也**没有**悄悄替用户改掉 bar 选择）。
    expect(importMarketData).not.toHaveBeenCalled();
    const barSelects = Array.from(view.querySelectorAll("select"))
      .filter((s) => Array.from(s.options).some((o) => o.value === "12H"));
    expect(barSelects.length).toBeGreaterThan(0);
    expect(barSelects.every((s) => s.value === "1m")).toBe(true);
    confirmSpy.mockRestore();
  });

  it("F-CSV：确认后照原样发出（按用户选中的 bar，不硬拦）", async () => {
    setLang("en");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    await importCsv(view, csv(3_600_000, 3));

    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(importMarketData).toHaveBeenCalledTimes(1));
    expect(vi.mocked(importMarketData).mock.calls[0][0]).toMatchObject({
      inst: "ETH-USDT", bar: "1m",              // 选择原样保留
    });
    confirmSpy.mockRestore();
  });

  it("F-CSV：间隔与选中周期一致时不问（不制造一个不存在的差别）", async () => {
    setLang("en");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    await importCsv(view, csv(60_000, 5));      // 1m 间隔 = 默认选中的 1m

    // 先等导入真的落地，**再**断言没问过——反过来写的话，异步的 confirm 还没发生，
    // 这条断言就成了一个必然通过的空话。
    await waitFor(() => expect(importMarketData).toHaveBeenCalledTimes(1));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it("F-CSV：单行 CSV 不问（间隔未知 —— 没测到的东西不能拿来质问用户）", async () => {
    setLang("en");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.textContent).toContain("llm/bar"));

    await importCsv(view, csv(60_000, 1));

    await waitFor(() => expect(importMarketData).toHaveBeenCalledTimes(1));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B③ 配套（kill-switch 熔断棒清算）—— 引擎强制的结算腿不是策略成交。
// tag 词表与 backend/alphaloom/brokers/base.py::SETTLEMENT_TAGS 一字不差
// （eod_close | halt_close）。
// ─────────────────────────────────────────────────────────────────────────────
describe("Backtest page — B③ settlement legs are not strategy trades", () => {
  const q = (view: HTMLElement, id: string) =>
    view.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
  const click = async (el: Element) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  };
  const haltedRow = {
    run_id: "run-halted", blueprint_id: "agent_committee_v1", status: "halted",
    created_ms: 1_000, label: null, error: null,
  };

  /** 一条被熔断的 run：唯一那笔成交是熔断棒上的清算腿。 */
  function haltedRunWithOnlyLiquidation() {
    vi.mocked(listRuns).mockImplementation(async () => [haltedRow]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "halted",
      report: {
        bars: 40,
        fills: [{ ts: 0, side: "sell", qty: 1, price: 100, fee: 0.1, tag: "halt_close" }],
        equity_curve: [[0, 10_000]],
        summary: { net_pnl: -5, num_trades: 0, halted: true, halt_reason: "daily loss cap",
                   halt_close_qty: 1 },
      },
    }));
  }

  it("B③：只有熔断清算腿的 run **不**盖 ⟦已盖章⟧（它一次都没主动下单）", async () => {
    setLang("en");
    haltedRunWithOnlyLiquidation();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-halted']")).not.toBeNull());
    await click(view.querySelector("[data-run-row='run-halted']")!);

    // 证据确实到位了（这条 run 被打开了）。
    await waitFor(() => expect(view.textContent).toContain("halted"));
    // 但盖章判决没有被那笔强平点亮——halted 落在 idle 上，不下任何判决。
    expect(view.textContent).not.toContain("SEALED");
  });

  it("B③：结算腿计入成交笔数，但被点名（「成交 · 1」不该被读成策略下过一单）", async () => {
    setLang("en");
    haltedRunWithOnlyLiquidation();
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-halted']")).not.toBeNull());
    await click(view.querySelector("[data-run-row='run-halted']")!);

    await waitFor(() => expect(q(view, "fills-settlement-note")).not.toBeNull());
    expect(q(view, "fills-settlement-note")!.textContent).toContain("1 settlement close");
    // 说明写清了它是什么、以及盖章已排除它。
    expect(q(view, "fills-settlement-note")!.getAttribute("title"))
      .toContain("not an order the strategy placed");
  });

  it("B③：策略自己的成交照旧点亮 ⟦已盖章⟧（回归锁——排除只针对结算腿）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockImplementation(async () => [
      { ...haltedRow, run_id: "run-traded", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: {
        bars: 40,
        fills: [
          { ts: 0, side: "buy", qty: 1, price: 100, fee: 0.1, tag: "entry" },
          // 收盘强平也在同一个 SETTLEMENT_TAGS 集合里——它同样不该是"首次下单"。
          { ts: 60_000, side: "sell", qty: 1, price: 101, fee: 0.1, tag: "eod_close" },
        ],
        equity_curve: [[0, 10_000], [60_000, 10_010]],
        summary: { net_pnl: 10, num_trades: 1 },
      },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-traded']")).not.toBeNull());
    await click(view.querySelector("[data-run-row='run-traded']")!);

    await waitFor(() => expect(view.textContent).toContain("SEALED"));
    // 两笔都在计数里，其中一笔是结算腿——照实说。
    await waitFor(() => expect(q(view, "fills-settlement-note")).not.toBeNull());
    expect(q(view, "fills-settlement-note")!.textContent).toContain("1 settlement close");
  });

  it("B③：没有结算腿时不挂这条说明（不制造一个不存在的限定）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockImplementation(async () => [
      { ...haltedRow, run_id: "run-clean", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async () => ({
      status: "completed",
      report: {
        bars: 40,
        fills: [{ ts: 0, side: "buy", qty: 1, price: 100, fee: 0.1, tag: "entry" }],
        equity_curve: [[0, 10_000]],
        summary: { net_pnl: 1, num_trades: 1 },
      },
    }));
    const view = render(createElement(Backtest));
    await waitFor(() => expect(view.querySelector("[data-run-row='run-clean']")).not.toBeNull());
    await click(view.querySelector("[data-run-row='run-clean']")!);

    await waitFor(() => expect(view.textContent).toContain("SEALED"));
    expect(q(view, "fills-settlement-note")).toBeNull();
  });

});
