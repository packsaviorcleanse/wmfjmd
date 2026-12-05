// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getResumableSessionId, useLiveSession, type LiveSessionController } from "../useLiveSession";
import { openLiveSocket } from "../ws";

// 刷新续跑：useLiveSession 把活跃会话 id 落 localStorage；重连决策由 LiveDesk 主导
// （getRun 校验 status==running 后调 resume；否则 dropResume）。卸载路径（刷新时机）
// 绝不清 key。这里单测 hook 侧的持久化 + resume/dropResume 机制与守卫。
const RESUME_KEY = "alphaloom.live.session";

const mocks = vi.hoisted(() => ({
  socket: { send: vi.fn(), close: vi.fn() },
  cb: undefined as undefined | ((ev: Record<string, unknown>) => void),
  onClose: undefined as undefined | (() => void),
  onOpen: undefined as undefined | (() => void),
  lastSocketId: undefined as undefined | string,
  socketOpens: 0,
  getRun: vi.fn(async () => ({ status: "running", report: {} })),
  getTrace: vi.fn(async () => []),
  startLive: vi.fn(async () => ({ session_id: "sid-new", run_id: "sid-new" })),
  stopLive: vi.fn(async () => ({ session_id: "x", status: "stopping" })),
}));

vi.mock("../api", () => ({
  getRun: mocks.getRun,
  getTrace: mocks.getTrace,
  startLive: mocks.startLive,
  stopLive: mocks.stopLive,
}));
vi.mock("../ws", () => ({
  openLiveSocket: vi.fn((id: string, cb: (ev: Record<string, unknown>) => void,
                        onClose?: () => void, onOpen?: () => void) => {
    mocks.lastSocketId = id;
    mocks.socketOpens += 1;
    mocks.cb = cb;
    mocks.onClose = onClose;
    mocks.onOpen = onOpen;   // FOLD 4：由用例手动触发，模拟重连成功打开
    return mocks.socket;
  }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
let controller: LiveSessionController | null = null;

function Harness() {
  controller = useLiveSession();
  return createElement("div", {
    "data-status": controller.state.run.status ?? "",
    "data-id": controller.state.run.id ?? "",
    "data-streaming": String(controller.streaming),
    "data-fills": String(controller.state.fills.length),
    "data-equity": String(controller.state.equityCurve.length),
  });
}

function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(createElement(Harness)); });
}

async function tick() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

const START_ARGS = {
  blueprint: {}, inst: "SOL-USDT-SWAP", bar: "1m", cash: 10_000, fee_rate: 0.0005,
  poll_ms: 5_000, analysis: false, analysis_every: 1, context_bars: 30,
  fetch_limit: 1, closed_only: true,
} as const;

beforeEach(() => {
  localStorage.clear();
  mocks.socket.send.mockClear();
  mocks.socket.close.mockClear();
  mocks.getRun.mockClear();
  // mockImplementation 会跨用例存活（mockClear 只清调用记录）——重连裁定用例
  // 换过实现，这里必须复位成默认「仍在跑」。
  mocks.getRun.mockImplementation(async () => ({ status: "running", report: {} }));
  mocks.startLive.mockClear();
  mocks.stopLive.mockClear();
  (openLiveSocket as unknown as ReturnType<typeof vi.fn>).mockClear();
  mocks.cb = undefined;
  mocks.onClose = undefined;
  mocks.onOpen = undefined;
  mocks.lastSocketId = undefined;
  mocks.socketOpens = 0;
});

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  controller = null;
});

