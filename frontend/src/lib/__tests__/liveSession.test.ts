// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { describe, expect, it } from "vitest";
import {
  initialLiveSessionState,
  isSessionActive,
  liveSessionReducer,
  type LiveSessionState,
} from "../liveSession";

function bar(ts: number, close: number, extra: Record<string, unknown> = {}) {
  return {
    type: "bar" as const,
    idx: extra.idx as number ?? 0,
    ts,
    candle: { ts, open: close - 1, high: close + 1, low: close - 2, close, volume: 10 },
    equity: extra.equity as number ?? 10_000,
    active: (extra.active as string[]) ?? [],
    fills: (extra.fills as unknown[]) ?? [],
    ...extra,
  };
}

describe("isSessionActive", () => {
  // A live PA session spends most of its life in `waiting_closed_candle` (5m bars) and
  // dips into `retrying` on OKX blips. Treating only `running` as "active" made the
  // desk claim it was idle mid-session and RE-ENABLED the Start button, so a second
  // session could be launched on top of the first. Observed in a real live run.
  // 审计 W3：曾经的 "paused" 从这张词表撤下——live 后端从不发它（reducer 的
  // paused case 已随之删除，见 liveSession.ts）。
  it.each(["starting", "running", "waiting_closed_candle", "retrying", "disconnected"])(
    "treats %s as an active session", (status) => {
      expect(isSessionActive({ id: "s1", status })).toBe(true);
    });

  // L2：halted（熔断）加入终态词表——kill switch 收束的会话不许再顶着"活跃"。
  it.each(["done", "stopped", "halted", "error: bad live key"])(
    "treats %s as finished", (status) => {
      expect(isSessionActive({ id: "s1", status })).toBe(false);
    });

  it("is not active without a session id", () => {
    expect(isSessionActive({ status: "running" })).toBe(false);
    expect(isSessionActive({})).toBe(false);
  });
});

