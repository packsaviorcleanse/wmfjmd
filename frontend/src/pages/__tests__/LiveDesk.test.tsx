import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import LiveDesk, { liveInitialConfig } from "../LiveDesk";
import { setLang } from "../../lib/i18n";
import { RuntimeModeContext } from "../../lib/runtimeModeContext";
import type { RuntimeMode } from "../../lib/api";
import type { Loom, NodeDef } from "../../lib/loom";

vi.mock("../../components/CandleChart", () => ({
  default: ({ candles }: { candles: unknown[] }) =>
    createElement("div", { "data-testid": "live-candles", "data-count": candles.length }),
}));
vi.mock("../../components/EquityChart", () => ({
  default: ({ curve }: { curve: unknown[] }) =>
    createElement("div", { "data-testid": "live-equity", "data-count": curve.length }),
}));
vi.mock("@xyflow/react", () => ({
  ReactFlow: ({ nodes }: { nodes: { id: string }[] }) =>
    createElement("div", { "data-testid": "live-flow" }, nodes.map((node) => node.id).join(",")),
  Background: () => createElement("div", null),
  Controls: () => createElement("div", null),
}));

const mocks = vi.hoisted(() => {
  const nodeDefs: NodeDef[] = [
    { type: "candle_feed", category: "data", inputs: {}, outputs: { out: "candle" }, params: {}, cost: {}, title: "Candle Feed", description: "", icon: "" },
    { type: "committee", category: "decision", inputs: { candle: "candle" }, outputs: { signal: "signal" }, params: {}, cost: {}, title: "Committee", description: "", icon: "" },
    { type: "risk_gate", category: "risk", inputs: { signal: "signal" }, outputs: { stamped: "risk_stamped_signal" }, params: {}, cost: {}, title: "Risk Gate", description: "", icon: "" },
    { type: "execute_order", category: "execution", inputs: { signal: "risk_stamped_signal" }, outputs: {}, params: {}, cost: {}, title: "Execute Order", description: "", icon: "" },
  ];
  const blueprint: Loom = {
    id: "agent_committee_v1",
    name: "Agent Committee",
    nodes: [
      { id: "feed", type: "candle_feed", params: {} },
      { id: "committee", type: "committee", params: {} },
      { id: "risk", type: "risk_gate", params: {} },
      { id: "exec", type: "execute_order", params: {} },
    ],
    edges: [],
    meta: {
      run_defaults: { inst: "SOL-USDT-SWAP", bar: "1m" },
      positions: {
        feed: { x: 0, y: 0 },
        committee: { x: 240, y: 0 },
        risk: { x: 480, y: 0 },
        exec: { x: 720, y: 0 },
      },
      gateProtocol: {
        steps: [
          { id: "market", title: { en: "Market Snapshot" }, body: { en: "candles" }, nodes: ["feed"] },
          { id: "diagnosis", title: { en: "Diagnosis" }, body: { en: "committee" }, nodes: ["committee"] },
          { id: "risk", title: { en: "RiskGate" }, body: { en: "stamp" }, nodes: ["risk"] },
        ],
      },
    },
  };
  // same graph, but the decision node is pa_agent (which narrates itself)
  const paBlueprint: Loom = {
    ...blueprint,
    id: "augur_v1",
    name: "PA Agent",
    nodes: blueprint.nodes.map((n) => (n.id === "committee" ? { ...n, type: "pa_agent" } : n)),
  };
  // 编译证书默认包含 llm_calls_per_bar>0（该蓝图要用 LLM）——FOLD 1 的确定性用例会
  // 换成 0 次/bar。做成可引用的 mock（对齐 getRun 的写法），afterEach 复位默认。
  const defaultCompile = {
    ok: true, errors: [] as { node_id?: string; message: string }[],
    certificate: { llm_calls_per_bar: 2, daily_token_ceiling: 1_179_648,
                   worst_latency_class: "llm", deterministic_ratio: 0.875 },
    order: ["feed", "committee", "risk", "exec"],
  };
  return {
    nodeDefs,
    blueprint,
    committeeBlueprint: blueprint,
    paBlueprint,
    defaultCompile,
    compileLoom: vi.fn(async () => defaultCompile),
    getStatus: vi.fn(async () => ({ llm_mode: "live", model: "test-live-model" })),
    startLive: vi.fn(async (_body: Record<string, unknown>) =>
      ({ session_id: "live-session-1", run_id: "live-session-1" })),
    stopLive: vi.fn(async (_sessionId: string) =>
      ({ session_id: "live-session-1", status: "stopping" })),
    // 裁定 C先③：孤儿会话横幅在挂载与启动时都拉一次运行列表。默认空表——绝大多数
    // 用例里"没有别处在跑的会话"，横幅整块不渲染，既有断言逐字不变。
    listRuns: vi.fn(async () => [] as Record<string, unknown>[]),
    // 默认「仍在跑」：断连裁定（Round 2）会 getRun 校验——非 running 会被映射成
    // 诚实终态，缺 status 的默认 mock 会让断连用例误落终态分支。
    getRun: vi.fn(async (_id: string) => ({ status: "running", report: { fills: [], equity_curve: [] } })),
    // L3：分析历史回填（非流式挂载时才取）。默认空——多数用例不关心。
    getLiveAnalysis: vi.fn(async (_sid: string) => [] as Record<string, unknown>[]),
    fetchLiveCandles: vi.fn(async () => [
      { ts: 120_000, open: 2, high: 3, low: 1.5, close: 2.6, volume: 12 },
      { ts: 180_000, open: 2.6, high: 2.8, low: 2.1, close: 2.2, volume: 16 },
    ]),
    getCandles: vi.fn(async () => [
      { ts: 0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
      { ts: 60_000, open: 1.5, high: 2.5, low: 1, close: 2, volume: 11 },
    ]),
    socket: { send: vi.fn(), close: vi.fn() },
    socketCallback: undefined as undefined | ((ev: Record<string, unknown>) => void),
    socketCloseCallback: undefined as undefined | (() => void),
    lastLiveSocketId: undefined as undefined | string,
  };
});

vi.mock("../../lib/api", () => ({
  getNodes: vi.fn(async () => mocks.nodeDefs),
  listBlueprints: vi.fn(async () => [
    { id: "agent_committee_v1", name: "Agent Committee", meta: {}, source: "builtin" },
  ]),
  getBlueprint: vi.fn(async () => mocks.blueprint),
  getMarketCatalog: vi.fn(async () => [
    { inst: "SOL-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 120_000, count: 3 },
  ]),
  getCandles: mocks.getCandles,
  fetchLiveCandles: mocks.fetchLiveCandles,
  getStatus: mocks.getStatus,
  compileLoom: mocks.compileLoom,
  startLive: mocks.startLive,
  stopLive: mocks.stopLive,
  listRuns: mocks.listRuns,
  getRun: mocks.getRun,
  getLiveAnalysis: mocks.getLiveAnalysis,
  getTrace: vi.fn(async () => []),
  // T6：分析侧栏的引用徽章现在可点开（共享 CitationChips）——点开才取，
  // 但桩必须在，否则一次点击就会打到真 fetch 上。
  getKnowledgeDoc: vi.fn(async (id: string) => ({ id, title: id, text: `${id} body` })),
}));
vi.mock("../../lib/ws", () => ({
  openLiveSocket: vi.fn((runId: string, cb: (ev: Record<string, unknown>) => void,
                         onClose?: () => void) => {
    mocks.lastLiveSocketId = runId;
    mocks.socketCallback = cb;
    mocks.socketCloseCallback = onClose;
    return mocks.socket;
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

// App 提供运行模式 context（Round 2）：LiveDesk 消费它而非自拉 getStatus。
// 无 provider 的裸渲染 = llmMode null（「正在检查」预检卡，不阻塞启动）。
function deskWithMode(mode: RuntimeMode | null): ReactElement {
  return createElement(
    RuntimeModeContext.Provider,
    { value: { llmMode: mode, refresh: () => {} } },
    createElement(LiveDesk),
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

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  localStorage.clear();               // 续跑 key 不得泄漏到别的用例
  mocks.blueprint = mocks.committeeBlueprint;
  mocks.startLive.mockClear();
  // stopLive / listRuns 的**实现**也要还原，不只清调用记录（与下面 getRun /
  // compileLoom 同一条纪律）。裁定 F·id5 与 C先③ 的用例是本文件里第一批覆写它们
  // 实现的——只 mockClear 会把 "throw network_unreachable" 之类漏给后面的用例，
  // 那种泄漏表现成"停止按钮怎么都不显示正在停止"，极难归因。
  mocks.stopLive.mockClear();
  mocks.stopLive.mockImplementation(async (_sessionId: string) =>
    ({ session_id: "live-session-1", status: "stopping" }));
  mocks.listRuns.mockClear();
  mocks.listRuns.mockImplementation(async () => []);
  mocks.getStatus.mockClear();
  mocks.getCandles.mockClear();
  mocks.fetchLiveCandles.mockClear();
  mocks.getRun.mockClear();
  mocks.getRun.mockImplementation(async (_id: string) => ({ status: "running", report: { fills: [], equity_curve: [] } }));
  mocks.getLiveAnalysis.mockClear();
  mocks.getLiveAnalysis.mockImplementation(async (_sid: string) => []);
  mocks.compileLoom.mockClear();
  mocks.compileLoom.mockImplementation(async () => mocks.defaultCompile);
  mocks.socket.send.mockClear();
  mocks.socket.close.mockClear();
  mocks.socketCallback = undefined;
  mocks.socketCloseCallback = undefined;
  mocks.lastLiveSocketId = undefined;
  setLang("zh");
});

describe("liveInitialConfig 预填权威链（①b）", () => {
  const loomWith = (feedInst?: string, defaultInst?: string): Loom => ({
    id: "x", name: "x",
    nodes: [{ id: "feed", type: "candle_feed",
              params: feedInst ? { inst: feedInst } : {} }],
    edges: [],
    meta: defaultInst ? { run_defaults: { inst: defaultInst, bar: "5m" } } : {},
  });

  it("meta.run_defaults 赢过 feed params（与 RunInfo 权威链一致）", () => {
    const cfg = liveInitialConfig(loomWith("ETH-USDT-SWAP", "SOL-USDT-SWAP"));
    expect(cfg.inst).toBe("SOL-USDT-SWAP");
  });

  it("无 run_defaults 时回退 feed params，再回退占位默认", () => {
    expect(liveInitialConfig(loomWith("ETH-USDT-SWAP")).inst).toBe("ETH-USDT-SWAP");
    expect(liveInitialConfig(loomWith()).inst).toBe("BTC-USDT-SWAP");
  });

  it("用户已改过的 inst 永远不被预填覆盖", () => {
    const current = { ...liveInitialConfig(loomWith()), inst: "DOGE-USDT-SWAP" };
    expect(liveInitialConfig(loomWith("ETH", "SOL"), current).inst).toBe("DOGE-USDT-SWAP");
  });

  it("bar 与 inst 同链：run_defaults.bar > feed.params.bar > 默认（终审补漏）", () => {
    const loom: Loom = {
      id: "x", name: "x",
      nodes: [{ id: "feed", type: "candle_feed", params: { bar: "15m" } }],
      edges: [],
      meta: { run_defaults: { inst: "SOL-USDT-SWAP", bar: "1m" } },
    };
    expect(liveInitialConfig(loom).bar).toBe("1m");            // run_defaults 赢
    const noDefaults: Loom = { ...loom, meta: {} };
    expect(liveInitialConfig(noDefaults).bar).toBe("15m");     // 回退 feed params
    // 用户改过的 bar 不被预填覆盖
    const current = { ...liveInitialConfig(loom), bar: "4H" };
    expect(liveInitialConfig(loom, current).bar).toBe("4H");
  });
});

describe("LiveDesk", () => {
  it("loads a blueprint, shows live market controls, and starts a paper-live run", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Agent Desk"));
    expect(view.textContent).toContain("Agent Committee");
    expect(view.textContent).toContain("SOL-USDT-SWAP");
    expect(view.textContent).toContain("Market Snapshot");
    const blueprintTab = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Blueprint"));
    await act(async () => {
      blueprintTab!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(view.querySelector("[data-testid='live-flow']")?.textContent).toContain("committee");
    expect(mocks.startLive).not.toHaveBeenCalled();

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    expect(start).toBeTruthy();

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(mocks.startLive).toHaveBeenCalledTimes(1);
    expect(mocks.startLive.mock.calls[0][0]).toMatchObject({
      blueprint: expect.objectContaining({ id: "agent_committee_v1" }),
      inst: "SOL-USDT-SWAP",
      bar: "1m",           // ①b：bar 预填跟随 meta.run_defaults（mock 蓝图声明 1m）
      analysis: true,
      fetch_limit: 1,
      closed_only: true,
    });
    expect(mocks.startLive.mock.calls[0][0]).not.toHaveProperty("start_ms");
    expect(mocks.startLive.mock.calls[0][0]).not.toHaveProperty("end_ms");
    expect(mocks.startLive.mock.calls[0][0]).not.toHaveProperty("playback_ms");
    expect(mocks.startLive.mock.calls[0][0]).not.toMatchObject({ mode: "backtest" });
    await waitFor(() => {
      const currentStart = Array.from(view.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("Start Agent")) as HTMLButtonElement | undefined;
      expect(currentStart?.disabled).toBe(true);
    });
  });

  it("resumes a still-running session on mount, loads its blueprint, and does NOT reset it", async () => {
    // 刷新场景：持久化了一个仍在跑的会话。挂载时应重连该会话、载回它的蓝图，
    // 且**绝不**被默认蓝图自动装载的 reset 拆掉（评审 critical）。
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "resumed-sid");
    mocks.blueprint = mocks.paBlueprint;
    mocks.getRun.mockImplementation(async (_id: string) => ({
      status: "running", blueprint_id: "augur_v1",
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Agent Desk"));

    // 重连到持久化的那个会话（不是新起）
    await waitFor(() => expect(mocks.lastLiveSocketId).toBe("resumed-sid"));
    expect(mocks.startLive).not.toHaveBeenCalled();
    // key 仍在——自动装载没有 reset 掉刚重连的会话
    expect(localStorage.getItem("alphaloom.live.session")).toBe("resumed-sid");
    // 会话已恢复为 streaming → 启动禁用
    await waitFor(() => {
      const start = Array.from(view.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("Start Agent")) as HTMLButtonElement | undefined;
      expect(start?.disabled).toBe(true);
    });
  });

  it("clears the resume key and loads the default blueprint when the persisted session is no longer running", async () => {
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "stale-sid");
    mocks.getRun.mockImplementation(async (_id: string) => ({
      status: "completed", report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Agent Committee"));  // 默认蓝图照常装载
    expect(mocks.lastLiveSocketId).toBeUndefined();                              // 没重连僵尸会话
    await waitFor(() =>
      expect(localStorage.getItem("alphaloom.live.session")).toBeNull());        // key 已清
  });

  it("preserves the resume key when getRun fails transiently at mount (retry on next refresh)", async () => {
    // 会话在跑、刷新时 getRun 恰好瞬断（网络抖动/500/写库锁）：默认蓝图照常装载，
    // 但**绝不能**清掉 resume key——否则那个还在后端跑的会话变永久孤儿（评审 v3）。
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "flaky-sid");
    mocks.getRun.mockRejectedValue(new Error("transient 500"));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Agent Committee"));  // 默认蓝图照常装载
    expect(mocks.lastLiveSocketId).toBeUndefined();                              // 没重连（getRun 没成功）
    // key 保留——下次刷新还能尝试续跑
    expect(localStorage.getItem("alphaloom.live.session")).toBe("flaky-sid");
  });

  it("keeps the Agent Desk separate from backtest window controls", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    expect(view.querySelectorAll("input[type='datetime-local']")).toHaveLength(0);
    const optionText = Array.from(view.querySelectorAll("option")).map((option) => option.textContent);
    expect(optionText).not.toContain("1x");
    expect(optionText).not.toContain("4x");
    expect(optionText).not.toContain("instant");
  });

  it("presents live-specific console sections before a session starts", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));

    expect(view.textContent).toContain("Live control");
    expect(view.textContent).toContain("Market stream");
    expect(view.textContent).toContain("LLM sidecar");
    expect(view.textContent).toContain("Workspace");
    expect(view.textContent).toContain("Blueprint");
    expect(view.textContent).toContain("OKX stream");
    expect(view.textContent).toContain("Paper broker");
  });

  it("shows a startup checklist without burning live quota before the agent starts", async () => {
    setLang("en");
    const view = render(deskWithMode("live"));   // 模式来自 App context，不再自拉 getStatus

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));

    expect(mocks.startLive).not.toHaveBeenCalled();
    expect(view.textContent).toContain("Startup checklist");
    expect(view.textContent).toContain("LLM Online / idle");
    expect(view.textContent).toContain("Quota stays idle until Start Agent");
    expect(view.textContent).toContain("Blueprint compiled");
    expect(view.textContent).toContain("OKX connection not verified");
    expect(view.textContent).toContain("Paper broker armed");
  });

  it("localizes the startup checklist on the Chinese Agent Desk", async () => {
    setLang("zh");
    const view = render(deskWithMode("live"));

    await waitFor(() => expect(view.textContent).toContain("启动 Agent"));

    expect(view.textContent).toContain("启动前检查");
    expect(view.textContent).toContain("LLM 在线 / 待命");
    expect(view.textContent).toContain("额度保持空闲");
    expect(view.textContent).toContain("蓝图已编译");
    expect(view.textContent).toContain("OKX 连接未验证");
    expect(view.textContent).toContain("纸面经纪已就绪");
    expect(view.textContent).not.toContain("Startup checklist");
  });

  it("preserves the selected live bar when the blueprint reloads", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const selects = view.querySelectorAll("select");
    const blueprintSelect = selects[0] as HTMLSelectElement;
    const barSelect = selects[2] as HTMLSelectElement;

    await act(async () => {
      barSelect.value = "5m";
      barSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      blueprintSelect.value = "agent_committee_v1";
      blueprintSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect((view.querySelectorAll("select")[2] as HTMLSelectElement).value).toBe("5m"));
  });

  it("offers live OKX bar intervals even when the local catalog only has 1m", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const barSelect = view.querySelectorAll("select")[2] as HTMLSelectElement;
    expect(Array.from(barSelect.options).map((option) => option.value)).toContain("5m");

    await act(async () => {
      barSelect.value = "5m";
      barSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(mocks.startLive.mock.calls[0][0]).toMatchObject({ bar: "5m" });
  });

  it("keeps live instruments independent from the backtest catalog", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const marketSelect = view.querySelectorAll("select")[1] as HTMLSelectElement;
    const values = Array.from(marketSelect.options).map((option) => option.value);

    expect(values).toContain("BTC-USDT-SWAP");
    expect(values).toContain("ETH-USDT-SWAP");
    expect(values).toContain("SOL-USDT-SWAP");
  });

  it("does not hydrate the live chart from historical backtest candles", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));

    expect(mocks.getCandles).not.toHaveBeenCalled();
    expect(view.textContent).toContain("Fetch latest OKX candles first");
  });

  it("fetches OKX candle preview before the agent starts", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Fetch candles"));
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Fetch candles"));

    await act(async () => {
      fetchButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.querySelector("[data-testid='live-candles']")?.getAttribute("data-count")).toBe("2"));
    expect(mocks.fetchLiveCandles).toHaveBeenCalledWith("SOL-USDT-SWAP", "1m", 120);  // bar 预填自 run_defaults
    expect(mocks.startLive).not.toHaveBeenCalled();
    expect(view.textContent).toContain("2.20");
    expect(view.textContent).toContain("OKX candles verified");
  });

  it("blocks launch and shows recoverable copy when the OKX preview fails", async () => {
    setLang("en");
    mocks.fetchLiveCandles.mockRejectedValueOnce(new Error("[WinError 10013] socket access denied"));
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Fetch candles"));
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Fetch candles"))!;

    await act(async () => {
      fetchButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("Could not reach the OKX market feed"));
    expect(view.textContent).toContain("Check network or proxy access and retry");
    expect(view.textContent).not.toContain("WinError");
    const startButton = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent")) as HTMLButtonElement | undefined;
    expect(startButton?.disabled).toBe(true);
    expect(view.textContent).toContain("OKX market unavailable");
  });

  it("idle 快照 5s 自刷：ready 后定时重拉，Agent 启动后停摆", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      setLang("en");
      const view = render(createElement(LiveDesk));
      await waitFor(() => expect(view.textContent).toContain("Fetch candles"));
      const fetchButton = Array.from(view.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("Fetch candles"))!;
      await act(async () => {
        fetchButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });
      await waitFor(() => expect(mocks.fetchLiveCandles).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(view.textContent).toContain("Candles ready"));

      await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
      expect(mocks.fetchLiveCandles).toHaveBeenCalledTimes(2);   // 静默自刷一次

      const start = Array.from(view.querySelectorAll("button"))
        .find((button) => button.textContent?.includes("Start Agent"))!;
      await act(async () => {
        start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await Promise.resolve();
      });
      const after = mocks.fetchLiveCandles.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
      expect(mocks.fetchLiveCandles.mock.calls.length).toBe(after);  // 运行中不再自刷
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the trader configure live analysis cadence without backtest controls", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    expect(view.textContent).toContain("Live analysis settings");
    expect(view.textContent).toContain("Closed candles only");
    expect(view.textContent).toContain("Next LLM: first processed bar");

    const pollSelect = view.querySelector("select[aria-label='Data refresh interval']") as HTMLSelectElement;
    const cadenceSelect = view.querySelector("select[aria-label='LLM analysis cadence']") as HTMLSelectElement;
    const contextSelect = view.querySelector("select[aria-label='LLM context window']") as HTMLSelectElement;
    const closedOnly = view.querySelector("input[aria-label='Only analyze closed candles']") as HTMLInputElement;

    expect(pollSelect?.value).toBe("5000");
    expect(cadenceSelect?.value).toBe("1");
    expect(contextSelect?.value).toBe("30");
    expect(closedOnly?.checked).toBe(true);

    await act(async () => {
      pollSelect.value = "10000";
      pollSelect.dispatchEvent(new Event("change", { bubbles: true }));
      cadenceSelect.value = "3";
      cadenceSelect.dispatchEvent(new Event("change", { bubbles: true }));
      contextSelect.value = "60";
      contextSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(mocks.startLive.mock.calls[0][0]).toMatchObject({
      poll_ms: 10_000,
      analysis_every: 3,
      context_bars: 60,
      closed_only: true,
    });
  });

  it("shows forming-candle wait status and the next LLM analysis slot", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "status",
        status: "waiting_closed_candle",
        message: "Latest OKX candle is still forming; waiting for confirmation.",
        candle_status: "forming",
        latest_ts: 180_000,
        next_retry_ms: 5_000,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("Waiting for closed candle");
      expect(view.textContent).toContain("forming");
      expect(view.textContent).toContain("next OKX poll 5s");
      expect(view.textContent).toContain("Next LLM: bar #1");
    });
  });

  // 审计 W2：DecisionCycle 头部的 K 线状态值此前裸吐后端词——zh 页面里状态轨说
  // "形成中"、周期条却说 "forming"。现在两处共用 candleStatusLabel，一屏一种语言。
  it("localizes the candle-state readout in zh (same value, same language everywhere)", async () => {
    setLang("zh");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("启动 Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("启动 Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "status",
        status: "waiting_closed_candle",
        message: "Latest OKX candle is still forming; waiting for confirmation.",
        candle_status: "forming",
        latest_ts: 180_000,
        next_retry_ms: 5_000,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("K 线状态: 形成中");
      expect(view.textContent).not.toContain("K 线状态: forming");
    });
  });

  it("puts analysis, gate protocol, and blueprint into a switchable workspace", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Workspace"));
    expect(view.textContent).toContain("Analysis");
    expect(view.textContent).toContain("Gates");
    expect(view.textContent).toContain("Blueprint");
    expect(view.textContent).toContain("LLM sidecar");
    expect(view.textContent).not.toContain("Blueprint inspector");

    const blueprintTab = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Blueprint"));
    await act(async () => {
      blueprintTab!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("Blueprint inspector"));
    expect(view.textContent).not.toContain("LLM sidecar");
  });

  it("explains the active gate path while the live stream advances", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "bar",
        idx: 0,
        ts: 0,
        candle: { ts: 120_000, open: 2, high: 3, low: 1.5, close: 2.6, volume: 12 },
        equity: 10005,
        active: ["feed", "committee", "risk"],
        fills: [],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("Gate path live");
      expect(view.textContent).toContain("feed -> committee -> risk");
      expect(view.textContent).toContain("No fill yet");
    });
  });

  it("renders a live bar tape and highlights the latest streamed bar", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "bar",
        idx: 0,
        ts: 120_000,
        candle: { ts: 120_000, open: 2, high: 3, low: 1.5, close: 2.6, volume: 12 },
        equity: 10005,
        active: ["feed", "committee"],
        fills: [],
      });
      mocks.socketCallback?.({
        type: "bar",
        idx: 1,
        ts: 180_000,
        candle: { ts: 180_000, open: 2.6, high: 2.8, low: 2.1, close: 2.2, volume: 16 },
        equity: 10002,
        active: ["risk"],
        fills: [],
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.querySelector("[data-testid='live-candles']")?.getAttribute("data-count")).toBe("2");
      expect(view.textContent).toContain("Live bar tape");
      expect(view.textContent).toContain("#2");
      expect(view.textContent).toContain("2.20");
      expect(view.textContent).toContain("current");
    });
  });

  it("renders live LLM sidecar analysis events with prompt provenance", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "analysis",
        event_idx: 0,
        bar_ts: 120_000,
        prompt_hash: "abc123def4567890",
        model: "test-live-model",
        input_summary: {
          recent_candles: [{}, {}],
          risk_outputs: { risk: { stamped: true } },
          reflection_memory: { xp: { lesson: "tighten stop" } },
          drawdown: 0.034,
        },
        output: {
          market_state: "trend up",
          current_gate: "RiskGate observed",
          risk_reason: "stamped path is intact",
          suggestion: "keep parameters",
          confidence: 0.72,
        },
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("LLM live analysis");
      expect(view.textContent).toContain("trend up");
      expect(view.textContent).toContain("abc123def456");
      expect(view.textContent).toContain("model test-live-model");
      expect(view.textContent).toContain("ctx 2 bars");
      expect(view.textContent).toContain("risk risk");
      expect(view.textContent).toContain("memory xp");
      expect(view.textContent).toContain("confidence 72%");
      expect(view.textContent).toContain("dd 3.40%");
      expect(view.textContent).toContain("bar 1970-01-01 00:02");
    });
  });

  it("detaches on unmount: closes the socket but leaves the backend session running (tab-switch == F5)", async () => {
    // Round 2 用户裁定：卸载=分离不终止。切 tab 曾经杀会话而 F5 反而保住它——
    // 语义倒挂。现在两者同语义：断开 socket、保留续跑 key，回来走 resume 校验重连。
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));

    await act(async () => {
      root?.unmount();
      root = null;
      await Promise.resolve();
    });

    expect(mocks.socket.close).toHaveBeenCalled();                       // 干净断开，零僵尸 handler
    expect(mocks.socket.send).not.toHaveBeenCalledWith("stop");          // 不命令后端终止
    expect(mocks.stopLive).not.toHaveBeenCalled();
    expect(localStorage.getItem("alphaloom.live.session")).toBe("live-session-1");  // 续跑 key 保留
  });

  it("explicit 停止 remains the only terminator: sends stop and posts stopLive", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));

    const stop = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Stop");
    expect(stop).toBeTruthy();
    await act(async () => {
      stop!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(mocks.socket.send).toHaveBeenCalledWith("stop");
    expect(mocks.stopLive).toHaveBeenCalledWith("live-session-1");
  });

  it("shows a disconnected status when the live websocket closes mid-run", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCloseCallback?.();
      await Promise.resolve();
    });

    await waitFor(() => expect(view.textContent).toContain("disconnected"));
  });

  it("surfaces retrying and error status events in the live status rail", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "status",
        status: "retrying",
        attempt: 2,
        message: "temporary OKX timeout",
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("Live status");
      expect(view.textContent).toContain("Retrying OKX stream");
      expect(view.textContent).toContain("temporary OKX timeout");
      expect(view.textContent).toContain("attempt 2");
    });

    await act(async () => {
      mocks.socketCallback?.({ type: "error", message: "bad live key" });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("Live session error");
      expect(view.textContent).toContain("bad live key");
    });
  });

  it("surfaces the cost certificate that the compile step returns", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    // the desk used to discard `certificate` and `order` from /api/compile entirely
    expect(view.textContent).toContain("2 llm/bar");
    // 语境化成本（live 按日）：输出=构造性上界，输入=⑥ 标注视图（mock 证书
    // est_input_tokens_per_bar_ceiling 缺失 → 部分覆盖文案）
    expect(view.textContent).toContain("out ≤1,179,648 tok/day");
    expect(view.textContent).toContain("worst:llm");
    expect(view.textContent).toContain("det 0.875");
    expect(view.textContent).toContain("derivation 4");
    // 类型论题眼已按用户裁定撤下（精确匹配旧标题的 NBSP 形态，避免误伤 pin 类型名）
    expect(view.textContent).not.toContain("order : risk_stamped_signal");
    expect(view.textContent).toContain("no future read");        // the causal invariant
    // 证书没点名外部状态节点 → 裸比例 + Threads 字形，逐字不变（回归锁）。
    expect(view.querySelector("[data-testid='proof-det']")).toBeTruthy();
    expect(view.querySelector("[data-testid='proof-det-conditioned']")).toBeNull();
    expect(view.querySelector("[data-testid='proof-external-state']")).toBeNull();
  });

  // ── 裁定 E·id53 的 PROOF 带半边（审计复审）─────────────────────────────────────
  // 条件化措辞此前只落在 Studio 的 CertPanel 上，而**同一份证书载荷**在 Backtest 与
  // LiveDesk 的 PROOF 带里继续印一个裸的 `det N`，旁边还挂着 Threads 字形——那个字形
  // 的在册含义是"7 根绷紧 1 根松，松的那根是 LLM"，即"LLM 调用是不确定性的唯一来源"，
  // 正是这条裁定判定为假的那句话。数据一直在（两页存的都是整份 /api/compile 证书），
  // 只是 ProofHeader 的本地接口没声明这个键，于是没人读。
  it("conditions the determinism claim when the certificate names external-state nodes", async () => {
    setLang("en");
    mocks.compileLoom.mockImplementation(async () => ({
      ...mocks.defaultCompile,
      certificate: { ...mocks.defaultCompile.certificate,
                     external_state_nodes: ["exp_retrieve", "calib_retrieve"] },
    }));
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));

    await waitFor(() => {
      const cond = view.querySelector("[data-testid='proof-det-conditioned']");
      expect(cond).toBeTruthy();
      // 同一个数字，补上它的前提——绝不重算另一个百分比。
      expect(cond!.textContent).toContain("0.875");
      expect(cond!.textContent).toContain("given the experience store");
      expect(cond!.className).toContain("text-ochre");
    });
    // 裸的那一格连同 Threads 字形一起撤下（"绷紧的线"是一句更强的假话）。
    expect(view.querySelector("[data-testid='proof-det']")).toBeNull();
    // 到底是哪些节点：点名，不含糊。
    const nodes = view.querySelector("[data-testid='proof-external-state']")!;
    expect(nodes.textContent).toContain("exp_retrieve");
    expect(nodes.textContent).toContain("calib_retrieve");
  });

  it("an empty external_state_nodes list is 'none', not 'unspecified' (bare ratio stays)", async () => {
    setLang("en");
    mocks.compileLoom.mockImplementation(async () => ({
      ...mocks.defaultCompile,
      certificate: { ...mocks.defaultCompile.certificate, external_state_nodes: [] },
    }));
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await waitFor(() => expect(view.textContent).toContain("det 0.875"));
    expect(view.querySelector("[data-testid='proof-det-conditioned']")).toBeNull();
    expect(view.querySelector("[data-testid='proof-external-state']")).toBeNull();
  });

  it("ignores dirty elements instead of claiming a node the backend did not name", async () => {
    setLang("en");
    mocks.compileLoom.mockImplementation(async () => ({
      ...mocks.defaultCompile,
      certificate: { ...mocks.defaultCompile.certificate,
                     external_state_nodes: ["", "   ", null, 7] as never },
    }));
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await waitFor(() => expect(view.textContent).toContain("det 0.875"));
    expect(view.querySelector("[data-testid='proof-det-conditioned']")).toBeNull();
  });

  it("does not run the redundant LLM sidecar for a pa_agent blueprint", async () => {
    // pa_agent already emits diagnosis/decision/forecast in pa_trace. The sidecar would
    // fire a third ~28k-token call every bar just to re-describe it.
    setLang("en");
    mocks.blueprint = mocks.paBlueprint;
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    expect(mocks.startLive).toHaveBeenCalledTimes(1);
    expect(mocks.startLive.mock.calls[0][0]).toMatchObject({ analysis: false });
  });

  it("keeps the LLM sidecar on for blueprints that do not narrate themselves", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startLive.mock.calls[0][0]).toMatchObject({ analysis: true });
  });

  it("shows which stage a slow node is thinking about instead of freezing", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({ type: "node_progress", node_id: "pa", stage: "diagnosis", ts: 120_000 });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("thinking · diagnosis"));

    await act(async () => {
      mocks.socketCallback?.({ type: "node_progress", node_id: "pa", stage: "decision", ts: 120_000 });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("thinking · decision"));

    // the bar it was deciding on lands -> the desk stops reporting that it is thinking
    await act(async () => {
      mocks.socketCallback?.({
        type: "bar", idx: 0, ts: 120_000,
        candle: { ts: 120_000, open: 2, high: 3, low: 1.5, close: 2.6, volume: 12 },
        equity: 10005, active: ["feed", "pa"], fills: [],
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).not.toContain("thinking ·"));
  });

  it("surfaces completion status when a live run ends", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));

    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "done",
        report: { fills: [], equity_curve: [], bars: 2, mode: "live" },
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("Live session complete");
      expect(view.textContent).toContain("recorded evidence is ready");
    });
  });

  it("locks market, blueprint and analysis settings while a session is live, with a next-session hint", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));

    const selects = view.querySelectorAll("select");
    expect((selects[0] as HTMLSelectElement).disabled).toBe(true);   // 蓝图
    expect((selects[1] as HTMLSelectElement).disabled).toBe(true);   // 市场
    expect((selects[2] as HTMLSelectElement).disabled).toBe(true);   // 周期
    const pollSelect = view.querySelector("select[aria-label='Data refresh interval']") as HTMLSelectElement;
    const cadenceSelect = view.querySelector("select[aria-label='LLM analysis cadence']") as HTMLSelectElement;
    const contextSelect = view.querySelector("select[aria-label='LLM context window']") as HTMLSelectElement;
    const closedOnly = view.querySelector("input[aria-label='Only analyze closed candles']") as HTMLInputElement;
    expect(pollSelect.disabled).toBe(true);
    expect(cadenceSelect.disabled).toBe(true);
    expect(contextSelect.disabled).toBe(true);
    expect(closedOnly.disabled).toBe(true);
    expect(view.textContent).toContain("changes apply to the next session");
  });

  it("localizes the mid-session lock hint on the Chinese desk", async () => {
    setLang("zh");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("启动 Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("启动 Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("下一次会话生效"));
  });

  it("keeps the next-LLM forecast on the running session's frozen cadence", async () => {
    // 后端 LiveParams 在 start 后整场冻结（live.py）——表单值只影响下一次会话，
    // 预报若跟着表单走，就是替一个后端不在执行的节奏背书（Round 2 审计 major）。
    setLang("en");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      mocks.socketCallback?.({
        type: "bar", idx: 0, ts: 120_000,
        candle: { ts: 120_000, open: 2, high: 3, low: 1.5, close: 2.6, volume: 12 },
        equity: 10_005, active: ["feed"], fills: [],
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("Next LLM: bar #2"));

    // 会话运行期强改节奏表单（正常 UI 已禁用；这里直接派发事件模拟）——预报不得漂移
    const cadenceSelect = view.querySelector("select[aria-label='LLM analysis cadence']") as HTMLSelectElement;
    await act(async () => {
      cadenceSelect.value = "5";
      cadenceSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(view.textContent).toContain("Next LLM: bar #2");
    expect(view.textContent).not.toContain("Next LLM: bar #6");
  });

  it("resumes with the running session's frozen cadence driving the forecast", async () => {
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "resumed-sid");
    mocks.getRun.mockImplementation(async (_id: string) => ({
      status: "running", blueprint_id: "agent_committee_v1",
      params: { analysis_every: 5 },
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(mocks.lastLiveSocketId).toBe("resumed-sid"));

    await act(async () => {
      mocks.socketCallback?.({
        type: "bar", idx: 0, ts: 120_000,
        candle: { ts: 120_000, open: 2, high: 3, low: 1.5, close: 2.6, volume: 12 },
        equity: 10_005, active: ["feed"], fills: [],
      });
      await Promise.resolve();
    });

    // 表单默认 every=1（会给出 bar #2）——预报必须读会话冻结的 every=5
    await waitFor(() => expect(view.textContent).toContain("Next LLM: bar #6"));
  });

  it("resumes with the session's frozen market coordinates, not the blueprint's authoring defaults", async () => {
    // 审计 W1：蓝图 meta.run_defaults 是 SOL-USDT-SWAP · 1m——续跑必须显示会话
    // params 里冻结的 ETH-USDT-SWAP · 15m：锁死的 市场/周期 selects、ProofHeader
    // 市场标签、下一根倒计时与成本证书（compileLoom 按 config.bar）都读它。
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "resumed-sid");
    mocks.getRun.mockImplementation(async (_id: string) => ({
      status: "running", blueprint_id: "agent_committee_v1",
      params: { inst: "ETH-USDT-SWAP", bar: "15m", analysis_every: 5 },
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(mocks.lastLiveSocketId).toBe("resumed-sid"));

    await waitFor(() => {
      const selects = Array.from(view.querySelectorAll("select")) as HTMLSelectElement[];
      const marketSelect = selects.find((s) =>
        Array.from(s.options).some((o) => o.value.includes("-SWAP")));
      const barSelect = selects.find((s) =>
        Array.from(s.options).some((o) => o.value === "1m"));
      expect(marketSelect?.value).toBe("ETH-USDT-SWAP");
      expect(barSelect?.value).toBe("15m");
      // ProofHeader 的市场标签同一坐标——不是蓝图作者默认的 SOL · 1m
      expect(view.textContent).toContain("ETH-USDT-SWAP · 15m");
      expect(view.textContent).not.toContain("SOL-USDT-SWAP · 1m");
    });
    // 成本证书按会话冻结的 bar 重算，而非默认 5m/蓝图默认 1m
    await waitFor(() => expect(mocks.compileLoom).toHaveBeenCalledWith(expect.anything(), "15m"));

    // 蓝图预填（loadBlueprint 在 getRun 之后落地）不得覆盖会话坐标——
    // marketTouched 语义：会话坐标是显式承诺。
    const selects = Array.from(view.querySelectorAll("select")) as HTMLSelectElement[];
    const marketSelect = selects.find((s) =>
      Array.from(s.options).some((o) => o.value.includes("-SWAP")));
    expect(marketSelect?.value).toBe("ETH-USDT-SWAP");
  });

  it("consumes the app-level runtime mode: a header switch flips badge and preflight without remount", async () => {
    setLang("en");
    const view = render(deskWithMode("live"));
    await waitFor(() => expect(view.textContent).toContain("LLM Online / idle"));
    expect(view.textContent).toContain("LLM live");

    act(() => { root!.render(deskWithMode("none")); });   // App 头部切到 无LLM

    await waitFor(() => {
      expect(view.textContent).toContain("LLM not connected");
      expect(view.textContent).toContain("LLM off");
      expect(view.textContent).not.toContain("LLM Online / idle");
    });
  });

  it("gates Start Agent in no-LLM mode when the blueprint actually needs an LLM", async () => {
    // 审计 minor + FOLD 1：无LLM 下"要用 LLM"的蓝图（默认证书 2 次/bar）照样启动、
    // 预热、然后死在首根实时棒——预检既然亮了红牌，启动键就必须按它说的办。
    setLang("en");
    const view = render(deskWithMode("none"));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    expect(view.textContent).toContain("2 llm/bar");   // 证书说该蓝图需要 LLM

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent")) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    expect(view.textContent).toContain("LLM not connected");   // 诚实理由就贴在旁边

    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startLive).not.toHaveBeenCalled();
  });

  it("keeps Start Agent enabled in no-LLM mode for a deterministic blueprint (0 llm/bar)", async () => {
    // FOLD 1：确定性蓝图（编译证书 llm_calls_per_bar==0，如 EMA 交叉）在无LLM 模式
    // 下照常可跑——后端 sidecar 见 llm is None 直接返回 None，只有 pa_agent 才会抛。
    // 门控须读证书真源，而不是仅凭 mode==="none" 一刀切。
    setLang("en");
    mocks.compileLoom.mockImplementation(async () => ({
      ok: true, errors: [],
      certificate: { llm_calls_per_bar: 0, daily_token_ceiling: 0,
                     worst_latency_class: "det", deterministic_ratio: 1 },
      order: ["feed", "committee", "risk", "exec"],
    }));
    const view = render(deskWithMode("none"));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await waitFor(() => expect(view.textContent).toContain("LLM not required"));

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent")) as HTMLButtonElement;
    expect(start.disabled).toBe(false);
    expect(view.textContent).not.toContain("LLM not connected");

    await act(async () => {
      start.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.startLive).toHaveBeenCalledTimes(1);
  });

  it("drops a stale candle preview that lands after a market switch", async () => {
    setLang("en");
    let resolveStale: ((rows: unknown[]) => void) | undefined;
    mocks.fetchLiveCandles.mockImplementationOnce(
      () => new Promise<never>((res) => { resolveStale = res as never; }));
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("Fetch candles"));
    const fetchButton = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Fetch candles"));
    await act(async () => {
      fetchButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 响应未归就切市场：预览清空回 idle
    const marketSelect = view.querySelectorAll("select")[1] as HTMLSelectElement;
    await act(async () => {
      marketSelect.value = "ETH-USDT-SWAP";
      marketSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    // 旧市场的迟到响应落地——必须被丢弃，不得顶着新市场的标签上屏
    await act(async () => {
      resolveStale!([{ ts: 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 }]);
      await Promise.resolve();
    });

    expect(view.textContent).not.toContain("Candles ready");
    expect(view.querySelector("[data-testid='live-candles']")).toBeNull();
    expect(view.textContent).toContain("Fetch latest OKX candles first");
  });

  it("localizes the live status rail copy on the Chinese desk", async () => {
    setLang("zh");
    const view = render(createElement(LiveDesk));

    await waitFor(() => expect(view.textContent).toContain("启动 Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("启动 Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await act(async () => {
      mocks.socketCallback?.({
        type: "status", status: "retrying", attempt: 2,
        message: "temporary OKX timeout", next_retry_ms: 5_000,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.textContent).toContain("重试 OKX 行情");
      expect(view.textContent).toContain("temporary OKX timeout");   // 后端原话保留
      expect(view.textContent).toContain("重试第 2 次");
      expect(view.textContent).toContain("下次 OKX 轮询 5s");
    });

    await act(async () => {
      mocks.socketCallback?.({ type: "error", message: "bad live key" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.textContent).toContain("实时会话错误");
      expect(view.textContent).toContain("bad live key");
    });
  });

  // ── 审计 W3（dead-control）：会话终态后的 停止 必须真的禁用 ──
  // ws error 事件让 hook 清掉 sessionRef（useLiveSession），此后点 停止 连一个网络
  // 请求都发不出去——按钮不再顶着可点的样子撒谎。disconnected 不在此列：盲连窗口
  // 里 sessionRef 仍在，停止仍是真实动作。
  it("disables Stop once the session settles in error — the click would be a no-op", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    const stop = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Stop") as HTMLButtonElement;
    expect(stop.disabled).toBe(false);          // 运行中：真能停

    await act(async () => {
      mocks.socketCallback?.({ type: "error", message: "bad live key" });
      await Promise.resolve();
    });
    await waitFor(() => expect(stop.disabled).toBe(true));

    // 点击不产生任何后端动作（sessionRef 已清，stop() 的 if(sessionId) 整段跳过）。
    mocks.socket.send.mockClear();
    mocks.stopLive.mockClear();
    await act(async () => {
      stop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.socket.send).not.toHaveBeenCalled();
    expect(mocks.stopLive).not.toHaveBeenCalled();
  });

  it("keeps Stop live while merely disconnected — that stop is still a real action", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // 断连裁定期间后端不可达（getRun reject）→ 盲连路径，sessionRef 保留。
    mocks.getRun.mockImplementation(async () => { throw new Error("backend down"); });
    await act(async () => {
      mocks.socketCloseCallback?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("disconnected"));
    const stop = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Stop") as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
  });

  // ── 审计 W3（misleading-copy）：无LLM + 编译失败 ≠ "确定性（0 次/bar）" ──
  // 证书缺席时预检卡只说"还没证书"，绝不替一个没被证明的命题打绿灯。
  it("never claims 'deterministic' in none mode while the compile has failed (no certificate)", async () => {
    setLang("en");
    mocks.compileLoom.mockImplementation(async () => ({
      ok: false,
      errors: [{ code: "MISSING_INPUT", message: "risk gate input missing", node_id: "risk" }],
      certificate: null,
      order: [],
    }) as never);
    const view = render(deskWithMode("none"));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await waitFor(() => expect(view.textContent).toContain("LLM need unverified"));
    expect(view.textContent).not.toContain("LLM not required");
    expect(view.textContent).not.toContain("deterministic (0 LLM calls/bar)");

    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent")) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
  });

  it("localizes the unverified-certificate preflight card in zh", async () => {
    setLang("zh");
    mocks.compileLoom.mockImplementation(async () => ({
      ok: false,
      errors: [{ code: "MISSING_INPUT", message: "risk gate input missing", node_id: "risk" }],
      certificate: null,
      order: [],
    }) as never);
    const view = render(deskWithMode("none"));
    await waitFor(() => expect(view.textContent).toContain("启动 Agent"));
    await waitFor(() => expect(view.textContent).toContain("LLM 需求未验证"));
    expect(view.textContent).toContain("尚无成本证书");
    expect(view.textContent).not.toContain("无需 LLM");
  });
});

// ── missing-UI W1：结算证据链接（L1）· 熔断（L2）· 分析历史回填（L3）·
//    预热截断（L4 wire-through）· 门控短路芯片（L5）· 畸形进度事件（L6）──
describe("LiveDesk — settle evidence, kill switch, analysis history (missing-UI W1)", () => {
  async function startSession(): Promise<HTMLDivElement> {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));
    return view;
  }

  // —— L1：settle 后同一 run id 直通 Terminal / Eval（Studio done 链接同款）——
  it("renders Terminal and Eval evidence links with the run id once the session settles", async () => {
    const view = await startSession();
    expect(view.querySelector("[data-testid='evidence-terminal']")).toBeNull();  // 流式中不给
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "completed",
        report: { fills: [], equity_curve: [] } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.querySelector("[data-testid='evidence-terminal']")?.getAttribute("href"))
        .toBe("#/terminal?run=live-session-1");
      expect(view.querySelector("[data-testid='evidence-eval']")?.getAttribute("href"))
        .toBe("#/eval?run=live-session-1");
    });
  });

  // —— L2：done 帧的 status 字段分流三种终态 ——
  it("routes a done frame with status 'stopped' to the stopped rail copy", async () => {
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "stopped" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.textContent).toContain("Live session stopped");
      expect(view.textContent).not.toContain("Live session complete");
    });
    // stopped 的会话同样落了报告——证据出口照给
    expect(view.querySelector("[data-testid='evidence-terminal']")).toBeTruthy();
  });

  it("renders the kill-switch banner with the reason and the halted rail copy", async () => {
    const view = await startSession();
    await act(async () => {
      // 后端 aab0eb3：mid-run 熔断走既有 status 词表（不是 {state:"halted"}）
      mocks.socketCallback?.({ type: "status", status: "halted", mode: "live",
        reason: "max drawdown 12% > 10%" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.querySelector("[data-testid='kill-switch-banner']")?.textContent)
        .toBe("Kill switch tripped: max drawdown 12% > 10%");
      expect(view.textContent).toContain("Kill switch halted the session");
    });

    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "halted" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.querySelector("[data-testid='kill-switch-banner']")).toBeTruthy();
      expect(view.querySelector("[data-testid='evidence-terminal']")).toBeTruthy();  // 熔断也给证据出口
    });
    // halted 是终态：停止键灭（isSessionActive 的 TERMINAL 词表已含 halted）
    const stop = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Stop") as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
  });

  // review fold 2：此前这条钉的是捏造的顶层 halted/halt_reason。真实报告把
  // broker.summary() 挂在 report.summary 下（live.py）——按真载荷重写。
  it("raises the banner from report.summary's halted/halt_reason on settle", async () => {
    mocks.getRun.mockImplementation(async () => ({
      status: "running",
      report: { fills: [], equity_curve: [],
        summary: { halted: true, halt_reason: "kill switch: loss cap" } },
    }));
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "completed" });
      await Promise.resolve();
    });
    await waitFor(() => expect(
      view.querySelector("[data-testid='kill-switch-banner']")?.textContent)
      .toContain("kill switch: loss cap"));
  });

  // —— review fold 1：熔断会话经**重连裁定**路径收束（socket 断 → getRun 说 halted）
  //    此前落进 settleFromBackend 的 else，被播成一次错误，报告（含 summary.halt_reason）
  //    连同熔断横幅、证据链接一起丢掉 ——
  it("settles a halted session from the backend as halted, keeping its report and evidence", async () => {
    const view = await startSession();
    mocks.getRun.mockImplementation(async () => ({
      status: "halted",
      report: { fills: [], equity_curve: [[120_000, 9_400]] as never,
        summary: { halted: true, halt_reason: "kill switch: drawdown 12% > 10%" } },
    }) as never);

    await act(async () => {          // 连接断开 → 重连前先 getRun 裁定
      mocks.socketCloseCallback?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(view.textContent).toContain("Kill switch halted the session");
      expect(view.querySelector("[data-testid='kill-switch-banner']")?.textContent)
        .toContain("kill switch: drawdown 12% > 10%");
      // 证据出口在场；诚实的熔断结局没有被伪装成一次"实时会话错误"
      expect(view.querySelector("[data-testid='evidence-terminal']")?.getAttribute("href"))
        .toBe("#/terminal?run=live-session-1");
      expect(view.querySelector("[data-testid='evidence-eval']")).toBeTruthy();
      expect(view.textContent).not.toContain("Live session error");
    });
    // 终态：续跑 key 已清、停止键灭
    expect(localStorage.getItem("alphaloom.live.session")).toBeNull();
    const stop = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent?.trim() === "Stop") as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
  });

  // —— L3：分析历史回填（latest-wins、MAX_ANALYSES 截尾、诚实的"最近 N 条"叙述）——
  const historyRows = (n: number) => Array.from({ length: n }, (_, i) => ({
    event_idx: i, bar_ts: 120_000 + i, prompt_hash: `h${i}`, model: "m",
    input_summary: {}, output: { market_state: `state-${i}` },
  }));

  it("hydrates the analysis sidebar from recorded history after settle, scoped to what was fetched", async () => {
    mocks.getLiveAnalysis.mockImplementation(async () => historyRows(25));
    const view = await startSession();
    expect(mocks.getLiveAnalysis).not.toHaveBeenCalled();   // 流式中不取：WS 直播是真源
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "completed" });
      await Promise.resolve();
    });
    await waitFor(() => {
      // fold 6：显式按后端硬上限请求（默认 200 会静悄悄截断，却被说成全量）
      expect(mocks.getLiveAnalysis).toHaveBeenCalledWith("live-session-1", 2000);
      expect(view.textContent).toContain("state-24");        // 最新一行铺进了卡片
      // 叙述限定在"取回的最近 25 条"之内——不自称是会话的全部分析
      expect(view.querySelector("[data-testid='analysis-more']")?.textContent)
        .toBe("5 earlier of the 25 most recent fetched are not shown above");
      expect(view.querySelector("[data-testid='analysis-export']")?.textContent)
        .toContain("Export these 25 as JSON");
      // 没取满上限：不谎报"还有更早的"
      expect(view.querySelector("[data-testid='analysis-at-cap']")).toBeNull();
    });
  });

  // —— fold 6 边界：取回行数 == 服务端单次上限 → 明说更早的没取回 ——
  it("admits at the cap boundary that older analyses were not fetched", async () => {
    mocks.getLiveAnalysis.mockImplementation(async () => historyRows(2000));
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "completed" });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.querySelector("[data-testid='analysis-at-cap']")?.textContent)
      .toBe("at the server's per-request cap (2000) — older analyses were not fetched"));
    expect(view.querySelector("[data-testid='analysis-more']")?.textContent)
      .toBe("1980 earlier of the 2000 most recent fetched are not shown above");
  });

  it("localizes the fetched-scope copy in zh (no full-history claim)", async () => {
    mocks.getLiveAnalysis.mockImplementation(async () => historyRows(25));
    const view = await startSession();
    act(() => setLang("zh"));
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "completed" });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.querySelector("[data-testid='analysis-more']")?.textContent)
        .toBe("已取回最近 25 条，其中 5 条更早的未在上方展示");
      expect(view.querySelector("[data-testid='analysis-export']")?.textContent)
        .toContain("导出这 25 条 JSON");
    });
  });

  it("exports exactly the rows that were fetched, not the capped card view", async () => {
    mocks.getLiveAnalysis.mockImplementation(async () => historyRows(25));
    const createUrl = vi.fn((_b: Blob) => "blob:analysis");
    const revokeUrl = vi.fn();
    (URL as unknown as { createObjectURL: unknown }).createObjectURL = createUrl;
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = revokeUrl;
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "completed" });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.querySelector("[data-testid='analysis-export']")).toBeTruthy());

    await act(async () => {
      view.querySelector("[data-testid='analysis-export']")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(anchorClick).toHaveBeenCalledTimes(1);
    anchorClick.mockRestore();

    const blob = createUrl.mock.calls[0][0];
    // jsdom 的 Blob 没有 .text()——走 FileReader 读回内容
    const text = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
    expect(JSON.parse(text)).toHaveLength(25);   // 取回的 25 条，不是卡片截尾的 20
    expect(revokeUrl).toHaveBeenCalledWith("blob:analysis");
  });

  // —— L4 wire-through：warmup 事件的 target_bars/capped_from 到达状态轨 ——
  it("shows the amber capped-warmup rail when warmup was truncated", async () => {
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "status", status: "warmup", target_bars: 100, capped_from: 500 });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.textContent).toContain("Seeding warmup history (100 bars)");
      expect(view.textContent).toContain("warmup capped: seeding 100 bars (target 500)");
    });
  });

  // —— L5：stage2 门控短路——芯片说"合成"，不说"思考中" ——
  it("renders the stage chip as synthesized (gate short-circuit) instead of thinking", async () => {
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "node_progress", node_id: "pa", stage: "decision",
        short_circuited: true, ts: 1 });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(view.textContent).toContain("synthesized (gate short-circuit) · decision"));
    expect(view.textContent).not.toContain("thinking · decision");
  });

  // —— L6：畸形进度事件整条丢弃，不渲染空 stage ——
  it("drops a malformed node_progress event instead of rendering an empty stage", async () => {
    const view = await startSession();
    await act(async () => {
      mocks.socketCallback?.({ type: "node_progress", node_id: "pa", ts: 1 });   // stage 缺失
      await Promise.resolve();
    });
    expect(view.textContent).not.toContain("thinking ·");

    // 完好事件照常点亮——丢弃的只是坏的那一条
    await act(async () => {
      mocks.socketCallback?.({ type: "node_progress", node_id: "pa", stage: "diagnosis", ts: 1 });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("thinking · diagnosis"));
  });
});

