// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { useCallback, useEffect, useRef, useState } from "react";
import type { Candle } from "../components/CandleChart";
import { getRun, getTrace, startLive as startLiveSession, stopLive as stopLiveSession } from "./api";
import { initialLiveSessionState, isSessionActive, liveSessionReducer, type LiveSessionState } from "./liveSession";
import type { TraceRow } from "./insights";
import { formatRunError } from "./runError";
import { openLiveSocket } from "./ws";

const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 8_000;
const TRACE_DEBOUNCE_MS = 180;
const TRACE_LIMIT = 1_200;

// 刷新续跑：把活跃会话 id 落到 localStorage，重新挂载时校验后端仍在跑再重连。
// 后端 ws_live 会向重连方重放事件日志重建桌面（reconcile_orphans 已回收僵尸行）。
const RESUME_KEY = "alphaloom.live.session";

function persistSession(id: string | null): void {
  try {
    if (id) localStorage.setItem(RESUME_KEY, id);
    else localStorage.removeItem(RESUME_KEY);
  } catch {
    // localStorage 不可用（隐私模式 / SSR）——续跑是尽力而为，静默降级
  }
}

/** 上次活跃会话 id（供 LiveDesk 挂载时决定是否续跑；重连决策交给页面，
 *  因为只有它知道该载回哪个蓝图——见 resume）。无则 null。 */
export function getResumableSessionId(): string | null {
  try {
    return localStorage.getItem(RESUME_KEY);
  } catch {
    return null;
  }
}

export interface StartLiveArgs {
  blueprint: unknown;
  inst: string;
  bar: string;
  cash: number;
  fee_rate: number;
  poll_ms: number;
  analysis: boolean;
  analysis_every: number;
  context_bars: number;
  fetch_limit: number;
  closed_only: boolean;
}

export interface LiveSessionController {
  state: LiveSessionState;
  traceRows: TraceRow[];
  streaming: boolean;
  connectionLost: boolean;
  start: (args: StartLiveArgs, seedCandles?: Candle[]) => Promise<void>;
  /**
   * 裁定 F·id5：停止已发出、后端还没落终态。停止键据此换字面为"正在停止…"，但**保持
   * 可点**——再点一次重发同一条停止命令（幂等）。见 stop 的实现注释里"为什么不禁用"。
   */
  stopping: boolean;
  stop: (closeSocket?: boolean) => void;
  reconnect: () => void;
  reset: () => void;
  // 卸载分离（Round 2 用户裁定）：只断本地连接、保留续跑 key，绝不命令后端终止。
  detach: () => void;
  // 刷新续跑：LiveDesk 挂载时校验后端仍在跑后调 resume 重连（后端重放事件日志
  // 重建桌面）；确认非 running 时调 dropResume 只清持久化意图、不动状态。
  resume: (sessionId: string) => void;
  dropResume: () => void;
}

/**
 * Owns a live paper-trading session: startLive → WebSocket event stream →
 * pure {@link liveSessionReducer} state, plus trace refresh, final-report fetch on
 * done, and a bounded exponential-backoff auto-reconnect. All timers and the socket
 * are cleaned up on stop and unmount. Presentational components read `state`.
 */