describe("liveSessionReducer", () => {
  it("starts from an idle initial state seeded with the run id and cash", () => {
    const state = initialLiveSessionState({ id: "s1", equity: 10_000 });
    expect(state.run.id).toBe("s1");
    expect(state.run.equity).toBe(10_000);
    expect(state.candles).toEqual([]);
    expect(state.fills).toEqual([]);
    expect(state.equityCurve).toEqual([]);
    expect(state.analyses).toEqual([]);
    expect(state.activeNodeIds).toEqual([]);
  });

  it("advances run state and appends candle, equity, and fills on a bar event", () => {
    const s0 = initialLiveSessionState({ id: "s1", equity: 10_000 });
    const s1 = liveSessionReducer(
      s0,
      bar(120_000, 2.6, { idx: 3, equity: 10_050, active: ["feed", "committee"],
        fills: [{ ts: 120_000, side: "buy", qty: 1, price: 2.6 }] }),
    );
    expect(s1.run.status).toBe("running");
    expect(s1.run.cursor).toBe(3);
    expect(s1.run.equity).toBe(10_050);
    expect(s1.run.lastBarTs).toBe(120_000);
    expect(s1.activeNodeIds).toEqual(["feed", "committee"]);
    expect(s1.candles).toHaveLength(1);
    expect(s1.candles[0].close).toBe(2.6);
    expect(s1.equityCurve).toEqual([[120_000, 10_050]]);
    expect(s1.fills).toHaveLength(1);
  });

  it("dedupes candles by ts and keeps them sorted ascending", () => {
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, bar(180_000, 3));
    state = liveSessionReducer(state, bar(120_000, 2));
    state = liveSessionReducer(state, bar(180_000, 3.5)); // same ts -> replace, not duplicate
    expect(state.candles.map((c) => c.ts)).toEqual([120_000, 180_000]);
    expect(state.candles[1].close).toBe(3.5);
  });

  it("appends analysis events and caps history at 20", () => {
    let state = initialLiveSessionState({ id: "s1" });
    for (let i = 0; i < 25; i++) {
      state = liveSessionReducer(state, { type: "analysis", event_idx: i, prompt_hash: `h${i}` });
    }
    expect(state.analyses).toHaveLength(20);
    expect(state.analyses[0].event_idx).toBe(5);
    expect(state.analyses[19].event_idx).toBe(24);
  });

  it("updates status, attempt, message, and next retry on a status event", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    const s1 = liveSessionReducer(s0, {
      type: "status", status: "retrying", attempt: 2,
      message: "temporary OKX timeout", next_retry_ms: 4_000,
    });
    expect(s1.run.status).toBe("retrying");
    expect(s1.run.attempt).toBe(2);
    expect(s1.run.message).toBe("temporary OKX timeout");
    expect(s1.run.nextRetryMs).toBe(4_000);
  });

  it("marks the run done and clears active nodes", () => {
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, bar(120_000, 2, { active: ["feed"] }));
    state = liveSessionReducer(state, { type: "done", report: { fills: [], equity_curve: [] } });
    expect(state.run.status).toBe("done");
    expect(state.activeNodeIds).toEqual([]);
  });

  it("replaces fills and equity from a final report", () => {
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, bar(120_000, 2, { fills: [{ ts: 1, side: "buy", qty: 1, price: 2 }] }));
    state = liveSessionReducer(state, {
      type: "report",
      report: {
        fills: [{ ts: 120_000, side: "sell", qty: 2, price: 3 }],
        equity_curve: [[120_000, 10_010]],
      },
    });
    expect(state.fills).toEqual([{ ts: 120_000, side: "sell", qty: 2, price: 3 }]);
    expect(state.equityCurve).toEqual([[120_000, 10_010]]);
  });

  it("ignores a report with no fills or curve rather than clobbering state", () => {
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, bar(120_000, 2, { fills: [{ ts: 1, side: "buy", qty: 1, price: 2 }] }));
    const after = liveSessionReducer(state, { type: "report", report: {} });
    expect(after.fills).toEqual(state.fills);
    expect(after.equityCurve).toEqual(state.equityCurve);
  });

  it("marks the run as an error with the message", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    const s1 = liveSessionReducer(s0, { type: "error", message: "bad live key" });
    expect(s1.run.status).toBe("error: bad live key");
    expect(s1.run.message).toBe("bad live key");
  });

  it("tracks which stage a slow node is thinking about", () => {
    // pa_agent blocks ~30s per bar on two huge LLM calls and emits no bar event
    // until it finishes. node_progress is the only thing keeping the desk alive.
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, { type: "node_progress", node_id: "pa", stage: "diagnosis", ts: 1 });
    expect(state.run.thinking).toEqual({ nodeId: "pa", stage: "diagnosis" });

    state = liveSessionReducer(state, { type: "node_progress", node_id: "pa", stage: "decision", ts: 1 });
    expect(state.run.thinking).toEqual({ nodeId: "pa", stage: "decision" });
  });

  it("clears thinking once the bar it was deciding on arrives", () => {
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, { type: "node_progress", node_id: "pa", stage: "decision", ts: 1 });
    state = liveSessionReducer(state, bar(120_000, 2));
    expect(state.run.thinking).toBeUndefined();
  });

  it("clears thinking when the run ends or errors", () => {
    const thinking = liveSessionReducer(
      initialLiveSessionState({ id: "s1" }),
      { type: "node_progress", node_id: "pa", stage: "diagnosis", ts: 1 },
    );
    expect(liveSessionReducer(thinking, { type: "done", report: {} }).run.thinking).toBeUndefined();
    expect(liveSessionReducer(thinking, { type: "error", message: "x" }).run.thinking).toBeUndefined();
  });

  // 审计 W3：live 后端从不发 "paused"（暂停是回测 ws_runs 的机器）——reducer 的
  // paused case 已删除，一个漂进来的同名事件按未知事件走 default，状态原样不动。
  it("ignores a stray 'paused' event — the live vocabulary has no pause", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    const running = { ...s0, run: { ...s0.run, status: "running" } };
    expect(liveSessionReducer(running, { type: "paused" })).toBe(running);
  });

  it("downgrades a live status to disconnected but never overrides a terminal status", () => {
    const running = liveSessionReducer(
      { ...initialLiveSessionState({ id: "s1" }), run: { id: "s1", status: "running" } },
      { type: "disconnected" },
    );
    expect(running.run.status).toBe("disconnected");

    for (const terminal of ["done", "stopped", "error: boom"]) {
      const state: LiveSessionState = {
        ...initialLiveSessionState({ id: "s1" }),
        run: { id: "s1", status: terminal },
      };
      expect(liveSessionReducer(state, { type: "disconnected" }).run.status).toBe(terminal);
    }
  });
});

