import type { Candle, Fill } from "../components/CandleChart";
import type { RunEvent } from "./ws";

const MAX_CANDLES = 500;
// L3：LiveDesk 的分析历史回填按同一上限截尾（多出的部分走"+N 条"与导出 JSON），
// 故导出为共享契约而非各写一个 20。
export const MAX_ANALYSES = 20;
// A desk left open for days must not grow without bound. The chart only overlays fills
// that fall inside the visible candles (<=500) and only shows the last handful in the
// table, so old entries are dead weight. On `done` the authoritative full history is
// replaced wholesale from the run report, so nothing is lost.
const MAX_EQUITY_POINTS = 2_000;
const MAX_FILLS = 1_000;

/** Which stage a slow node is blocked on right now (pa_agent: diagnosis -> decision). */
export interface ThinkingState {
  nodeId: string;
  stage: string;
  /** L5：stage2 走了程序合成的门控短路（没调 LLM）——芯片措辞据此换成"合成"。 */
  shortCircuited?: boolean;
}

export interface LiveRunState {
  id?: string;
  status?: string;
  cursor?: number;
  equity?: number;
  mode?: "live";
  message?: string;
  attempt?: number;
  lastBarTs?: number;
  latestTs?: number;
  candleStatus?: string;
  nextRetryMs?: number;
  thinking?: ThinkingState;
  /**
   * L2：熔断理由。defined = 熔断确已触发（两条真源：mid-run 的
   * {type:"status",status:"halted",reason} 事件，或落库报告的 **summary**.halted/
   * halt_reason）；空串 = 触发但后端没给理由（如实留白，不编）。
   */
  haltReason?: string;
  /** L4：warmup status 事件的 target_bars / capped_from（截断时才有后者）。 */
  warmupTarget?: number;
  warmupCappedFrom?: number;
}

/**
 * 审计 A：一段**永久跳过**的实时 bar。
 *
 * 生产方是 backend/alphaloom/api/live.py::_gap_fields（挂在恢复后那根 bar 的载荷上，
 * 三个键 gap_before/gap_from_ts/gap_to_ts 要么齐、要么全无）——完整契约写在 reducer 的
 * bar 分支上。`fromTs`/`toTs` 是**含**两端的桶起点。
 *
 * 两个时间戳可为 null：契约保证它们与 gap_before 同来同去，但半实现的载荷仍可能只带
 * 根数。那时如实说"范围未知"，绝不拿 0 冒充 1970-01-01。
 */
export interface LiveGap {
  fromTs: number | null;
  toTs: number | null;
  bars: number;
}

export interface LiveSessionState {
  run: LiveRunState;
  candles: Candle[];
  fills: Fill[];
  equityCurve: [number, number][];
  analyses: Record<string, any>[];
  activeNodeIds: string[];
  /**
   * 审计 A（证据连续性）：抓取重试风暴或任何长于一根 bar 的停顿之后，那几根在
   * 停顿期间收盘的 bar 会被**永久跳过**（live.py 的 `> last_ts` 过滤 + fetch_limit
   * 不回补积压）。后端在恢复后的那根 bar 上挂 `gap_before/gap_from_ts/gap_to_ts`
   * 自陈这段缺口（生产方 backend/alphaloom/api/live.py::_gap_fields）；这里累积成
   * **常驻**记录，因为"这段实时证据不完整"必须一直留在屏幕上——而状态轨做不到这件事：
   * bar 分支无条件把 status 写成 "running"，任何瞬态的 gap 状态都会被同一根恢复棒当场
   * 覆盖掉（这也是本轮删掉 liveDesk 那条 STATUS_RAIL_COPY.gap 的理由）。
   */
  gaps: LiveGap[];
}

export function initialLiveSessionState(
  seed: { id?: string; equity?: number } = {},
): LiveSessionState {
  return {
    run: { id: seed.id, status: seed.id ? "running" : undefined, cursor: -1,
      equity: seed.equity, mode: seed.id ? "live" : undefined },
    candles: [],
    fills: [],
    equityCurve: [],
    analyses: [],
    activeNodeIds: [],
    gaps: [],
  };
}

