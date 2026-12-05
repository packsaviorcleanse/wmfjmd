// frontend/src/pages/__tests__/Terminal.test.tsx —— Terminal/Evidence 页诚实性
// （Round 1 审计修复）：run 切换的陈旧响应护栏、按 run 窗口取 K 线、无报告状态的
// 诚实文案、win_rate 百分比口径、?run= 哈希校验、列表加载/失败与真空态的区分。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import Terminal from "../Terminal";
import { setLang } from "../../lib/i18n";
import {
  getCandles, getKnowledgeDoc, getRun, getTrace, listExperienceDbs, listRuns,
} from "../../lib/api";

vi.mock("../../components/CandleChart", () => ({
  default: ({ candles, fills }: { candles: unknown[]; fills: unknown[] }) =>
    createElement("div", { "data-testid": "terminal-candles",
                           "data-count": candles.length, "data-fills": fills.length }),
}));
vi.mock("../../components/EquityChart", () => ({
  default: ({ curve }: { curve: unknown[] }) =>
    createElement("div", { "data-testid": "terminal-equity", "data-count": curve.length }),
}));

vi.mock("../../lib/api", () => ({
  // 审计 C：lib/surfaceError 也从 lib/api 取这个判据（"这次失败是传输层不可达吗"），
  // 而整模块被 mock 掉了——不补上它，本页每一条错误路径都会在 catch 里再抛一次。
  isNetworkError: (e: unknown) => (e as { kind?: string } | null)?.kind === "network",
  listRuns: vi.fn(async () => [] as Record<string, any>[]),
  getRun: vi.fn(async () => ({} as Record<string, any>)),
  getCandles: vi.fn(async () => [] as { ts: number }[]),
  getTrace: vi.fn(async () => [] as Record<string, any>[]),
  // T6：记忆与知识工作区 + 可打开的引用 chip 都挂在本页——端点默认给空，
  // 由各用例按需覆写。默认为空正是懒加载用例要断言"一次都没被调用"的那个基线。
  listExperienceDbs: vi.fn(async () => ({ dbs: [] as unknown[] })),
  listExperienceLessons: vi.fn(async () => ({ lessons: [] as unknown[] })),
  getExperienceStats: vi.fn(async () => ({})),
  listKnowledgeDocs: vi.fn(async () => ({ docs: [] as unknown[] })),
  getKnowledgeDoc: vi.fn(async (id: string) => ({ id, title: id, text: "" })),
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

// Select 变更：原生 setter 绕开 React 的 value tracker，再派发冒泡 change 事件
// （与 Backtest.test.tsx 同配方）。
function selectInto(select: HTMLSelectElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const COMPLETED_RUN = {
  run_id: "run-a", status: "completed",
  params: { inst: "SOL-USDT-SWAP", bar: "5m", start_ms: 1_000, end_ms: 2_000,
            cash: 10_000, fee_rate: 0.0005 },
  report: {
    summary: { net_pnl: 42, return_pct: 1.5, max_drawdown: 0.12, num_trades: 4,
               win_rate: 0.5, profit_factor: 2 },
    fills: [], equity_curve: [[0, 10_000]] as [number, number][],
  },
};

const VERDICT_ROW = {
  event_idx: 0, ts: 0, node_id: "reflector_1",
  outputs: { verdict: { verdict: "lucky", bucket: "trend", pnl: 1, trade_key: "t1" } },
};

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  location.hash = "";
  vi.mocked(listRuns).mockReset();
  vi.mocked(listRuns).mockImplementation(async () => []);
  vi.mocked(getRun).mockReset();
  vi.mocked(getRun).mockImplementation(async () => ({}));
  vi.mocked(getCandles).mockReset();
  vi.mocked(getCandles).mockImplementation(async () => []);
  vi.mocked(getTrace).mockReset();
  vi.mocked(getTrace).mockImplementation(async () => []);
  vi.mocked(listExperienceDbs).mockReset();
  vi.mocked(listExperienceDbs).mockImplementation(async () => ({ dbs: [] }));
  vi.mocked(getKnowledgeDoc).mockReset();
  vi.mocked(getKnowledgeDoc).mockImplementation(async (id: string) => ({ id, title: id, text: "" }));
  setLang("zh");
});

describe("Terminal page", () => {
  it("fetches candles for the run's own window (start/end/limit), not the dataset head", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='terminal-candles']")).toBeTruthy());
    expect(view.textContent).toContain("Run evidence");
    expect(view.textContent).not.toContain("Run backtest");
    expect(getCandles).toHaveBeenCalledWith(
      "SOL-USDT-SWAP", "5m", { start: 1_000, end: 2_000, limit: 5000 });
  });

  // 审计 B（cross-wave handoff）：win_rate 与 max_drawdown 在 PaperBroker 的 summary 里
  // **都是** 0–1 的比率，而 return_pct 早已 ×100 落库。此前只有 win_rate 被转成百分比，
  // 于是"最大回撤 0.12"与"收益率 % 1.5"并排（差 100 倍量纲），同一个字段在 Eval 的三张
  // 表里却是百分比。fmtMetricValue 现在把两者一起转（backtestCompare.ts 是这两页与
  // Backtest 对比表/摘要条共用的唯一格式口径）——本断言随之改钉 12.0%，用例名里那句
  // "max drawdown unchanged" 也不再成立。
  it("freezes candles, fills, and equity at the selected decision event", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN,
      report: {
        ...COMPLETED_RUN.report,
        fills: [
          { ts: 1_200, side: "buy", qty: 1, price: 10, fee: 0, tag: "first" },
          { ts: 1_800, side: "sell", qty: 1, price: 11, fee: 0, tag: "second" },
        ],
        equity_curve: [[1_100, 10_000], [1_400, 10_050], [1_900, 10_100]],
      },
    });
    vi.mocked(getCandles).mockResolvedValue([
      { ts: 1_100, open: 10, high: 11, low: 9, close: 10.5, volume: 100 },
      { ts: 1_300, open: 10.5, high: 12, low: 10, close: 11.5, volume: 120 },
      { ts: 1_700, open: 11.5, high: 13, low: 11, close: 12.5, volume: 140 },
    ]);
    vi.mocked(getTrace).mockResolvedValue([
      { event_idx: 7, ts: 1_500, node_id: "risk_gate", inputs: { signal: 1 }, outputs: { allowed: true } },
    ]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("risk_gate"));
    const eventButton = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("risk_gate")) as HTMLButtonElement;
    act(() => { eventButton.click(); });

    await waitFor(() => expect(view.querySelector("[data-testid='evidence-cursor-status']")).toBeTruthy());
    expect(view.querySelector("[data-testid='terminal-candles']")?.getAttribute("data-count")).toBe("2");
    expect(view.querySelector("[data-testid='terminal-candles']")?.getAttribute("data-fills")).toBe("1");
    expect(view.querySelector("[data-testid='terminal-equity']")?.getAttribute("data-count")).toBe("2");
    expect(view.textContent).toContain("Input snapshot");
    expect(view.textContent).toContain("Output snapshot");
  });

  it("renders win_rate and max drawdown as percentages (Backtest parity)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("50.0%"));
    expect(view.textContent).toContain("12.0%");
    expect(view.textContent).not.toContain("0.12");
  });

  it("run switch: a late response for the previous run cannot overwrite the new selection", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    let releaseA: ((r: Record<string, unknown>) => void) | undefined;
    vi.mocked(getRun).mockImplementation((id: string) => id === "run-a"
      ? new Promise((res) => { releaseA = res; })
      : Promise.resolve({
          run_id: "run-b", status: "completed",
          params: { inst: "SOL-USDT-SWAP", bar: "1m" },
          report: { summary: { net_pnl: 42 }, fills: [], equity_curve: [] },
        }));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("2 runs"));
    // run-a（默认选中）的 getRun 仍挂起——立刻切到 run-b。
    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(view.textContent).toContain("42"));

    // run-a 迟到的响应此刻才落地——必须整体放弃写入（含链式 getCandles）。
    releaseA?.({
      run_id: "run-a", status: "completed",
      params: { inst: "ETH-USDT-SWAP", bar: "1m" },
      report: { summary: { net_pnl: 999 }, fills: [], equity_curve: [] },
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(view.textContent).not.toContain("999");
    expect(vi.mocked(getCandles).mock.calls.every((c) => c[0] !== "ETH-USDT-SWAP")).toBe(true);
  });

  it("shows an honest still-running message instead of a blank page", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-r", status: "running" }]);
    vi.mocked(getRun).mockResolvedValue({ run_id: "run-r", status: "running", params: {} });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("still in progress"));
  });

  it("shows an honest no-report note plus the stored error for interrupted runs", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-i", status: "interrupted" }]);
    vi.mocked(getRun).mockResolvedValue({
      run_id: "run-i", status: "interrupted", params: {},
      error: "process killed during bar replay",
    });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("no recorded report"));
    expect(view.textContent).toContain("process killed during bar replay");
  });

  it("formats a stored compile-failure JSON array instead of dumping raw JSON", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-f", status: "failed" }]);
    vi.mocked(getRun).mockResolvedValue({
      run_id: "run-f", status: "failed", params: {},
      error: '[{"code":"E_LLM_REQUIRED","message":"no LLM client bound","node_id":"committee_1"}]',
    });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("no LLM client bound"));
    expect(view.textContent).not.toContain('[{"code"');
  });

  it("validates the ?run= hash: unknown id gets an honest not-found note and a real default", async () => {
    setLang("en");
    location.hash = "#/terminal?run=deadbeef";
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("no longer exists"));
    expect(getRun).toHaveBeenCalledWith("run-a");
    expect(getRun).not.toHaveBeenCalledWith("deadbeef");
  });

  it("distinguishes loading and API failure from a truly-empty run list", async () => {
    setLang("en");
    let rejectList: ((e: unknown) => void) | undefined;
    vi.mocked(listRuns).mockImplementation(
      () => new Promise((_res, rej) => { rejectList = rej; }));
    const view = render(createElement(Terminal));

    // 拉取中：不许谎报"暂无运行"。
    expect(view.textContent).not.toContain("No runs yet");
    await act(async () => { rejectList?.(new Error("HTTP 500")); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("Failed to load runs"));
    expect(view.textContent).not.toContain("No runs yet");
  });

  it("surfaces a getRun failure inline instead of silently keeping a blank page", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockRejectedValue(Object.assign(new Error("run not found"), { status: 404 }));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Failed to load run"));
    expect(view.textContent).toContain("run not found");
  });

  it("labels agent-insight counts as tail-window stats when the trace hit the 2000-row cap", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const filler = Array.from({ length: 1999 }, (_, i) => ({
      event_idx: i + 1, ts: 0, node_id: "sizer_1", outputs: {} }));
    vi.mocked(getTrace).mockResolvedValue([VERDICT_ROW, ...filler]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("tail 2000"));
  });

  it("does not show the tail-window note for traces below the cap", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([VERDICT_ROW]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Verdicts (1)"));
    expect(view.textContent).not.toContain("tail 2000");
  });
});

