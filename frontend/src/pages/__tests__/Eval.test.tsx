// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/pages/__tests__/Eval.test.tsx —— 评估实验室诚实性（Round 1 审计修复）：
// run 切换 latest-wins 护栏、保真度/排行榜带上 run 的真实资金与费率、记分卡在阶梯
// 在飞时禁用、无报告 run 的诚实空态、分请求 busy 隔离、默认选 run 不搁浅在无报告行。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import Eval from "../Eval";
import { setLang } from "../../lib/i18n";
import { evalAblation, evalFidelity, evalLeaderboard, evalScorecard, evolve, getBlueprint,
         getRecordingsSummary, getRun, getTrace, listBlueprints, listRuns, saveBlueprint } from "../../lib/api";
import { PENDING_STUDIO_LOOM_KEY } from "../../lib/studioHandoff";
import { RuntimeModeContext, type RuntimeModeContextValue } from "../../lib/runtimeModeContext";
import type { RuntimeMode } from "../../lib/api";
import type { AblationReport, Board, Genealogy, LadderReport, Scorecard } from "../../lib/eval";

vi.mock("../../lib/api", async () => ({
  // liveAuthRequiredOf 是**纯解析器**（从抛出的 409 里取结构化报价单）——把它也 mock
  // 掉等于让授权握手的用例自说自话，故一律用真身，只替换网络端点。
  liveAuthRequiredOf: (await vi.importActual<typeof import("../../lib/api")>("../../lib/api"))
    .liveAuthRequiredOf,
  listRuns: vi.fn(async () => [] as Record<string, any>[]),
  getRun: vi.fn(async () => ({} as Record<string, any>)),
  getTrace: vi.fn(async () => [] as Record<string, any>[]),
  listBlueprints: vi.fn(async () => [] as { id: string; name: string }[]),
  getBlueprint: vi.fn(async () => ({ id: "bp-1", name: "BP One", nodes: [], edges: [], meta: {} })),
  // F3：GenealogyTree 的"保存为蓝图"走同一个既有端点。
  saveBlueprint: vi.fn(async () => ({ id: "saved" })),
  evalFidelity: vi.fn(async () => LADDER),
  evalScorecard: vi.fn(async () => ({}) as Record<string, any>),
  evalLeaderboard: vi.fn(async () => BOARD),
  evalAblation: vi.fn(async () => ({}) as Record<string, any>),
  evolve: vi.fn(async () => ({}) as Record<string, any>),
  // W3（E3）：录制库概览卡挂在本页，挂载即取——默认给一份"空库"（后端对缺席库
  // 的诚实响应），各用例按需覆写。
  getRecordingsSummary: vi.fn(async () => ({
    total: 0, by_model: {} as Record<string, number>, db_path_basename: "llm_calls.sqlite" })),
}));

// XYFlow 在 jsdom 里需要 ResizeObserver 等测量原语（本仓无 setup 文件）——谱系树
// 的画布不是本页测试的对象，替换成能列出节点 id 的最小替身即可。
vi.mock("@xyflow/react", async () => {
  const react = await import("react");
  const Passthrough = () => react.createElement("div");
  return {
    ReactFlow: (props: Record<string, any>) => react.createElement("div",
      { "data-testid": "genealogy-flow" },
      (props.nodes ?? []).map((n: any) => react.createElement("div", { key: n.id, "data-gnode": n.id }))),
    Background: Passthrough, Controls: Passthrough, Handle: Passthrough,
    Position: { Left: "left", Right: "right" },
  };
});

const LADDER: LadderReport = {
  levels: [
    { level: "L0", net_pnl: 10, max_dd: 0.1, num_trades: 1, profit_factor: 1.5 },
    { level: "L3", net_pnl: 3, max_dd: 0.2, num_trades: 1, profit_factor: null },
  ],
  optimism_gap: 7,
};

const BOARD: Board = {
  sort_key: "return_pct", ranking_window: "train_only",
  rows: [{ name: "baseline_buy_hold", kind: "baseline", net_pnl: 1, return_pct: 0.1,
           max_dd: 0.1, win_rate: 1, num_trades: 1, generalization_gap: null,
           in_sample_only: true }],
};

const RUN_A = {
  run_id: "run-a", status: "completed",
  params: { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 100,
            cash: 1_000, fee_rate: 0.001 },
  report: { summary: { net_pnl: 5 }, certificate: {}, equity_curve: [] },
};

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

// 同一个 root 重渲染——授权握手要验证"头部切换器翻模式"这件事，而模式是从
// RuntimeModeContext 下来的：只有重渲染同一棵树（而不是重挂一棵新的）才是真的"翻"。
function rerender(el: ReactElement): void {
  act(() => { root!.render(el); });
}