// ── missing-UI W1：done 帧 status 分流（L2）· 熔断（L2）· warmup 计数（L4）·
//    门控短路（L5）· 畸形进度（L6）──
describe("liveSessionReducer — settle statuses & honesty flags (missing-UI W1)", () => {
  it("routes the done frame's status field: stopped / halted / completed / absent", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    expect(liveSessionReducer(s0, { type: "done", status: "stopped" }).run.status).toBe("stopped");
    expect(liveSessionReducer(s0, { type: "done", status: "halted" }).run.status).toBe("halted");
    expect(liveSessionReducer(s0, { type: "done", status: "completed" }).run.status).toBe("done");
    expect(liveSessionReducer(s0, { type: "done" }).run.status).toBe("done");
  });

  it("consumes a mid-run halted status event (existing status vocabulary) with its reason", () => {
    // 后端 aab0eb3：{"type":"status","status":"halted","mode":"live","reason":"<str>"}
    const s0 = initialLiveSessionState({ id: "s1" });
    const s1 = liveSessionReducer(s0, {
      type: "status", status: "halted", mode: "live", reason: "max drawdown 12% > 10%",
    });
    expect(s1.run.status).toBe("halted");
    expect(s1.run.haltReason).toBe("max drawdown 12% > 10%");
  });

  // review fold 2：这三条此前钉的是**捏造的形状**（halted/halt_reason 挂在报告
  // 顶层）。真实载荷把 PaperBroker.summary() 整块挂在 report["summary"] 下
  // （live.py:545-553 + brokers/paper.py:138-139，后端测试 test_live_halt_status.py
  // 断言 report["summary"]["halted"] is True）——按真载荷重写。
  it("captures halted/halt_reason from report.summary without touching fills", () => {
    let state = initialLiveSessionState({ id: "s1" });
    state = liveSessionReducer(state, bar(120_000, 2, {
      fills: [{ ts: 120_000, side: "buy", qty: 1, price: 2 }] }));
    const settled = liveSessionReducer(state, {
      type: "report",
      report: { summary: { halted: true, halt_reason: "kill switch: loss cap" } },
    });
    expect(settled.run.haltReason).toBe("kill switch: loss cap");
    expect(settled.fills).toEqual(state.fills);   // 报告没带 fills：既有成交原样保留
  });

  it("ignores halted/halt_reason sitting at the report's top level (not the wire shape)", () => {
    const s1 = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      { type: "report", report: { halted: true, halt_reason: "nope" } });
    expect(s1.run.haltReason).toBeUndefined();
  });

  it("keeps haltReason defined-but-empty when the summary halts with no reason", () => {
    const s1 = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      { type: "report", report: { summary: { halted: true } } });
    expect(s1.run.haltReason).toBe("");   // 触发了但没理由：如实留白，不编一个
  });

  it("keeps haltReason undefined when the summary says the session did not halt", () => {
    const s1 = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      { type: "report", report: { fills: [], equity_curve: [],
        summary: { halted: false, halt_reason: "" } } });
    expect(s1.run.haltReason).toBeUndefined();
  });

  it("captures warmup target_bars and capped_from from the warmup status event (L4)", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    const normal = liveSessionReducer(s0, { type: "status", status: "warmup", target_bars: 30 });
    expect(normal.run.warmupTarget).toBe(30);
    expect(normal.run.warmupCappedFrom).toBeUndefined();

    const capped = liveSessionReducer(s0, {
      type: "status", status: "warmup", target_bars: 100, capped_from: 500 });
    expect(capped.run.warmupTarget).toBe(100);
    expect(capped.run.warmupCappedFrom).toBe(500);
  });

  it("carries short_circuited into the thinking state (L5)", () => {
    const s1 = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      { type: "node_progress", node_id: "pa", stage: "decision", short_circuited: true, ts: 1 });
    expect(s1.run.thinking).toEqual({ nodeId: "pa", stage: "decision", shortCircuited: true });

    // 不带标志的常规进度不长这个键
    const s2 = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      { type: "node_progress", node_id: "pa", stage: "decision", ts: 1 });
    expect(s2.run.thinking).toEqual({ nodeId: "pa", stage: "decision" });
  });

  it("drops a malformed node_progress event instead of rendering an empty stage (L6)", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    expect(liveSessionReducer(s0, { type: "node_progress", node_id: "pa", ts: 1 })).toBe(s0);
    expect(liveSessionReducer(s0, { type: "node_progress", stage: "decision", ts: 1 })).toBe(s0);
    expect(liveSessionReducer(s0, { type: "node_progress", node_id: 7, stage: 42, ts: 1 })).toBe(s0);
  });
});