// ── T6：记忆与知识（工作区挂载点 + 本页引用 chip 的可打开性）───────────────────
describe("Terminal page — T6 (memory & knowledge)", () => {
  const CITED_TRACE = {
    event_idx: 0, ts: 0, node_id: "kb_gate",
    outputs: { signal: { side: "long", citations: ["grid: 网格交易在参考价上下布置挂单。"] } },
  };

  it("mounts the memory workspace outside the run evidence — reachable even for a run with no report", async () => {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-r", status: "running" }]);
    vi.mocked(getRun).mockResolvedValue({ run_id: "run-r", status: "running", params: {} });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.querySelector("[data-testid='memory-workspace']")).toBeTruthy());
    expect(view.textContent).toContain("记忆与知识");
    // 默认折叠 = 懒加载：翻不到它的人一发请求都不该替他发出去。
    expect(listExperienceDbs).not.toHaveBeenCalled();
  });

  // FOLD A：run 列表的三态曾经是**整页早退**，于是一台还没跑过回测的新机器、
  // 或一次 listRuns 失败，会把跨 run 的记忆与语料一起吞掉。
  it("stays reachable on a fresh install (empty run list) and is still expandable there", async () => {
    vi.mocked(listRuns).mockResolvedValue([]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("暂无运行"));
    expect(view.querySelector("[data-testid='memory-workspace']")).toBeTruthy();

    const toggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "展开")!;
    await act(async () => { toggle.click(); await Promise.resolve(); });
    await waitFor(() => expect(listExperienceDbs).toHaveBeenCalledTimes(1));
  });

  it("survives a run-list API failure — the inline list error and the workspace coexist", async () => {
    setLang("en");
    vi.mocked(listRuns).mockRejectedValue(new Error("HTTP 500"));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Failed to load runs"));
    expect(view.querySelector("[data-testid='memory-workspace']")).toBeTruthy();
    expect(view.textContent).toContain("Memory & knowledge");
    // 列表挂了不代表记忆也挂了——但仍然是懒加载，没人展开就一发请求都不发。
    expect(listExperienceDbs).not.toHaveBeenCalled();
  });

  it("expanding the workspace is what triggers the experience-store fetch", async () => {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));
    await waitFor(() => expect(view.querySelector("[data-testid='memory-workspace']")).toBeTruthy());

    const toggle = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.trim() === "展开")!;
    await act(async () => { toggle.click(); await Promise.resolve(); });
    await waitFor(() => expect(listExperienceDbs).toHaveBeenCalledTimes(1));
  });

  it("an Agent-insight citation chip opens its sourced document inline", async () => {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([CITED_TRACE]);
    vi.mocked(getKnowledgeDoc).mockResolvedValue({
      id: "grid", title: "Grid Trading — Mechanics", text: "GRID SOURCE BODY",
    });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.querySelector("[data-testid='citation-chip']")).toBeTruthy());
    const chip = view.querySelector<HTMLButtonElement>("[data-testid='citation-chip']")!;
    // chip 的外观不许因为"变成可点的"而被重写。
    expect(chip.className).toContain("bg-loom-violet/20");
    await act(async () => { chip.click(); await Promise.resolve(); });

    await waitFor(() => expect(view.textContent).toContain("GRID SOURCE BODY"));
    expect(getKnowledgeDoc).toHaveBeenCalledWith("grid");
  });
});