// L2：halted（熔断）与 done/stopped 同为终态——会话已被后端收束，停止键该灭就灭。
const TERMINAL = new Set(["done", "stopped", "halted"]);

function isTerminal(status?: string): boolean {
  const s = String(status ?? "");
  return TERMINAL.has(s) || s.startsWith("error");
}

/**
 * Is the backend session still alive?
 *
 * A live agent spends most of its life *not* in `running`: on 5m bars it sits in
 * `waiting_closed_candle` between bars, and dips into `retrying` on an OKX blip.
 * Anything that is not terminal is still a live session — otherwise the desk reports
 * itself idle mid-run and re-enables Start, letting you stack a second session on
 * top of the first.
 */
export function isSessionActive(run: Pick<LiveRunState, "id" | "status">): boolean {
  return !!run.id && !isTerminal(run.status);
}

function mergeCandle(candles: Candle[], candle: Candle): Candle[] {
  const seen = new Map(candles.map((c) => [c.ts, c]));
  seen.set(candle.ts, candle);
  return [...seen.values()].sort((a, b) => a.ts - b.ts).slice(-MAX_CANDLES);
}

export function liveSessionReducer(
  state: LiveSessionState,
  ev: RunEvent,
): LiveSessionState {
  switch (ev.type) {
    case "bar": {
      const barTs = typeof ev.candle?.ts === "number" ? ev.candle.ts : ev.ts;
      // 重连重放幂等（审计 A）：/ws/live 每次 accept 后都**无条件**把整份事件日志
      // 重放一遍（app.py ws_live），而两条重连路径（自动退避 / 手动「重连」）都
      // **不**重置 state——那是有意的：重置会丢掉已被日志裁剪的更早历史，也会丢掉
      // start 播种的 seedCandles，且救不了「队列注册竞态」那条重复投递路径。
      // 所以幂等必须落在 reducer 里，按 idx 判重：idx ≤ 已处理游标 = 这根我见过了。
      // 判重为真时 run 字段刷新与 mergeCandle（ts 键控，本就幂等）照常，但两个
      // **累加器**——equityCurve / fills——以及 gaps 必须跳过；否则一次网络抖动就把
      // 成交与权益点整份翻倍，权益图还会被喂进一段时间倒流的序列。
      // cursor === -1（initialLiveSessionState / resume 的重建路径）不判重：那正是
      // 要靠整份重放把桌面重建出来的场景。
      const prevCursor = typeof state.run.cursor === "number" ? state.run.cursor : -1;
      const replayed = typeof ev.idx === "number" && prevCursor >= 0 && ev.idx <= prevCursor;
      const run: LiveRunState = {
        ...state.run,
        status: "running",
        // 游标只进不退：重放是**升序**投递的，若照抄 ev.idx，第一根重放棒就把游标
        // 打回 0，其后每一根都判成"新棒"——判重当场失效，双计照旧。
        //
        // 审计复审：`idx` 缺席时**保留旧游标**，而不是把 `ev.idx`（= undefined）写回去。
        // 写回 undefined 会让下一次的 prevCursor 回落到 -1 那个哨兵值，于是 replayed
        // 恒为 false——这一根无 idx 的棒把判重器自己的解除令交给了它。紧随其后若是一次
        // 重连重放，equityCurve 与 fills 就整份翻倍，正是这个守卫存在的理由。
        // 顺带：undefined 游标还会让 LiveDesk 的 barsSeen 读成 0、currentLiveCandle 变
        // null，那是一个可观测的错状态，不只是"守卫悄悄不守了"。
        // 今天不可达（api/live.py 的 bar 载荷无条件带 idx），所以这是防御性收紧：
        // 守卫要么守着，要么把话说明白，不许静默失效（与下方 analysis 分支同一纪律）。
        cursor: typeof ev.idx === "number" ? Math.max(prevCursor, ev.idx) : state.run.cursor,
        equity: ev.equity,
        message: undefined,
        attempt: undefined,
        lastBarTs: barTs,
        latestTs: barTs,
        candleStatus: typeof ev.candle_status === "string" ? ev.candle_status : undefined,
        nextRetryMs: undefined,
        thinking: undefined,   // the decision this bar was waiting on has landed
      };
      const candles = ev.candle && typeof ev.candle.ts === "number"
        ? mergeCandle(state.candles, ev.candle as Candle)
        : state.candles;
      const equityCurve = !replayed && typeof ev.ts === "number" && typeof ev.equity === "number"
        ? [...state.equityCurve, [ev.ts, ev.equity] as [number, number]].slice(-MAX_EQUITY_POINTS)
        : state.equityCurve;
      const fills = replayed
        ? state.fills
        : [...state.fills, ...((ev.fills as Fill[] | undefined) ?? [])].slice(-MAX_FILLS);
      // ── 缺口自陈（审计 A）——生产方：backend/alphaloom/api/live.py::_gap_fields ────
      // 它由 LiveService._run 的轮询循环在每根实时棒上调用，结果 `**gap` 展开进那根
      // bar 的载荷（live.py 的 payload 构造处）。契约逐字如下，本分支按它写：
      //  · `gap_before : int ≥ 1`   —— 停顿期间收盘、被**永久跳过**的 bar 根数；
      //  · `gap_from_ts: int(ms)`   —— 第一根缺失 bar 的桶起点，**含**（prev + bar_ms）；
      //  · `gap_to_ts  : int(ms)`   —— 最后一根缺失 bar 的桶起点，**含**（ts − bar_ms）；
      //    只缺一根时 gap_from_ts === gap_to_ts。
      //  · 无缺口 → **三个键全部缺席**（不是 0、不是 null）。所以 `typeof === "number"`
      //    正是对的判据：恒在的 0 会让"这根没缺口"与"这个后端不报缺口"无从区分。
      //  · 判据是名义 bar 间隔 `(ts - prev_live_ts) // bar_ms - 1`；预热播种不算缺口，
      //    会话的第一根实时棒也永不带这三个键（last_live_ts 从 None 起）。
      //  · 字段骑在 bar 载荷上，所以重连重放经 live_event_log 原样带回——上面那个
      //    `replayed`（idx ≤ 游标）已经把重复累加挡住了。
      // 三个键要么齐、要么全无：只来了 gap_before 的载荷（手写/旧后端半实现）如实
      // 记根数，时间范围留 null 交给渲染侧说"范围未知"，绝不用 0 冒充 1970-01-01。
      const gapBars = !replayed && typeof ev.gap_before === "number" && ev.gap_before > 0
        ? ev.gap_before : 0;
      const gaps = gapBars > 0
        ? [...state.gaps, {
            fromTs: typeof ev.gap_from_ts === "number" ? ev.gap_from_ts : null,
            toTs: typeof ev.gap_to_ts === "number" ? ev.gap_to_ts : null,
            bars: gapBars,
          }]
        : state.gaps;
      return {
        ...state,
        run,
        candles,
        equityCurve,
        fills,
        gaps,
        activeNodeIds: (ev.active as string[] | undefined) ?? [],
      };
    }
    case "warmup": {
      // 预热播种一次性到货：合并进图表 K 线，但绝不碰 bars 进度 / 权益曲线 /
      // 成交——预热棒是"补上下文"，不是实时进度。
      const seeded = (Array.isArray(ev.candles) ? (ev.candles as Candle[]) : [])
        .filter((c) => typeof c?.ts === "number");
      if (!seeded.length) return state;
      let candles = state.candles;
      for (const c of seeded) candles = mergeCandle(candles, c);
      return { ...state, candles };
    }
    case "analysis": {
      // 与 bar 同一条重放纪律：event_idx 是后端的主键的一半（LiveAnalysisStore 的
      // PRIMARY KEY (session_id, event_idx)），所以它就是这条分析的身份。重连重放
      // 时同一条会再来一遍——见过就丢。缺该字段的载荷照旧追加（不因守卫丢事件）。
      if (typeof ev.event_idx === "number"
        && state.analyses.some((a) => a.event_idx === ev.event_idx)) return state;
      return { ...state, analyses: [...state.analyses, ev].slice(-MAX_ANALYSES) };
    }
    case "node_progress": {
      // A slow node announces the stage it is blocked on. Without this the desk sits
      // frozen for the whole ~30s pa_agent decision window.
      // L6：畸形事件（node_id/stage 缺失或非字符串）整条丢弃——渲染一个空 stage 的
      // "思考中 · " 比少一拍更糟。
      const nodeId = typeof ev.node_id === "string" ? ev.node_id : "";
      const stage = typeof ev.stage === "string" ? ev.stage : "";
      if (!nodeId || !stage) return state;
      return {
        ...state,
        run: {
          ...state.run,
          // L5：stage2 可能带 short_circuited:true（程序合成的门控短路，没调 LLM）。
          thinking: { nodeId, stage,
            ...(ev.short_circuited === true ? { shortCircuited: true } : {}) },
        },
      };
    }
    // 审计 W3：这里曾有 case "paused"——live 后端从不发它（暂停是回测 ws_runs 的
    // 机器，/ws/live 词表里没有 paused），死分支移除；未知事件走 default 原样忽略。
    case "done": {
      // L2：done 帧带 "status"（stopped|completed|halted）——按真实结局分流三种
      // 终态文案；缺失/completed 保持旧行为落 done。
      const settled = ev.status === "stopped" ? "stopped"
        : ev.status === "halted" ? "halted" : "done";
      return {
        ...state,
        run: { ...state.run, status: settled, message: undefined, attempt: undefined,
          thinking: undefined },
        activeNodeIds: [],
      };
    }
    case "error":
      return {
        ...state,
        run: { ...state.run, status: `error: ${ev.message}`,
          message: String(ev.message ?? ""), thinking: undefined },
      };
    case "report": {
      const report = (ev.report ?? {}) as { fills?: Fill[]; equity_curve?: [number, number][];
        summary?: unknown };
      // L2：报告摘要是熔断的另一条真源（settle 后 getRun 回填）——halted 时把理由
      // 落进 run.haltReason（后端没给理由就存空串，如实留白）。
      // review fold 2：真源是 **report.summary**（PaperBroker.summary() 里的
      // halted/halt_reason 被 live.py 整块挂到 report["summary"]），不是报告顶层。
      // 顶层读法对真实载荷永远为假——这条回填路径此前是死的。
      const summary = (report.summary && typeof report.summary === "object"
        ? report.summary : {}) as { halted?: unknown; halt_reason?: unknown };
      const halted = summary.halted === true;
      if (report.fills === undefined && report.equity_curve === undefined && !halted) return state;
      return {
        ...state,
        ...(halted ? { run: { ...state.run,
          haltReason: typeof summary.halt_reason === "string"
            ? summary.halt_reason : state.run.haltReason ?? "" } } : {}),
        fills: report.fills ?? state.fills,
        equityCurve: report.equity_curve ?? state.equityCurve,
      };
    }
    case "status": {
      // L2：mid-run 熔断走既有 status 词表（后端 aab0eb3）：
      // {"type":"status","status":"halted","mode":"live","reason":"<str>"}。
      const halted = ev.status === "halted";
      return {
        ...state,
        run: {
          ...state.run,
          status: ev.status,
          message: typeof ev.message === "string" ? ev.message : undefined,
          attempt: typeof ev.attempt === "number" ? ev.attempt : undefined,
          latestTs: typeof ev.latest_ts === "number" ? ev.latest_ts : state.run.latestTs,
          candleStatus: typeof ev.candle_status === "string"
            ? ev.candle_status : state.run.candleStatus,
          nextRetryMs: typeof ev.next_retry_ms === "number" ? ev.next_retry_ms : undefined,
          ...(halted && typeof ev.reason === "string" ? { haltReason: ev.reason } : {}),
          // L4：warmup 事件带 target_bars（截断时另带 capped_from）——留在 run 上
          // 供状态轨渲染 (N bars) / 琥珀截断变体。
          warmupTarget: typeof ev.target_bars === "number" ? ev.target_bars : state.run.warmupTarget,
          warmupCappedFrom: typeof ev.capped_from === "number"
            ? ev.capped_from : state.run.warmupCappedFrom,
        },
      };
    }
    case "disconnected":
      if (isTerminal(state.run.status)) return state;
      return { ...state, run: { ...state.run, status: "disconnected" } };
    default:
      return state;
  }
}