describe("liveSessionReducer warmup event", () => {
  // 预热播种一次性到货：K 线并进图表，但 bars 进度 / 权益曲线 / 成交
  // 一概不动——预热是"补上下文"，不是实时进度。
  it("merges seeded candles without touching progress, equity, or fills", () => {
    const s0 = initialLiveSessionState({ id: "s1", equity: 10_000 });
    const s1 = liveSessionReducer(s0, {
      type: "warmup", mode: "live", bars: 2,
      from_ts: 60_000, to_ts: 120_000,
      candles: [
        { ts: 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3 },
        { ts: 120_000, open: 1.5, high: 2.5, low: 1, close: 2, volume: 4 },
      ],
    });
    expect(s1.candles.map((c) => c.ts)).toEqual([60_000, 120_000]);
    expect(s1.run.cursor).toBe(-1);
    expect(s1.equityCurve).toEqual([]);
    expect(s1.fills).toEqual([]);
  });

  it("deduplicates against preview-seeded candles by timestamp", () => {
    const s0: LiveSessionState = {
      ...initialLiveSessionState({ id: "s1", equity: 10_000 }),
      candles: [{ ts: 60_000, open: 1, high: 2, low: 0.5, close: 1.4, volume: 3 }],
    };
    const s1 = liveSessionReducer(s0, {
      type: "warmup", mode: "live", bars: 1, from_ts: 60_000, to_ts: 60_000,
      candles: [{ ts: 60_000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3, confirmed: true }],
    });
    expect(s1.candles).toHaveLength(1);
    expect(s1.candles[0].close).toBe(1.5);   // 播种行是确权版本，覆盖预览行
  });

  it("ignores a malformed warmup event", () => {
    const s0 = initialLiveSessionState({ id: "s1", equity: 10_000 });
    expect(liveSessionReducer(s0, { type: "warmup", candles: "nope" })).toBe(s0);
  });
});