// ── F7：live 会话的 run 没有窗口参数——窗口从报告自身的时间轴推导 ─────────────
// 此前这类 run 只能退回数据集头 5000 根：图上是老 demo 数据，成交一根都落不上去。
describe("Terminal page — F7 (live-session chart window derived from the report)", () => {
  const LIVE_RUN = {
    run_id: "live-1", status: "completed",
    // LiveParams 只存 inst/bar，不存 start_ms/end_ms（live.py）。
    params: { inst: "SOL-USDT-SWAP", bar: "1m", cash: 10_000, fee_rate: 0.0005 },
    report: {
      summary: { net_pnl: 3, num_trades: 1 },
      fills: [{ ts: 1_700_000_030_000, side: "buy", qty: 1, price: 2, fee: 0.01, tag: "entry" }],
      equity_curve: [[1_700_000_000_000, 10_000], [1_700_000_060_000, 10_003]] as [number, number][],
    },
  };

  it("derives the window from equity_curve first/last ts when params carry none", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "live-1", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(LIVE_RUN);
    render(createElement(Terminal));

    await waitFor(() => expect(getCandles).toHaveBeenCalled());
    expect(getCandles).toHaveBeenCalledWith("SOL-USDT-SWAP", "1m",
      { start: 1_700_000_000_000, end: 1_700_000_060_000, limit: 5000 });
  });

  it("falls back to the fills' ts range when the report has no equity curve", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "live-1", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...LIVE_RUN,
      report: { ...LIVE_RUN.report, equity_curve: [],
                fills: [{ ts: 1_700_000_010_000, side: "buy", qty: 1, price: 2, fee: 0.01, tag: "a" },
                        { ts: 1_700_000_050_000, side: "sell", qty: 1, price: 3, fee: 0.02, tag: "b" }] },
    });
    render(createElement(Terminal));

    await waitFor(() => expect(getCandles).toHaveBeenCalled());
    expect(getCandles).toHaveBeenCalledWith("SOL-USDT-SWAP", "1m",
      { start: 1_700_000_010_000, end: 1_700_000_050_000, limit: 5000 });
  });

  it("keeps the honest head-slice fallback when the report carries no timestamps at all", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "live-1", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...LIVE_RUN, report: { summary: { net_pnl: 0 }, fills: [], equity_curve: [] },
    });
    render(createElement(Terminal));

    await waitFor(() => expect(getCandles).toHaveBeenCalled());
    // 不猜窗口：只带 limit，与改动前对这类"零时间证据"的 run 完全一致。
    expect(getCandles).toHaveBeenCalledWith("SOL-USDT-SWAP", "1m", { limit: 5000 });
  });

  it("leaves a backtest run's own param window untouched (params stay authoritative)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    // 报告里的时间轴与参数窗口故意不一致——参数赢。
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN,
      report: { ...COMPLETED_RUN.report, equity_curve: [[9_000, 1], [9_999, 2]] },
    });
    render(createElement(Terminal));

    await waitFor(() => expect(getCandles).toHaveBeenCalled());
    expect(getCandles).toHaveBeenCalledWith("SOL-USDT-SWAP", "5m",
      { start: 1_000, end: 2_000, limit: 5000 });
  });
});