export function useLiveSession(): LiveSessionController {
  const [state, setState] = useState<LiveSessionState>(() => initialLiveSessionState());
  const [traceRows, setTraceRows] = useState<TraceRow[]>([]);
  // 裁定 F·id5：停止已发出、后端尚未落终态的那段窗口。stoppingRef 是**逻辑**闩（压住
  // 恢复路径，见 stop 的注释）；这一个是**渲染**用的——ref 变化不会重绘，而按钮字面
  // 必须真的换成"正在停止…"。两者刻意分开：ref 的清除条件（start/reconnect/resume 才
  // 解得开）与"按钮该不该还写着正在停止"不是同一件事。
  const [stopping, setStopping] = useState(false);

  const sessionRef = useRef<string | null>(null);
  const socketRef = useRef<ReturnType<typeof openLiveSocket> | null>(null);
  const openSocketRef = useRef<(sessionId: string) => void>();
  const traceTimerRef = useRef<number>();
  const reconnectTimerRef = useRef<number>();
  const reconnectAttemptsRef = useRef(0);
  const stoppingRef = useRef(false);

  const dispatch = useCallback((ev: Parameters<typeof liveSessionReducer>[1]) => {
    setState((prev) => liveSessionReducer(prev, ev));
  }, []);

  const refreshTrace = useCallback((runId: string) => {
    getTrace(runId, undefined, undefined, TRACE_LIMIT)
      .then((rows) => setTraceRows(rows as TraceRow[]))
      .catch(() => {});
  }, []);

  const scheduleTraceRefresh = useCallback((runId: string) => {
    window.clearTimeout(traceTimerRef.current);
    traceTimerRef.current = window.setTimeout(() => refreshTrace(runId), TRACE_DEBOUNCE_MS);
  }, [refreshTrace]);

  // 后端已裁定会话非 running（重启后 store 行是 interrupted/failed，别处停掉是
  // stopped，自然跑完是 completed，熔断是 halted）：按 reducer 的终态词汇播报诚实
  // 结局——completed→done（带最终报告）、stopped→stopped、halted→halted、其余
  // →error——并清续跑 key、停止一切重试。桌面从"绿灯+死按钮"回到带诚实状态行的 idle。
  const settleFromBackend = useCallback((sessionId: string, run: Record<string, any> | null) => {
    sessionRef.current = null;
    persistSession(null);
    window.clearTimeout(reconnectTimerRef.current);
    socketRef.current?.close();
    socketRef.current = null;
    setStopping(false);        // 裁定 F·id5：已落终态——按钮不再写"正在停止…"
    const status = String(run?.status ?? "");
    if (status === "completed") {
      dispatch({ type: "done" });
      if (run?.report !== undefined) dispatch({ type: "report", report: run.report });
      refreshTrace(sessionId);
    } else if (status === "stopped" || status === "halted") {
      // FOLD 2：用户停止的会话同样落库了完整报告（live.py:514-527 与 completed 同一
      // set_status 路径）——镜像 completed 分支，把权益曲线/成交也带回桌面，而不是
      // 只留一个空的 stopped 状态行。
      // review fold 1：halted（kill switch，live.py 的第三种终态）走同一条路。此前它
      // 落进下面的 else，被播成一次**错误**，报告连同 summary.halt_reason 一起丢掉
      // ——熔断横幅、证据链接、权益曲线全部消失，用户只看到一行"实时会话错误"。
      dispatch({ type: "status", status });
      if (run?.report !== undefined) dispatch({ type: "report", report: run.report });
      refreshTrace(sessionId);
    } else {
      // FOLD 3：worker 编译失败把 error 落成 json.dumps 的数组串（live.py:531，元素形如
      // {code,message,node_id}）——用 formatRunError 拆成可读消息，别把原始 JSON blob
      // 甩到错误状态行。空/"null" 时回退诚实兜底文案。
      const formatted = formatRunError(run?.error);
      const message = formatted ?? `live session ${status || "lost"} while disconnected`;
      dispatch({ type: "error", message });
    }
  }, [dispatch, refreshTrace]);

  // 重连裁定（Round 2 评审）：后端重启后 ws_live 对死会话照样 accept（store 行
  // 还在），然后在重启清空的事件队列上永远沉默——盲重连会把桌面钉死在
  // 「绿色 OKX 徽章 + 冻结图表 + 全部死按钮」。所以**每次**重连（断连即时、
  // 退避到点、手动）前都先 getRun 裁定；只有裁定不了（后端不可达）才盲连，
  // socket 再断会回到这里再裁——重试次数有界（MAX_RECONNECT_ATTEMPTS）。
  // 审计 A：这两个早退**不再**看 stoppingRef。停止之后去读一次后端终态正是这条
  // 路径存在的理由——settleFromBackend 才是把悬着的 done 变成诚实 stopped + 报告
  // 的那一步。sessionRef 的那一半保留：detach / stop(true) / done / error 四条路径
  // 都已经把 sessionRef 置 null，会话不再属于本 hook 时照样一个字都不播。
  const validateSession = useCallback((sessionId: string, onRunning: () => void) => {
    getRun(sessionId)
      .then((run) => {
        if (sessionRef.current !== sessionId) return;
        if (String(run?.status ?? "") === "running") onRunning();
        else settleFromBackend(sessionId, run);
      })
      .catch(() => {
        if (sessionRef.current !== sessionId) return;
        onRunning();
      });
  }, [settleFromBackend]);

  const openSocketFor = useCallback((sessionId: string) => {
    socketRef.current = openLiveSocket(
      sessionId,
      (ev) => {
        dispatch(ev);
        // warmup 也刷 trace：播种一结束，数据闸门卡（30 根 warmup 行）立即可见，
        // 不用干等首根实时收盘棒（15m 下最长 15 分钟）。
        // 审计 W3：曾把 "paused" 也列进刷新触发——live 后端从不发它（见 liveSession
        // reducer 的同名注释），死条件移除。
        if (ev.type === "bar" || ev.type === "warmup") {
          scheduleTraceRefresh(sessionId);
        } else if (ev.type === "done") {
          sessionRef.current = null;
          persistSession(null);           // 终态：下次刷新别再尝试续跑
          setStopping(false);             // 裁定 F·id5：done 到货 = 停止真的完成了
          getRun(sessionId)
            .then((r) => dispatch({ type: "report", report: r.report }))
            .catch(() => {});
          refreshTrace(sessionId);
        } else if (ev.type === "error") {
          sessionRef.current = null;
          persistSession(null);
          setStopping(false);
        }
      },
      () => {
        // 审计 A：这里曾以 stoppingRef 打头——于是「停止」变成一道单向闩：按过之后
        // 任何 socket 断开都被整条吞掉（不播 disconnected、不裁定后端状态、不重连），
        // 而「重连」按钮只在 connectionLost 时才渲染，恰恰是再也到不了的那个状态。
        // 桌面就此定格在绿灯徽章 + 可点的停止键上，对着一个已经不存在的会话。
        // 现在停止只压住**自动重连调度**（下面 onRunning 里那一行），状态迁移照走。
        if (sessionRef.current !== sessionId) return;
        dispatch({ type: "disconnected" });
        validateSession(sessionId, () => {
          // 停止在途：后端还没落终态（worker 可能正卡在一次 pa_agent step 里）。
          // 落在 disconnected 上等人手动重连，别去churn socket。
          if (stoppingRef.current) return;
          const attempt = reconnectAttemptsRef.current;
          if (attempt >= MAX_RECONNECT_ATTEMPTS) return; // give up; manual reconnect stays available
          reconnectAttemptsRef.current = attempt + 1;
          const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
          reconnectTimerRef.current = window.setTimeout(() => {
            if (sessionRef.current !== sessionId || stoppingRef.current) return;
            validateSession(sessionId, () => openSocketRef.current?.(sessionId));
          }, delay);
        });
      },
      () => {
        // FOLD 4：重连成功打开即把重试预算清零——否则"重连→又断"会累计消耗
        // MAX_RECONNECT_ATTEMPTS，几次抖动后彻底放弃；每次真正连上都应重获满额预算。
        if (stoppingRef.current || sessionRef.current !== sessionId) return;
        reconnectAttemptsRef.current = 0;
      },
    );
  }, [dispatch, refreshTrace, scheduleTraceRefresh, validateSession]);
  openSocketRef.current = openSocketFor;

  // 裁定 F·id5（option B + C 的响应处理）：
  //
  // B —— 停止键**保持可点**，只换字面为"正在停止…"，并且是显式幂等的（再点一次重发
  // 同一条停止命令，不是一个新动作）。为什么不禁用它：stop() 会置 stoppingRef，那道闩
  // 压住的是**恢复路径**（自动重连调度），而 ws.ts 的 send 在 CONNECTING 状态下会静默
  // 丢弃——两件事叠在一起时，第一次停止可能根本没落地，而此时若按钮已灰，桌面就永久
  // 定格在"绿灯 + 灰掉的停止键"上，对着一个还在烧配额的会话，用户再无出路。
  // 一个可以再点的按钮就是那个出路，代价只是视觉承诺弱一点。
  //
  // C —— 后端的答案不再被丢掉。`{"status":"not_active"}`（行还在、worker 已不在）与 404
  // （行都没了）说的是同一件事：**不会再有 `done` 帧了**。此前 `.catch(() => {})` 把它
  // 整条吞掉，于是桌面挂在"正在停止"上等一个永远不来的终态。现在这两种回答都直接去读
  // 落库的 run 记录收场（settleFromBackend 已经会按 completed/stopped/halted/其余分流
  // 播报诚实结局并清续跑 key）。
  // 刻意**没有**兜底定时器：那是被否掉的 option A。
  const stop = useCallback((closeSocket = false) => {
    const sessionId = sessionRef.current;
    stoppingRef.current = true;
    window.clearTimeout(reconnectTimerRef.current);
    if (sessionId) {
      setStopping(true);
      socketRef.current?.send("stop");
      void stopLiveSession(sessionId).then((res) => {
        // 会话已不属于本 hook（detach / stop(true) / 又起了一发）→ 一个字都不动。
        if (sessionRef.current !== sessionId) return;
        if (String(res?.status ?? "") !== "not_active") return;   // "stopping"：等 done 帧
        // 后端明说没有活着的 worker 了——别等 done，按落库记录收场。
        getRun(sessionId)
          .then((r) => { if (sessionRef.current === sessionId) settleFromBackend(sessionId, r); })
          .catch(() => {
            // 连 run 都读不到（后端不可达）：不编结局。松开闩让关闭回调那条既有的
            // 重连/裁定路径重新可用，用户还能手动重连去看一眼。
            if (sessionRef.current === sessionId) {
              stoppingRef.current = false;
              // 按钮也收回"正在停止…"：这一发的结局根本没读到，继续那样写就是在
              // 陈述一件我们并不知道的事。
              setStopping(false);
            }
          });
      }).catch((err) => {
        // 404 = 后端连这条 run 都没有（已被删/重启后清空）。与 not_active 同类：
        // 不会再有 done 帧，去读一次记录；读不到就如实收在 error 上，不假装它还活着。
        if (sessionRef.current !== sessionId) return;
        if ((err as { status?: number })?.status === 404) {
          getRun(sessionId)
            .then((r) => { if (sessionRef.current === sessionId) settleFromBackend(sessionId, r); })
            .catch(() => { if (sessionRef.current === sessionId) settleFromBackend(sessionId, null); });
          return;
        }
        // 审计 C（stop path）：这个 rejection 此前被 `.catch(() => {})` 整条吞掉。
        // stoppingRef 是一道只有 start / reconnect / resume 才解得开的闩，它压住的是
        // **恢复路径**：关闭回调里的自动重连调度与退避定时器（openSocketFor 的
        // onRunning 分支）。压住它的唯一正当理由是"停止已经发出去了，后端马上会落
        // 终态，别去 churn socket"——而请求根本没落地时那个前提不成立：会话极可能
        // 还在跑、还在烧真配额，此时恰恰最需要重连去看一眼。
        // 会话已经不属于本 hook 时（detach / stop(true) / 又起了一发都会把 sessionRef
        // 置成别的值）一个字都不动。
        if (sessionRef.current === sessionId) {
          stoppingRef.current = false;
          // 停止请求本身没落地（网络失败等）：按钮回到"停止"，让用户再来一次——
          // 顶着"正在停止…"是在报告一个没有发生过的动作。
          setStopping(false);
        }
      });
    }
    if (closeSocket) {
      sessionRef.current = null;
      socketRef.current?.close();
      socketRef.current = null;
      window.clearTimeout(traceTimerRef.current);
    }
  }, [settleFromBackend]);

  const start = useCallback(async (args: StartLiveArgs, seedCandles: Candle[] = []) => {
    stop(true);
    window.clearTimeout(traceTimerRef.current);
    setTraceRows([]);
    let sessionId: string;
    try {
      ({ session_id: sessionId } = await startLiveSession(args as never));
    } catch (err) {
      // 审计 A：这里曾 `...prev` 只换 run——于是上一次会话的 K 线、成交、权益曲线
      // 与分析全部留在屏幕上，顶着一行属于**没能开始的这一次**的错误状态；同时
      // run.id/cursor 被整块换掉，barsSeen 归 0、证据链接消失。一次从未产生会话的
      // 启动没有 K 线、没有成交、没有权益、没有 run id，桌面就该一样都不显示。
      setState({
        ...initialLiveSessionState(),
        run: { status: `error: ${String((err as Error).message ?? err)}` },
      });
      return;
    }
    sessionRef.current = sessionId;
    persistSession(sessionId);            // 记住活跃会话：刷新后可续跑
    reconnectAttemptsRef.current = 0;
    stoppingRef.current = false;
    setStopping(false);                   // 新会话：上一发的"正在停止…"不得留在按钮上
    setState({
      ...initialLiveSessionState({ id: sessionId, equity: args.cash }),
      candles: seedCandles,
    });
    openSocketFor(sessionId);
  }, [openSocketFor, stop]);

  const reconnect = useCallback(() => {
    const sessionId = sessionRef.current;
    if (!sessionId) return;
    window.clearTimeout(reconnectTimerRef.current);
    reconnectAttemptsRef.current = 0;
    stoppingRef.current = false;
    setStopping(false);   // 用户选择重连而不是继续等停止：按钮回到"停止"
    // 手动重连也先裁定：死会话直接诚实收场，绝不打开一个永远沉默的 socket
    validateSession(sessionId, () => openSocketFor(sessionId));
  }, [openSocketFor, validateSession]);

  // 卸载 = 离开页面，不是终止会话（Round 2 用户裁定）：只拆本地连接——置
  // stoppingRef 防关闭回调再调度重连（零僵尸 handler）、清定时器、关 socket——
  // 但**不**发 ws "stop"、不 POST /stop、不清续跑 key（start 时已 persistSession）。
  // 这让 tab 切换与 F5 同语义：回到本页时挂载期 resume 路径 getRun 校验仍
  // running 才重连；会话若在离开期间收束/失败，同一校验会 dropResume 丢弃。
  // 显式「停止」是唯一的终结者——字面意义上的唯一。
  // 审计 A（更正一句假话）：这里曾写「后端侧有界：会话到 max_bars 上限自行收束」。
  // 不成立——桌面**从不**发送 max_bars（LiveDesk 的启动载荷里没有这个字段，
  // schemas.py 默认 None），而 live.py 主循环的两处收束都被 `if params.max_bars is
  // not None` 挡着，外层是 `while not stop.is_set()`。所以一个被分离的会话会一直
  // 轮询 OKX、一直花 LLM 额度，直到有人显式停止它或后端重启为止。
  // 真正有界的只有并发：max_active_sessions（默认 3）——超出后启动会 429 失败，
  // 直到停掉其中一个。这半边（会话列表 / 远程停止）是 docs/future-work.md §「Desk
  // multi-session」记录的已知边界，不在本次修复范围内。
  const detach = useCallback(() => {
    stoppingRef.current = true;
    window.clearTimeout(reconnectTimerRef.current);
    window.clearTimeout(traceTimerRef.current);
    socketRef.current?.close();
    socketRef.current = null;
    sessionRef.current = null;
  }, []);

  const reset = useCallback(() => {
    stop(true);
    persistSession(null);                 // 用户显式重置：清掉续跑意图
    setState(initialLiveSessionState());
    setTraceRows([]);
  }, [stop]);

  // 刷新续跑（由 LiveDesk 校验后端仍在跑后调用）：重连同一 session_id，
  // 后端 ws_live 会重放事件日志重建桌面。已有活跃会话时 no-op——防止续跑的
  // 异步决策晚到、把用户刚手动启动的会话（sessionRef 已置）覆盖成幻影双 socket。
  const resume = useCallback((sessionId: string) => {
    if (sessionRef.current) return;
    sessionRef.current = sessionId;
    persistSession(sessionId);
    reconnectAttemptsRef.current = 0;
    stoppingRef.current = false;
    setStopping(false);
    setState(initialLiveSessionState({ id: sessionId }));
    openSocketFor(sessionId);
    refreshTrace(sessionId);
  }, [openSocketFor, refreshTrace]);

  // 确认持久化的会话已不在跑（completed/stopped/failed/interrupted）：只清续跑
  // 意图，不动当前状态（此刻没有活跃会话可动）。
  const dropResume = useCallback(() => {
    persistSession(null);
  }, []);

  // 卸载走 detach 而非 stop(true)：曾经的 stop(true) 让「切个 tab 看眼 Studio」
  // 杀死后端会话，而 F5（更粗暴的动作）反而保住它——语义倒挂（Round 2 审计 major）。
  useEffect(() => () => detach(), [detach]);

  // NOT just running|paused: a live agent sits in `waiting_closed_candle` between bars
  // and in `retrying` on an OKX blip. Both are still a live session.
  const streaming = isSessionActive(state.run);
  const connectionLost = state.run.status === "disconnected";

  return { state, traceRows, streaming, connectionLost, stopping, start, stop, reconnect, reset,
           detach, resume, dropResume };
}