// ── 审计 A：重连重放的幂等 ──
// /ws/live 每次 accept 后都无条件重放整份事件日志，而两条重连路径都**不**重置
// state（重置会丢掉被日志裁剪的历史和 seedCandles）。所以 reducer 自己必须按 idx
// 判重，否则一次网络抖动就把成交与权益点整份翻倍。
describe("liveSessionReducer — reconnect replay is idempotent", () => {
  const fourBars = [
    bar(60_000, 10, { idx: 0, equity: 10_000 }),
    bar(120_000, 11, { idx: 1, equity: 10_010, fills: [{ ts: 120_000, side: "buy", qty: 1, price: 11 }] }),
    bar(180_000, 12, { idx: 2, equity: 10_020 }),
    bar(240_000, 13, { idx: 3, equity: 10_030, fills: [{ ts: 240_000, side: "sell", qty: 1, price: 13 }] }),
  ];
  const fold = (s: LiveSessionState, evs: Record<string, unknown>[]) =>
    evs.reduce((acc, ev) => liveSessionReducer(acc, ev as never), s);

  it("re-folding the identical bar log appends no equity point and no fill", () => {
    const live = fold(initialLiveSessionState({ id: "s1", equity: 10_000 }), fourBars);
    expect(live.equityCurve).toHaveLength(4);
    expect(live.fills).toHaveLength(2);

    const replayed = fold(live, fourBars);      // 重连：后端重放同一份日志
    expect(replayed.equityCurve).toHaveLength(4);
    expect(replayed.fills).toHaveLength(2);
    // 双计的第二个症状：权益图被喂进一段时间倒流的序列。
    const ts = replayed.equityCurve.map(([t]) => t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(new Set(ts).size).toBe(ts.length);
  });

  it("a genuinely new bar after the replay IS appended", () => {
    let s = fold(initialLiveSessionState({ id: "s1", equity: 10_000 }), fourBars);
    s = fold(s, fourBars);
    s = liveSessionReducer(s, bar(300_000, 14, { idx: 4, equity: 10_040 }) as never);
    expect(s.equityCurve).toHaveLength(5);
    expect(s.run.cursor).toBe(4);
  });

  it("the resume path (cursor -1) still rebuilds the whole curve from the replay", () => {
    const rebuilt = fold(initialLiveSessionState({ id: "s1" }), fourBars);
    expect(rebuilt.equityCurve).toHaveLength(4);
    expect(rebuilt.fills).toHaveLength(2);
    expect(rebuilt.run.cursor).toBe(3);
  });

  it("the cursor never walks backwards while the log replays", () => {
    let s = fold(initialLiveSessionState({ id: "s1", equity: 10_000 }), fourBars);
    s = liveSessionReducer(s, fourBars[0] as never);   // 重放的第一根（最老的）
    expect(s.run.cursor).toBe(3);
  });

  // 审计复审：**没有 idx 的 bar 不许把判重器解除掉**。此前 `cursor: ev.idx` 的 else 分支
  // 会写回 undefined，而下一次的 prevCursor 据此回落到 -1 那个哨兵值（"整份重放重建"），
  // 于是 replayed 恒为 false —— 紧随其后的一次重连重放就把权益点与成交整份翻倍。
  // 今天不可达（live.py 的 bar 载荷无条件带 idx），所以这是防御性收紧：守卫要么守着，
  // 要么把话说明白，不许静默失效。
  it("a bar without idx keeps the cursor (it must not disarm the dedupe)", () => {
    let s = fold(initialLiveSessionState({ id: "s1", equity: 10_000 }), fourBars);
    expect(s.run.cursor).toBe(3);
    const noIdx = { ...bar(300_000, 14, { equity: 10_040 }) } as Record<string, unknown>;
    delete noIdx.idx;
    s = liveSessionReducer(s, noIdx as never);
    // 回归点：此前这里是 undefined。
    expect(s.run.cursor).toBe(3);
    // 且判重仍然武装着：紧接着的重连重放一个点都不许再加。
    const before = s.equityCurve.length;
    const beforeFills = s.fills.length;
    s = fold(s, fourBars);
    expect(s.equityCurve).toHaveLength(before);
    expect(s.fills).toHaveLength(beforeFills);
  });

  it("the same analysis event folded twice is stored once", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    const ev = { type: "analysis", event_idx: 7, bar_ts: 120_000, output: { suggestion: "wait" } };
    const s1 = liveSessionReducer(s0, ev as never);
    const s2 = liveSessionReducer(s1, ev as never);
    expect(s2.analyses).toHaveLength(1);
  });

  it("analysis events without event_idx are still appended (no field, no dedupe)", () => {
    const s0 = initialLiveSessionState({ id: "s1" });
    const ev = { type: "analysis", bar_ts: 120_000 };
    const s2 = liveSessionReducer(liveSessionReducer(s0, ev as never), ev as never);
    expect(s2.analyses).toHaveLength(2);
  });
});