// ── 审计 W3（stale-state）：?run= 深链在挂载后仍然生效 ──
// App 的路由 ternary 对所有 #/terminal* 复用同一实例——第二次 #/terminal?run=X
// 导航（历史前进/后退、地址栏改哈希）此前被 mount-once 效果忽略，页面顶着旧 run
// 而 URL 点名新的。现在监听 hashchange，按挂载路径同一条校验纪律重新聚焦。
describe("Terminal page — ?run= honors hash changes after mount (审计 W3)", () => {
  it("refocuses the run named by a second #/terminal?run= navigation", async () => {
    setLang("en");
    location.hash = "#/terminal?run=run-a";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    await act(async () => {
      location.hash = "#/terminal?run=run-b";
      window.dispatchEvent(new Event("hashchange"));
      await Promise.resolve();
    });
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
  });

  it("does not refetch when the hash names the run already focused (loop guard)", async () => {
    setLang("en");
    location.hash = "#/terminal?run=run-a";
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));
    const callsBefore = vi.mocked(getRun).mock.calls.length;

    await act(async () => {
      window.dispatchEvent(new Event("hashchange"));   // 同一 ?run=run-a
      await Promise.resolve();
    });
    expect(vi.mocked(getRun).mock.calls.length).toBe(callsBefore);
  });

  it("keeps the honest not-found note for an unknown id arriving via hashchange", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    await act(async () => {
      location.hash = "#/terminal?run=deadbeef";
      window.dispatchEvent(new Event("hashchange"));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("no longer exists"));
    expect(getRun).not.toHaveBeenCalledWith("deadbeef");
  });
});

// ── missing-UI W3 —— T1 手动刷新 / E4 录制账 / E5 资产指纹 ────────────────────
describe("Terminal page — W3 refresh (T1)", () => {
  const refreshBtn = (view: HTMLElement) =>
    view.querySelector("[data-testid='refresh-runs']") as HTMLButtonElement;

  it("refetches the list and re-reads the still-present selection (selection kept)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    // 刷新后列表多了一条——选中的 run-a 仍在，选择不被重置，详情重读一次。
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-new", status: "completed" },
    ]);
    await act(async () => { refreshBtn(view).click(); await Promise.resolve(); });

    await waitFor(() => expect(view.textContent).toContain("2 runs"));
    await waitFor(() =>
      expect(vi.mocked(getRun).mock.calls.filter((c) => c[0] === "run-a").length).toBe(2));
    expect(getRun).not.toHaveBeenCalledWith("run-new");
  });

  it("falls back to a real default when the selected run is gone after the refresh", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-b", status: "completed" }]);
    await act(async () => { refreshBtn(view).click(); await Promise.resolve(); });

    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
  });

  it("locks the button while the refetch is in flight (no double fire)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    let release: ((rows: Record<string, unknown>[]) => void) | undefined;
    vi.mocked(listRuns).mockImplementation(() => new Promise((res) => { release = res; }));
    await act(async () => { refreshBtn(view).click(); await Promise.resolve(); });
    expect(refreshBtn(view).disabled).toBe(true);

    await act(async () => { release?.([{ run_id: "run-a", status: "completed" }]); await Promise.resolve(); });
    await waitFor(() => expect(refreshBtn(view).disabled).toBe(false));
  });

  it("keeps the existing list on a refresh failure and says so inline", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    vi.mocked(listRuns).mockRejectedValue(new Error("HTTP 500"));
    await act(async () => { refreshBtn(view).click(); await Promise.resolve(); });

    await waitFor(() =>
      expect(view.querySelector("[data-testid='runs-refresh-error']")).toBeTruthy());
    expect(view.textContent).toContain("HTTP 500");
    // 既有证据不被一次失败的刷新清场。
    expect(view.textContent).toContain("1 runs");
    expect(view.querySelector("[data-testid='terminal-candles']")).toBeTruthy();
  });
});

