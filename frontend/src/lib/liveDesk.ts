// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import type { Candle } from "../components/CandleChart";
import { formatDateTime, type InterfaceLanguage } from "./formatLocale";
import type { TraceRow } from "./insights";
import {
  isGateProtocol,
  type GateProtocolCard,
  type LocalizedText,
  type Loom,
} from "./loom";

export type LiveStageState = "waiting" | "seen" | "active";

export interface LiveStageSnapshot {
  id: string;
  title: LocalizedText;
  body: LocalizedText;
  tone: GateProtocolCard["tone"];
  nodeIds: string[];
  state: LiveStageState;
  lastEventIdx?: number;
}

export type LiveBarDirection = "up" | "down" | "flat";

export interface LiveBarTapeItem extends Candle {
  direction: LiveBarDirection;
  isCurrent: boolean;
}

export interface LiveAnalysisEvidence {
  eventIdx: number | null;
  prompt: string;
  model: string;
  contextBars: number;
  riskNodes: string[];
  reflectionNodes: string[];
  confidence: string;
  drawdown: string;
  barTime: string;
}

export type LiveStatusTone = "slate" | "blue" | "green" | "amber" | "red";

export interface LiveRunStatusInput {
  status?: string;
  message?: string;
  attempt?: number;
  barsSeen: number;
  lastBarTs?: number;
  latestTs?: number;
  candleStatus?: string;
  nextRetryMs?: number;
  activePath: string[];
  latestAnalysisPrompt?: string;
  /** L4：warmup status 事件的 target_bars——有值时轨道标签带 (N bars/根)。 */
  warmupTargetBars?: number;
  /** L4：warmup 被上限截断时的原始目标——出现即切琥珀变体并写明"欠热"。 */
  warmupCappedFrom?: number;
}

export interface LiveRunStatusSummary {
  label: string;
  detail: string;
  tone: LiveStatusTone;
  badges: string[];
}

export type LivePreflightState = "ready" | "warning" | "blocked";

export interface LivePreflightInput {
  llmMode?: "offline" | "live" | "none" | null;
  // FOLD 1：该蓝图是否真的要用 LLM（真源 = 编译证书 llm_calls_per_bar > 0）。
  // 无LLM 模式仅在此为真时拦启动；确定性蓝图（0 次/bar）照常放行。
  // 审计 W3：三态——null/缺省 = 证书还不存在（编译中/编译失败），此时**不许**
  // 断言"确定性（0 次/bar）"，按保守未验证态拦启动并如实说明；只有证书在手
  // 且 llm_calls_per_bar==0 时才亮"无需 LLM"的绿卡。
  blueprintNeedsLlm?: boolean | null;
  hasBlueprint: boolean;
  compileErrors: Array<{ message?: string }>;
  inst?: string;
  bar?: string;
  /** Result of the explicit pre-launch OKX candle check. */
  marketPreviewStatus?: "idle" | "loading" | "ready" | "error";
  cash: number;
  feeRate: number;
}

export interface LivePreflightItem {
  id: "llm" | "compile" | "market" | "broker";
  label: string;
  detail: string;
  state: LivePreflightState;
}

const BAR_MS: Record<string, number> = {
  "1m": 60_000, "3m": 180_000, "5m": 300_000, "15m": 900_000, "30m": 1_800_000,
  "1H": 3_600_000, "2H": 7_200_000, "4H": 14_400_000, "6H": 21_600_000,
  "12H": 43_200_000, "1D": 86_400_000,
};

/** Milliseconds in one bar of the given interval. Unknown intervals fall back to 1m. */
export function barToMs(bar: string): number {
  return BAR_MS[bar] ?? 60_000;
}

export function currentLiveCandle(candles: Candle[], cursor?: number): Candle | null {
  if (!candles.length || cursor === undefined || cursor < 0) return null;
  return candles[Math.min(cursor, candles.length - 1)] ?? null;
}

export function summarizeLivePreflight(input: LivePreflightInput): LivePreflightItem[] {
  return [
    llmPreflight(input.llmMode, input.blueprintNeedsLlm ?? null),
    compilePreflight(input.hasBlueprint, input.compileErrors),
    marketPreflight(input.inst, input.bar, input.marketPreviewStatus ?? "idle"),
    brokerPreflight(input.cash, input.feeRate),
  ];
}