// ── 审计 A：实时缺口的自陈 ────────────────────────────────────────────────────────
//
// 抓取停顿跨过整根 bar 时，那几根**永远**补不回来（live.py 的 `> last_ts` 过滤 +
// fetch_limit 不回补积压）。生产方是 **backend/alphaloom/api/live.py::_gap_fields**，
// 由 LiveService._run 的轮询循环逐棒调用，结果 `**gap` 展开进那根 bar 的载荷。
//
// 这一组此前是**自造载荷**的：三个字段名是手写进事件里的，所以它证明的是"reducer 的
// 算术对"，而不是"这个功能活着"——生产方要是不存在、或改了字段名，它照旧全绿
// （复审判定：BLOCKING，死 UI + 假证据）。现在分两层：
//  1. 契约层：直接去读生产方的源码，把三个字段名与"无缺口 → 键缺席"这件事钉在那里。
//     生产方改名/改成恒在的 0，这一条当场红。
//  2. 行为层：事件由 `gapFields()` 造，而它复刻生产方的算术（含两端、名义 bar 间隔），
//     不再手抄字面量。
const PRODUCER_PATH = "../backend/alphaloom/api/live.py";

/**
 * 读生产方源码。前端 tsconfig 的 `types` 只有 vite/client（没有 @types/node），而为一条
 * 契约用例把 node 类型拉进前端依赖不划算——这里只用到两个函数，就地声明它们的形状。
 */
async function readProducer(): Promise<{ exists: boolean; src: string }> {
  const fs = await (import("node:fs" as string) as Promise<{
    existsSync(p: string): boolean;
    readFileSync(p: string, enc: string): string;
  }>);
  if (!fs.existsSync(PRODUCER_PATH)) return { exists: false, src: "" };
  return { exists: true, src: fs.readFileSync(PRODUCER_PATH, "utf8") };
}

/**
 * 复刻 backend/alphaloom/api/live.py::_gap_fields 的**契约**（不是它的实现细节）：
 *  · `gap_before : int ≥ 1` —— (ts − prev) // bar_ms − 1；
 *  · `gap_from_ts: int(ms)` —— prev + bar_ms（第一根缺失 bar 的桶起点，**含**）；
 *  · `gap_to_ts  : int(ms)` —— ts − bar_ms（最后一根缺失 bar 的桶起点，**含**）；
 *  · 无缺口 / 没有上一根实时棒 → **三个键全部缺席**（不是 0、不是 null）。
 */
function gapFields(prevLiveTs: number | null, ts: number, barMs: number): Record<string, number> {
  if (prevLiveTs === null || barMs <= 0) return {};
  const missing = Math.floor((ts - prevLiveTs) / barMs) - 1;
  if (missing <= 0) return {};
  return { gap_before: missing, gap_from_ts: prevLiveTs + barMs, gap_to_ts: ts - barMs };
}