describe("Terminal page — W3 run provenance (E4/E5)", () => {
  it("renders the asset fingerprints the report carries (short sha, full on hover)", async () => {
    setLang("en");
    const sha = "c".repeat(64);
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN,
      report: { ...COMPLETED_RUN.report,
                asset_manifest: { "alphaloom/nodes/pa/knowledge.md": sha } },
    });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.querySelector("[data-testid='asset-manifest']")).toBeTruthy());
    await act(async () => {
      (view.querySelector("[data-testid='asset-manifest-toggle']") as HTMLElement).click();
    });
    const entry = view.querySelector("[data-testid='asset-manifest-entry']")!;
    expect(entry.textContent).toContain("alphaloom/nodes/pa/knowledge.md");
    expect(entry.textContent).toContain("cccccccc");
    expect(Array.from(entry.querySelectorAll("span")).some((s) => s.title === sha)).toBe(true);
  });

  it("renders no provenance row for a report without a manifest", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.querySelector("[data-testid='terminal-candles']")).toBeTruthy());
    expect(view.querySelector("[data-testid='asset-manifest']")).toBeNull();
    expect(view.querySelector("[data-testid='replay-badge']")).toBeNull();
  });

  it("renders the replay ledger when the summary carries one", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN,
      report: { ...COMPLETED_RUN.report,
                summary: { ...COMPLETED_RUN.report.summary,
                           replay: { cache_hits: 3, cache_misses: 4 } } },
    });
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.querySelector("[data-testid='replay-badge']")).toBeTruthy());
    expect(view.querySelector("[data-testid='replay-badge']")!.textContent)
      .toBe("replay 3 cached / 4 live");
  });
});

// ── 审计（terminal / honesty）：读不到证据 ≠ 这一发没有证据 ──
describe("Terminal AgentInsights — 失败态与空态必须分家（audit）", () => {
  it("轨迹请求失败 → 报读取失败（带原文），绝不谎称这一发没有委员会/反思数据", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    // 消融臂按设计 recording_path 为 NULL → 后端 404；录制文件被清掉时更是 500。
    vi.mocked(getTrace).mockRejectedValue(
      Object.assign(new Error("recording file missing"), { status: 404 }));
    const view = render(createElement(Terminal));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='insights-error']")).toBeTruthy());
    const err = view.querySelector("[data-testid='insights-error']")!;
    expect(err.textContent).toContain("Failed to load insights");
    expect(err.textContent).toContain("recording file missing");
    // 回归点：这句关于 run **内容**的正面断言，在读失败时是谎话。
    expect(view.textContent).not.toContain("No committee / reflection data in this run");
  });

  it("请求成功但确实无 Agent 轨迹 → 才说这一发没有委员会/反思数据", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([]);
    const view = render(createElement(Terminal));

    await waitFor(() =>
      expect(view.textContent).toContain("No committee / reflection data in this run"));
    expect(view.querySelector("[data-testid='insights-error']")).toBeNull();
  });

  it("zh 界面同样报失败（新文案不许只有一种语言）", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockRejectedValue(new Error("boom"));
    const view = render(createElement(Terminal));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='insights-error']")!.textContent)
        .toContain("洞察加载失败"));
    expect(view.textContent).not.toContain("此 run 无委员会/反思数据");
  });

  it("读得到轨迹时照常渲染洞察（错误分支不许挡住正常路径）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([VERDICT_ROW]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Agent insights"));
    expect(view.querySelector("[data-testid='insights-error']")).toBeNull();
  });
});

// ── 审计 C：预测反思的量值是 ATR 位移，不是钱 ──────────────────────────────────
// reflection.py 的 PredictionReflectorNode 借用 verdict.pnl 存**下一根棒的带符号
// 位移**（单位 ATR，注释写着「复用 pnl 字段存幅度」）。判定卡此前把它标成「盈亏」
// 并按正负染钱的绿红——一个数被标成一种东西、算的是另一种东西。
describe("Terminal 判定卡 — ATR 位移不冒充盈亏（audit C）", () => {
  const predVerdict = (verdict: string, pnl: number) => ({
    event_idx: 0, ts: 0, node_id: "pred_reflector_1",
    outputs: { verdict: { verdict, bucket: "trend_down", pnl, trade_key: "p-1" } },
  });

  it("pred_hit / pred_miss 的量值标成「移动 … ATR」，且量值一格中性不着色", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([predVerdict("pred_hit", -0.42)]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Move -0.42 ATR"));
    // 回归点：这里此前是 "PnL -0.42"，并且染着 text-loom-red。
    expect(view.textContent).not.toContain("PnL -0.42");
    const move = view.querySelector("[data-testid='verdict-move']")!;
    expect(move.className).not.toContain("text-loom-green");
    expect(move.className).not.toContain("text-loom-red");
  });

  it("四象限判定（真实货币盈亏）的渲染一字不变——仍是「盈亏」且按正负着色", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([VERDICT_ROW]);      // lucky, pnl 1
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("PnL"));
    expect(view.textContent).toContain("1.00");
    expect(view.textContent).not.toContain("ATR");
    expect(view.querySelector("[data-testid='verdict-move']")).toBeNull();
    const green = Array.from(view.querySelectorAll(".text-loom-green"))
      .map((e) => e.textContent).join(" ");
    expect(green).toContain("1.00");
  });

  it("zh 侧同样说「移动 … ATR」（新文案不许只有一种语言）", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([predVerdict("pred_miss", 0.8133)]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("移动 0.81 ATR"));
    expect(view.textContent).not.toContain("盈亏 0.81");
  });
});