// ── 审计 A：LLM 节奏格 / 冻结蓝图 / 预览横幅 ──
describe("LiveDesk — scope honesty (audit A)", () => {
  const btn = (v: HTMLElement, text: string) =>
    Array.from(v.querySelectorAll("button")).find((b) => b.textContent?.includes(text));

  it("a pa_agent blueprint never shows a sidecar schedule it will not run", async () => {
    // LiveDesk 对含 pa_agent 的蓝图发 analysis:false（后端侧栏整条不跑），可
    // "下一次 LLM: bar #N" 描述的正是那个侧栏的排期，"上次分析"读的也只有侧栏会填。
    setLang("en");
    mocks.blueprint = mocks.paBlueprint;
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Agent two-stage analysis"));

    expect(view.textContent).toContain("Sidecar off");
    expect(view.textContent).not.toContain("Next LLM:");
    expect(view.textContent).not.toContain("Last analysis");
  });

  it("a non-PA blueprint keeps the sidecar cadence readout", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Agent Committee"));
    expect(view.textContent).toContain("Next LLM:");
    expect(view.textContent).not.toContain("Sidecar off");
  });

  it("compiles and displays the FROZEN blueprint of a resumed session, not the gallery's current one", async () => {
    // getRun 已经带着会话启动时冻结的那份图（app.py 的 _parse_frozen_blueprint）；
    // 桌面此前只读 blueprint_id 去 getBlueprint，于是证书/推导序/节点高亮全在描述
    // 另一个程序。
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "frozen-sid");
    const frozen: Loom = {
      ...mocks.blueprint,
      id: "agent_committee_v1", name: "Frozen Committee",
      nodes: [{ id: "feed", type: "candle_feed", params: {} },
              { id: "frozen_only", type: "committee", params: {} }],
    };
    mocks.getRun.mockImplementation(async (_id: string) => ({
      status: "running", blueprint_id: "agent_committee_v1", blueprint: frozen,
      params: { inst: "SOL-USDT-SWAP", bar: "1m", analysis: true, analysis_every: 1 },
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(mocks.lastLiveSocketId).toBe("frozen-sid"));
    await waitFor(() => expect(
      mocks.compileLoom.mock.calls.some(
        (c) => ((c as unknown[])[0] as Loom | undefined)?.nodes
          ?.some((n) => n.id === "frozen_only"))).toBe(true));

    // 冻结事实必须说出来（证书旁 + 蓝图检查器）。
    await waitFor(() =>
      expect(view.querySelector("[data-testid='frozen-blueprint-note']")).toBeTruthy());
    expect(view.querySelector("[data-testid='frozen-blueprint-note']")!.textContent)
      .toContain("frozen at session start");

    // 画布点亮的是冻结图的节点。
    const blueprintTab = btn(view, "Blueprint");
    await act(async () => {
      blueprintTab!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(view.querySelector("[data-testid='live-flow']")?.textContent).toContain("frozen_only");
  });

  it("falls back to the gallery blueprint (no badge, no crash) for a legacy row with blueprint:null", async () => {
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "legacy-sid");
    mocks.getRun.mockImplementation(async (_id: string) => ({
      status: "running", blueprint_id: "agent_committee_v1", blueprint: null,
      params: { analysis: true, analysis_every: 1 },
      report: { fills: [], equity_curve: [] },
    }));

    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(mocks.lastLiveSocketId).toBe("legacy-sid"));
    await waitFor(() => expect(view.textContent).toContain("Agent Committee"));
    expect(view.querySelector("[data-testid='frozen-blueprint-note']")).toBeNull();
  });

  it("Start still posts the DRAFT blueprint, never the frozen one", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await act(async () => {
      btn(view, "Start Agent")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect((mocks.startLive.mock.calls[0][0] as { blueprint: Loom }).blueprint.nodes
      .map((n) => n.id)).toEqual(["feed", "committee", "risk", "exec"]);
  });

  it("the 'Candles ready' banner counts the preview fetch and leaves when a session starts", async () => {
    // 横幅是起飞前的确认，可它的数字读的是 `candles`——run.id 一落地就切成会话流，
    // 同一个标签下的数字随实时棒一路往上爬。
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Fetch candles"));
    await act(async () => {
      btn(view, "Fetch candles")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("Candles ready"));
    expect(view.textContent).toContain("· 2");     // fetchLiveCandles mock 给的正是 2 行

    await act(async () => {
      btn(view, "Start Agent")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));
    // 会话开跑：起飞前的横幅退场，不再顶着已禁用的抓取键陪跑整场。
    await waitFor(() => expect(view.textContent).not.toContain("Candles ready"));

    // 实时棒把图表推到 3 根，横幅仍然不在（也就不可能报一个爬升的数字）。
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 0, ts: 240_000, equity: 10_000,
        candle: { ts: 240_000, open: 2, high: 3, low: 1, close: 2.5, volume: 9 },
        fills: [], active: [] });
      await Promise.resolve();
    });
    expect(view.textContent).not.toContain("Candles ready");
  });

  // 生产方：backend/alphaloom/api/live.py::_gap_fields —— 它把 gap_before/gap_from_ts/
  // gap_to_ts 挂在恢复后那根 bar 的载荷上（无缺口时三个键全部缺席）。字段名与算术由
  // liveSession.test.ts 的契约用例直接对着生产方源码钉住（改名即红）；这里造载荷用的是
  // 同一份契约的算术，而不是手抄的字面量：桶起点两端都**含**，所以停顿跨过 120_000 与
  // 180_000 两根时，范围是 02:00→03:00 而不是那两根实时棒自己的 ts。
  it("discloses skipped live bars with a persistent chip", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await act(async () => {
      btn(view, "Start Agent")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));
    expect(view.querySelector("[data-testid='live-gap-chip']")).toBeNull();

    const BAR_MS = 60_000;
    const prevTs = 60_000;
    const recoveryTs = 240_000;
    const missing = Math.floor((recoveryTs - prevTs) / BAR_MS) - 1;   // = 2
    await act(async () => {
      mocks.socketCallback?.({ type: "bar", idx: 0, ts: prevTs, equity: 10_000,
        candle: { ts: prevTs, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 },
        fills: [], active: [] });
      mocks.socketCallback?.({ type: "bar", idx: 1, ts: recoveryTs, equity: 10_000,
        candle: { ts: recoveryTs, open: 2, high: 3, low: 1, close: 2.5, volume: 9 },
        gap_before: missing,
        gap_from_ts: prevTs + BAR_MS,        // 第一根缺失 bar 的桶起点（含）
        gap_to_ts: recoveryTs - BAR_MS,      // 最后一根缺失 bar 的桶起点（含）
        fills: [], active: [] });
      await Promise.resolve();
    });
    await waitFor(() => {
      const chip = view.querySelector("[data-testid='live-gap-chip']");
      expect(chip?.textContent).toContain("2 bars were skipped");
      // 屏上的范围是**缺失的那两根**，不是收到的那两根实时棒。
      expect(chip?.textContent).toContain("00:02→00:03");
      expect(chip?.textContent).not.toContain("00:01→00:04");
    });
  });

  it("连续供棒（生产方一个 gap 键都不发）时不长出芯片", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await act(async () => {
      btn(view, "Start Agent")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(mocks.startLive).toHaveBeenCalledTimes(1));
    await act(async () => {
      for (const [i, ts] of [60_000, 120_000, 180_000].entries()) {
        mocks.socketCallback?.({ type: "bar", idx: i, ts, equity: 10_000,
          candle: { ts, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 },
          fills: [], active: [] });
      }
      await Promise.resolve();
    });
    await waitFor(() => expect(view.textContent).toContain("bar #3"));
    expect(view.querySelector("[data-testid='live-gap-chip']")).toBeNull();
  });
});