describe("live gap — 与生产方的契约（backend/alphaloom/api/live.py::_gap_fields）", () => {
  it("生产方真的存在，并且发的正是这三个字段名", async () => {
    // 缺席就红，不静默跳过：这条用例的全部价值就是"去看一眼生产方还在不在"。
    const { exists, src } = await readProducer();
    expect(exists, `找不到生产方 ${PRODUCER_PATH}`).toBe(true);

    const fn = src.slice(src.indexOf("def _gap_fields("));
    expect(fn.startsWith("def _gap_fields("), "_gap_fields 不见了（被改名或删除？）").toBe(true);
    const body = fn.slice(0, fn.indexOf("\ndef ", 1));
    for (const key of ["gap_before", "gap_from_ts", "gap_to_ts"]) {
      expect(body, `_gap_fields 不再发 ${key}——消费方（liveSession reducer）会当场变成死代码`)
        .toContain(`"${key}"`);
    }
    // 无缺口 = 键缺席（而不是恒在的 0）：消费方的 `typeof === "number"` 判据据此成立。
    expect(body).toContain("return {}");
    // 字段骑在 bar 载荷上（没有新事件类型），所以重连重放会原样带回。
    expect(src).toContain("**gap");
  });
});

describe("liveSessionReducer — skipped live bars are recorded", () => {
  const BAR_MS = 60_000;

  it("accumulates a gap from the bar that discloses it, and keeps it across later bars", () => {
    let s = liveSessionReducer(initialLiveSessionState({ id: "s1", equity: 10_000 }),
      bar(60_000, 10, { idx: 0, ...gapFields(null, 60_000, BAR_MS) }) as never);
    // 会话第一根实时棒永不带缺口（生产方的 last_live_ts 从 None 起）。
    expect(s.gaps).toEqual([]);

    // 停顿跨过 120_000 与 180_000 两根，240_000 这根恢复：missing = 2，
    // 范围含两端 = [120_000, 180_000]。
    s = liveSessionReducer(s, bar(240_000, 12, {
      idx: 1, ...gapFields(60_000, 240_000, BAR_MS) }) as never);
    expect(s.gaps).toEqual([{ fromTs: 120_000, toTs: 180_000, bars: 2 }]);

    s = liveSessionReducer(s, bar(300_000, 13, {
      idx: 2, ...gapFields(240_000, 300_000, BAR_MS) }) as never);
    expect(s.gaps).toHaveLength(1);            // 常驻：不被后续 bar 冲掉
  });

  it("只缺一根时 from === to（两端都含）", () => {
    let s = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      bar(60_000, 10, { idx: 0 }) as never);
    s = liveSessionReducer(s, bar(180_000, 11, {
      idx: 1, ...gapFields(60_000, 180_000, BAR_MS) }) as never);
    expect(s.gaps).toEqual([{ fromTs: 120_000, toTs: 120_000, bars: 1 }]);
  });

  it("contiguous bars record no gap", () => {
    let s = initialLiveSessionState({ id: "s1", equity: 10_000 });
    let prev: number | null = null;
    for (const [i, ts] of [60_000, 120_000, 180_000].entries()) {
      s = liveSessionReducer(s, bar(ts, 10 + i, { idx: i, ...gapFields(prev, ts, BAR_MS) }) as never);
      prev = ts;
    }
    expect(s.gaps).toEqual([]);
  });

  it("a replayed gap bar does not double-record the gap", () => {
    const gapBar = bar(240_000, 12, { idx: 1, ...gapFields(60_000, 240_000, BAR_MS) });
    let s = liveSessionReducer(initialLiveSessionState({ id: "s1", equity: 10_000 }),
      bar(60_000, 10, { idx: 0 }) as never);
    s = liveSessionReducer(s, gapBar as never);
    s = liveSessionReducer(s, gapBar as never);   // 重连重放（字段骑在 bar 上，原样带回）
    expect(s.gaps).toHaveLength(1);
  });

  it("半实现的载荷（只带根数）如实记根数，范围留 null——绝不拿 0 冒充 1970-01-01", () => {
    let s = liveSessionReducer(initialLiveSessionState({ id: "s1" }),
      bar(60_000, 10, { idx: 0 }) as never);
    s = liveSessionReducer(s, bar(240_000, 12, { idx: 1, gap_before: 2 }) as never);
    expect(s.gaps).toEqual([{ fromTs: null, toTs: null, bars: 2 }]);
  });
});