// ── 审计 C：K 线取满 5000 = 后端在升序扫描里 break 了 ─────────────────────────
// /api/market/candles 把 limit clamp 到 5000 且扫的是 ORDER BY ts 升序——取满即
// 返回窗口里**最早**的 5000 根，更晚的棒与落在那里的成交标记一并消失，而载荷是
// 一个裸数组，没有一位说"还有"。同屏权益曲线与成交明细却覆盖整段 run。
describe("Terminal K 线截断如实标注（audit C）", () => {
  const bars = (n: number) => Array.from({ length: n }, (_, i) => ({
    ts: i, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 }));

  it("取满上限时给出琥珀色截断说明", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getCandles).mockResolvedValue(bars(5000));
    const view = render(createElement(Terminal));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='candles-truncated']")).toBeTruthy());
    expect(view.querySelector("[data-testid='candles-truncated']")!.textContent)
      .toContain("earliest 5000 bars");
  });

  it("没取满就不标（不对一张完整的图说它被截断了）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getCandles).mockResolvedValue(bars(4999));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.querySelector("[data-testid='terminal-candles']")).toBeTruthy());
    expect(view.querySelector("[data-testid='candles-truncated']")).toBeNull();
  });

  it("zh 侧同样标注", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getCandles).mockResolvedValue(bars(5000));
    const view = render(createElement(Terminal));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='candles-truncated']")!.textContent)
        .toContain("最早的 5000 根"));
  });
});

// ── 审计 C：恢复键只活在最不需要它的那一态 ────────────────────────────────────
// 刷新键此前只在「已取回且非空」那一支渲染；挂载那一发没有重试，且 hashchange
// 监听在 runsState 为 "error" 时压根不挂——一次失败的 listRuns 就让整个 Evidence 面
// 只剩一行红字，连 ?run= 深链也一起失效。
describe("Terminal 首取失败/真空态的重试（audit C）", () => {
  const retryBtn = (view: HTMLElement) =>
    view.querySelector("[data-testid='retry-runs']") as HTMLButtonElement;

  it("首取失败：给出重试键，点一下就能拿回列表与证据", async () => {
    setLang("en");
    vi.mocked(listRuns).mockRejectedValueOnce(new Error("HTTP 500"));
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Failed to load runs"));
    expect(retryBtn(view)).toBeTruthy();

    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    await act(async () => { retryBtn(view).click(); await Promise.resolve(); });

    await waitFor(() => expect(view.querySelector("select")).toBeTruthy());
    expect(view.textContent).not.toContain("Failed to load runs");
    expect(view.querySelector("[data-testid='terminal-candles']")).toBeTruthy();
  });

  it("真空态也有重试键（刚在别处起的那一发就是这样出现的）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("No runs yet"));
    expect(retryBtn(view)).toBeTruthy();

    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    await act(async () => { retryBtn(view).click(); await Promise.resolve(); });

    await waitFor(() => expect(view.querySelector("select")).toBeTruthy());
    expect(view.textContent).not.toContain("No runs yet");
  });

  it("loading 态刻意不渲染任何控件（一个与挂载请求赛跑、且永远走不出 loading 的键）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockImplementation(() => new Promise(() => {}));
    const view = render(createElement(Terminal));

    await act(async () => { await Promise.resolve(); });
    expect(view.querySelector("[data-testid='retry-runs']")).toBeNull();
    expect(view.querySelector("[data-testid='refresh-runs']")).toBeNull();
  });

  it("重试成功之后 ?run= 深链重新生效（hashchange 监听只在 ready 态才挂）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockRejectedValueOnce(new Error("HTTP 500"));
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    const view = render(createElement(Terminal));
    await waitFor(() => expect(retryBtn(view)).toBeTruthy());

    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    await act(async () => { retryBtn(view).click(); await Promise.resolve(); });
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    await act(async () => {
      location.hash = "#/terminal?run=run-b";
      window.dispatchEvent(new Event("hashchange"));
      await Promise.resolve();
    });
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
  });
});

// ── 审计 C：委员会卡说的是"最新一次表决"，不是整段 run 的委员会记录 ────────────
describe("Terminal 委员会卡的作用域限定（audit C）", () => {
  const committeeRow = (eventIdx: number, rationale: string) => ({
    event_idx: eventIdx, ts: eventIdx, node_id: "committee_1",
    inputs: { candle: { ts: eventIdx } },        // 无信封 → 这一行是产出者
    outputs: { signal: {
      side: "long", rationale, confidence: 0.7,
      node_trace: { kind: "committee_roles", validation: null,
        payload: { roles: [{ side: "long", rationale: "s", confidence: 0.8 }] } },
    } },
  });

  it("同节点两次表决只画 event_idx 更大的那一次，抬头说明它是最新一次", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([
      committeeRow(1, "OLD DELIBERATION"), committeeRow(2, "NEW DELIBERATION"),
    ]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("NEW DELIBERATION"));
    expect(view.textContent).not.toContain("OLD DELIBERATION");
    // 回归点：抬头此前是一个不带任何限定词的 "Committee"，紧挨在一个**列出窗口内
    // 全部判定**的块下面，于是被读成整段 run 的委员会记录。
    expect(view.textContent).toContain("Committee · latest deliberation");
    expect(view.querySelector("[data-testid='committee-latest-note']")!.textContent)
      .toContain("not a run-wide aggregate");
  });

  it("zh 抬头同样带限定词", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getTrace).mockResolvedValue([committeeRow(2, "理由")]);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("委员会 · 最新一次表决"));
    expect(view.querySelector("[data-testid='committee-latest-note']")!.textContent)
      .toContain("不是整段 run 的汇总");
  });
});