describe("useLiveSession — refresh resume", () => {
  it("persists the session id on start", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");
    expect(mocks.lastSocketId).toBe("sid-new");
  });

  it("getResumableSessionId reads the persisted id", async () => {
    expect(getResumableSessionId()).toBeNull();
    localStorage.setItem(RESUME_KEY, "sid-x");
    expect(getResumableSessionId()).toBe("sid-x");
  });

  it("resume reconnects and shows the session immediately", async () => {
    render();
    act(() => { controller!.resume("sid-live"); });
    await tick();
    expect(mocks.lastSocketId).toBe("sid-live");
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-live");  // resume 重置持久化
    expect(container!.firstElementChild!.getAttribute("data-id")).toBe("sid-live");
    expect(container!.firstElementChild!.getAttribute("data-streaming")).toBe("true");
  });

  it("resume is a no-op when a session is already active (no phantom double socket)", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });   // sessionRef=sid-new
    const opensAfterStart = mocks.socketOpens;
    act(() => { controller!.resume("sid-other"); });   // 晚到的续跑决策
    expect(mocks.socketOpens).toBe(opensAfterStart);   // 没开第二个 socket
    expect(mocks.lastSocketId).toBe("sid-new");         // 仍是启动的那个
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");
  });

  it("dropResume clears the key without touching state", async () => {
    localStorage.setItem(RESUME_KEY, "sid-stale");
    render();
    act(() => { controller!.dropResume(); });
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
    expect(container!.firstElementChild!.getAttribute("data-streaming")).toBe("false");
  });

  it("does NOT clear the key on unmount — refresh must be able to resume", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");
    act(() => { root!.unmount(); root = null; });   // 刷新 = 卸载
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");
  });

  it("clears the key on the terminal done event", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");
    await act(async () => { mocks.cb!({ type: "done", report: { fills: [], equity_curve: [] } }); });
    await tick();
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("clears the key on the terminal error event", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    await act(async () => { mocks.cb!({ type: "error", message: "boom" }); });
    await tick();
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("clears the key on explicit reset", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");
    act(() => { controller!.reset(); });
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });
});

// Round 2（会话诚实）：卸载=分离不终止；重连前 getRun 裁定，死会话映射诚实终态。
describe("useLiveSession — detach on unmount", () => {
  it("unmount closes the socket but does NOT command the backend to stop", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    act(() => { root!.unmount(); root = null; });
    expect(mocks.socket.close).toHaveBeenCalled();
    expect(mocks.socket.send).not.toHaveBeenCalledWith("stop");
    expect(mocks.stopLive).not.toHaveBeenCalled();
    expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");  // 续跑 key 保留
  });

  it("explicit stop still terminates the backend session", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    act(() => { controller!.stop(false); });
    expect(mocks.socket.send).toHaveBeenCalledWith("stop");
    expect(mocks.stopLive).toHaveBeenCalledWith("sid-new");
  });
});