// 审计 W3：demo 按钮只在 offline 模式可点（后端把 demo=true 同样路过实时授权闸门，
// live/none 下必 409 死路）——demo 驱动的用例显式挂 offline 的 RuntimeModeContext，
// 与真实 App 在离线后端下的头部状态一致。
function offlineEval(): ReactElement {
  return createElement(
    RuntimeModeContext.Provider,
    { value: { llmMode: "offline" as RuntimeMode, refresh: () => {} } satisfies RuntimeModeContextValue },
    createElement(Eval),
  );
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

function selectInto(select: HTMLSelectElement, value: string): void {
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")!.set!;
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function buttonByText(view: HTMLElement, text: string): HTMLButtonElement {
  return Array.from(view.querySelectorAll("button"))
    .find((b) => b.textContent === text) as HTMLButtonElement;
}

// 蓝图选择器：带 bp-1 选项的那个（第一个 select 是 RunPicker 的 run 选择器）。
function blueprintSelect(view: HTMLElement): HTMLSelectElement | undefined {
  return Array.from(view.querySelectorAll("select"))
    .find((s) => Array.from((s as HTMLSelectElement).options)
      .some((o) => o.value === "bp-1")) as HTMLSelectElement | undefined;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.mocked(listRuns).mockReset();
  vi.mocked(listRuns).mockImplementation(async () => []);
  vi.mocked(getRun).mockReset();
  vi.mocked(getTrace).mockReset();
  vi.mocked(getTrace).mockResolvedValue([]);
  vi.mocked(getRun).mockImplementation(async () => ({}));
  vi.mocked(listBlueprints).mockReset();
  vi.mocked(listBlueprints).mockImplementation(async () => []);
  vi.mocked(getBlueprint).mockReset();
  vi.mocked(getBlueprint).mockImplementation(
    async () => ({ id: "bp-1", name: "BP One", nodes: [], edges: [], meta: {} }));
  vi.mocked(evalFidelity).mockReset();
  vi.mocked(evalFidelity).mockImplementation(async () => LADDER);
  vi.mocked(evalScorecard).mockReset();
  vi.mocked(evalScorecard).mockImplementation(async () => ({} as Scorecard));
  vi.mocked(evalLeaderboard).mockReset();
  vi.mocked(evalLeaderboard).mockImplementation(async () => BOARD);
  vi.mocked(evalAblation).mockReset();
  vi.mocked(evalAblation).mockImplementation(async () => ({} as AblationReport));
  vi.mocked(evolve).mockReset();
  vi.mocked(evolve).mockImplementation(async () => ({} as Genealogy));
  vi.mocked(saveBlueprint).mockReset();
  vi.mocked(saveBlueprint).mockImplementation(async () => ({ id: "saved" }));
  vi.mocked(getRecordingsSummary).mockReset();
  vi.mocked(getRecordingsSummary).mockImplementation(async () => ({
    total: 0, by_model: {}, db_path_basename: "llm_calls.sqlite" }));
  // F6：?run= 深链是 mount 时读 location.hash——用例之间必须清干净。
  location.hash = "";
  // W2：Eval→Studio 交接把 loom 写进 sessionStorage——用例之间清干净，别串味。
  sessionStorage.clear();
  setLang("zh");
});

describe("Eval page", () => {
  it("fidelity ladder replays with the run's own cash/fee, not backend defaults", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    // L1==PaperBroker 契约只有在资金/费率与 run 一致时才成立。
    // W3（E8）：压力滑点从此一并送上（默认 5，与后端 EvalFidelityIn 的默认同值——
    // 但现在是**前端显式声明**的那个数，屏上也自述）。
    expect(evalFidelity).toHaveBeenCalledWith(
      "run-a", { initial_cash: 1_000, fee_rate: 0.001, slippage_bps: 5 });
  });

  it("shows the evidence matrix and recorded-versus-reproduction supplement", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.querySelector("[data-testid='eval-evidence-matrix']")).toBeTruthy());
    expect(view.querySelector("[data-testid='eval-reproduction-diff']")).toBeTruthy();
    expect(view.textContent).toContain("Run report");
    expect(view.textContent).toContain("Fidelity ladder");
    expect(view.textContent).toContain("Recorded / reproduction diff");
    expect(view.textContent).toContain("relative T+0m → relative T+0m");
  });

  it("keeps the trust verdict fail-closed when L3 has zero round trips", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...RUN_A,
      report: { ...RUN_A.report, summary: { net_pnl: 0, num_trades: 0 } },
    });
    vi.mocked(evalFidelity).mockResolvedValue({
      levels: [
        { level: "L0", net_pnl: 0, max_dd: 0, num_trades: 0, profit_factor: 0 },
        { level: "L3", net_pnl: 0, max_dd: 0, num_trades: 0, profit_factor: 0 },
      ],
      optimism_gap: 0,
    });
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("Insufficient trading evidence to form a verdict"));
    expect(view.textContent).toContain("Zero trades are zero performance evidence");
    expect(view.textContent).not.toContain("Positive under current assumptions");
  });

  it("does not call a flat L3 result positive even when a round trip exists", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(evalFidelity).mockResolvedValue({
      levels: [
        { level: "L0", net_pnl: 0, max_dd: 0, num_trades: 1, profit_factor: null },
        { level: "L3", net_pnl: 0, max_dd: 0, num_trades: 1, profit_factor: null },
      ],
      optimism_gap: 0,
    });
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("No measurable positive or negative result under current assumptions"));
    expect(view.textContent).not.toContain("Positive under current assumptions");
  });

  it("leaderboard default click stays baselines-only — no blueprint fields attached", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    // 蓝图上榜是显式 opt-in：默认（仅基线）绝不带蓝图字段——LLM 默认蓝图会在
    // offline replay-miss / live 409 上把三基线一起葬送。
    const body = vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("blueprint");
    expect(body).not.toHaveProperty("blueprint_name");
    expect(getBlueprint).not.toHaveBeenCalled();
    expect(body).toMatchObject({ inst: "SOL-USDT-SWAP", bar: "1m",
      initial_cash: 1_000, fee_rate: 0.001 });
  });

  it("leaderboard: explicit blueprint selection sends it with the run's economics and its friendly name", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    expect(evalLeaderboard).toHaveBeenCalledWith(expect.objectContaining({
      inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 100,
      initial_cash: 1_000, fee_rate: 0.001,
      // FOLD 1：blueprint_name 用蓝图库的友好名，不是 slug。
      blueprint: expect.anything(), blueprint_name: "BP One",
    }));
  });

  it("leaderboard replay_miss 422 renders the guided message, not a raw error blob", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    // 后端 eval_leaderboard 的 ReplayMissError → 422 形状（与 ablation/evolve 同款）
    // 经 api.ts j() 落成 {status, body}；errText 应提取 detail.message 的引导文案。
    // 文案逐字取自 backend app.py 的 eval_leaderboard 分支。**实盘验证后改过**：
    // 旧文案许诺"去消融授权跑一次同坐标，回来排行榜就能重放"——两头都不通
    // （守门不看缓存，live 模式在任何调用前就 409；且录制键含 model，live 录的
    // astron-code-latest 与 offline 查的 spark-x1 对不上）。现文案只指向真正可达
    // 的出路：仅基线，或去消融/进化块评估这张蓝图。
    const detail = {
      error: "replay_miss",
      message: "offline replay miss: request hash abc. There is no recording for this "
        + "blueprint entry and window, and the leaderboard has no live-authorization "
        + "path of its own — so it cannot record one either. Run it without the "
        + "blueprint for the three zero-LLM baselines, or evaluate this blueprint in "
        + "the ablation / evolution blocks, which do support authorized live runs.",
    };
    vi.mocked(evalLeaderboard).mockRejectedValue(Object.assign(
      new Error(detail.message), { status: 422, body: JSON.stringify({ detail }) }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() =>
      expect(view.textContent).toContain("no live-authorization path of its own"));
    expect(view.textContent).toContain("the ablation / evolution blocks");
    // 不许把那条已被实盘验证枪毙的"跑完再回来"配方渲染出去
    expect(view.textContent).not.toContain("come back");
    expect(view.textContent).not.toContain('"error"');
    expect(view.textContent).not.toContain("Internal Server Error");
  });

  it("run switch: the previous run's late responses cannot repopulate the new selection", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    let releaseA: ((r: Record<string, unknown>) => void) | undefined;
    vi.mocked(getRun).mockImplementation((id: string) => id === "run-a"
      ? new Promise((res) => { releaseA = res; })
      : Promise.resolve({ ...RUN_A, run_id: "run-b" }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("2 runs"));
    // run-a（默认选中）的 getRun 仍挂起——立刻切到 run-b。
    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-b", expect.anything()));

    // run-a 迟到才落地——其 setRun 与链式 evalFidelity 必须整体放弃。
    releaseA?.({ ...RUN_A, run_id: "run-a" });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(vi.mocked(evalFidelity).mock.calls.map((c) => c[0])).toEqual(["run-b"]);
  });

  it("scorecard button stays disabled while the fidelity ladder is in flight", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    let releaseLadder: ((l: LadderReport) => void) | undefined;
    vi.mocked(evalFidelity).mockImplementation(
      () => new Promise((res) => { releaseLadder = res; }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Build scorecard");
    expect(btn.disabled).toBe(true);

    await act(async () => { releaseLadder?.(LADDER); await Promise.resolve(); });
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalScorecard).toHaveBeenCalled());
    expect(evalScorecard).toHaveBeenCalledWith(expect.objectContaining({ ladder: LADDER }));
  });

  it("run without a report: honest fidelity note, disabled scorecard button, no ghost request", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-x", status: "interrupted" }]);
    vi.mocked(getRun).mockResolvedValue({ run_id: "run-x", status: "interrupted", params: {} });
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("replayable fill sequence"));
    const btn = buttonByText(view, "Build scorecard");
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBeTruthy();
    expect(evalFidelity).not.toHaveBeenCalled();
  });

  it("per-request busy: a finishing fidelity request cannot re-enable the in-flight leaderboard button", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    let releaseLadder: ((l: LadderReport) => void) | undefined;
    vi.mocked(evalFidelity).mockImplementation(
      () => new Promise((res) => { releaseLadder = res; }));
    let releaseBoard: ((b: Board) => void) | undefined;
    vi.mocked(evalLeaderboard).mockImplementation(
      () => new Promise((res) => { releaseBoard = res; }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Baseline leaderboard");
    expect(btn.disabled).toBe(false);
    await act(async () => { btn.click(); await Promise.resolve(); });
    expect(btn.disabled).toBe(true);

    // 阶梯先完成——不许清掉排行榜的在飞状态。
    await act(async () => { releaseLadder?.(LADDER); await Promise.resolve(); });
    expect(btn.disabled).toBe(true);

    await act(async () => { releaseBoard?.(BOARD); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("baseline_buy_hold"));
  });

  it("demo in-flight state survives a run switch — the demo button cannot double-fire", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    let releaseDemo: ((a: AblationReport) => void) | undefined;
    vi.mocked(evalAblation).mockImplementation(
      () => new Promise((res) => { releaseDemo = res; }));
    const view = render(offlineEval());

    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-a", expect.anything()));
    const demoBtn = Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent === "▶ Run offline demo")[0] as HTMLButtonElement;
    await act(async () => { demoBtn.click(); await Promise.resolve(); });
    expect(evalAblation).toHaveBeenCalledTimes(1);
    expect(demoBtn.disabled).toBe(true);

    // 换 run：demo 是固定坐标、与 run 无关——它的在飞状态不许被换 run 清掉。
    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-b", expect.anything()));
    expect(demoBtn.disabled).toBe(true);
    await act(async () => { demoBtn.click(); await Promise.resolve(); });
    expect(evalAblation).toHaveBeenCalledTimes(1);

    // 自己的 .finally 才解锁。
    await act(async () => { releaseDemo?.({ arms: [], guardrail_value: null }); await Promise.resolve(); });
    await waitFor(() => expect(demoBtn.disabled).toBe(false));
  });

  it("defaults to the newest completed run over a newer stopped run", async () => {
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "stopped_new", status: "stopped" },
      { run_id: "completed_1", status: "completed" },
    ]);
    vi.mocked(getRun).mockResolvedValue({ ...RUN_A, run_id: "completed_1" });
    render(createElement(Eval));

    await waitFor(() => expect(getRun).toHaveBeenCalledWith("completed_1"));
  });

  it("falls back to the newest report-carrying run instead of stranding on a report-less orphan", async () => {
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "orphan", status: "running" },
      { run_id: "stopped_1", status: "stopped" },
    ]);
    vi.mocked(getRun).mockResolvedValue({ ...RUN_A, run_id: "stopped_1", status: "stopped" });
    render(createElement(Eval));

    await waitFor(() => expect(getRun).toHaveBeenCalledWith("stopped_1"));
    expect(getRun).not.toHaveBeenCalledWith("orphan");
  });

  it("distinguishes a runs-list API failure from the honest empty state", async () => {
    setLang("en");
    vi.mocked(listRuns).mockRejectedValue(new Error("HTTP 500"));
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("Failed to load runs"));
    expect(view.textContent).not.toContain("Complete a backtest first");
  });

  it("turns a genuinely empty run store into a guided first-run path", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([]);
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.querySelector("[data-testid='eval-first-run']")).toBeTruthy());
    expect(view.textContent).toContain("Complete a backtest first");
    expect(view.textContent).toContain("Complete a reproducible backtest");
    expect(view.querySelector("a[href='#/backtest']")?.textContent).toContain("Create the first backtest");
    expect(view.textContent).toContain("no investment advice");
  });

  it("surfaces a getRun failure inline instead of an unhandled rejection", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockRejectedValue(new Error("run not found"));
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("Failed to load run"));
    expect(view.textContent).toContain("run not found");
  });

  // ── W1：本页跑出的消融证据喂进记分卡（此前 buildScorecard 只送 train_report+ladder，
  //    把页面自己产出的 AblationReport 丢掉，✗ ablation 勾永远红）──────────────────────
  it("W1: ablation evidence in state rides into the scorecard body and lights the coverage tick", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const ABLATION: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5 }, num_vetoes: 0, num_trades: 1, verdict_counts: {} }],
      guardrail_value: null,
    };
    vi.mocked(evalAblation).mockResolvedValue(ABLATION);
    // 记分卡回来时带上 ablation 覆盖勾（后端 `ablation is not None` → ✓）。
    vi.mocked(evalScorecard).mockResolvedValue({
      composite: 40, components: {}, weights: {},
      evidence_coverage: { ablation: true, ratio: 0.2 },
      generalization_gap: null, in_sample_only: true, train_summary: {}, valid_summary: null,
      fidelity: null, cost: null, ablation: ABLATION as unknown as Record<string, unknown>,
      notes: [],
    } as Scorecard);
    const view = render(offlineEval());

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    // 跑离线 Demo → AblationReport 落进本页 state（第一个「Run offline demo」是消融区块）。
    const ablDemo = Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent === "▶ Run offline demo")[0] as HTMLButtonElement;
    await act(async () => { ablDemo.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalAblation).toHaveBeenCalled());

    const btn = buttonByText(view, "Build scorecard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() => expect(evalScorecard).toHaveBeenCalled());
    const body = vi.mocked(evalScorecard).mock.calls[0][0] as Record<string, unknown>;
    // 整份 AblationReport 原样作 `ablation` 送上（不拆子字段）；train_report 不受影响。
    expect(body.ablation).toEqual(ABLATION);
    expect(body.train_report).toEqual(RUN_A.report);
    // 记分卡回来后，证据覆盖行的 ablation 勾变 ✓。
    // W3（E6）：chip 现在是**可点的按钮**（跳到产出该证据的区块）——文案与 ✓/✗
    // 记号逐字不变，只是元素从 span 变成 button。
    await waitFor(() => {
      const chip = view.querySelector("[data-testid='evidence-chip-ablation']");
      expect(chip?.textContent).toContain("✓");
      expect(chip?.textContent).toContain("ablation");
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Package 3 —— 训练/验证配对：Backtest Lab 的切分发射在 run params 里留下
// split_role/split_group，这里据组号把两段接起来，把验证段的报告送进
// evalScorecard 的 valid_report（解开 composite ≤ 61.25 + in_sample_only 的唯一入口）。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — Package 3 (train/valid pairing)", () => {
  const GROUP = "sp_kx91_7ab3c0d1";
  const TRAIN_PARAMS = {
    inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 69, cash: 1_000, fee_rate: 0.001,
    split_role: "train", split_group: GROUP,
  };
  const VALID_PARAMS = {
    inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 70, end_ms: 100, cash: 1_000, fee_rate: 0.001,
    split_role: "valid", split_group: GROUP,
  };
  const TRAIN_RUN = {
    run_id: "run-train", status: "completed", params: TRAIN_PARAMS,
    report: { summary: { net_pnl: 5 }, certificate: {}, equity_curve: [] },
  };
  const VALID_RUN = {
    run_id: "run-valid", status: "completed", params: VALID_PARAMS,
    report: { summary: { net_pnl: 1 }, certificate: {}, equity_curve: [] },
  };
  const byId = async (id: string) => (id === "run-train" ? TRAIN_RUN : VALID_RUN);
  const chip = (view: HTMLElement) => view.querySelector("[data-testid='pair-chip']");

  async function clickScorecard(view: HTMLElement): Promise<void> {
    const btn = buttonByText(view, "Build scorecard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalScorecard).toHaveBeenCalled());
  }

  it("train selected: the valid sibling's report travels as valid_report (exact body)", async () => {
    setLang("en");
    // 列表行给的是**未解析的 params_json 串**（runs_store.list 的真实形状）。
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params_json: JSON.stringify(TRAIN_PARAMS) },
      { run_id: "run-valid", status: "completed", params_json: JSON.stringify(VALID_PARAMS) },
    ]);
    vi.mocked(getRun).mockImplementation(byId);
    const view = render(createElement(Eval));

    // 配对 chip 点名对侧是验证段 + 它的短 id；对侧报告已到位时给出"不再被封顶"的说明。
    await waitFor(() => expect(chip(view)).toBeTruthy());
    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));
    expect(chip(view)?.textContent).toContain("valid segment");
    expect(chip(view)?.textContent).toContain("run-valid".slice(-6));

    await clickScorecard(view);
    // 精确 body：主报告是训练段自己，验证段作 valid_report，阶梯仍是选中 run 的。
    expect(evalScorecard).toHaveBeenCalledWith({
      train_report: TRAIN_RUN.report,
      valid_report: VALID_RUN.report,
      ladder: LADDER,
    });
  });

  it("valid selected: roles swap — the train sibling becomes train_report, self becomes valid_report", async () => {
    setLang("en");
    // 这一路的列表行给的是**已解析的 params 对象**——两种形状都读（防御性）。
    // 默认选 run 取"最新 completed"= 列表首行，故把验证段放在最前。
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(byId);
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("train segment"));
    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));

    await clickScorecard(view);
    // 角色不许弄反：train_report 永远是训练段那条 run 的报告。
    expect(evalScorecard).toHaveBeenCalledWith({
      train_report: TRAIN_RUN.report,
      valid_report: VALID_RUN.report,
      ladder: LADDER,
    });
  });

  it("unpaired run: the scorecard body is byte-identical to today's (regression lock)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    expect(chip(view)).toBeNull();
    await clickScorecard(view);
    expect(evalScorecard).toHaveBeenCalledWith({ train_report: RUN_A.report, ladder: LADDER });
    const body = vi.mocked(evalScorecard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("valid_report");
    // 无配对时也不该为了找兄弟多拉一次 run。
    expect(vi.mocked(getRun).mock.calls.map((c) => c[0])).toEqual(["run-a"]);
  });

  it("a half-declared split (group without role) does not pair — both-or-neither", async () => {
    setLang("en");
    const half = { ...TRAIN_PARAMS, split_role: undefined };
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-half", status: "completed", params: half },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockResolvedValue({ ...TRAIN_RUN, run_id: "run-half", params: half });
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    expect(chip(view)).toBeNull();
    await clickScorecard(view);
    const body = vi.mocked(evalScorecard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("valid_report");
  });

  it("a paired sibling whose report cannot be loaded is labelled honestly, and the body stays in-sample", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => {
      if (id === "run-valid") throw new Error("run not found");
      return TRAIN_RUN;
    });
    const view = render(createElement(Eval));

    // 配对是 params 的事实——chip 照旧，但如实说证据只有样本内那一半。
    await waitFor(() => expect(chip(view)?.textContent).toContain("no recorded report"));
    await clickScorecard(view);
    const body = vi.mocked(evalScorecard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("valid_report");
    expect(body.train_report).toEqual(TRAIN_RUN.report);
  });

  it("sibling fetch obeys runSeqRef: a late sibling cannot attach a pair to the newly selected run", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
      { run_id: "run-other", status: "completed" },
    ]);
    let releaseSibling: ((r: Record<string, unknown>) => void) | undefined;
    vi.mocked(getRun).mockImplementation((id: string) => {
      if (id === "run-valid") return new Promise((res) => { releaseSibling = res; });
      if (id === "run-train") return Promise.resolve(TRAIN_RUN);
      return Promise.resolve({ ...RUN_A, run_id: "run-other" });
    });
    const view = render(createElement(Eval));

    // 兄弟详情仍挂起：chip 已在（身份来自列表行），但还没有对侧报告。
    await waitFor(() => expect(chip(view)?.textContent).toContain("no recorded report"));

    // 换到一条毫无关系的 run——配对整体清场。
    selectInto(view.querySelector("select")!, "run-other");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-other", expect.anything()));
    expect(chip(view)).toBeNull();

    // 迟到的兄弟响应落地：不许复活旧配对（否则新选择会顶着一段无关窗口的"验证证据"）。
    await act(async () => { releaseSibling?.(VALID_RUN); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(chip(view)).toBeNull();

    await clickScorecard(view);
    const body = vi.mocked(evalScorecard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("valid_report");
  });

  async function clickLeaderboard(view: HTMLElement): Promise<Record<string, unknown>> {
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    return vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
  }

  it("leaderboard, TRAIN selected: train window is self, valid window is the sibling — and they differ", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(byId);
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));
    const body = await clickLeaderboard(view);
    expect(body).toMatchObject({
      inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 69,
      valid_start_ms: 70, valid_end_ms: 100,
      initial_cash: 1_000, fee_rate: 0.001,
    });
    // 两段窗口必须真的不同——重合就只会算出一个假的 gap=0.00。
    expect([body.start_ms, body.end_ms]).not.toEqual([body.valid_start_ms, body.valid_end_ms]);
  });

  it("leaderboard, VALID selected (the DEFAULT selection): the train sibling owns start/end — no fabricated gap=0", async () => {
    setLang("en");
    // 验证段后发、列表在前、默认挑最新 completed —— 这就是**默认**路径。修复前它把
    // start_ms/end_ms 也取自选中（验证）run：train 窗 == valid 窗，每条基线在同一段上
    // 跑两遍，gap 恒 0.00 且 in_sample_only=false，一个凭空捏造的样本外结论。
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(byId);
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("train segment"));
    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));
    const body = await clickLeaderboard(view);
    // 训练窗归**训练段那条 run**（0–69），验证窗归自己（70–100）——与 buildScorecard
    // 的角色交换完全同构。
    expect(body).toMatchObject({
      inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 69,
      valid_start_ms: 70, valid_end_ms: 100,
    });
    expect([body.start_ms, body.end_ms]).not.toEqual([body.valid_start_ms, body.valid_end_ms]);
  });

  it("a forged pair whose two arms share one window sends no valid window (a gap of 0 there would be fabricated)", async () => {
    setLang("en");
    // 同组、异角色，但两段窗口完全重合（伪造/退化的组号）——送上去只会得到 gap=0.00。
    const sameWindowValid = { ...VALID_PARAMS, start_ms: 0, end_ms: 69 };
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: sameWindowValid },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => (id === "run-train"
      ? TRAIN_RUN : { ...VALID_RUN, params: sameWindowValid }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)).toBeTruthy());
    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));
    const body = await clickLeaderboard(view);
    expect(body).toMatchObject({ start_ms: 0, end_ms: 69 });
    expect(body).not.toHaveProperty("valid_start_ms");
    expect(body).not.toHaveProperty("valid_end_ms");
  });

  it("leaderboard on an unpaired run sends no valid window at all", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    const body = vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("valid_start_ms");
    expect(body).not.toHaveProperty("valid_end_ms");
  });

  it("FOLD 4: a warmup-short valid segment is disclosed on the chip, before the scorecard is built", async () => {
    setLang("en");
    // 验证段自含预热——预热不足时它的表现天然偏差，评分（泛化/验证表现）因此偏保守。
    // 这件事必须在按下记分卡**之前**说，而不是让用户对着一个低分猜原因。
    const flagged = { ...VALID_RUN, report: { ...VALID_RUN.report, warmup_warning: true } };
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) =>
      (id === "run-train" ? TRAIN_RUN : flagged));
    const view = render(createElement(Eval));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='pair-valid-warmup']")).toBeTruthy());
    expect(view.querySelector("[data-testid='pair-valid-warmup']")?.textContent)
      .toContain("ran short of warmup");
    // 配对本身照常成立（预热不足是标注，不是否决）。
    await clickScorecard(view);
    expect(evalScorecard).toHaveBeenCalledWith({
      train_report: TRAIN_RUN.report, valid_report: flagged.report, ladder: LADDER,
    });
  });

  it("FOLD 4: an unflagged valid segment carries no warmup note", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(byId);
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));
    expect(view.querySelector("[data-testid='pair-valid-warmup']")).toBeNull();
  });

  it("FOLD 5: valid selected + train sibling has no report — the chip must not call out-of-sample data in-sample", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
      { run_id: "run-train", status: "failed", params: TRAIN_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => (id === "run-valid"
      ? VALID_RUN : { run_id: "run-train", status: "failed", params: TRAIN_PARAMS }));
    const view = render(createElement(Eval));

    // 退回单段评分时点明：本段是验证窗，别把这个分当样本内读。
    await waitFor(() => expect(chip(view)?.textContent).toContain("falling back to single-segment"));
    expect(chip(view)?.textContent).toContain("do not read its score as in-sample");
    expect(chip(view)?.textContent).not.toContain("in-sample evidence only");

    await clickScorecard(view);
    const body = vi.mocked(evalScorecard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("valid_report");
    expect(body.train_report).toEqual(VALID_RUN.report);
  });

  it("FOLD 6: a still-running sibling says so (and points at refresh) instead of 'no report'", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "running", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => (id === "run-train"
      ? TRAIN_RUN : { run_id: "run-valid", status: "running", params: VALID_PARAMS }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("still running"));
    expect(chip(view)?.textContent).toContain("hit refresh once it finishes");
    expect(chip(view)?.textContent).not.toContain("no recorded report");
  });

  it("FOLD 6: refresh refetches the run list, keeps the selection, and re-reads its pairing", async () => {
    setLang("en");
    // 首次使用流程：训练段已完成、验证段还在跑 → 刷新之后验证段的报告才到位。
    let listCalls = 0;
    vi.mocked(listRuns).mockImplementation(async () => {
      listCalls += 1;
      return [
        { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
        { run_id: "run-valid", status: listCalls === 1 ? "running" : "completed",
          params: VALID_PARAMS },
      ];
    });
    vi.mocked(getRun).mockImplementation(async (id: string) => {
      if (id === "run-train") return TRAIN_RUN;
      return listCalls === 1
        ? { run_id: "run-valid", status: "running", params: VALID_PARAMS }
        : VALID_RUN;
    });
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("still running"));
    const picker = view.querySelector("select") as HTMLSelectElement;
    expect(picker.value).toBe("run-train");

    const refresh = view.querySelector("[data-testid='refresh-runs']") as HTMLButtonElement;
    await act(async () => { refresh.click(); await Promise.resolve(); });

    await waitFor(() => expect(listRuns).toHaveBeenCalledTimes(2));
    // 选中项还在 → 原样保留（刷新不重置用户的选择），但配对被重读：验证段报告到位。
    await waitFor(() => expect(chip(view)?.textContent).toContain("no longer capped"));
    expect((view.querySelector("select") as HTMLSelectElement).value).toBe("run-train");
    await clickScorecard(view);
    expect(evalScorecard).toHaveBeenCalledWith({
      train_report: TRAIN_RUN.report, valid_report: VALID_RUN.report, ladder: LADDER,
    });
  });

  it("FOLD 6: a failing refresh keeps the existing list and says so inline (no error screen)", async () => {
    setLang("en");
    vi.mocked(listRuns)
      .mockResolvedValueOnce([{ run_id: "run-a", status: "completed" }])
      .mockRejectedValueOnce(new Error("HTTP 500"));
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const refresh = view.querySelector("[data-testid='refresh-runs']") as HTMLButtonElement;
    await act(async () => { refresh.click(); await Promise.resolve(); });

    await waitFor(() =>
      expect(view.querySelector("[data-testid='runs-refresh-error']")?.textContent)
        .toContain("HTTP 500"));
    // 既有列表与选择原样活着——整页不该换成错误屏。
    expect((view.querySelector("select") as HTMLSelectElement).value).toBe("run-a");
    expect(view.textContent).toContain("Fidelity ladder");
    await waitFor(() => expect(refresh.disabled).toBe(false));
  });

  it("pairing chip is localized (zh)", async () => {
    setLang("zh");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-train", status: "completed", params: TRAIN_PARAMS },
      { run_id: "run-valid", status: "completed", params: VALID_PARAMS },
    ]);
    vi.mocked(getRun).mockImplementation(byId);
    const view = render(createElement(Eval));

    await waitFor(() => expect(chip(view)?.textContent).toContain("已配对"));
    expect(chip(view)?.textContent).toContain("验证段");
    expect(chip(view)?.textContent).toContain("不再被样本内封顶");
  });
});