/** 状态横杆的展示语言。默认 en 保持旧调用兼容；LiveDesk 显式传当前 lang。 */
export type LiveRailLang = "zh" | "en";

export function summarizeLiveRunStatus(
  input: LiveRunStatusInput,
  lang: LiveRailLang = "en",
): LiveRunStatusSummary {
  const normalized = String(input.status ?? "idle").toLowerCase();
  let base = statusCopy(normalized, input.message, lang);
  // L4：warmup 的诚实计数——标签带目标根数；被上限截断时（capped_from 在场）换
  // 琥珀变体并明说"先播 N 根（目标 M）——初期决策可能欠热"。截断文案压过后端
  // message：这一刻用户最需要的是欠热警示，不是播种流水账。
  if (normalized === "warmup" && typeof input.warmupTargetBars === "number") {
    const n = input.warmupTargetBars;
    const label = `${base.label}${lang === "zh" ? `（${n} 根）` : ` (${n} bars)`}`;
    if (typeof input.warmupCappedFrom === "number") {
      base = {
        label,
        detail: lang === "zh"
          ? `预热被上限截断：先播 ${n} 根（目标 ${input.warmupCappedFrom}）——初期决策可能欠热`
          : `warmup capped: seeding ${n} bars (target ${input.warmupCappedFrom}) — early decisions may be under-warmed`,
        tone: "amber",
      };
    } else {
      base = { ...base, label };
    }
  }
  const badge = RAIL_BADGES[lang];
  const badges = [badge.bars(input.barsSeen)];
  if (typeof input.attempt === "number") badges.push(badge.attempt(input.attempt));
  if (typeof input.lastBarTs === "number") badges.push(badge.lastBar(formatUtcMinute(input.lastBarTs)));
  if (input.candleStatus) badges.push(badge.candleStatus(input.candleStatus));
  if (typeof input.latestTs === "number") badges.push(badge.latest(formatUtcMinute(input.latestTs)));
  if (typeof input.nextRetryMs === "number") badges.push(badge.nextPoll(Math.round(input.nextRetryMs / 1000)));
  if (input.activePath.length) badges.push(badge.path(input.activePath.join(" -> ")));
  if (input.latestAnalysisPrompt) badges.push(`prompt ${input.latestAnalysisPrompt.slice(0, 12)}`);
  return { ...base, badges };
}

/** 决策周期面板 "llm cadence" 那一格用到的、**已本地化**的文案（真源在 LiveDesk 的 labels）。 */
export interface LiveCadenceCopy {
  nextAnalysis: string;
  lastAnalysis: string;
  firstProcessedBar: string;
  /** 侧栏解说对本次会话根本没开时说的那一句（不含任何 bar 号）。 */
  sidecarOff: string;
}

export interface LiveCadenceInput {
  /** **本次会话**是否真的开了 LLM 侧栏解说（start 时冻结的 params.analysis）。 */
  sidecarOn: boolean;
  streaming: boolean;
  /** run.id 是否存在（区分"还没起跑"与"跑了 0 根"）。 */
  hasRun: boolean;
  gateLabel?: string | null;
  barsSeen: number;
  analysisEvery: number;
  latestAnalysisTs?: number;
  copy: LiveCadenceCopy;
  lang?: InterfaceLanguage;
}

/**
 * "下一次 LLM: bar #N" 的诚实版本。
 *
 * 审计 A：这段算术描述的是**侧栏解说**的节奏，而 LiveDesk 对任何含 pa_agent 的蓝图
 * 都发 `analysis: false`（后端 live.py 的 `if params.analysis and …` 因此整条不跑）。
 * 于是旗舰蓝图上这一格在预报一个永远不会发生的排期，而它下面的"上次分析"读的是
 * 只有侧栏会填的 liveAnalyses，永远是 "-"。
 *
 * 侧栏没开时唯一诚实的输出是"不适用"：绝不能改成从成本证书推 "每根 bar · 2 次调用"
 * ——PRE-AI 闸门会跳过一部分 bar，那只是把一个错数字换成另一个错数字。
 */