describe("useLiveSession — reconnect validates against the backend", () => {
  it("settles a dead session honestly on socket close: error state, key cleared, no retries", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      mocks.getRun.mockImplementation(async () =>
        ({ status: "interrupted", error: "backend restarted" } as never));
      const opens = mocks.socketOpens;
      await act(async () => { mocks.onClose!(); });
      await tick();
      expect(container!.firstElementChild!.getAttribute("data-status"))
        .toBe("error: backend restarted");
      expect(container!.firstElementChild!.getAttribute("data-streaming")).toBe("false");
      expect(localStorage.getItem(RESUME_KEY)).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(mocks.socketOpens).toBe(opens);   // 不再盲目重连
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps completed → done (with report) when the session finished while disconnected", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    mocks.getRun.mockImplementation(async () =>
      ({ status: "completed", report: { fills: [], equity_curve: [] } } as never));
    await act(async () => { mocks.onClose!(); });
    await tick();
    expect(container!.firstElementChild!.getAttribute("data-status")).toBe("done");
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("maps stopped → stopped when the operator stopped it elsewhere", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    mocks.getRun.mockImplementation(async () => ({ status: "stopped" } as never));
    await act(async () => { mocks.onClose!(); });
    await tick();
    expect(container!.firstElementChild!.getAttribute("data-status")).toBe("stopped");
    expect(container!.firstElementChild!.getAttribute("data-streaming")).toBe("false");
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  // FOLD 2：用户停止的会话同样有落库的完整报告——settle 时必须把权益曲线/成交带回桌面。
  it("lands the recorded report (fills + equity) when settling a stopped session", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    mocks.getRun.mockImplementation(async () => ({
      status: "stopped",
      report: {
        fills: [{ ts: 1, side: "buy", qty: 1, price: 2 }],
        equity_curve: [[1, 10_000], [2, 10_050]],
      },
    } as never));
    await act(async () => { mocks.onClose!(); });
    await tick();
    const el = container!.firstElementChild!;
    expect(el.getAttribute("data-status")).toBe("stopped");
    expect(el.getAttribute("data-fills")).toBe("1");     // 成交落屏，不再只留空状态行
    expect(el.getAttribute("data-equity")).toBe("2");    // 权益曲线一并带回
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  // FOLD 3：worker 编译失败把 error 落成 json.dumps 的数组串——settle 必须格式化成
  // 人类可读消息，而不是把原始 JSON blob 甩到错误状态行。
  it("formats a JSON-array stored error into a human string on settle (no raw blob)", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    const blob = JSON.stringify([
      { code: "TYPE_MISMATCH", message: "signal is not risk_stamped", node_id: "exec" },
    ]);
    mocks.getRun.mockImplementation(async () => ({ status: "failed", error: blob } as never));
    await act(async () => { mocks.onClose!(); });
    await tick();
    const status = container!.firstElementChild!.getAttribute("data-status");
    expect(status).toBe("error: TYPE_MISMATCH: signal is not risk_stamped @ exec");
    expect(status).not.toContain("[{");   // 不是原始 JSON blob
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("revalidates at attempt time and reopens only while still running", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      const opens = mocks.socketOpens;
      await act(async () => { mocks.onClose!(); });
      await tick();
      expect(container!.firstElementChild!.getAttribute("data-status")).toBe("disconnected");
      expect(mocks.socketOpens).toBe(opens);                 // 退避未到点，尚未重连
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(mocks.socketOpens).toBe(opens + 1);             // 校验通过后重连
      expect(mocks.getRun.mock.calls.length).toBeGreaterThanOrEqual(2);  // 断连时 + 到点时各校验一次
    } finally {
      vi.useRealTimers();
    }
  });

  it("a session that dies between close and the delayed attempt is settled, never blindly reconnected", async () => {
    // ws_live 对死会话照样 accept 然后永远沉默——盲连会把桌面钉死在绿灯假象上
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      const opens = mocks.socketOpens;
      await act(async () => { mocks.onClose!(); });   // 断连时校验：running → 调度退避
      await tick();
      mocks.getRun.mockImplementation(async () => ({ status: "stopped" } as never));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(mocks.socketOpens).toBe(opens);          // 到点校验发现已死：不开 socket
      expect(container!.firstElementChild!.getAttribute("data-status")).toBe("stopped");
      expect(localStorage.getItem(RESUME_KEY)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps bounded retries and the resume key when the backend is unreachable", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      mocks.getRun.mockRejectedValue(new Error("ECONNREFUSED"));
      const opens = mocks.socketOpens;
      await act(async () => { mocks.onClose!(); });
      await tick();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(mocks.socketOpens).toBe(opens + 1);      // 裁定不了：仍尝试重连（有界）
      expect(container!.firstElementChild!.getAttribute("data-status")).toBe("disconnected");
      expect(localStorage.getItem(RESUME_KEY)).toBe("sid-new");   // 下次刷新还能续跑
    } finally {
      vi.useRealTimers();
    }
  });

  it("manual reconnect validates first and settles a dead session without opening a socket", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    mocks.getRun.mockImplementation(async () => ({ status: "stopped" } as never));
    const opens = mocks.socketOpens;
    await act(async () => { controller!.reconnect(); });
    await tick();
    expect(mocks.socketOpens).toBe(opens);
    expect(container!.firstElementChild!.getAttribute("data-status")).toBe("stopped");
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  // FOLD 4：重连成功打开即清零重试预算——否则"重连→又断"累计消耗 MAX_RECONNECT_ATTEMPTS，
  // 几次抖动后彻底放弃。跑满 7 轮（> MAX=5）「断连→退避到点重连→打开成功」循环，每轮都应
  // 真正重开 socket，预算永不耗尽。（无 onopen 复位时会在第 6 轮因预算耗尽而 opens 不再增长。）
  it("resets the reconnect budget when a reconnected socket opens (flaky link keeps its full retries)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      let opens = mocks.socketOpens;   // = 1（start）；getRun 默认始终 running
      for (let cycle = 0; cycle < 7; cycle++) {
        await act(async () => { mocks.onClose!(); });                          // 断连
        await tick();
        await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });  // 退避到点 → 重开
        expect(mocks.socketOpens).toBe(opens + 1);   // 每一轮都真正重连了（预算未耗尽）
        opens = mocks.socketOpens;
        await act(async () => { mocks.onOpen?.(); });  // 重连成功打开 → 预算归零
      }
      expect(mocks.socketOpens).toBe(8);   // start + 7 次重连，从未放弃
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── 审计 A：停止不再是一道单向闩 ──
// stop(closeSocket=false) 曾把 stoppingRef 永久置真，而关闭回调的第一行、
// validateSession 的两处早退都读它——于是按过停止之后任何 socket 断开都被整条吞掉：
// 不播 disconnected、不裁定后端状态、不重连，而「重连」按钮只在 connectionLost 时
// 渲染，恰恰是再也到不了的那个状态。桌面就此定格在绿灯 + 可点的停止键上。
describe("useLiveSession — Stop is not a one-way latch", () => {
  it("still settles from the backend when the socket drops after Stop", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    mocks.getRun.mockImplementation(async () => ({
      status: "stopped",
      report: { fills: [{ ts: 1, side: "buy", qty: 1, price: 2 }], equity_curve: [[1, 10_000]] },
    } as never));
    act(() => { controller!.stop(false); });
    await act(async () => { mocks.onClose!(); });
    await tick();
    const el = container!.firstElementChild!;
    expect(el.getAttribute("data-status")).toBe("stopped");
    expect(el.getAttribute("data-fills")).toBe("1");     // 落库报告照样回填
    expect(localStorage.getItem(RESUME_KEY)).toBeNull();
  });

  it("lands on `disconnected` (so Reconnect can render) when the backend is still running", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      const opens = mocks.socketOpens;
      act(() => { controller!.stop(false); });          // 停止在途：后端还没落终态
      await act(async () => { mocks.onClose!(); });
      await tick();
      expect(container!.firstElementChild!.getAttribute("data-status")).toBe("disconnected");
      // 停止在途时不 churn socket：不开新连接、不排退避定时器。
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(mocks.socketOpens).toBe(opens);
    } finally {
      vi.useRealTimers();
    }
  });

  // ── 审计 C：停止请求**没落地**时不许继续压住恢复路径 ──
  // stop() 里那句 `void stopLiveSession(id).catch(() => {})` 把 POST 的失败整条吞掉。
  // stoppingRef 压住的是自动重连的调度与退避定时器，而压住它的唯一正当理由是"停止
  // 已经发出去了，后端马上会落终态，别去 churn socket"——请求根本没落地时那个前提
  // 不成立：会话极可能还在跑、还在烧真配额，此刻恰恰最需要重连去看一眼。
  it("a Stop whose POST failed re-arms the bounded backoff (the latch must not stay down)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      const opens = mocks.socketOpens;
      mocks.stopLive.mockRejectedValueOnce(new Error("HTTP 404"));

      act(() => { controller!.stop(false); });
      await tick();                                     // 让那个 rejection 落地
      expect(mocks.stopLive).toHaveBeenCalledTimes(1);

      await act(async () => { mocks.onClose!(); });
      await tick();
      expect(container!.firstElementChild!.getAttribute("data-status")).toBe("disconnected");

      // 回归点：修复前 stoppingRef 仍为真，退避永远不排——桌面停在 disconnected 上，
      // 面对一个可能还在烧配额的会话，却没有任何自动恢复。
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
      expect(mocks.socketOpens).toBeGreaterThan(opens);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a close with no stop in flight still schedules the bounded backoff (regression)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render();
      await act(async () => { await controller!.start(START_ARGS as never); });
      const opens = mocks.socketOpens;
      await act(async () => { mocks.onClose!(); });
      await tick();
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(mocks.socketOpens).toBeGreaterThan(opens);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── 审计 A：失败的启动不许留着上一次会话的数据 ──
// catch 分支曾 `...prev` 只换 run：K 线、成交、权益曲线、分析全部留在屏幕上，顶着
// 一行属于**没能开始的这一次**的错误状态，同时 run.id/cursor 被抹掉（进度归 0、
// 证据链接消失）。一次从未产生会话的启动没有这些东西，就该一样都不显示。
describe("useLiveSession — a failed start clears the previous session", () => {
  it("empties candles, fills, equity and analyses under the error status", async () => {
    render();
    await act(async () => { await controller!.start(START_ARGS as never); });
    await act(async () => {
      mocks.cb!({ type: "bar", idx: 0, ts: 60_000, equity: 10_010,
        candle: { ts: 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 },
        fills: [{ ts: 60_000, side: "buy", qty: 1, price: 1.5 }], active: [] });
      mocks.cb!({ type: "analysis", event_idx: 1, bar_ts: 60_000 });
    });
    await tick();
    expect(controller!.state.fills).toHaveLength(1);
    expect(controller!.state.analyses).toHaveLength(1);

    mocks.startLive.mockRejectedValueOnce(
      Object.assign(new Error("too many active live sessions; stop one first"), { status: 429 }));
    await act(async () => { await controller!.start(START_ARGS as never); });
    await tick();

    expect(controller!.state.fills).toEqual([]);
    expect(controller!.state.equityCurve).toEqual([]);
    expect(controller!.state.analyses).toEqual([]);
    expect(controller!.state.candles).toEqual([]);
    expect(controller!.state.run.id).toBeUndefined();
    expect(controller!.state.run.status?.startsWith("error:")).toBe(true);
    expect(controller!.traceRows).toEqual([]);
  });
});