// ── 裁定 C先③：未附着的运行中实盘会话必须可见 ──────────────────────────────────────
// 洞：续跑槽（RESUME_KEY）是一个进程级 localStorage 单槽。标签页 A 起了 S1，标签页 B 起了
// S2（后端默认允许 3 路并发）→ 槽里现在是 S2。A 一刷新就载回 S2 的蓝图、重连 S2；S1 于此
// 刻起在任何桌面上都没有身份，而它仍在轮询行情、仍在烧 LLM 额度（它不会自行收束——桌面
// 从不发 max_bars）。第三次启动撞上 429「stop one first」时，界面并不提供"停哪一个"的入口。
//
// 这一步只做诚实：让它可见 + 给一个真能停掉它的链接。会话列表/附着 UI 与
// max_active_sessions 都被明确推迟了，故本组用例刻意**不**断言它们存在。
describe("LiveDesk — 未附着的实盘会话（裁定 C先③）", () => {
  const LIVE_PARAMS = JSON.stringify({ mode: "live", inst: "SOL-USDT-SWAP", bar: "1m" });
  const banner = (view: HTMLElement) => view.querySelector("[data-testid='orphan-live-banner']");

  it("挂载时点名一个本页并未附着的运行中实盘会话", async () => {
    setLang("en");
    mocks.listRuns.mockImplementation(async () => [
      { run_id: "orphan-aaaaaa", status: "running", params_json: LIVE_PARAMS },
    ]);
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(banner(view)).toBeTruthy());
    expect(banner(view)!.textContent).toContain("Another live session is running");
    // 点名：短 id 上屏、全 id 挂 title（与本仓其他 run 链接同一惯例）
    expect(banner(view)!.textContent).toContain("…aaaaaa");
    // 并且如实说明它不会自行停下
    expect(banner(view)!.textContent).toMatch(/keeps spending LLM quota/);
  });

  it("停止链接真的把那条会话停掉（stopLive 收到它的 id），随后从名单撤下", async () => {
    setLang("en");
    mocks.listRuns.mockImplementation(async () => [
      { run_id: "orphan-aaaaaa", status: "running", params_json: LIVE_PARAMS },
    ]);
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(banner(view)).toBeTruthy());

    mocks.stopLive.mockClear();
    const stopBtn = view
      .querySelector("[data-testid='orphan-stop-orphan-aaaaaa']") as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    await act(async () => {
      stopBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.stopLive).toHaveBeenCalledWith("orphan-aaaaaa");
    await waitFor(() => expect(banner(view)).toBeNull());
  });

  it("can attach an orphan session and restore its frozen run context", async () => {
    setLang("en");
    mocks.listRuns.mockImplementation(async () => [
      { run_id: "orphan-aaaaaa", status: "running", params_json: LIVE_PARAMS },
    ]);
    mocks.getRun.mockResolvedValue({
      status: "running",
      blueprint_id: "agent_committee_v1",
      blueprint: mocks.blueprint,
      params: { inst: "SOL-USDT-SWAP", bar: "1m", analysis: true, analysis_every: 2 },
      report: { fills: [], equity_curve: [] },
    } as any);
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(banner(view)).toBeTruthy());

    const attach = view.querySelector(
      "[data-testid='orphan-attach-orphan-aaaaaa']") as HTMLButtonElement;
    await act(async () => { attach.click(); await Promise.resolve(); });

    await waitFor(() => expect(mocks.lastLiveSocketId).toBe("orphan-aaaaaa"));
    expect(localStorage.getItem("alphaloom.live.session")).toBe("orphan-aaaaaa");
    await waitFor(() => expect(banner(view)).toBeNull());
  });

  it("本页自己附着的那个会话不算孤儿（续跑路径）", async () => {
    setLang("en");
    localStorage.setItem("alphaloom.live.session", "mine-111111");
    try {
      mocks.getRun.mockImplementation(async () => ({
        status: "running", blueprint_id: "agent_committee_v1",
        params: { inst: "SOL-USDT-SWAP", bar: "1m", analysis: false, analysis_every: 1 },
        report: { fills: [], equity_curve: [] },
      }));
      // 列表里只有本页刚重连上的那一条 → 没有孤儿
      mocks.listRuns.mockImplementation(async () => [
        { run_id: "mine-111111", status: "running", params_json: LIVE_PARAMS },
      ]);
      const view = render(createElement(LiveDesk));
      await waitFor(() => expect(view.textContent).toContain("Start Agent"));
      await act(async () => { await Promise.resolve(); });
      expect(banner(view)).toBeNull();
    } finally {
      localStorage.removeItem("alphaloom.live.session");
    }
  });

  it("回测行与已收束的会话都不是孤儿（判据是 mode==live 且 running）", async () => {
    setLang("en");
    mocks.listRuns.mockImplementation(async () => [
      // 回测行：params 没有 mode:"live"
      { run_id: "bt-111111", status: "running",
        params_json: JSON.stringify({ inst: "SOL-USDT-SWAP", bar: "1m" }) },
      // 实盘但已收束
      { run_id: "done-222222", status: "completed", params_json: LIVE_PARAMS },
      { run_id: "stop-333333", status: "stopped", params_json: LIVE_PARAMS },
      // params_json 坏掉 → 不猜，当回测
      { run_id: "bad-444444", status: "running", params_json: "{not json" },
    ]);
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await act(async () => { await Promise.resolve(); });
    expect(banner(view)).toBeNull();
  });

  it("启动之后复查：这一刻别处仍在跑的会话照样点名（裁定要求挂载与 Start 两处）", async () => {
    setLang("en");
    mocks.listRuns.mockImplementation(async () => []);
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await act(async () => { await Promise.resolve(); });
    expect(banner(view)).toBeNull();          // 挂载时干净

    // 另一个标签页在这期间起了一发
    mocks.listRuns.mockImplementation(async () => [
      { run_id: "other-999999", status: "running", params_json: LIVE_PARAMS },
      // 本页刚起的这一发（start 已 persistSession）不许被列进来
      { run_id: "live-session-1", status: "running", params_json: LIVE_PARAMS },
    ]);
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(banner(view)).toBeTruthy());
    expect(banner(view)!.textContent).toContain("…999999");
    expect(banner(view)!.textContent).not.toContain("session-1");
  });

  it("拉不到运行列表就不下结论——不谎报没有孤儿会话，也不炸页", async () => {
    setLang("en");
    mocks.listRuns.mockImplementation(async () => { throw new Error("backend down"); });
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    await act(async () => { await Promise.resolve(); });
    expect(banner(view)).toBeNull();
  });
});