// ── F6：Backtest Lab 的"在测谎仪打开此 run"深链——同 Terminal 的 ?run= 校验纪律 ──
describe("Eval page — F6 (?run= deep link)", () => {
  it("preselects a valid ?run= over the newest-completed default", async () => {
    setLang("en");
    location.hash = "#/eval?run=run-b";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    const view = render(createElement(Eval));

    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
    // 默认逻辑（最新 completed = run-a）被深链正当地压过，而不是并存乱拉。
    expect(getRun).not.toHaveBeenCalledWith("run-a");
    expect(view.textContent).not.toContain("no longer exists");
  });

  it("refuses an unknown ?run= honestly and falls back to a real default", async () => {
    setLang("en");
    location.hash = "#/eval?run=deadbeef";
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(view.textContent).toContain("no longer exists"));
    expect(view.textContent).toContain("deadbeef");
    expect(getRun).toHaveBeenCalledWith("run-a");
    expect(getRun).not.toHaveBeenCalledWith("deadbeef");
  });

  it("updates the selected run when a same-route hash deep link changes", async () => {
    setLang("en");
    location.hash = "#/eval?run=run-a";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    const view = render(createElement(Eval));

    await waitFor(() => expect((view.querySelector("select") as HTMLSelectElement).value).toBe("run-a"));
    await act(async () => {
      location.hash = "#/eval?run=run-b";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
    });

    await waitFor(() => expect((view.querySelector("select") as HTMLSelectElement).value).toBe("run-b"));
    expect(getRun).toHaveBeenCalledWith("run-b");
    expect(view.textContent).not.toContain("no longer exists");
  });
});