// ── 审计 C：过期 ?run= 的横幅在用户自己挑定之后就不再为真 ─────────────────────
// 横幅那句"已回退到默认选择"只描述**它自己造成的**那一次回退。此前唯一的复位点在
// hashchange 处理器里，而本页从不写 hash——手动选一个 run 永远触发不了它，于是那句
// 已经变假的断言在整个会话里一直钉在证据上方。
describe("Terminal 过期 ?run= 横幅是瞬态的（audit C）", () => {
  it("通过选择器挑定一个真实 run 之后横幅消失", async () => {
    setLang("en");
    location.hash = "#/terminal?run=ghost";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("no longer exists"));

    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
    // 回归点：修复前这一行会一直挂到离开本页为止。
    expect(view.textContent).not.toContain("no longer exists");
    expect(view.querySelector("[data-testid='terminal-candles']")).toBeTruthy();
  });
});

// ── 审计 C：后端整个没起来时不许转发浏览器方言 ────────────────────────────────
describe("Terminal 后端不可达的诚实文案（audit C）", () => {
  it("传输层失败说「连不上 AlphaLoom 后端」，绝不端出 'Failed to fetch'", async () => {
    setLang("en");
    // api.ts 的 j() 把 fetch 自己的 rejection 归成一个带 kind:"network" 的错误。
    vi.mocked(listRuns).mockRejectedValueOnce(
      Object.assign(new Error("network_unreachable"), { kind: "network" }));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Cannot reach the AlphaLoom server"));
    expect(view.textContent).not.toContain("Failed to fetch");
    expect(view.textContent).not.toContain("network_unreachable");
    // 恢复键仍在（这正是后端起来之后要按的那个键）。
    expect(view.querySelector("[data-testid='retry-runs']")).toBeTruthy();
  });

  it("后端答了个 500 时照旧端出后端的原话（不被新文案吃掉）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockRejectedValueOnce(new Error("HTTP 500"));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Failed to load runs"));
    expect(view.textContent).toContain("HTTP 500");
    expect(view.textContent).not.toContain("Cannot reach the AlphaLoom server");
  });

  it("K 线取数遇到后端不可达时同样说人话（zh）", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(COMPLETED_RUN);
    vi.mocked(getCandles).mockRejectedValue(
      Object.assign(new Error("network_unreachable"), { kind: "network" }));
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("无法连接 AlphaLoom 后端服务"));
    expect(view.textContent).not.toContain("network_unreachable");
  });
});

// ── 审计（terminal / honesty）：同一块屏上两个不同的数不许共用一个词 ──
// SummaryCards 的 num_trades 数的是完成的**回合**（paper.py:135），下面这张表数的是
// report.fills（每次执行一笔，开仓平仓各算一次）。en 此前两处都叫 "Trades"。
describe("Terminal — 成交明细表头与成交数卡片不再同名（audit）", () => {
  const RUN_WITH_FILLS = {
    ...COMPLETED_RUN,
    report: {
      ...COMPLETED_RUN.report,
      summary: { ...COMPLETED_RUN.report.summary, num_trades: 2 },
      fills: [
        { ts: 0, side: "buy", qty: 1, price: 10, fee: 0.01, tag: "" },
        { ts: 1, side: "sell", qty: 1, price: 11, fee: 0.01, tag: "" },
        { ts: 2, side: "buy", qty: 1, price: 10, fee: 0.01, tag: "" },
        { ts: 3, side: "sell", qty: 1, price: 12, fee: 0.01, tag: "" },
      ],
    },
  };

  it("en：表头是 Fills (4)，卡片仍是 Trades 2（指标名不动）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_WITH_FILLS);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("Fills (4)"));
    // 卡片那一侧是跨面对比/排行榜引用的指标名，这一轮**不动**。
    expect(view.textContent).toContain("Trades");
    // 回归点：修复前 "Trades (4)" 与卡片的 "Trades 2" 是同一个词配两个数。
    expect(view.textContent).not.toContain("Trades (4)");
  });

  it("zh：表头是「成交明细 (4)」，与卡片的「成交数」不止差一个字", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_WITH_FILLS);
    const view = render(createElement(Terminal));

    await waitFor(() => expect(view.textContent).toContain("成交明细 (4)"));
    expect(view.textContent).toContain("成交数");
    expect(view.textContent).not.toContain("成交 (4)");
  });
});