// ── 裁定 F·id5（option B + C 的响应处理）：停止的中间态与后端的答案 ──────────────────
describe("LiveDesk — 停止是幂等的（裁定 F·id5）", () => {
  const stopButton = (view: HTMLElement) =>
    view.querySelector("[data-testid='live-stop']") as HTMLButtonElement;

  async function startSession(view: HTMLElement) {
    await waitFor(() => expect(view.textContent).toContain("Start Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("Start Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  it("按下停止后换字面为正在停止，但保持可点", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await startSession(view);
    expect(stopButton(view).textContent?.trim()).toBe("Stop");

    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(stopButton(view).textContent?.trim()).toBe("Stopping…"));
    // 关键：不禁用。第一次停止可能被静默丢弃（ws.send 在 CONNECTING 上丢包），
    // 灰掉按钮会把桌面永久钉在绿灯 + 死键上，对着一个还在烧配额的会话。
    expect(stopButton(view).disabled).toBe(false);
    // 并且明说再点一次是重发，不是一个新动作
    expect(stopButton(view).title).toContain("re-sends the same stop command");
  });

  it("再点一次真的重发（幂等），不是一个死键", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await startSession(view);
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(stopButton(view).textContent?.trim()).toBe("Stopping…"));

    mocks.stopLive.mockClear();
    mocks.socket.send.mockClear();
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.stopLive).toHaveBeenCalledWith("live-session-1");
    expect(mocks.socket.send).toHaveBeenCalledWith("stop");
  });

  it("后端答 not_active → 按落库的 run 记录收场，不等一个永远不来的 done", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await startSession(view);
    // 行还在、worker 已不在：这条回答的含义就是不会再有 done 帧了
    mocks.stopLive.mockImplementation(async () => (
      { session_id: "live-session-1", status: "not_active" }));
    mocks.getRun.mockImplementation(async () => ({
      status: "stopped",
      report: { fills: [], equity_curve: [], summary: { net_pnl: 7 } },
    }));
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // 桌面落到诚实的 stopped 终态（此前它挂在正在停止上永远等下去）
    await waitFor(() => expect(stopButton(view).disabled).toBe(true));
    expect(stopButton(view).textContent?.trim()).toBe("Stop");   // 不再写正在停止
  });

  it("stopLive 404 → 同样按记录收场（后端连这条 run 都没有了）", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await startSession(view);
    mocks.stopLive.mockImplementation(async () => {
      throw Object.assign(new Error("run not found"), { status: 404 });
    });
    mocks.getRun.mockImplementation(async () =>
      ({ status: "stopped", report: { fills: [], equity_curve: [] } }));
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(stopButton(view).disabled).toBe(true));
  });

  it("停止请求根本没落地（网络失败）→ 按钮回到停止，让用户再来一次", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await startSession(view);
    mocks.stopLive.mockImplementation(async () => { throw new Error("network_unreachable"); });
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    // 顶着正在停止是在报告一个没有发生过的动作
    await waitFor(() => expect(stopButton(view).textContent?.trim()).toBe("Stop"));
    expect(stopButton(view).disabled).toBe(false);   // 会话仍活着：停止仍是真实动作
  });

  it("done 帧到货即收回正在停止", async () => {
    setLang("en");
    const view = render(createElement(LiveDesk));
    await startSession(view);
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(stopButton(view).textContent?.trim()).toBe("Stopping…"));
    await act(async () => {
      mocks.socketCallback?.({ type: "done", status: "stopped" });
      await Promise.resolve();
    });
    await waitFor(() => expect(stopButton(view).textContent?.trim()).toBe("Stop"));
    expect(stopButton(view).disabled).toBe(true);    // 终态：该灭就灭
  });

  it("中文界面给中文中间态文案", async () => {
    setLang("zh");
    const view = render(createElement(LiveDesk));
    await waitFor(() => expect(view.textContent).toContain("启动 Agent"));
    const start = Array.from(view.querySelectorAll("button"))
      .find((b) => b.textContent?.includes("启动 Agent"));
    await act(async () => {
      start!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      stopButton(view).dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(stopButton(view).textContent?.trim()).toBe("正在停止…"));
  });
});