// ── F3：进化胜者可落地为蓝图（此前只能死在屏幕上）────────────────────────────
describe("Eval page — F3 (save the evolution winner as a blueprint)", () => {
  const WINNER_LOOM = {
    id: "seed_bp", name: "Seed BP", schema_version: 1,
    nodes: [{ id: "feed", type: "candle_feed", params: {} },
            { id: "ema", type: "ema", params: { period: 34 } }],
    edges: [{ from: "feed.out", to: "ema.candle" }], meta: {},
  };
  const mkGenealogy = (winnerLoom: Record<string, unknown> | null): Genealogy => ({
    nodes: [
      { id: "g0_seed", gen: 0, parent_id: null, mutation_summary: "seed", fitness: 1,
        compile_status: "ok", blueprint_json: WINNER_LOOM, survived: true, error: null },
      { id: "g1_c0", gen: 1, parent_id: "g0_seed", mutation_summary: "ema period 12→34",
        fitness: 2, compile_status: "ok", blueprint_json: winnerLoom, survived: true, error: null },
    ],
    winner: { id: "g1_c0", train_fitness: 2, valid_fitness: 1,
              generalization_gap: 1, train_summary: {}, valid_summary: { num_trades: 3 } },
    param_only: true, population: 2, generations: 2,
  });

  // 进化区块的 demo 按钮是第二个 "▶ Run offline demo"（第一个属于消融区块）。
  const evolveDemoBtn = (view: HTMLElement) =>
    Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent === "▶ Run offline demo")[1] as HTMLButtonElement;

  async function renderWithGenealogy(g: Genealogy): Promise<HTMLDivElement> {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(evolve).mockResolvedValue(g);
    const view = render(offlineEval());
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    await act(async () => { evolveDemoBtn(view).click(); await Promise.resolve(); });
    await waitFor(() => expect(view.querySelector("[data-testid='save-winner']")).toBeTruthy());
    return view;
  }

  // 审计 W2 复审：谱系规模行的 en 必须与词典化前逐字一致——小写 "gen"
  //（genLower），不是既有 gen 键的 "Gen"。
  it("keeps the genealogy scale line byte-identical in en: lowercase 'pop N · gen N'", async () => {
    setLang("en");
    const view = await renderWithGenealogy(mkGenealogy(WINNER_LOOM));
    expect(view.textContent).toContain("pop 2 · gen 2");
    expect(view.textContent).not.toContain("Gen 2");
  });

  it("saves the winner node's own loom under a suggested id and confirms it", async () => {
    setLang("en");
    const view = await renderWithGenealogy(mkGenealogy(WINNER_LOOM));
    vi.mocked(saveBlueprint).mockResolvedValue({ id: "seed_bp_evolved_g1_c0_abc123" });

    const save = view.querySelector("[data-testid='save-winner']") as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await act(async () => { save.click(); await Promise.resolve(); });

    await waitFor(() => expect(saveBlueprint).toHaveBeenCalled());
    const sent = vi.mocked(saveBlueprint).mock.calls[0][0] as unknown as Record<string, unknown>;
    // 存的是胜者节点自己的图（不是种子、不是选中蓝图）——节点/边原样，只换 id/name。
    // id = <种子>_evolved_<谱系位置>_<内容判别位>（FOLD 1：位置 id 会跨进化复用）。
    expect(sent.id).toMatch(/^seed_bp_evolved_g1_c0_[0-9a-f]{6}$/);
    expect(sent.nodes).toEqual(WINNER_LOOM.nodes);
    expect(sent.edges).toEqual(WINNER_LOOM.edges);
    expect(String(sent.name)).toContain("g1_c0");

    // 成功确认展示的是**后端返回的** id（它才是最终落盘的那个）。
    await waitFor(() => expect(view.querySelector("[data-testid='winner-saved']")).toBeTruthy());
    expect(view.querySelector("[data-testid='winner-saved']")?.textContent)
      .toContain("Saved to the blueprint gallery");
    expect(view.querySelector("[data-testid='winner-saved']")?.textContent)
      .toContain("seed_bp_evolved_g1_c0_abc123");
  });

  it("disables the action honestly when the winner node carries no blueprint_json", async () => {
    setLang("en");
    const view = await renderWithGenealogy(mkGenealogy(null));

    const save = view.querySelector("[data-testid='save-winner']") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(view.querySelector("[data-testid='winner-no-loom']")?.textContent)
      .toContain("no blueprint_json");
    await act(async () => { save.click(); await Promise.resolve(); });
    expect(saveBlueprint).not.toHaveBeenCalled();
  });

  it("surfaces a save failure inline instead of a silent no-op", async () => {
    setLang("en");
    const view = await renderWithGenealogy(mkGenealogy(WINNER_LOOM));
    vi.mocked(saveBlueprint).mockRejectedValue(
      new Error("blueprint id 'seed_bp' is reserved by a preset; choose a new id"));

    await act(async () => {
      (view.querySelector("[data-testid='save-winner']") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='winner-save-error']")?.textContent)
        .toContain("reserved by a preset"));
  });

  // ── W2：把胜者直接开进 Studio 画布——暂存进 sessionStorage + 切路由，**不落盘** ──
  it("W2: 'open in Studio' stashes the winner loom and routes to #/studio, with no disk save", async () => {
    setLang("en");
    const view = await renderWithGenealogy(mkGenealogy(WINNER_LOOM));

    const openBtn = view.querySelector("[data-testid='open-winner-in-studio']") as HTMLButtonElement;
    expect(openBtn.disabled).toBe(false);
    await act(async () => { openBtn.click(); await Promise.resolve(); });

    // 交接，不是保存：saveBlueprint 一次都没打。
    expect(saveBlueprint).not.toHaveBeenCalled();
    const raw = sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY);
    expect(raw).toBeTruthy();
    // 暂存的是胜者节点自己的 loom（winnerBlueprint 从同 id 节点取）。
    expect(JSON.parse(raw!)).toEqual(WINNER_LOOM);
    expect(location.hash).toBe("#/studio");
  });

  it("W2: 'open in Studio' is disabled (and stashes nothing) when the winner carries no loom", async () => {
    setLang("en");
    const view = await renderWithGenealogy(mkGenealogy(null));

    const openBtn = view.querySelector("[data-testid='open-winner-in-studio']") as HTMLButtonElement;
    expect(openBtn.disabled).toBe(true);
    await act(async () => { openBtn.click(); await Promise.resolve(); });
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 授权实时评估（authorized live evaluation）——LIVE 模式下需要真配额的评估先返回
// **409 + 一张报价单**（结构化 detail：调用次数 / token 区间 / 墙钟区间 / 口径），
// 前端如实展示，用户签字（authorize_live: true）后才原样重发那一份请求。
// 纪律不变：runSeqRef 取号、per-section busy、报价随换 run / 翻模式作废。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — authorized live evaluation", () => {
  const ESTIMATE = {
    llm_calls: 312,
    est_input_tokens: { floor: 124_000, ceiling: 486_000 },
    est_wall_seconds: { floor: 480, ceiling: 1_920 },
    basis: "3 arms x 104 committee bars; the no_rag arm replays from cache at no cost",
  };
  const AUTH_MESSAGE = "This evaluation needs live LLM calls; authorize it to spend real quota.";

  /** 后端 409：detail 是结构化报价单，经 api.ts j() 落成 {status, body}。 */
  const authRefusal = (estimate: unknown = ESTIMATE, message = AUTH_MESSAGE) =>
    Object.assign(new Error(message), {
      status: 409,
      body: JSON.stringify({ detail: { error: "authorization_required", message, estimate } }),
    });

  const ABLATION: AblationReport = {
    arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 104,
             summary: { net_pnl: 5 }, num_vetoes: 2, num_trades: 3, verdict_counts: {} }],
    guardrail_value: null,
  };

  const authBlock = (view: HTMLElement) => view.querySelector("[data-testid='ablation-auth']");
  const tid = (view: HTMLElement, id: string) => view.querySelector(`[data-testid='${id}']`);

  function ctx(mode: RuntimeMode | null): ReactElement {
    const value: RuntimeModeContextValue = { llmMode: mode, refresh: () => {} };
    return createElement(RuntimeModeContext.Provider, { value }, createElement(Eval));
  }

  /** run-a + 一张蓝图；返回已选好蓝图的视图与消融按钮。 */
  async function armed(mode: RuntimeMode | null = "live"):
      Promise<{ view: HTMLDivElement; btn: HTMLButtonElement }> {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    const view = render(ctx(mode));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    const btn = buttonByText(view, "Committee ablation");
    await waitFor(() => expect(btn.disabled).toBe(false));
    return { view, btn };
  }

  async function refuseOnce(view: HTMLElement, btn: HTMLButtonElement): Promise<void> {
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(authBlock(view)).toBeTruthy());
  }

  it("409 authorization_required renders the inline estimate block, not an error", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValue(authRefusal());
    const { view, btn } = await armed();
    await refuseOnce(view, btn);

    // 四件事都得在屏幕上：调用次数、token 区间、墙钟区间、后端口径原文。
    expect(tid(view, "ablation-auth-calls")?.textContent).toContain("312");
    expect(tid(view, "ablation-auth-calls")?.textContent).toContain("calls");
    expect(tid(view, "ablation-auth-tokens")?.textContent).toContain("124k");
    expect(tid(view, "ablation-auth-tokens")?.textContent).toContain("486k");
    // 480s ~ 1920s → 8 ~ 32 分钟（上界未过 60 分钟，用分钟）。
    expect(tid(view, "ablation-auth-wall")?.textContent).toContain("8 ~ 32 min");
    // basis 照录，不概括、不翻译。
    expect(tid(view, "ablation-auth-basis")?.textContent)
      .toContain("the no_rag arm replays from cache at no cost");
    // 后端那句"为什么需要授权"也原样在。
    expect(authBlock(view)?.textContent).toContain("authorize it to spend real quota");
    // 直白警示：烧真配额 + 真实经济学（审计 W1）——录制缓存只让**实时模式**重跑
    // 近乎免费；不承诺离线重放（replay key 钉着 live 模型 id，offline 永远 miss）。
    expect(tid(view, "ablation-auth-warning")?.textContent).toContain("real iFlytek quota");
    expect(tid(view, "ablation-auth-warning")?.textContent).toContain("in live mode hits the cache");
    expect(tid(view, "ablation-auth-warning")?.textContent).not.toContain("replays offline forever");

    // **不是错误**：区块的红色错误行一个都没有，报价单也没穿红。
    expect(view.querySelector(".text-loom-red")).toBeNull();
    expect(authBlock(view)?.className).not.toContain("loom-red");
    // 也没有把结构化 detail 当 JSON blob 糊出来。
    expect(view.textContent).not.toContain('"authorization_required"');
  });

  it("a null token estimate says the cost certificate is incomplete instead of inventing a number", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValue(
      authRefusal({ ...ESTIMATE, est_input_tokens: null }));
    const { view, btn } = await armed();
    await refuseOnce(view, btn);

    expect(tid(view, "ablation-auth-tokens")?.textContent)
      .toContain("cost certificate is incomplete");
    // 调用次数还在（那一项后端给了）——不知道 token 不等于整张报价单作废。
    expect(tid(view, "ablation-auth-calls")?.textContent).toContain("312");
    // 绝不拿 llm_calls × 自编的 token/call 补一个数出来。
    expect(tid(view, "ablation-auth-tokens")?.textContent).not.toMatch(/\d\s*[kM]/);
  });

  it("a multi-hour estimate is rendered in hours, not in three-digit minutes", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValue(authRefusal({
      ...ESTIMATE, est_wall_seconds: { floor: 1_800, ceiling: 9_000 } }));
    const { view, btn } = await armed();
    await refuseOnce(view, btn);

    expect(tid(view, "ablation-auth-wall")?.textContent).toContain("0.5 ~ 2.5 hr");
    expect(tid(view, "ablation-auth-wall")?.textContent).not.toContain("min");
  });

  it("confirm re-fires the identical body with authorize_live: true and lands the report", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
      .mockResolvedValueOnce(ABLATION);
    const { view, btn } = await armed();
    await refuseOnce(view, btn);

    await act(async () => {
      (tid(view, "ablation-auth-confirm") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await waitFor(() => expect(evalAblation).toHaveBeenCalledTimes(2));

    const first = vi.mocked(evalAblation).mock.calls[0][0] as Record<string, unknown>;
    const second = vi.mocked(evalAblation).mock.calls[1][0] as Record<string, unknown>;
    // 原样重发**那一份**：用户为 A 签的字，跑的必须是 A（不重拼一个"差不多"的 body）。
    // 唯二的增量是签字位与**签字时看到的那个数**（quoted_llm_calls）——后端据此发现
    // 数据变了就重新报价，而不是照一份过期的同意烧下去。
    expect(first).not.toHaveProperty("authorize_live");
    expect(first).not.toHaveProperty("quoted_llm_calls");
    expect(second).toEqual({ ...first, authorize_live: true, quoted_llm_calls: 312 });
    // 回显的必须是**用户看着签字的那个数**，不是另算一个。
    expect(second.quoted_llm_calls).toBe(ESTIMATE.llm_calls);
    expect(second).toMatchObject({ inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 100 });
    // 蓝图沿用被拒那一发里的同一份，不再多拉一次。
    expect(vi.mocked(getBlueprint).mock.calls.length).toBe(1);

    // 成功后报价单/长跑提示行整体撤下，结果照常渲染。
    await waitFor(() => expect(authBlock(view)).toBeNull());
    expect(tid(view, "ablation-auth-running")).toBeNull();
    expect(view.textContent).toContain("full");
  });

  it("an authorized run in flight shows the long-run notice and locks the section (no double burn)", async () => {
    setLang("en");
    let releaseAuthorized: ((a: AblationReport) => void) | undefined;
    vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
      .mockImplementationOnce(() => new Promise((res) => { releaseAuthorized = res; }));
    const { view, btn } = await armed();
    await refuseOnce(view, btn);

    const confirm = tid(view, "ablation-auth-confirm") as HTMLButtonElement;
    await act(async () => { confirm.click(); await Promise.resolve(); });

    // 长跑诚实：估算区间原样复述 + 别关页面。
    await waitFor(() => expect(tid(view, "ablation-auth-running")).toBeTruthy());
    expect(tid(view, "ablation-auth-running")?.textContent).toContain("8 ~ 32 min");
    expect(tid(view, "ablation-auth-running")?.textContent).toContain("keep this page open");
    // per-section busy 覆盖了这一发授权重发：主按钮锁死。
    expect(btn.disabled).toBe(true);

    // 再点一次确认（键已随面板换成提示行而消失）——绝不发第二发。
    await act(async () => { confirm.click(); await Promise.resolve(); });
    expect(evalAblation).toHaveBeenCalledTimes(2);

    await act(async () => { releaseAuthorized?.(ABLATION); await Promise.resolve(); });
    await waitFor(() => expect(btn.disabled).toBe(false));
    expect(tid(view, "ablation-auth-running")).toBeNull();
  });

  /** run-a 上点起一发已签字、仍在燃烧的授权跑；列表里另有 run-b 可切过去。 */
  async function burning(): Promise<{
    view: HTMLDivElement; btn: HTMLButtonElement;
    release: (a: AblationReport) => void;
  }> {
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    let releaseAuthorized: ((a: AblationReport) => void) | undefined;
    vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
      .mockImplementationOnce(() => new Promise((res) => { releaseAuthorized = res; }));
    const view = render(ctx("live"));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-a", expect.anything()));
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    const btn = buttonByText(view, "Committee ablation");
    await refuseOnce(view, btn);
    await act(async () => {
      (tid(view, "ablation-auth-confirm") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await waitFor(() => expect(tid(view, "ablation-auth-running")).toBeTruthy());
    return { view, btn, release: (a) => releaseAuthorized?.(a) };
  }

  async function switchToRunB(view: HTMLElement): Promise<void> {
    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-b", expect.anything()));
  }

  it("a run switch mid-burn keeps the notice and the lock — switching runs is not a cancel button", async () => {
    setLang("en");
    const { view, btn } = await burning();
    await switchToRunB(view);

    // 后端不会因为用户在下拉框里点了一下就停手：钱还在烧，屏幕必须继续说这件事。
    expect(tid(view, "ablation-auth-running")).toBeTruthy();
    expect(tid(view, "ablation-auth-running")?.textContent).toContain("8 ~ 32 min");
    // busy 槽照旧held——否则按钮撒谎复活，再点一次 = 再烧一份。
    expect(btn.disabled).toBe(true);
    await act(async () => {
      btn.click();
      await Promise.resolve();
    });
    expect(evalAblation).toHaveBeenCalledTimes(2);
  });

  it("settling after a run switch clears the notice and unlocks, without painting results on the new run", async () => {
    setLang("en");
    const { view, btn, release } = await burning();
    await switchToRunB(view);

    await act(async () => { release(ABLATION); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    // 生命周期照 burn 号收尾：提示行撤下、槽释放——即便 runSeqRef 早已翻页。
    await waitFor(() => expect(tid(view, "ablation-auth-running")).toBeNull());
    await waitFor(() => expect(btn.disabled).toBe(false));
    expect(authBlock(view)).toBeNull();
    // 结果照 runSeqRef 归属：run-a 窗口算出来的表绝不画在 run-b 名下。
    expect(view.textContent).not.toContain("Guardrail value");
  });

  it("a fresh 409 during an authorized run re-opens the quote with the NEW numbers, not burned", async () => {
    setLang("en");
    // 后端拿 quoted_llm_calls 与新估算一比，发现数据变了 → 重新报价（409）。
    const requote = { ...ESTIMATE, llm_calls: 947,
                      est_input_tokens: { floor: 380_000, ceiling: 1_400_000 },
                      basis: "re-estimated: the window gained bars since the quote" };
    vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
      .mockRejectedValueOnce(authRefusal(requote, "the data changed; here is a fresh quote"));
    const { view, btn } = await armed();
    await refuseOnce(view, btn);
    expect(tid(view, "ablation-auth-calls")?.textContent).toContain("312");

    await act(async () => {
      (tid(view, "ablation-auth-confirm") as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // 重新报价仍然**不是错误**：回到待签态，换上新数字，等第二次签字。
    await waitFor(() => expect(tid(view, "ablation-auth-calls")?.textContent).toContain("947"));
    expect(tid(view, "ablation-auth-calls")?.textContent).not.toContain("312");
    expect(tid(view, "ablation-auth-tokens")?.textContent).toContain("1.4M");
    expect(tid(view, "ablation-auth-basis")?.textContent).toContain("gained bars since the quote");
    expect(authBlock(view)?.textContent).toContain("the data changed");
    // 长跑提示行撤下、按钮解锁、没有一行红字——这一发并没有烧成。
    expect(tid(view, "ablation-auth-running")).toBeNull();
    expect(view.querySelector(".text-loom-red")).toBeNull();
    await waitFor(() => expect(btn.disabled).toBe(false));
    // 确认键还在，能再签一次（这次带的是新数字）。
    expect(tid(view, "ablation-auth-confirm")).toBeTruthy();
  });

  it("a signed run that is still refused becomes a plain error — the quote does not reopen", async () => {
    setLang("en");
    // 文案与形状逐字取自 backend app.py 的 _guard_live_eval 授权后上限分支
    // （LIVE_EVAL_CALL_CAP = 2000）：缩窗建议就在 message 里，没有独立的 advice 键。
    const detail = {
      error: "live_eval_too_large",
      message: "the authorized evaluation needs 4120 live LLM calls, over the 2000-call "
        + "cap for a single synchronous request. Shrink the window (fewer bars) or the "
        + "scale, then authorize again.",
      estimate: { llm_calls: 4_120, est_input_tokens: null,
                  est_wall_seconds: { floor: 6_000, ceiling: 20_000 }, basis: "3 arms" },
    };
    vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
      .mockRejectedValueOnce(Object.assign(new Error(detail.message),
        { status: 422, body: JSON.stringify({ detail }) }));
    const { view, btn } = await armed();
    await refuseOnce(view, btn);
    await act(async () => {
      (tid(view, "ablation-auth-confirm") as HTMLButtonElement).click();
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("over the 2000-call cap"));
    // 422 与 409 分得清：这是"不行"（没有可签的东西），不是"换个价再签"。
    expect(authBlock(view)).toBeNull();
    expect(tid(view, "ablation-auth-running")).toBeNull();
    expect(view.textContent).toContain("Shrink the window (fewer bars)");
    await waitFor(() => expect(btn.disabled).toBe(false));
  });

  it("cancel clears the block and fires nothing", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValue(authRefusal());
    const { view, btn } = await armed();
    await refuseOnce(view, btn);

    await act(async () => {
      (tid(view, "ablation-auth-cancel") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(authBlock(view)).toBeNull();
    // 取消不是"发一个空请求"，也不是把它变成错误行。
    expect(evalAblation).toHaveBeenCalledTimes(1);
    expect(view.querySelector(".text-loom-red")).toBeNull();
  });

  it("a run switch voids a pending quote — it was priced for the old window", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    vi.mocked(evalAblation).mockRejectedValue(authRefusal());
    const view = render(ctx("live"));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-a", expect.anything()));
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    await refuseOnce(view, buttonByText(view, "Committee ablation"));

    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-b", expect.anything()));
    expect(authBlock(view)).toBeNull();
  });

  it("a late 409 from the previous run cannot raise an authorization block on the new selection", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    // 延迟技法：消融请求挂着，等换完 run 再让它以 409 落地。
    let rejectLate: ((e: unknown) => void) | undefined;
    vi.mocked(evalAblation).mockImplementation(
      () => new Promise((_res, rej) => { rejectLate = rej; }));
    const view = render(ctx("live"));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-a", expect.anything()));
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    await act(async () => {
      buttonByText(view, "Committee ablation").click();
      await Promise.resolve();
    });
    await waitFor(() => expect(evalAblation).toHaveBeenCalled());

    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-b", expect.anything()));

    await act(async () => { rejectLate?.(authRefusal()); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    // 取号纪律：A 的报价单绝不挂到 B 名下（也不许退化成 B 的一行红字）。
    expect(authBlock(view)).toBeNull();
    expect(view.querySelector(".text-loom-red")).toBeNull();
  });

  it("flipping the runtime mode voids a pending quote (an offline flip makes it moot)", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValue(authRefusal());
    const { view, btn } = await armed("live");
    await refuseOnce(view, btn);

    rerender(ctx("offline"));
    expect(authBlock(view)).toBeNull();
    expect(evalAblation).toHaveBeenCalledTimes(1);
  });

  it("a mode flip does NOT erase the notice of an authorized run that is already burning quota", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
      .mockImplementationOnce(() => new Promise(() => {}));
    const { view, btn } = await armed("live");
    await refuseOnce(view, btn);
    await act(async () => {
      (tid(view, "ablation-auth-confirm") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await waitFor(() => expect(tid(view, "ablation-auth-running")).toBeTruthy());

    // 后端不会因为前端翻了个开关就停手——把提示行抹掉才是撒谎。
    rerender(ctx("offline"));
    expect(tid(view, "ablation-auth-running")).toBeTruthy();
    expect(btn.disabled).toBe(true);
  });

  it("422 over the call cap reads as a real refusal — message, count and the shrink advice", async () => {
    setLang("en");
    // 形状逐字取自 backend app.py（_guard_live_eval 的上限分支，cap = 2000）：
    // 只有 error/message/estimate 三个键，缩窗建议在 message 里。
    const detail = {
      error: "live_eval_too_large",
      message: "the authorized evaluation needs 4120 live LLM calls, over the 2000-call "
        + "cap for a single synchronous request. Shrink the window (fewer bars) or the "
        + "scale, then authorize again.",
      estimate: { llm_calls: 4_120, est_input_tokens: null,
                  est_wall_seconds: { floor: 6_000, ceiling: 20_000 }, basis: "3 arms" },
    };
    vi.mocked(evalAblation).mockRejectedValue(Object.assign(new Error(detail.message),
      { status: 422, body: JSON.stringify({ detail }) }));
    const { view, btn } = await armed();
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() => expect(view.textContent).toContain("over the 2000-call cap"));
    // 被拒的**真实规模**与"怎么办"都得说出来，否则用户只知道"太多了"。
    expect(view.textContent).toContain("4120");
    expect(view.textContent).toContain("Estimated LLM calls");
    expect(view.textContent).toContain("Shrink the window (fewer bars)");
    // 上限拒绝是真拒绝：走红色错误行，不是可签字的报价单。
    expect(authBlock(view)).toBeNull();
    expect(view.querySelector(".text-loom-red")).toBeTruthy();
    expect(view.textContent).not.toContain('"estimate"');
  });

  // 离线漏录的引导语现在**指向这条授权通道**（后端 d788e4b 改的文案）——它是这个
  // feature 的另一半：offline 撞空时告诉用户"去 Live 授权跑一次（先看估算）"。
  // 两条 message 逐字取自 backend app.py（eval_ablation / evolve 的 ReplayMissError
  // 分支）：mock 一旦跑偏，这条回归就变成自问自答。
  const replayMiss = (message: string) => Object.assign(new Error(message), {
    status: 422,
    body: JSON.stringify({ detail: { error: "replay_miss", message } }),
  });

  it("offline replay-miss copy points at the authorization path via the existing error path (ablation)", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockRejectedValue(replayMiss(
      "offline replay miss: request hash abc. There is no recording for this blueprint "
      + "and window; switch to Live mode and authorize the evaluation (the Eval page "
      + "shows a cost estimate first), or run the offline demo preset instead."));
    const { view, btn } = await armed("offline");
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() =>
      expect(view.textContent).toContain("authorize the evaluation"));
    expect(view.textContent).toContain("the Eval page shows a cost estimate first");
    expect(view.textContent).toContain("run the offline demo preset instead");
    // 漏录是真错误（没有可签的报价单）——红色错误行，不是授权块。
    expect(authBlock(view)).toBeNull();
    expect(view.querySelector(".text-loom-red")).toBeTruthy();
    expect(view.textContent).not.toContain('"error"');
    // estimate 缺席时不许凭空多出一句"Estimated LLM calls"。
    expect(view.textContent).not.toContain("Estimated LLM calls");
  });

  it("offline replay-miss copy points at the authorization path via the existing error path (evolve)", async () => {
    setLang("en");
    vi.mocked(evolve).mockRejectedValue(replayMiss(
      "offline replay miss: request hash abc. There is no recording for this seed "
      + "blueprint and window; switch to Live mode and authorize the evolution (the "
      + "Eval page shows a cost estimate first), or run the offline demo preset instead."));
    const { view } = await armed("offline");
    await act(async () => {
      buttonByText(view, "Evolution genealogy tree").click();
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("authorize the evolution"));
    expect(view.textContent).toContain("this seed blueprint and window");
    expect(tid(view, "evolve-auth")).toBeNull();
    expect(view.querySelector(".text-loom-red")).toBeTruthy();
    expect(view.textContent).not.toContain('"error"');
  });

  it("evolve gets the same handshake — its own block, its own signature, its own body", async () => {
    setLang("en");
    const seedEstimate = { llm_calls: 12, est_input_tokens: { floor: 9_000, ceiling: 21_000 },
                           est_wall_seconds: { floor: 60, ceiling: 240 },
                           basis: "deterministic seed: 4 population x 3 generations, param-only" };
    const GENEALOGY = { nodes: [], winner: null, param_only: true,
                        population: 4, generations: 3 } as unknown as Genealogy;
    vi.mocked(evolve).mockRejectedValueOnce(authRefusal(seedEstimate))
      .mockResolvedValueOnce(GENEALOGY);
    const { view } = await armed();
    const evoBtn = buttonByText(view, "Evolution genealogy tree");
    await act(async () => { evoBtn.click(); await Promise.resolve(); });

    await waitFor(() => expect(tid(view, "evolve-auth")).toBeTruthy());
    expect(tid(view, "evolve-auth-calls")?.textContent).toContain("12");
    expect(tid(view, "evolve-auth-wall")?.textContent).toContain("1 ~ 4 min");
    // 消融区块的报价单不该被进化的 409 顺手点亮（两块各签各的字）。
    expect(authBlock(view)).toBeNull();

    await act(async () => {
      (tid(view, "evolve-auth-confirm") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await waitFor(() => expect(evolve).toHaveBeenCalledTimes(2));
    const first = vi.mocked(evolve).mock.calls[0][0] as Record<string, unknown>;
    expect(vi.mocked(evolve).mock.calls[1][0]).toEqual(
      { ...first, authorize_live: true, quoted_llm_calls: 12 });
    expect(first).toMatchObject({ population: 4, generations: 3, param_only: true });
    expect(evalAblation).not.toHaveBeenCalled();
  });

  it("the authorization block is localized (zh)", async () => {
    setLang("zh");
    vi.mocked(evalAblation).mockRejectedValue(authRefusal());
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    const view = render(ctx("live"));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    await refuseOnce(view, buttonByText(view, "委员会消融"));

    expect(authBlock(view)?.textContent).toContain("需要授权");
    expect(authBlock(view)?.textContent).toContain("预计 LLM 调用");
    expect(authBlock(view)?.textContent).toContain("312 次");
    // token 走中文量纲（万），数不变。
    expect(tid(view, "ablation-auth-tokens")?.textContent).toContain("12.4 万");
    expect(tid(view, "ablation-auth-wall")?.textContent).toContain("8 ~ 32 分钟");
    expect(tid(view, "ablation-auth-warning")?.textContent).toContain("消耗真实讯飞配额");
    // 审计 W1：中文同一条真话——实时模式命中缓存，不再承诺"永久离线重放"。
    expect(tid(view, "ablation-auth-warning")?.textContent).toContain("命中缓存");
    expect(tid(view, "ablation-auth-warning")?.textContent).not.toContain("永久离线重放");
    expect(tid(view, "ablation-auth-confirm")?.textContent).toContain("烧真配额");
    expect(tid(view, "ablation-auth-cancel")?.textContent).toContain("取消");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 审计 W3 —— demo 按钮的离线守门 + 记分卡禁用提示的三态诚实。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — 审计 W3 (demo offline gate & scorecard hint)", () => {
  function modeCtx(mode: RuntimeMode | null): ReactElement {
    const value: RuntimeModeContextValue = { llmMode: mode, refresh: () => {} };
    return createElement(RuntimeModeContext.Provider, { value }, createElement(Eval));
  }

  const demoButtons = (view: HTMLElement) =>
    Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent === "▶ Run offline demo") as HTMLButtonElement[];

  it("disables both demo buttons outside offline mode and says why", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(modeCtx("live"));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());

    const [abl, evo] = demoButtons(view);
    expect(abl.disabled).toBe(true);
    expect(evo.disabled).toBe(true);
    // 指路提示：按钮 title 与旁边的行都说"切到离线"，而不是让 409 的
    // "Review the estimate below" 指向一个永远不渲染的估算块。
    expect(abl.title).toContain("Offline");
    expect(view.querySelector("[data-testid='ablation-demo-needs-offline']")).toBeTruthy();
    expect(view.querySelector("[data-testid='evolve-demo-needs-offline']")).toBeTruthy();

    // 点击不发请求（disabled 的兜底断言：handler 根本不触发）。
    await act(async () => { abl.click(); evo.click(); await Promise.resolve(); });
    expect(evalAblation).not.toHaveBeenCalled();
    expect(evolve).not.toHaveBeenCalled();
  });

  it("keeps both demo buttons live in offline mode (regression lock)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(modeCtx("offline"));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const [abl, evo] = demoButtons(view);
    expect(abl.disabled).toBe(false);
    expect(evo.disabled).toBe(false);
    expect(view.querySelector("[data-testid='ablation-demo-needs-offline']")).toBeNull();
  });

  it("conservatively disables the demo while the runtime mode is still unknown (null)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(modeCtx(null));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    expect(demoButtons(view)[0].disabled).toBe(true);
  });

  it("scorecard hint says the run detail FAILED to load — not an eternal 'Loading…'", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockRejectedValue(new Error("backend down"));
    const view = render(createElement(Eval));
    await waitFor(() => expect(view.textContent).toContain("Failed to load run"));

    const btn = buttonByText(view, "Build scorecard");
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain("Failed to load run");
    expect(btn.title).toContain("backend down");
    expect(btn.title).not.toContain("Loading");
  });

  it("scorecard hint still says no-report for a loaded run without a report", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "interrupted" }]);
    vi.mocked(getRun).mockResolvedValue({ run_id: "run-a", status: "interrupted", params: {} });
    const view = render(createElement(Eval));
    await waitFor(() => expect(buttonByText(view, "Build scorecard").disabled).toBe(true));
    const btn = buttonByText(view, "Build scorecard");
    expect(btn.title).toContain("no recorded report");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// missing-UI W3 —— 录制库概览（E3）· 录制账徽章（E4）· 证据 chip 的落点（E6）·
// 压力滑点（E8）。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — W3 recordings inventory (E3)", () => {
  it("shows the store's size, per-model breakdown and file name", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(getRecordingsSummary).mockResolvedValue({
      total: 42, by_model: { "spark-x1": 30, xopglm52: 12 },
      db_path_basename: "llm_calls.sqlite",
    });
    const view = render(createElement(Eval));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='recordings-total']")!.textContent)
        .toContain("42 calls"));
    const models = Array.from(view.querySelectorAll("[data-testid='recordings-model']"))
      .map((s) => s.textContent ?? "");
    // 条数降序：谁录得最多排前面。
    expect(models[0]).toContain("spark-x1");
    expect(models[0]).toContain("30");
    expect(models[1]).toContain("xopglm52");
    expect(view.querySelector("[data-testid='recordings-db']")!.textContent)
      .toContain("llm_calls.sqlite");
    expect(view.querySelector("[data-testid='recordings-empty']")).toBeNull();
  });

  it("says no recording store was found for an empty payload — not a silent blank", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(getRecordingsSummary).mockResolvedValue({
      total: 0, by_model: {}, db_path_basename: "llm_calls.sqlite" });
    const view = render(createElement(Eval));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='recordings-empty']")).toBeTruthy());
    expect(view.textContent).toContain("no recording store found");
    expect(view.querySelector("[data-testid='recordings-models']")).toBeNull();
  });

  it("surfaces a summary failure inline instead of pretending the store is empty", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(getRecordingsSummary).mockRejectedValue(new Error("HTTP 500"));
    const view = render(createElement(Eval));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='recordings-error']")).toBeTruthy());
    expect(view.textContent).toContain("HTTP 500");
    expect(view.querySelector("[data-testid='recordings-empty']")).toBeNull();
  });
});