// ── 裁定 E·id50（option A）：选择器的选择写进 URL ──────────────────────────────────
// 洞：本页此前只读 ?run= 不写。进 #/terminal?run=A、在页内挑了 B（URL 仍写着 A）、离页
// 再由历史前进回来 → 重新挂载读回 A，用户读的那一发被悄悄换掉，且页内的选择既不能分享
// 也不能收藏、刷新就没。
// 环路守卫刻意没有：replaceState 按规范**不派发** hashchange，所以本页那个监听器不会被
// 自己的写入重新进入（见 pinRunInUrl 的文档注释，含"改用 location.hash= 会立刻成环"）。
describe("Terminal page — 选择即 URL（裁定 E·id50）", () => {
  const picker = (view: HTMLElement) => view.querySelector<HTMLSelectElement>("select")!;

  it("在选择器里挑一条 run，?run= 随即指向它", async () => {
    setLang("en");
    location.hash = "#/terminal?run=run-a";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    selectInto(picker(view), "run-b");
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
    // URL 现在是"在看哪一发"的真源——可分享、可收藏、刷新后仍在
    expect(location.hash).toBe("#/terminal?run=run-b");
  });

  it("写 hash 不重新进入自己的 hashchange 监听（replaceState 不派发它）", async () => {
    setLang("en");
    location.hash = "#/terminal?run=run-a";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    selectInto(picker(view), "run-b");
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
    // 选一次 = 恰好一次 getRun("run-b")。若写 hash 触发了监听器、监听器再 setSel，
    // 这里就会看到第二发（环的第一圈）。
    const bCalls = vi.mocked(getRun).mock.calls.filter(([id]) => id === "run-b").length;
    expect(bCalls).toBe(1);
  });

  it("run id 经 encodeURIComponent 落进 URL（不吐生字节）", async () => {
    setLang("en");
    const weird = "run a&b=c";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: weird, status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...COMPLETED_RUN, run_id: id }));
    const view = render(createElement(Terminal));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    selectInto(picker(view), weird);
    await waitFor(() => expect(getRun).toHaveBeenCalledWith(weird));
    expect(location.hash).toContain(encodeURIComponent(weird));
    expect(location.hash).not.toContain("run a&b=c");
  });
});

// ── 遗留接线：bars===0 的 completed run ──────────────────────────────────────────
// SummaryCards 早就支持这条提示（一发 completed 但一根棒都没跑过，它的 summary 是一整排
// **结构性**的 0，与"跑完了但没赚没赔"在屏上完全一样），但这个唯一的调用方从没喂过 bars
// ——那条提示此前只有组件测试见得到，真实页面永远不显示。
describe("Terminal page — 零棒 run 的诚实提示（遗留接线）", () => {
  const notice = () => container!.querySelector("[data-testid='summary-zero-bars']");

  it("report.bars === 0 时页面真的挂出提示", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN,
      report: { ...COMPLETED_RUN.report,
                summary: { net_pnl: 0, return_pct: 0, max_drawdown: 0, num_trades: 0,
                           win_rate: 0, profit_factor: 0 },
                bars: 0 },
    });
    render(createElement(Terminal));
    await waitFor(() => expect(notice()).toBeTruthy());
    expect(notice()!.textContent).toContain("0 bars");
  });

  it("跑过棒的 run 不挂提示；旧报告（无 bars 字段）也一字不变", async () => {
    setLang("en");
    for (const report of [{ ...COMPLETED_RUN.report, bars: 120 }, COMPLETED_RUN.report]) {
      vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
      vi.mocked(getRun).mockResolvedValue({ ...COMPLETED_RUN, report });
      render(createElement(Terminal));
      await waitFor(() =>
        expect(container!.querySelector("[data-testid='terminal-equity']")).toBeTruthy());
      expect(notice()).toBeNull();
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });
});

// ── 裁定 B③ 的前端半边：熔断强平腿不得读成策略交易 ────────────────────────────────
// 后端在熔断棒上按市价平掉未平持仓，那一笔带 tag="halt_close"，落在与策略下单同一张
// fills 表里。一个读表的人若把它当成"策略在最低点认赔离场"，会对着一次风控动作去调参数。
describe("Terminal page — halt_close 强平腿自报身份（裁定 B③）", () => {
  const FILLS = [
    { ts: 0, side: "buy", qty: 1, price: 100, fee: 0.05, tag: "entry" },
    { ts: 60_000, side: "sell", qty: 1, price: 90, fee: 0.045, tag: "halt_close" },
  ];

  it("halt_close 那一行挂中性可读的徽章，机器词照旧原样上屏", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN, report: { ...COMPLETED_RUN.report, fills: FILLS },
    });
    const view = render(createElement(Terminal));
    await waitFor(() => expect(view.querySelector("[data-testid='fill-halt-close']")).toBeTruthy());
    const row = view.querySelector("[data-testid='fill-halt-close']")!;
    expect(row.textContent).toContain("halt_close");     // 外部工具按它对账
    expect(row.textContent).toContain("halt close");     // 人读的那一句
    // 策略腿不受影响：只有一行被标注
    expect(view.querySelectorAll("[data-testid='fill-halt-close']").length).toBe(1);
  });

  it("认不出的 tag 一律原样，不按子串冒领", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN,
      report: { ...COMPLETED_RUN.report, fills: [
        { ts: 0, side: "sell", qty: 1, price: 90, fee: 0, tag: "halt_close_pending" },
        { ts: 1, side: "sell", qty: 1, price: 90, fee: 0, tag: "no_halt_close" },
        { ts: 2, side: "sell", qty: 1, price: 90, fee: 0, tag: "eod_close" },
      ] },
    });
    const view = render(createElement(Terminal));
    await waitFor(() => expect(view.textContent).toContain("halt_close_pending"));
    expect(view.querySelector("[data-testid='fill-halt-close']")).toBeNull();
  });

  it("中文界面给中文徽章", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...COMPLETED_RUN, report: { ...COMPLETED_RUN.report, fills: FILLS },
    });
    const view = render(createElement(Terminal));
    await waitFor(() => expect(view.querySelector("[data-testid='fill-halt-close']")).toBeTruthy());
    expect(view.querySelector("[data-testid='fill-halt-close']")!.textContent).toContain("熔断强平");
  });
});