export function buildCadenceLabels(
  input: LiveCadenceInput,
): { next: string; last: string | null } {
  const { copy } = input;
  if (!input.sidecarOn) return { next: copy.sidecarOff, last: null };
  const every = Math.max(1, input.analysisEvery);
  const nextEventIdx = input.barsSeen === 0
    ? 0
    : Math.ceil(input.barsSeen / every) * every;
  // 数据闸门期间的预报必须诚实：占位的 "bar #N" 只做节奏算术、完全无视闸门。
  const next = `${copy.nextAnalysis}: ${
    input.gateLabel && input.streaming
      ? input.gateLabel
      : input.barsSeen === 0 && !input.hasRun
        ? copy.firstProcessedBar
        : `bar #${nextEventIdx + 1}`
  }`;
  const last = `${copy.lastAnalysis}: ${
    typeof input.latestAnalysisTs === "number"
      ? formatDateTime(input.latestAnalysisTs, input.lang ?? "en")
      : "-"
  }`;
  return { next, last };
}

export function buildLiveBarTape(
  candles: Candle[],
  currentTs?: number,
  limit = 6,
): LiveBarTapeItem[] {
  const deduped = new Map<number, Candle>();
  for (const candle of candles) deduped.set(candle.ts, candle);
  return [...deduped.values()]
    .sort((a, b) => a.ts - b.ts)
    .slice(-Math.max(1, limit))
    .map((candle) => ({
      ...candle,
      direction: candle.close > candle.open ? "up" : candle.close < candle.open ? "down" : "flat",
      isCurrent: currentTs !== undefined && candle.ts === currentTs,
    }));
}

export function summarizeLiveAnalysisEvidence(row: Record<string, any>): LiveAnalysisEvidence {
  const input = (row.input_summary ?? {}) as Record<string, any>;
  const output = (row.output ?? {}) as Record<string, any>;
  const bar = (input.bar ?? {}) as Record<string, any>;
  const barTs = typeof row.bar_ts === "number"
    ? row.bar_ts
    : typeof bar.ts === "number" ? bar.ts : undefined;
  const confidence = typeof output.confidence === "number"
    ? `${Math.round(output.confidence * 100)}%`
    : "-";
  const drawdown = typeof input.drawdown === "number"
    ? `${(input.drawdown * 100).toFixed(2)}%`
    : "-";
  return {
    eventIdx: typeof row.event_idx === "number" ? row.event_idx : null,
    prompt: String(row.prompt_hash ?? "").slice(0, 12) || "-",
    model: String(row.model ?? "-"),
    contextBars: Array.isArray(input.recent_candles) ? input.recent_candles.length : 0,
    riskNodes: objectKeys(input.risk_outputs),
    reflectionNodes: objectKeys(input.reflection_memory),
    confidence,
    drawdown,
    barTime: barTs === undefined ? "-" : formatUtcMinute(barTs),
  };
}

export function buildLiveStageSnapshots({
  loom,
  activeNodeIds,
  traceRows,
}: {
  loom: Loom;
  activeNodeIds: string[];
  traceRows: TraceRow[];
}): LiveStageSnapshot[] {
  const validNodeIds = new Set(loom.nodes.map((node) => node.id));
  const active = new Set(activeNodeIds);
  const seen = new Map<string, number>();
  for (const row of traceRows) {
    if (!validNodeIds.has(row.node_id)) continue;
    seen.set(row.node_id, Math.max(seen.get(row.node_id) ?? -1, row.event_idx));
  }

  return liveStageCards(loom).map((card) => {
    const nodeIds = Array.isArray(card.nodes)
      ? card.nodes.filter((id): id is string => typeof id === "string" && validNodeIds.has(id))
      : [];
    const activeHere = nodeIds.some((id) => active.has(id));
    const seenEventIdx = Math.max(-1, ...nodeIds.map((id) => seen.get(id) ?? -1));
    return {
      id: card.id,
      title: card.title,
      body: card.body,
      tone: card.tone,
      nodeIds,
      state: activeHere ? "active" : seenEventIdx >= 0 ? "seen" : "waiting",
      ...(seenEventIdx >= 0 ? { lastEventIdx: seenEventIdx } : {}),
    };
  });
}

function liveStageCards(loom: Loom): GateProtocolCard[] {
  const protocol = loom.meta?.gateProtocol;
  if (isGateProtocol(protocol) && protocol.steps?.length) return protocol.steps;

  const groups = [
    { id: "data", title: "Market input", body: "candles and raw features", tone: "data" as const },
    { id: "decision", title: "Signal logic", body: "strategy and agent decisions", tone: "stage" as const },
    { id: "risk", title: "Risk gate", body: "position and stop contracts", tone: "risk" as const },
    { id: "execution", title: "Execution", body: "orders only after risk stamp", tone: "exec" as const },
    { id: "reflection", title: "Reflection", body: "replay evidence and lessons", tone: "loop" as const },
  ];

  return groups
    .map((group) => ({
      ...group,
      nodes: loom.nodes
        .filter((node) => node.type.includes(group.id) || categoryHint(node.type) === group.id)
        .map((node) => node.id),
    }))
    .filter((group) => group.nodes.length > 0);
}

function categoryHint(type: string): string {
  if (type.includes("feed") || type.includes("candle")) return "data";
  if (type.includes("risk") || type.includes("sizer") || type.includes("kill")) return "risk";
  if (type.includes("execute") || type.includes("broker")) return "execution";
  if (type.includes("reflect") || type.includes("experience")) return "reflection";
  return "decision";
}

function objectKeys(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>);
}

function llmPreflight(
  mode: LivePreflightInput["llmMode"],
  needsLlm: boolean | null,
): LivePreflightItem {
  if (mode === "live") {
    return {
      id: "llm",
      label: "LLM Online / idle",
      detail: "Quota stays idle until Start Agent opens the live sidecar.",
      state: "ready",
    };
  }
  if (mode === "offline") {
    return {
      id: "llm",
      label: "Offline replay / zero quota",
      detail: "Recorded calls can replay; switch to live mode for real Xunfei analysis.",
      state: "warning",
    };
  }
  if (mode === "none") {
    // FOLD 1：无LLM 模式只拦真的要用 LLM 的蓝图。确定性蓝图（编译证书
    // llm_calls_per_bar==0，如 EMA 交叉）在后端 none 模式下照常运行——sidecar
    // _analyze 见 llm is None 直接返回 None，只有 pa_agent 才会抛。
    // 审计 W3（misleading-copy）：needsLlm===null = 证书不存在（编译中/编译失败）。
    // 此前 null 被折叠成 false，一张 PA 蓝图在编译失败时会顶着"确定性（0 次/bar）"
    // 的绿卡——对一个还没被证明的命题打包票。未验证按保守拦（与上方接口注释的
    // 契约一致），文案只说"还没证书"，不替证书说话。
    if (needsLlm === false) {
      return {
        id: "llm",
        label: "LLM not required",
        detail: "This blueprint is deterministic (0 LLM calls/bar); it runs without an LLM.",
        state: "ready",
      };
    }
    if (needsLlm === null) {
      return {
        id: "llm",
        label: "LLM need unverified",
        detail: "No cost certificate yet (compiling, or compile failed) — start stays gated until the certificate proves 0 LLM calls/bar.",
        state: "blocked",
      };
    }
    return {
      id: "llm",
      label: "LLM not connected",
      detail: "Live analysis will not start until LLM credentials are configured.",
      state: "blocked",
    };
  }
  return {
    id: "llm",
    label: "Checking LLM mode",
    detail: "Reading runtime status; no quota is consumed by this check.",
    state: "warning",
  };
}

function compilePreflight(
  hasBlueprint: boolean,
  errors: Array<{ message?: string }>,
): LivePreflightItem {
  if (!hasBlueprint) {
    return {
      id: "compile",
      label: "Loading blueprint",
      detail: "Waiting for a graph before compile gates can be checked.",
      state: "warning",
    };
  }
  if (errors.length) {
    return {
      id: "compile",
      label: "Blueprint compile blocked",
      detail: errors[0]?.message || "Fix compile errors before starting the live agent.",
      state: "blocked",
    };
  }
  return {
    id: "compile",
    label: "Blueprint compiled",
    detail: "Typed graph can run; RiskGate remains mandatory before execution.",
    state: "ready",
  };
}

function marketPreflight(
  inst?: string,
  bar?: string,
  previewStatus: "idle" | "loading" | "ready" | "error" = "idle",
): LivePreflightItem {
  if (!inst || !bar) {
    return {
      id: "market",
      label: "Market not selected",
      detail: "Choose an OKX instrument and bar interval before starting.",
      state: "blocked",
    };
  }
  if (previewStatus === "error") {
    return {
      id: "market",
      label: "OKX market unavailable",
      detail: "Could not verify the candle feed. Check network or proxy access, then retry.",
      state: "blocked",
    };
  }
  if (previewStatus === "loading") {
    return {
      id: "market",
      label: "Verifying OKX candles",
      detail: `${inst} · ${bar} · connection check in progress`,
      state: "warning",
    };
  }
  if (previewStatus === "idle") {
    return {
      id: "market",
      label: "OKX connection not verified",
      detail: `${inst} · ${bar} selected · fetch candles to verify the market feed`,
      state: "warning",
    };
  }
  return {
    id: "market",
    label: "OKX candles verified",
    detail: `${inst} · ${bar}`,
    state: "ready",
  };
}

function brokerPreflight(cash: number, feeRate: number): LivePreflightItem {
  return {
    id: "broker",
    label: "Paper broker armed",
    detail: `cash ${cash.toFixed(2)} · fee ${(feeRate * 100).toFixed(4)}%`,
    state: "ready",
  };
}

// 状态横杆双语文案（Round 2 审计 minor）：这是全页风险最高的文案——错误/重试/
// 断连/预热正是操作者最需要读懂的时刻，却曾是这块中文驾驶舱里唯一的硬编码英文。
// 后端塞进来的 message 是数据（原样保留），这里只翻译标签与兜底解说。
type RailText = { en: string; zh: string };

const STATUS_RAIL_COPY: Record<string, { label: RailText; detail: RailText; tone: LiveStatusTone }> = {
  error: {
    label: { en: "Live session error", zh: "实时会话错误" },
    detail: { en: "The live session stopped with an error.", zh: "实时会话因错误而停止。" },
    tone: "red",
  },
  retrying: {
    label: { en: "Retrying OKX stream", zh: "重试 OKX 行情" },
    detail: {
      en: "Transient fetch error; keeping the live session alive.",
      zh: "瞬时抓取错误；实时会话保持存活。",
    },
    tone: "amber",
  },
  waiting_closed_candle: {
    label: { en: "Waiting for closed candle", zh: "等待收盘 K 线" },
    detail: {
      en: "Latest OKX candle is still forming; analysis waits for a confirmed bar.",
      zh: "最新 OKX K 线还在形成；分析等待已确认的收盘棒。",
    },
    tone: "blue",
  },
  warmup: {
    label: { en: "Seeding warmup history", zh: "预热历史播种中" },
    detail: {
      en: "Loading closed historical candles so the first live bar is decision-grade. No LLM calls, no orders.",
      zh: "正在装载已收盘历史，让首根实时棒达到决策级。不调 LLM、不下单。",
    },
    tone: "blue",
  },
  warmup_fetch_failed: {
    label: { en: "Warmup fetch failed", zh: "预热抓取失败" },
    detail: {
      en: "History fetch failed; falling back to cold start. The data gate will hold until enough live bars close.",
      zh: "历史抓取失败；退回冷启动。数据闸门会一直拦到足够多实时棒收盘。",
    },
    tone: "amber",
  },
  // 这里**没有** `gap` 条目，而且不该有（审计复审）：状态轨按 `run.status` 取文案，而
  // liveSessionReducer 的 bar 分支无条件把 status 写成 "running"。就算后端在恢复棒之前
  // 补发一个 {"type":"status","status":"gap"}，紧随其后的那根 bar 会在同一批更新里把它
  // 覆盖掉——渲染时间为零。所以这条轨道**结构上**说不出"刚才跳过了几根"。
  // 后端也确实不发这个状态词（live.py 的状态词表：starting / warmup /
  // warmup_fetch_failed / running / retrying / waiting_closed_candle / halted / done）。
  // 缺口披露只有一条通路，而且是常驻的那条：bar 载荷上的 gap_before/gap_from_ts/
  // gap_to_ts（生产方 backend/alphaloom/api/live.py::_gap_fields）→ LiveSessionState.gaps
  // → LiveDesk 的 live-gap-chip。此前那条 gap 轨道文案连同它自造 status 的单测一起删掉：
  // 一句永远上不了屏的文案 + 一个自己发明输入的测试，正是本轮要清的死 UI。
  running: {
    label: { en: "Streaming live bars", zh: "实时 bar 流式进行中" },
    detail: {
      en: "New OKX candles are feeding the same blueprint context incrementally.",
      zh: "新的 OKX K 线正在增量喂入同一蓝图上下文。",
    },
    tone: "green",
  },
  starting: {
    label: { en: "Starting live stream", zh: "正在启动实时流" },
    detail: {
      en: "Opening the live session and compiling the active blueprint.",
      zh: "正在打开实时会话并编译当前蓝图。",
    },
    tone: "blue",
  },
  done: {
    label: { en: "Live session complete", zh: "实时会话完成" },
    detail: {
      en: "The session finished and the recorded evidence is ready to replay.",
      zh: "会话已结束，录制证据可以回放。",
    },
    tone: "green",
  },
  disconnected: {
    label: { en: "WebSocket disconnected", zh: "WebSocket 已断开" },
    detail: {
      en: "The backend may still be running; reconnect or stop the session before starting another.",
      zh: "后端可能仍在运行；重连或停止当前会话后再启动新的。",
    },
    tone: "amber",
  },
  // 审计 W3（unreachable-ui）：曾有一条 "paused" 分支——但 /ws/live 的事件词表
  // （live.py: status/warmup/bar/analysis/node_progress/done/error）从不产生 paused，
  // 暂停/续跑是回测 ws_runs 的机器。死分支连同 reducer 的 paused case 一并移除；
  // 后端真加实时暂停时按新契约重写，而不是留一句永远说不出口的文案。
  stopped: {
    label: { en: "Live session stopped", zh: "实时会话已停止" },
    detail: {
      en: "The paper-live session was stopped by the operator.",
      zh: "纸面实时会话已被操作者停止。",
    },
    tone: "slate",
  },
  // L2：熔断终态（done 帧 status:"halted" / mid-run status 事件同值）——与 stopped
  // 分开说：不是操作者停的，是 kill switch 拦下来的；理由另见红色熔断横幅。
  halted: {
    label: { en: "Kill switch halted the session", zh: "熔断已触发，会话终止" },
    detail: {
      en: "The kill-switch guard stopped trading; recorded evidence is preserved.",
      zh: "熔断保护已停止交易；已录制的证据完整保留。",
    },
    tone: "red",
  },
  idle: {
    label: { en: "Ready", zh: "就绪" },
    detail: {
      en: "Choose a blueprint, market, and bar interval, then start the live agent.",
      zh: "选择蓝图、市场和周期，然后启动实时 Agent。",
    },
    tone: "slate",
  },
};

// 审计 W2：K 线状态词（forming/closed）的唯一翻译出处——状态轨徽章与
// DecisionCycle 头部读数共用这一份映射，同一个值不再一屏两种语言。
// 词表外状态原样透传（后端新增状态词时不臆造翻译）。
export function candleStatusLabel(s: string, lang: LiveRailLang): string {
  if (lang !== "zh") return s;
  return s === "forming" ? "形成中" : s === "closed" ? "已收盘" : s;
}

const RAIL_BADGES: Record<LiveRailLang, {
  bars: (n: number) => string;
  attempt: (n: number) => string;
  lastBar: (t: string) => string;
  latest: (t: string) => string;
  nextPoll: (s: number) => string;
  path: (p: string) => string;
  candleStatus: (s: string) => string;
}> = {
  en: {
    bars: (n) => `bars ${n}`,
    attempt: (n) => `attempt ${n}`,
    lastBar: (t) => `last bar ${t}`,
    latest: (t) => `latest ${t}`,
    nextPoll: (s) => `next OKX poll ${s}s`,
    path: (p) => `path ${p}`,
    candleStatus: (s) => candleStatusLabel(s, "en"),
  },
  zh: {
    bars: (n) => `已处理 ${n} 根`,
    attempt: (n) => `重试第 ${n} 次`,
    lastBar: (t) => `上一根 ${t}`,
    latest: (t) => `最新 ${t}`,
    nextPoll: (s) => `下次 OKX 轮询 ${s}s`,
    path: (p) => `路径 ${p}`,
    candleStatus: (s) => candleStatusLabel(s, "zh"),
  },
};

function statusCopy(
  status: string,
  message: string | undefined,
  lang: LiveRailLang,
): Omit<LiveRunStatusSummary, "badges"> {
  const key = status.startsWith("error") ? "error"
    : status === "completed" ? "done"
      : STATUS_RAIL_COPY[status] ? status : "idle";
  const entry = STATUS_RAIL_COPY[key];
  const fallbackDetail = key === "error"
    ? status.replace(/^error:\s*/i, "") || entry.detail[lang]
    : entry.detail[lang];
  return { label: entry.label[lang], detail: message || fallbackDetail, tone: entry.tone };
}

function formatUtcMinute(ts: number): string {
  return new Date(ts).toISOString().slice(0, 16).replace("T", " ");
}