describe("Eval page — W3 replay provenance badge (E4)", () => {
  it("renders the replay ledger the focused run's summary carries", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      ...RUN_A,
      report: { ...RUN_A.report,
                summary: { net_pnl: 5, replay: { cache_hits: 9, cache_misses: 1 } } },
    });
    const view = render(createElement(Eval));

    await waitFor(() =>
      expect(view.querySelector("[data-testid='replay-badge']")).toBeTruthy());
    expect(view.querySelector("[data-testid='replay-badge']")!.textContent)
      .toBe("replay 9 cached / 1 live");
  });

  it("renders no badge when the backend omitted summary.replay (honest silence)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    expect(view.querySelector("[data-testid='replay-badge']")).toBeNull();
  });
});

describe("Eval page — W3 evidence chips scroll to their source (E6)", () => {
  // jsdom 不实现 scrollIntoView——装一个探针记下它落在哪个元素上。
  function stubScrollIntoView(): HTMLElement[] {
    const hits: HTMLElement[] = [];
    (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView =
      function (this: Element) { hits.push(this as HTMLElement); };
    return hits;
  }

  const CARD_MISSING_ABLATION = {
    composite: 36, components: {}, weights: {},
    evidence_coverage: { valid_window: false, fidelity_ladder: true, ablation: false, ratio: 0.3 },
    generalization_gap: null, in_sample_only: true, train_summary: {}, valid_summary: null,
    fidelity: null, cost: null, ablation: null, notes: [],
  } as Scorecard;

  it("sends the ✗ ablation chip to the ablation block — the button that produces it", async () => {
    setLang("en");
    const hits = stubScrollIntoView();
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(evalScorecard).mockResolvedValue(CARD_MISSING_ABLATION);
    const view = render(createElement(Eval));

    await waitFor(() => expect(buttonByText(view, "Build scorecard").disabled).toBe(false));
    await act(async () => { buttonByText(view, "Build scorecard").click(); await Promise.resolve(); });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='evidence-chip-ablation']")).toBeTruthy());

    await act(async () => {
      (view.querySelector("[data-testid='evidence-chip-ablation']") as HTMLElement).click();
    });
    expect(hits.length).toBe(1);
    expect(hits[0].textContent).toContain("Committee ablation");
  });

  it("sends the fidelity chip to the ladder block, and run-scoped evidence to the run picker", async () => {
    setLang("en");
    const hits = stubScrollIntoView();
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(evalScorecard).mockResolvedValue(CARD_MISSING_ABLATION);
    const view = render(createElement(Eval));

    await waitFor(() => expect(buttonByText(view, "Build scorecard").disabled).toBe(false));
    await act(async () => { buttonByText(view, "Build scorecard").click(); await Promise.resolve(); });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='evidence-chip-fidelity_ladder']")).toBeTruthy());

    await act(async () => {
      (view.querySelector("[data-testid='evidence-chip-fidelity_ladder']") as HTMLElement).click();
    });
    expect(hits[0].textContent).toContain("Fidelity ladder");

    // valid_window 的补法是换/刷新 run 拿到对侧段——落点是选 run 那一栏。
    await act(async () => {
      (view.querySelector("[data-testid='evidence-chip-valid_window']") as HTMLElement).click();
    });
    expect(hits[1].textContent).toContain("Pick a run");
  });
});

describe("Eval page — W3 fidelity stress slippage (E8)", () => {
  function bpsInput(view: HTMLElement): HTMLInputElement {
    return view.querySelector("[data-testid='fidelity-bps']") as HTMLInputElement;
  }
  function typeInto(input: HTMLInputElement, value: string): void {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("prefills 5 and echoes the assumed bps in the ladder header (L3 is self-describing)", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));

    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    expect(bpsInput(view).value).toBe("5");
    await waitFor(() =>
      expect(view.querySelector("[data-testid='ladder-bps']")!.textContent).toContain("5 bps"));
  });

  it("sends the typed bps on the re-run and re-echoes it", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());

    typeInto(bpsInput(view), "25");
    const btn = buttonByText(view, "Run fidelity ladder");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });

    await waitFor(() => expect(vi.mocked(evalFidelity).mock.calls.length).toBe(2));
    expect(vi.mocked(evalFidelity).mock.calls[1]).toEqual(
      ["run-a", { initial_cash: 1_000, fee_rate: 0.001, slippage_bps: 25 }]);
    await waitFor(() =>
      expect(view.querySelector("[data-testid='ladder-bps']")!.textContent).toContain("25 bps"));
  });

  it("refuses a negative bps: the button locks and no request goes out", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());

    typeInto(bpsInput(view), "-3");
    await waitFor(() =>
      expect(buttonByText(view, "Run fidelity ladder").disabled).toBe(true));
    expect(view.querySelector("[data-testid='fidelity-bps-invalid']")).toBeTruthy();
    await act(async () => {
      buttonByText(view, "Run fidelity ladder").click(); await Promise.resolve(); });
    expect(vi.mocked(evalFidelity).mock.calls.length).toBe(1);
  });

  it("a run switch after typing carries the typed bps into the automatic ladder", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    const view = render(createElement(Eval));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());

    typeInto(bpsInput(view), "9");
    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(vi.mocked(evalFidelity).mock.calls.length).toBe(2));
    expect(vi.mocked(evalFidelity).mock.calls[1]).toEqual(
      ["run-b", { initial_cash: 1_000, fee_rate: 0.001, slippage_bps: 9 }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 审计 B（wave B）—— 证据的作用域与产地 / 进化的窗口前提 / 派生面板的时效 /
// 已付费那一发的结局 / 录制库读数的时刻 / 首取失败与真空的恢复键。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — 审计 B（evidence scoping, evolve window guard, staleness）", () => {
  const tid = (view: HTMLElement, id: string) =>
    view.querySelector(`[data-testid='${id}']`) as HTMLElement | null;
  const clickEl = async (el: Element) => {
    await act(async () => { (el as HTMLElement).click(); await Promise.resolve(); });
  };

  // 实盘会话：LiveParams.to_dict 只有 inst/bar/cash/fee_rate/mode——**没有窗口**，
  // 而它以 completed 落库、常常正是本页的默认选择。
  const LIVE_RUN = {
    run_id: "run-live", status: "completed",
    params: { inst: "BTC-USDT-SWAP", bar: "1m", cash: 10_000, fee_rate: 0.0005, mode: "live" },
    report: { summary: { net_pnl: 2 }, certificate: {}, equity_curve: [] },
  };

  const ABL: AblationReport = {
    arms: [{ arm: "full", run_id: "r1", blueprint_id: "agent_committee__full", bars: 50,
             summary: { net_pnl: 5, max_drawdown: 0.1 }, num_vetoes: 1, num_trades: 2,
             verdict_counts: {} }],
    guardrail_value: null,
  };

  async function withRun(run: Record<string, unknown>, bps = false): Promise<HTMLDivElement> {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: String(run.run_id), status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(run);
    if (bps) {
      vi.mocked(listBlueprints).mockResolvedValue([
        { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    }
    const view = render(createElement(Eval));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    if (bps) {
      await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
      selectInto(blueprintSelect(view)!, "bp-1");
    }
    return view;
  }

  // ── #33：进化对它自己的默认输入（实盘会话）此前 100% 会失败 ──────────────
  it("审计 B：没有窗口的 run —— 进化按钮如实禁用、说清前提，且一发都不发", async () => {
    setLang("en");
    const view = await withRun(LIVE_RUN, true);

    const btn = buttonByText(view, "Evolution genealogy tree");
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toContain("explicit start/end window");
    expect(tid(view, "evolve-needs-window")!.textContent)
      .toContain("live sessions do not carry a window");

    await clickEl(btn);
    // 后端会把这一发诊断成"两个窗口重叠"（None/None 恒重叠），错误里点着用户从没设过
    // 的参数名；live 模式下更糟：报价单在 evolve() 之前就开出来了。
    expect(evolve).not.toHaveBeenCalled();
  });

  it("审计 B：带窗口的 run —— 按钮可点，body 带 70/30 切分，并在按之前回显边界", async () => {
    setLang("en");
    const view = await withRun(RUN_A, true);

    const btn = buttonByText(view, "Evolution genealogy tree");
    expect(btn.disabled).toBe(false);
    expect(tid(view, "evolve-needs-window")).toBeNull();
    // 要买的东西长什么样，按之前就看得见。
    expect(tid(view, "evolve-window-preview")).toBeTruthy();

    await clickEl(btn);
    await waitFor(() => expect(evolve).toHaveBeenCalled());
    const body = vi.mocked(evolve).mock.calls[0][0] as Record<string, unknown>;
    // RUN_A 的窗口是 [0, 100] → 前 70% train、后 30% valid，两段不重叠。
    expect(body).toMatchObject({ train_start_ms: 0, train_end_ms: 70,
                                 valid_start_ms: 71, valid_end_ms: 100 });
  });

  it("审计 B：离线 demo 不受窗口前提影响（它用固定坐标）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-live", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(LIVE_RUN);
    const view = render(createElement(
      RuntimeModeContext.Provider,
      { value: { llmMode: "offline" as RuntimeMode, refresh: () => {} } },
      createElement(Eval)));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());

    // 两个 demo 按钮（消融/进化）都还活着。
    const demoButtons = Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent?.includes("Run offline demo")) as HTMLButtonElement[];
    expect(demoButtons.length).toBe(2);
    expect(demoButtons.every((b) => !b.disabled)).toBe(true);
  });

  // ── #34：没有窗口的 run 的"同窗对比"其实是全量数据集 ─────────────────────
  it("审计 B：window-less run 的基线榜如实声明它跑的是整个数据集", async () => {
    setLang("en");
    const view = await withRun(LIVE_RUN);

    await clickEl(buttonByText(view, "Baseline leaderboard"));
    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    const body = vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
    // 送出去的确实是 None/None（后端据此 iter_candles(inst, bar, None, None)）。
    expect(body.start_ms).toBeUndefined();
    expect(body.end_ms).toBeUndefined();

    await waitFor(() => expect(tid(view, "leaderboard-window-whole-dataset")).toBeTruthy());
    expect(tid(view, "leaderboard-window-whole-dataset")!.textContent)
      .toContain("WHOLE stored dataset");
    expect(tid(view, "board-window")!.textContent).toContain("BTC-USDT-SWAP");
  });

  it("审计 B：带窗口的 run 的榜只报窗口，不出那条警告", async () => {
    setLang("en");
    const view = await withRun(RUN_A);
    await clickEl(buttonByText(view, "Baseline leaderboard"));
    await waitFor(() => expect(tid(view, "board-window")).toBeTruthy());
    expect(tid(view, "leaderboard-window-whole-dataset")).toBeNull();
  });

  // ── #35：派生面板的时效 ──────────────────────────────────────────────────
  it("审计 B：排行榜重试失败后不留上一榜在红字下面（清自己的槽）", async () => {
    setLang("en");
    const view = await withRun(RUN_A);

    await clickEl(buttonByText(view, "Baseline leaderboard"));
    await waitFor(() => expect(view.textContent).toContain("baseline_buy_hold"));

    vi.mocked(evalLeaderboard).mockRejectedValueOnce(new Error("HTTP 500 boom"));
    await clickEl(buttonByText(view, "Baseline leaderboard"));

    await waitFor(() => expect(view.textContent).toContain("HTTP 500 boom"));
    // 旧榜不许留在错误行下面冒充这次请求的结果。
    expect(view.textContent).not.toContain("baseline_buy_hold");
  });

  it("审计 B：换上榜蓝图后旧榜被标为陈旧，数字仍留在屏上", async () => {
    setLang("en");
    const view = await withRun(RUN_A, true);
    // 先以"仅基线"（空 bpSel）跑一榜。
    selectInto(blueprintSelect(view)!, "");
    await clickEl(buttonByText(view, "Baseline leaderboard"));
    await waitFor(() => expect(view.textContent).toContain("baseline_buy_hold"));
    expect(tid(view, "board-stale")).toBeNull();

    selectInto(blueprintSelect(view)!, "bp-1");

    await waitFor(() => expect(tid(view, "board-stale")).toBeTruthy());
    expect(view.textContent).toContain("baseline_buy_hold");   // 证据不删
  });

  it("审计 B：以另一个压力滑点重跑阶梯后，记分卡被标为陈旧（综合分仍在）", async () => {
    setLang("en");
    vi.mocked(evalScorecard).mockResolvedValue({
      composite: 61.25, components: { fidelity: 50 }, weights: { fidelity: 0.2 },
      evidence_coverage: { ratio: 0.6, fidelity_ladder: true },
      generalization_gap: null, in_sample_only: true, train_summary: {}, valid_summary: null,
      fidelity: null, cost: null, ablation: null, notes: [],
    } as unknown as Scorecard);
    const view = await withRun(RUN_A);

    await clickEl(buttonByText(view, "Build scorecard"));
    await waitFor(() => expect(view.textContent).toContain("61.3"));
    expect(tid(view, "scorecard-stale")).toBeNull();

    // 压力滑点 5 → 200，重跑阶梯：卡上的综合分不会重算。
    const bps = tid(view, "fidelity-bps") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(bps, "200");
      bps.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickEl(buttonByText(view, "Run fidelity ladder"));

    await waitFor(() => expect(tid(view, "scorecard-stale")).toBeTruthy());
    expect(view.textContent).toContain("61.3");   // 数字留着，只是不再声称当前
  });

  it("审计 B：重新构建即消掉陈旧标记", async () => {
    setLang("en");
    vi.mocked(evalScorecard).mockResolvedValue({
      composite: 61.25, components: {}, weights: {},
      evidence_coverage: { ratio: 0.6 }, generalization_gap: null, in_sample_only: true,
      train_summary: {}, valid_summary: null, fidelity: null, cost: null, ablation: null,
      notes: [],
    } as unknown as Scorecard);
    const view = await withRun(RUN_A);
    await clickEl(buttonByText(view, "Build scorecard"));
    await waitFor(() => expect(view.textContent).toContain("61.3"));

    const bps = tid(view, "fidelity-bps") as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(bps, "200");
      bps.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await clickEl(buttonByText(view, "Run fidelity ladder"));
    await waitFor(() => expect(tid(view, "scorecard-stale")).toBeTruthy());

    await clickEl(buttonByText(view, "Build scorecard"));
    await waitFor(() => expect(tid(view, "scorecard-stale")).toBeNull());
  });

  // ── #32 / #40：消融证据的产地 ────────────────────────────────────────────
  it("审计 B：离线 demo 的消融表自报是 demo 预设，并在记分卡上留下作用域标记", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockResolvedValue(ABL);
    vi.mocked(evalScorecard).mockResolvedValue({
      composite: 70, components: {}, weights: {},
      evidence_coverage: { ratio: 0.8, ablation: true },
      generalization_gap: null, in_sample_only: true, train_summary: {}, valid_summary: null,
      fidelity: null, cost: null, ablation: {}, notes: [],
    } as unknown as Scorecard);
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(
      RuntimeModeContext.Provider,
      { value: { llmMode: "offline" as RuntimeMode, refresh: () => {} } },
      createElement(Eval)));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());

    // 消融区块的 demo 按钮（第一个）。
    const demoButtons = Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent?.includes("Run offline demo")) as HTMLButtonElement[];
    await clickEl(demoButtons[0]);
    await waitFor(() => expect(tid(view, "ablation-scope-demo")).toBeTruthy());
    expect(tid(view, "ablation-scope")!.textContent).toContain("agent_committee");

    // 按之前就说清楚这一按会带进去什么。
    expect(tid(view, "ablation-slot-chip")!.textContent).toContain("agent_committee");
    expect(tid(view, "ablation-slot-chip")!.textContent).toContain("different blueprint/window");

    await clickEl(buttonByText(view, "Build scorecard"));
    await waitFor(() => expect(tid(view, "ablation-scope-mismatch")).toBeTruthy());
    expect(tid(view, "ablation-scope-mismatch")!.textContent)
      .toContain("blueprint-level evidence");
  });

  it("审计 B：消融跑在这条 run 自己的蓝图与窗口上时，不加任何限定标记", async () => {
    setLang("en");
    vi.mocked(evalAblation).mockResolvedValue(ABL);
    vi.mocked(getBlueprint).mockResolvedValue(
      { id: "bp-1", name: "BP One", nodes: [], edges: [], meta: {} } as never);
    // run 自己的蓝图 = bp-1，窗口 = RUN_A 的 [0, 100]。
    const view = await withRun({ ...RUN_A, blueprint_id: "bp-1" }, true);

    await clickEl(buttonByText(view, "Committee ablation"));
    await waitFor(() => expect(tid(view, "ablation-scope")).toBeTruthy());

    expect(tid(view, "ablation-scope-demo")).toBeNull();
    expect(tid(view, "ablation-slot-chip")!.textContent)
      .toContain("same blueprint and window");
    expect(tid(view, "ablation-scope-mismatch")).toBeNull();
  });

  it("审计 B：没有消融时槽位如实说「无」（记分卡将缺这一维）", async () => {
    setLang("en");
    const view = await withRun(RUN_A);
    expect(tid(view, "ablation-slot-chip")!.textContent).toContain("none");
  });

  // ── #41：录制库读数的时刻与重取键 ───────────────────────────────────────
  it("审计 B：录制库卡带读数时刻，重取键真的再读一次并更新总数", async () => {
    setLang("en");
    vi.mocked(getRecordingsSummary)
      .mockResolvedValueOnce({ total: 42, by_model: { "spark-x1": 42 },
                               db_path_basename: "llm_calls.sqlite" })
      .mockResolvedValueOnce({ total: 57, by_model: { "spark-x1": 57 },
                               db_path_basename: "llm_calls.sqlite" });
    const view = await withRun(RUN_A);

    await waitFor(() => expect(tid(view, "recordings-total")!.textContent).toContain("42"));
    expect(tid(view, "recordings-asof")).toBeTruthy();

    await clickEl(tid(view, "recordings-refresh")!);

    await waitFor(() => expect(tid(view, "recordings-total")!.textContent).toContain("57"));
    expect(vi.mocked(getRecordingsSummary).mock.calls.length).toBe(2);
  });

  it("审计 B：重取失败时旧数与它**原来的**时刻一起留着，只多一行错误", async () => {
    setLang("en");
    vi.mocked(getRecordingsSummary)
      .mockResolvedValueOnce({ total: 42, by_model: {}, db_path_basename: "llm_calls.sqlite" })
      .mockRejectedValueOnce(new Error("HTTP 500"));
    const view = await withRun(RUN_A);
    await waitFor(() => expect(tid(view, "recordings-total")!.textContent).toContain("42"));
    const asOf = tid(view, "recordings-asof")!.textContent;

    await clickEl(tid(view, "recordings-refresh")!);

    await waitFor(() => expect(tid(view, "recordings-error")).toBeTruthy());
    // 绝不给一份旧数盖一个新时间。
    expect(tid(view, "recordings-total")!.textContent).toContain("42");
    expect(tid(view, "recordings-asof")!.textContent).toBe(asOf);
  });

  // ── wave C 的镜像：首取失败/真空的恢复键 + 过期 ?run= banner ─────────────
  it("审计 B：运行列表首取失败时给一颗重试键（此前只有一屏红字）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockRejectedValueOnce(new Error("HTTP 500"))
      .mockResolvedValueOnce([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));
    await waitFor(() => expect(tid(view, "retry-runs")).toBeTruthy());

    await clickEl(tid(view, "retry-runs")!);

    await waitFor(() => expect(tid(view, "retry-runs")).toBeNull());
    expect(view.textContent).toContain("Fidelity ladder");
  });

  it("审计 B：真空态也有恢复键（新机器上跑完第一发回测后点它即可）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));
    await waitFor(() => expect(tid(view, "retry-runs")).toBeTruthy());

    await clickEl(tid(view, "retry-runs")!);

    await waitFor(() => expect(tid(view, "retry-runs")).toBeNull());
  });

  it("审计 B：手动选一条 run 就撤下那条过期的 ?run= 回退提示", async () => {
    setLang("en");
    location.hash = "#/eval?run=ghost-run";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    const view = render(createElement(Eval));
    await waitFor(() => expect(view.textContent).toContain("ghost-run"));

    selectInto(view.querySelector("select")!, "run-b");

    await waitFor(() => expect(view.textContent).not.toContain("ghost-run"));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 审计 B（#36 / wave C item 65）——一发**已付费**的授权运行，在它烧完之前用户换了
// run：.finally 照 burn 号收尾是对的，但 .then/.catch 都在归属闸门前掉头返回，于是
// 那一发既不画表、也不报错、屏上一个字都没有。归属闸门必须留着，结局必须说出来。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — 审计 B（paid burn outcome survives a run switch）", () => {
  const ESTIMATE = {
    llm_calls: 312,
    est_input_tokens: { floor: 124_000, ceiling: 486_000 },
    est_wall_seconds: { floor: 480, ceiling: 1_920 },
    basis: "3 arms x 104 committee bars",
  };
  const AUTH_MESSAGE = "This evaluation needs live LLM calls; authorize it to spend real quota.";
  const authRefusal = (estimate: unknown = ESTIMATE, message = AUTH_MESSAGE) =>
    Object.assign(new Error(message), {
      status: 409,
      body: JSON.stringify({ detail: { error: "authorization_required", message, estimate } }),
    });
  const ABLATION: AblationReport = {
    arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 104,
             summary: { net_pnl: 5 }, num_vetoes: 2, num_trades: 3, verdict_counts: {} }],
    guardrail_value: null,
  };
  const tid = (view: HTMLElement, id: string) =>
    view.querySelector(`[data-testid='${id}']`) as HTMLElement | null;

  /** run-a 上点起一发已签字、仍在燃烧的授权跑；列表里另有 run-b 可切过去。 */
  async function burning(kind: "ablation" | "evolve"): Promise<{
    view: HTMLDivElement; release: (v: unknown) => void; reject: (e: unknown) => void;
  }> {
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    vi.mocked(listBlueprints).mockResolvedValue([
      { id: "bp-1", name: "BP One", meta: {}, source: "preset" }]);
    let release: ((v: never) => void) | undefined;
    let reject: ((e: unknown) => void) | undefined;
    // 两个端点的返回类型不同——各自单独挂桩，别为了共用一行把类型糊成 union。
    if (kind === "ablation") {
      vi.mocked(evalAblation).mockRejectedValueOnce(authRefusal())
        .mockImplementationOnce(() => new Promise((res, rej) => {
          release = res as (v: never) => void; reject = rej; }));
    } else {
      vi.mocked(evolve).mockRejectedValueOnce(authRefusal())
        .mockImplementationOnce(() => new Promise((res, rej) => {
          release = res as (v: never) => void; reject = rej; }));
    }
    const view = render(createElement(
      RuntimeModeContext.Provider,
      { value: { llmMode: "live" as RuntimeMode, refresh: () => {} } },
      createElement(Eval)));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-a", expect.anything()));
    await waitFor(() => expect(blueprintSelect(view)).toBeTruthy());
    selectInto(blueprintSelect(view)!, "bp-1");
    const label = kind === "ablation" ? "Committee ablation" : "Evolution genealogy tree";
    const btn = buttonByText(view, label);
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(tid(view, `${kind}-auth`)).toBeTruthy());
    await act(async () => {
      (tid(view, `${kind}-auth-confirm`) as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await waitFor(() => expect(tid(view, `${kind}-auth-running`)).toBeTruthy());
    return { view, release: (v) => release?.(v as never), reject: (e) => reject?.(e) };
  }

  async function switchToRunB(view: HTMLElement): Promise<void> {
    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(evalFidelity).toHaveBeenCalledWith("run-b", expect.anything()));
  }

  it("审计 B：换 run 之后跑完的授权消融，屏上说得出它跑完了、并点名是为哪条 run 报的价", async () => {
    setLang("en");
    const { view, release } = await burning("ablation");
    await switchToRunB(view);

    await act(async () => { release(ABLATION); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    // 结局：说出来（此前这里什么都没有）。
    await waitFor(() => expect(tid(view, "burn-outcome")).toBeTruthy());
    expect(tid(view, "burn-outcome")!.textContent).toContain("authorized run finished");
    expect(tid(view, "burn-outcome")!.textContent).toContain("quoted for run");
    // 归属闸门原样保留：run-a 的表绝不画在 run-b 名下（既有断言，行为不变）。
    expect(view.textContent).not.toContain("Guardrail value");
    // 生命周期照 burn 号收尾（既有断言）。
    expect(tid(view, "ablation-auth-running")).toBeNull();
  });

  it("审计 B：换 run 之后失败的授权消融，失败原因不再被静默吞掉", async () => {
    setLang("en");
    const { view, reject } = await burning("ablation");
    await switchToRunB(view);

    await act(async () => {
      reject(Object.assign(new Error("over the cap"), {
        status: 422, body: JSON.stringify({ detail: { message: "over the cap" } }) }));
      await Promise.resolve();
    });
    await act(async () => { await Promise.resolve(); });

    await waitFor(() => expect(tid(view, "burn-outcome")).toBeTruthy());
    expect(tid(view, "burn-outcome")!.textContent).toContain("authorized run failed");
    expect(tid(view, "burn-outcome")!.textContent).toContain("over the cap");
  });

  it("审计 B：进化侧同理（两个重型区块各自的结局都要说）", async () => {
    setLang("en");
    const { view, release } = await burning("evolve");
    await switchToRunB(view);

    await act(async () => { release({ nodes: [], winner: {}, param_only: true,
                                      population: 2, generations: 2 }); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    await waitFor(() => expect(tid(view, "burn-outcome")).toBeTruthy());
    expect(tid(view, "burn-outcome")!.textContent).toContain("authorized run finished");
  });

  it("审计 B：重新报价（409）不是终局——不写结局提示行", async () => {
    setLang("en");
    const { view, reject } = await burning("ablation");
    await switchToRunB(view);

    await act(async () => { reject(authRefusal({ ...ESTIMATE, llm_calls: 947 },
                                               "the data changed")); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(tid(view, "burn-outcome")).toBeNull();
  });

  it("审计 B：结局提示行可以撤下（它是通知，不是常驻状态）", async () => {
    setLang("en");
    const { view, release } = await burning("ablation");
    await switchToRunB(view);
    await act(async () => { release(ABLATION); await Promise.resolve(); });
    await waitFor(() => expect(tid(view, "burn-outcome")).toBeTruthy());

    await act(async () => {
      (tid(view, "burn-outcome-dismiss") as HTMLButtonElement).click();
      await Promise.resolve();
    });

    expect(tid(view, "burn-outcome")).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 审计 B（#38）——胜者的**训练侧**成交数。lab.py 的 fitness_of 在 num_trades==0 时
// 返回 0.0（既定设计，test_evolve 有钉），于是"从未开过一单"与"交易到刚好打平"在
// train fitness 0.00 这个数字上完全一样——而一个从未成交的个体能靠这个 0.0 赢下选择
// 并被加冕。winner.train_summary 早就带着 num_trades，只是渲染在哪儿都没有。
// ─────────────────────────────────────────────────────────────────────────────
describe("Eval page — 审计 B（winner train trades disambiguate 0.00）", () => {
  const LOOM = {
    id: "seed_bp", name: "Seed BP", schema_version: 1,
    nodes: [{ id: "feed", type: "candle_feed", params: {} }], edges: [], meta: {},
  };
  const genealogyWith = (trainTrades: number): Genealogy => ({
    nodes: [
      { id: "g0_seed", gen: 0, parent_id: null, mutation_summary: "seed", fitness: 0,
        compile_status: "ok", blueprint_json: LOOM, survived: true, error: null },
      { id: "g1_c0", gen: 1, parent_id: "g0_seed", mutation_summary: "period 12→34",
        fitness: 0, compile_status: "ok", blueprint_json: LOOM, survived: true, error: null },
    ],
    winner: { id: "g1_c0", train_fitness: 0, valid_fitness: 0, generalization_gap: 0,
              train_summary: { num_trades: trainTrades }, valid_summary: { num_trades: 1 } },
    param_only: true, population: 2, generations: 2,
  });

  const evolveDemo = (view: HTMLElement) =>
    Array.from(view.querySelectorAll("button"))
      .filter((b) => b.textContent === "▶ Run offline demo")[1] as HTMLButtonElement;

  async function withGenealogy(g: Genealogy): Promise<HTMLDivElement> {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(evolve).mockResolvedValue(g);
    const view = render(offlineEval());
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    await act(async () => { evolveDemo(view).click(); await Promise.resolve(); });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='winner-train-trades']")).toBeTruthy());
    return view;
  }

  it("prints the winner's train trade count beside train fitness 0.00", async () => {
    setLang("en");
    const view = await withGenealogy(genealogyWith(5));
    const span = view.querySelector("[data-testid='winner-train-trades']")!;
    expect(span.textContent).toContain("Train trades");
    expect(span.textContent).toContain("5");
    // 有成交的 0.00 是"打平"——中性色。
    expect(span.querySelector(".text-loom-amber")).toBeNull();
  });

  it("tints a zero train-trade count amber so 0.00 reads as no-evidence, not break-even", async () => {
    setLang("en");
    const view = await withGenealogy(genealogyWith(0));
    const span = view.querySelector("[data-testid='winner-train-trades']")!;
    expect(span.textContent).toContain("0");
    expect(span.querySelector(".text-loom-amber")).toBeTruthy();
  });

  it("localizes the label", async () => {
    // demo 按钮的文案本身随语言变——先用 en 把谱系拿到手，再翻语言看这一个标签。
    setLang("en");
    const view = await withGenealogy(genealogyWith(0));
    act(() => { setLang("zh"); });
    expect(view.querySelector("[data-testid='winner-train-trades']")!.textContent)
      .toContain("训练成交");
  });
});

// ── 裁定 E·id42：已落库 run 的那一行由**后端**建（契约对齐） ────────────────────────
// 洞：这一页整个围着一条 run 建起来，而排行榜从不把那条 run 送上榜。用户得到三条基线，
// 想知道"我这一发打不打得过它们"就必须知道自己的蓝图在画廊里、选中它、再付一次重跑的钱
// ——而那是**另一条 run**（另一个 run_id、无分割配对、无落库成交），LLM 蓝图还常常直接
// 撞 409/replay-miss 根本跑不成。
//
// 前端此前那份"本地拼一行 + 本地判不一致 + 本地排名例外"已删除：同一个映射不留两份实现，
// 且不可比的判定必须走后端那条会**拒收**的路（一行用别的窗口量出来的 return_pct 混进同
// 一次 sort，是假排名不是带警告的对照）。这里锁的是请求字段、槽位归属、以及每一种拒收
// 理由的诚实呈现。
describe("Eval page — 落库 run 上榜的请求字段（裁定 E·id42）", () => {
  async function clickBoard(view: HTMLElement) {
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    return vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
  }

  it("completed 回测 run：送 stored_run_id，不送 valid 槽（本榜无验证窗）", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const body = await clickBoard(render(createElement(Eval)));
    expect(body.stored_run_id).toBe("run-a");
    // 契约：没有验证窗时给 valid 槽是 422
    expect(body).not.toHaveProperty("stored_valid_run_id");
    // 行名刻意不送——后端缺省取该 run 自己的 label
    expect(body).not.toHaveProperty("stored_run_name");
  });

  it("实盘会话不送（它永远不能上榜）——三条免费基线因此照旧可达", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "live-1", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue({
      run_id: "live-1", status: "completed",
      params: { inst: "SOL-USDT-SWAP", bar: "1m", cash: 1_000, fee_rate: 0.001, mode: "live" },
      report: { summary: { net_pnl: 5 }, certificate: {}, equity_curve: [] },
    });
    const body = await clickBoard(render(createElement(Eval)));
    expect(body).not.toHaveProperty("stored_run_id");
    expect(body).toMatchObject({ inst: "SOL-USDT-SWAP", bar: "1m" });   // 基线照跑
  });

  it("halted / stopped 的 run 不送（它的报告是窗口前缀，不是跑满全窗的量）", async () => {
    setLang("en");
    for (const status of ["halted", "stopped"]) {
      vi.mocked(evalLeaderboard).mockClear();
      vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-h", status }]);
      vi.mocked(getRun).mockResolvedValue({ ...RUN_A, run_id: "run-h", status });
      const body = await clickBoard(render(createElement(Eval)));
      expect(body, status).not.toHaveProperty("stored_run_id");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("分割配对：train 槽给训练段那条，valid 槽给验证段那条（槽位与两个窗口同构）", async () => {
    setLang("en");
    const TRAIN_P = { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 50,
                      cash: 1_000, fee_rate: 0.001, split_role: "train", split_group: "g1" };
    const VALID_P = { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 50, end_ms: 100,
                      cash: 1_000, fee_rate: 0.001, split_role: "valid", split_group: "g1" };
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-valid", status: "completed", params: VALID_P },
      { run_id: "run-train", status: "completed", params: TRAIN_P },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => (
      id === "run-train"
        ? { run_id: "run-train", status: "completed", params: TRAIN_P,
            report: { summary: { net_pnl: 1 }, certificate: {} } }
        : { run_id: "run-valid", status: "completed", params: VALID_P,
            report: { summary: { net_pnl: 9 }, certificate: {} } }));
    const body = await clickBoard(render(createElement(Eval)));
    // 选中的是验证段（默认挑最新 completed）→ train 槽必须是**兄弟**那条
    expect(body.stored_run_id).toBe("run-train");
    expect(body.stored_valid_run_id).toBe("run-valid");
    expect(body.valid_start_ms).toBe(50);
  });
});

describe("Eval page — 后端拒收已落库行时的诚实呈现（裁定 E·id42）", () => {
  const rejection = (status: number, detail: unknown) =>
    Object.assign(new Error("rejected"),
                  { status, body: JSON.stringify({ detail }) });

  // `stored` 的值刻意与 RUN_A 自己的参数**都不相同**（RUN_A: end_ms 100 / cash 1000）。
  // 这一点是这组用例能立住的关键：重发若没有真的用后端交回的 stored 值，body 就会落回
  // 由 run 参数推出来的那一份（end_ms 100 / initial_cash 1000），断言当场失败。
  // 同时覆盖字段改名：run 侧叫 `cash`，请求侧叫 `initial_cash`。
  const MISMATCH = {
    error: "stored_run_mismatch",
    message: "the stored run does not match this board's coordinates (cash, end_ms), so its "
             + "numbers are not comparable with rows computed on this window — nothing was run.",
    mismatches: [{ field: "end_ms", slot: "train", stored: 999, requested: 100 },
                 { field: "cash", slot: "train", stored: 2_000, requested: 1_000 }],
    stored_run_id: "run-a",
  };

  async function boardWithError(err: unknown) {
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    vi.mocked(evalLeaderboard).mockRejectedValueOnce(err);
    const view = render(createElement(Eval));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() =>
      expect(view.querySelector("[data-testid='board-stored-rejection']")).toBeTruthy());
    return view;
  }

  it("坐标不符：逐项列出 该run的值 vs 本榜请求的值，并端出后端那句解释", async () => {
    setLang("en");
    const view = await boardWithError(rejection(422, MISMATCH));
    const panel = view.querySelector("[data-testid='board-stored-rejection']")!;
    expect(panel.textContent).toContain("nothing was run");
    const table = view.querySelector("[data-testid='board-mismatch-table']")!;
    expect(table.textContent).toContain("end_ms");
    expect(table.textContent).toContain("train");
    expect(table.textContent).toContain("999");     // stored（该 run 的值）
    expect(table.textContent).toContain("100");     // requested（本榜请求的值）
    expect(table.textContent).toContain("cash");
    // 拒收不是失败：不走红色错误行
    expect(panel.className).toContain("loom-amber");
  });

  it("可消除的不符 → 给'把坐标调回该 run 自己的'，且重发真的用后端交回的 stored 值", async () => {
    setLang("en");
    const view = await boardWithError(rejection(422, MISMATCH));
    const reset = view.querySelector("[data-testid='board-reset-to-run']") as HTMLButtonElement;
    expect(reset).toBeTruthy();

    vi.mocked(evalLeaderboard).mockClear();
    await act(async () => { reset.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    const body = vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
    // 后端说的那条 run 的值——不是由 run 参数推出来的那一份（那会是 100 / 1000）
    expect(body.end_ms).toBe(999);
    expect(body.initial_cash).toBe(2_000);          // cash → initial_cash 改名
    expect(body.stored_run_id).toBe("run-a");       // 这一行仍然请上榜
  });

  it("消不掉的不符（slippage_bps / mode / status）不给那个按钮——点了也没用比不给更糟", async () => {
    setLang("en");
    for (const field of ["slippage_bps", "mode", "status"]) {
      const view = await boardWithError(rejection(422, {
        ...MISMATCH,
        mismatches: [{ field, slot: "train", stored: 5, requested: 0 }],
      }));
      expect(view.querySelector("[data-testid='board-reset-to-run']"), field).toBeNull();
      // 但永远给得出的那条出路必须在
      expect(view.querySelector("[data-testid='board-retry-without-stored']"), field).toBeTruthy();
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("'不带这一行重跑'真的把 stored_run_id 摘掉（三条基线因此拿得回来）", async () => {
    setLang("en");
    const view = await boardWithError(rejection(422, MISMATCH));
    vi.mocked(evalLeaderboard).mockClear();
    const retry = view
      .querySelector("[data-testid='board-retry-without-stored']") as HTMLButtonElement;
    await act(async () => { retry.click(); await Promise.resolve(); });
    await waitFor(() => expect(evalLeaderboard).toHaveBeenCalled());
    const body = vi.mocked(evalLeaderboard).mock.calls[0][0] as Record<string, unknown>;
    expect(body).not.toHaveProperty("stored_run_id");
    expect(body).not.toHaveProperty("stored_valid_run_id");
    // 重发成功后拒收面板撤下（它描述的是上一发）
    await waitFor(() =>
      expect(view.querySelector("[data-testid='board-stored-rejection']")).toBeNull());
  });

  it("缺配对兄弟 / 给了 valid 槽却没有验证窗：各自端出后端的解释", async () => {
    setLang("en");
    for (const error of ["stored_run_needs_valid_sibling", "stored_valid_run_without_window"]) {
      const view = await boardWithError(rejection(422, {
        error, message: `explain ${error}`, stored_run_id: "run-a" }));
      expect(view.querySelector("[data-testid='board-stored-rejection']")!.textContent)
        .toContain(`explain ${error}`);
      // 这两种没有 mismatch 表可列
      expect(view.querySelector("[data-testid='board-mismatch-table']")).toBeNull();
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("404 / 409（纯字符串 detail）也走拒收面板，不当成一次红色失败", async () => {
    setLang("en");
    for (const [status, detail] of [
      [404, "stored run 'run-a' not found"],
      [409, "stored run 'run-a' has status 'running' with no recorded report"],
    ] as [number, string][]) {
      const view = await boardWithError(rejection(status, detail));
      expect(view.querySelector("[data-testid='board-stored-rejection']")!.textContent)
        .toContain("stored run");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("与已落库行无关的失败照旧走红色错误行（不冒领别人的 422）", async () => {
    setLang("en");
    const view = await (async () => {
      vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
      vi.mocked(getRun).mockResolvedValue(RUN_A);
      vi.mocked(evalLeaderboard).mockRejectedValueOnce(rejection(422, {
        error: "replay_miss", message: "offline replay miss" }));
      const v = render(createElement(Eval));
      await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
      const btn = buttonByText(v, "Baseline leaderboard");
      await waitFor(() => expect(btn.disabled).toBe(false));
      await act(async () => { btn.click(); await Promise.resolve(); });
      return v;
    })();
    await waitFor(() => expect(view.textContent).toContain("offline replay miss"));
    expect(view.querySelector("[data-testid='board-stored-rejection']")).toBeNull();
  });

  it("榜的说明不再承诺本区块并不执行的对比", async () => {
    setLang("en");
    vi.mocked(listRuns).mockResolvedValue([{ run_id: "run-a", status: "completed" }]);
    vi.mocked(getRun).mockResolvedValue(RUN_A);
    const view = render(createElement(Eval));
    await waitFor(() => expect(evalFidelity).toHaveBeenCalled());
    const btn = buttonByText(view, "Baseline leaderboard");
    await waitFor(() => expect(btn.disabled).toBe(false));
    await act(async () => { btn.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.querySelector("[data-testid='board-row']")).toBeTruthy());
    expect(view.textContent).not.toContain("The blueprint must beat brainless baselines");
    expect(view.textContent).toContain("Computes brainless baselines now");
  });
});

// ── 裁定 E·id50（option A）：Eval 与 Terminal 在**同一次改动**里一起写 URL ────────────
// 只改一页会让两个并列的证据面对同一个 ?run= 给出两套语义。
describe("Eval page — 选择即 URL（裁定 E·id50）", () => {
  it("在选择器里挑一条 run，#/eval?run= 随即指向它", async () => {
    setLang("en");
    location.hash = "#/eval?run=run-a";
    vi.mocked(listRuns).mockResolvedValue([
      { run_id: "run-a", status: "completed" },
      { run_id: "run-b", status: "completed" },
    ]);
    vi.mocked(getRun).mockImplementation(async (id: string) => ({ ...RUN_A, run_id: id }));
    const view = render(createElement(Eval));
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-a"));

    selectInto(view.querySelector("select")!, "run-b");
    await waitFor(() => expect(getRun).toHaveBeenCalledWith("run-b"));
    // 路由前缀是 #/eval（不是 Terminal 的那个）——两页各写自己的
    expect(location.hash).toBe("#/eval?run=run-b");
    location.hash = "";
  });
});
