import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Background, Controls, ReactFlow, type Edge, type Node } from "@xyflow/react";
import CandleChart, { type Candle } from "../components/CandleChart";
import EquityChart from "../components/EquityChart";
import NodeCard from "../components/NodeCard";
import CitationChips from "../components/CitationChips";
import {
  Badge,
  LiveAnalysisCards,
  LiveBarTape,
  LivePreflightPanel,
  LiveStatusRail,
  Metric,
  badgeClassName,
  localizePreflightItems,
} from "../components/live";
import { DecisionCycle } from "../components/live/DecisionCycle";
import { PaCards } from "../components/live/PaCards";
import { ProofHeader, type CostCertificate, type SealState } from "../components/live/ProofHeader";
import {
  compileLoom,
  fetchLiveCandles,
  getBlueprint,
  getLiveAnalysis,
  getNodes,
  getRun,
  listBlueprints,
  listRuns,
  stopLive,
} from "../lib/api";
// 裁定 C先③：/api/runs 的行里"这是一场实盘会话吗"的判据——与后端 _is_live_session
// 一字不差（params_json 的 mode === "live"）。既有导出，直接复用，不在本页另写一份。
import { isLiveSessionRow, shortRunId, type RunListRow } from "../lib/backtestHistory";
import { MAX_ANALYSES } from "../lib/liveSession";
import { useRuntimeMode } from "../lib/runtimeModeContext";
import { pickDefaultBlueprint, type GalleryItem } from "../lib/demoDefaults";
import { parseInsights } from "../lib/insights";
import { parsePaTrace } from "../lib/paTrace";
import {
  barToMs,
  buildCadenceLabels,
  buildLiveBarTape,
  buildLiveStageSnapshots,
  candleStatusLabel,
  summarizeLivePreflight,
  summarizeLiveRunStatus,
} from "../lib/liveDesk";
import { getResumableSessionId, useLiveSession } from "../lib/useLiveSession";
import { localize, loomToFlow, type Loom, type NodeDef } from "../lib/loom";
import { useLang } from "../lib/i18n";
import { formatDateTime, formatTime } from "../lib/formatLocale";
import { fingerprintLoom, usePublishGraphSurface, type GraphSurfaceState } from "../lib/graphContext";

const EMPTY: Loom = { id: "empty", name: "No blueprint", nodes: [], edges: [], meta: {} };
const nodeTypes = { loomNode: NodeCard };
const LIVE_INST_OPTIONS = ["BTC-USDT-SWAP", "ETH-USDT-SWAP", "SOL-USDT-SWAP"];
const LIVE_BAR_OPTIONS = ["1m", "3m", "5m", "15m", "30m", "1H", "2H", "4H", "6H", "12H", "1D"];
const DEFAULT_LIVE_BAR = "5m";
// 分析历史回填一次要多少行：**后端的硬上限**（LiveAnalysisStore.list 把 limit
// 钳在 1..2000）——请求更多毫无意义，取满这个数就意味着可能还有更早的没取回。
const LIVE_ANALYSIS_FETCH_LIMIT = 2_000;
const POLL_OPTIONS = [2_000, 5_000, 10_000, 30_000];
const ANALYSIS_EVERY_OPTIONS = [1, 2, 3, 5];
const CONTEXT_BAR_OPTIONS = [10, 30, 60];

type LiveConfig = {
  inst: string;
  bar: string;
  cash: number;
  fee_rate: number;
  poll_ms: number;
  analysis_every: number;
  context_bars: number;
  fetch_limit: number;
  closed_only: boolean;
};

type WorkspaceTab = "analysis" | "gates" | "blueprint";

const DEFAULT_LIVE_CONFIG: LiveConfig = {
  inst: "BTC-USDT-SWAP",
  bar: DEFAULT_LIVE_BAR,
  cash: 10_000,
  fee_rate: 0.0005,
  poll_ms: 5_000,
  analysis_every: 1,
  context_bars: 30,
  fetch_limit: 1,
  closed_only: true,
};

const labels = {
  zh: {
    title: "Agent Desk",
    subtitle: "运行状态：行情、门控、反思和证据流优先呈现，蓝图可随时展开检查。",
    liveControl: "实时控制",
    marketStream: "实时行情",
    llmSidecar: "LLM 侧边分析",
    agentAnalysis: "Agent 两阶段分析",
    agentAnalysisHint: "这是蓝图里 PA_Agent 节点的权威输出——驱动下单的就是它。侧栏解说仅对不自述的蓝图启用，PA 下已关闭。",
    analysisSettingsPaHint: "分析频率 / 上下文窗口 仅对侧栏解说生效（PA 下已关闭）；PA 用节点自带的窗口。刷新间隔与「仅收盘」仍生效。",
    blueprintInspector: "蓝图检查器",
    okxStream: "OKX 行情流",
    paperBroker: "纸面经纪",
    blueprint: "蓝图",
    market: "市场",
    bar: "周期",
    fetchCandles: "抓取 K 线",
    fetchingCandles: "抓取中...",
    candlesReady: "K 线已就绪",
    candlePreviewFailed: "无法连接 OKX 行情",
    candlePreviewFailedHint: "Agent 尚未启动。请检查网络或代理后重试；已选合约与周期会保留。",
    startLive: "启动 Agent",
    stop: "停止",
    // 裁定 F·id5：停止已发出、后端尚未落终态时的按钮字面（按钮仍可点，再点即重发）。
    stopping: "正在停止…",
    stopIdempotentHint: "停止已发出。后端仍在收束这个会话；再点一次会重发同一条停止命令。",
    // 裁定 C先③：本页并未附着的那个运行中实盘会话。
    orphanLiveTitle: "另有实盘会话正在运行",
    orphanLiveNote: "这个会话不由本页控制（另一个标签页启动了它，或续跑槽已被覆盖）。"
      + "它会一直轮询行情、一直花 LLM 额度，直到有人显式停止它或后端重启。",
    orphanLiveStop: "停止它",
    orphanLiveStopping: "正在停止…",
    orphanLiveStopFailed: "停止失败",
    orphanLiveAttach: "接管观察",
    orphanLiveAttaching: "正在接管…",
    orphanLiveAttachFailed: "接管失败",
    orphanLiveAttachBlocked: "请先停止或结束当前已接管的会话",
    reconnect: "重连",
    compile: "编译",
    compiled: "通过",
    failed: "失败",
    status: "状态",
    liveStatus: "实时状态",
    startupChecklist: "启动前检查",
    setup: "启动配置",
    expand: "展开",
    collapse: "收起",
    analysisSettings: "实时分析设置",
    settingsLockedHint: "会话运行中已锁定——修改将在下一次会话生效（后端参数整场冻结）。",
    refreshInterval: "刷新间隔",
    analysisCadence: "LLM 分析频率",
    contextWindow: "上下文窗口",
    closedOnly: "仅收盘 K 线",
    cadenceEveryBar: "每根 bar",
    cadenceEveryN: (n: number) => `每 ${n} 根 bar`,
    contextBarsOption: (n: number) => `${n} 根`,
    liveBars: (n: number) => `${n} 根实时 bar`,
    nextAnalysis: "下一次 LLM",
    lastAnalysis: "上次分析",
    candleState: "K 线状态",
    firstProcessedBar: "第一根处理的 bar",
    warmupSeeding: "预热播种中（不调模型）",
    gateProgress: (seen: number, need: number) => `数据 ${seen}/${need} 根 · 达标即分析`,
    gateWaiting: "等待数据闸门放行",
    noBlueprint: "正在装载蓝图...",
    noCandles: "先抓取最新 OKX K 线预览；确认后再启动 Agent。",
    noActiveNodes: "等待下一根 bar",
    protocol: "门控协议",
    time: "时间",
    stageWaiting: "等待", stageSeen: "已见", stageActive: "活跃",
    // 审计 W2 复审：配置控件的读屏名此前是英文字面量——随语言走。
    ariaRefreshInterval: "数据刷新间隔",
    ariaAnalysisCadence: "LLM 分析频率",
    ariaContextWindow: "LLM 上下文窗口",
    ariaClosedOnly: "仅分析已收盘 K 线",
    currentBar: "当前 Bar",
    liveBarTape: "实时 Bar Tape",
    ohlc: "OHLC",
    volume: "成交量",
    progress: "进度",
    equity: "权益",
    fills: "成交",
    workspace: "工作区",
    workspaceAnalysis: "分析",
    workspaceGates: "门控",
    workspaceBlueprint: "蓝图",
    committee: "委员会",
    reflection: "反思",
    citations: "引用",
    gateLiveTitle: "门控路径正在运行",
    gateIdleTitle: "等待实时流",
    noFillYet: "暂无成交：RiskGate 只会放行带盖章的订单。",
    latestFill: "最近成交",
    barExplain: "当前 bar 正在驱动蓝图节点，右侧门控会同步更新。",
    noTrace: "运行中会持续点亮节点；完成后这里展示委员会/反思 trace。",
    connectionLost: "连接已断开，正在尝试重连；也可手动重连。",
    // —— missing-UI W1：结算证据链接 / 熔断横幅 / 分析历史回填 ——
    killSwitch: "熔断已触发：",
    toTerminal: "交易终端",
    toEval: "评估实验室",
    // review fold 6：叙述一律限定在"取回的最近 N 条"之内——端点给的从来不是全量。
    analysisMore: (hidden: number, fetched: number) =>
      `已取回最近 ${fetched} 条，其中 ${hidden} 条更早的未在上方展示`,
    analysisAtCap: (cap: number) => `已达服务端单次上限（${cap} 条）——更早的分析未取回`,
    exportAnalysisJson: (n: number) => `导出这 ${n} 条 JSON`,
    // —— 审计 A：作用域诚实（侧栏节奏 / 冻结蓝图 / 实时缺口）——
    sidecarOffCadence: "侧栏解说未启用——本蓝图自述决策（见「Agent 两阶段分析」）",
    frozenBlueprint: "会话启动时冻结——不跟随 Studio 的后续编辑",
    gapChip: (bars: number, ranges: string) =>
      `实时证据有缺口：${bars} 根 bar 被跳过（${ranges}）——不会补发`,
    gapRangeUnknown: "范围未知",
  },
  en: {
    title: "Agent Desk",
    subtitle: "Runtime state: market, gates, reflection, and evidence first; the blueprint stays inspectable behind it.",
    liveControl: "Live control",
    marketStream: "Market stream",
    llmSidecar: "LLM sidecar",
    agentAnalysis: "Agent two-stage analysis",
    agentAnalysisHint: "The authoritative output of the blueprint's PA_Agent node — this is what drives orders. The sidecar commentator runs only for blueprints that don't narrate themselves; it is off for PA.",
    analysisSettingsPaHint: "Analysis frequency / context window apply to the sidecar commentator only (off for PA); PA uses its node's own window. Refresh interval and “closed candles only” still apply.",
    blueprintInspector: "Blueprint inspector",
    okxStream: "OKX stream",
    paperBroker: "Paper broker",
    blueprint: "Blueprint",
    market: "Market",
    bar: "Bar",
    fetchCandles: "Fetch candles",
    fetchingCandles: "Fetching...",
    candlesReady: "Candles ready",
    candlePreviewFailed: "Could not reach the OKX market feed",
    candlePreviewFailedHint: "The Agent was not started. Check network or proxy access and retry; your market selection is preserved.",
    startLive: "Start Agent",
    stop: "Stop",
    stopping: "Stopping…",
    stopIdempotentHint: "Stop has been sent. The backend is still settling this session; clicking "
      + "again re-sends the same stop command.",
    orphanLiveTitle: "Another live session is running",
    orphanLiveNote: "This page does not control that session (another tab started it, or the resume "
      + "slot was overwritten). It keeps polling the market and keeps spending LLM quota until someone "
      + "stops it explicitly or the backend restarts.",
    orphanLiveStop: "Stop it",
    orphanLiveStopping: "Stopping…",
    orphanLiveStopFailed: "Stop failed",
    orphanLiveAttach: "Attach and observe",
    orphanLiveAttaching: "Attaching…",
    orphanLiveAttachFailed: "Attach failed",
    orphanLiveAttachBlocked: "Stop or finish the currently attached session first",
    reconnect: "Reconnect",
    compile: "Compile",
    compiled: "pass",
    failed: "failed",
    status: "Status",
    liveStatus: "Live status",
    startupChecklist: "Startup checklist",
    setup: "Setup",
    expand: "Expand",
    collapse: "Collapse",
    analysisSettings: "Live analysis settings",
    settingsLockedHint: "Locked while a session is live — changes apply to the next session (backend params are frozen for the whole run).",
    refreshInterval: "Refresh",
    analysisCadence: "LLM cadence",
    contextWindow: "Context",
    closedOnly: "Closed candles only",
    cadenceEveryBar: "every bar",
    cadenceEveryN: (n: number) => `every ${n} bars`,
    contextBarsOption: (n: number) => `${n} bars`,
    liveBars: (n: number) => `${n} live bars`,
    nextAnalysis: "Next LLM",
    lastAnalysis: "Last analysis",
    candleState: "Candle state",
    firstProcessedBar: "first processed bar",
    warmupSeeding: "warmup seeding (no LLM)",
    gateProgress: (seen: number, need: number) => `data ${seen}/${need} bars · analyzes when met`,
    gateWaiting: "waiting for data gate",
    noBlueprint: "Loading blueprint...",
    noCandles: "Fetch latest OKX candles first; start the agent after the market preview looks right.",
    noActiveNodes: "Waiting for next bar",
    protocol: "Gate protocol",
    time: "time",
    stageWaiting: "waiting", stageSeen: "seen", stageActive: "active",
    ariaRefreshInterval: "Data refresh interval",
    ariaAnalysisCadence: "LLM analysis cadence",
    ariaContextWindow: "LLM context window",
    ariaClosedOnly: "Only analyze closed candles",
    currentBar: "Current bar",
    liveBarTape: "Live bar tape",
    ohlc: "OHLC",
    volume: "Volume",
    progress: "Progress",
    equity: "Equity",
    fills: "Fills",
    workspace: "Workspace",
    workspaceAnalysis: "Analysis",
    workspaceGates: "Gates",
    workspaceBlueprint: "Blueprint",
    committee: "Committee",
    reflection: "Reflection",
    citations: "Citations",
    gateLiveTitle: "Gate path live",
    gateIdleTitle: "Waiting for live stream",
    noFillYet: "No fill yet; RiskGate only lets stamped orders reach execution.",
    latestFill: "Latest fill",
    barExplain: "The current bar is driving the blueprint nodes while gate states update on the right.",
    noTrace: "Nodes light up while streaming; committee/reflection trace appears after the run records evidence.",
    connectionLost: "Connection lost; auto-reconnecting. You can also reconnect manually.",
    // —— missing-UI W1: settle evidence links / kill-switch banner / analysis backfill ——
    killSwitch: "Kill switch tripped: ",
    toTerminal: "Terminal",
    toEval: "Eval",
    analysisMore: (hidden: number, fetched: number) =>
      `${hidden} earlier of the ${fetched} most recent fetched are not shown above`,
    analysisAtCap: (cap: number) => `at the server's per-request cap (${cap}) — older analyses were not fetched`,
    exportAnalysisJson: (n: number) => `Export these ${n} as JSON`,
    // —— audit A: scope honesty (sidecar cadence / frozen blueprint / live gaps) ——
    sidecarOffCadence: "Sidecar off — this blueprint narrates its own decisions (see Agent two-stage analysis)",
    frozenBlueprint: "frozen at session start — does not track later Studio edits",
    gapChip: (bars: number, ranges: string) =>
      `Live evidence has a gap: ${bars} bars were skipped (${ranges}) — they are never replayed`,
    gapRangeUnknown: "range unknown",
  },
} as const;

/** 缺口范围的 HH:MM（UTC，与桶起点同口径）——只给缺口 chip 用。 */
function hhmm(ms: number): string {
  return new Date(ms).toISOString().slice(11, 16);
}

export function liveInitialConfig(
  loom: Loom, current?: LiveConfig, userTouched = false,
): LiveConfig {
  const feed = loom.nodes.find((node) => node.type === "candle_feed");
  const feedInst = typeof feed?.params.inst === "string" ? feed.params.inst : undefined;
  const feedBar = typeof feed?.params.bar === "string" ? feed.params.bar : undefined;
  const runDefaults = loom.meta?.run_defaults as Record<string, unknown> | undefined;
  const defaultInst = typeof runDefaults?.inst === "string" ? runDefaults.inst : undefined;
  const defaultBar = typeof runDefaults?.bar === "string" ? runDefaults.bar : undefined;
  // 权威链（tier-2 ①b）：meta.run_defaults > feed params > 兜底，inst 与 bar 同链
  // （终审补漏：v1 只做了 inst，bar 被硬编码默认吞掉——RunInfo.bar 进 prompt 字节，
  // 预填错档就落在规范回放坐标之外）。feed params 只是 Studio 展示默认——真正的
  // run 坐标由 API 请求体注入 RunInfo。
  // 用户改过的值永不被预填覆盖：userTouched（组件跟踪的显式操作，能区分「用户
  // 恰好选了默认值」）或值已偏离占位默认，二者任一即视为用户意志。
  const currentInstIsPlaceholder =
    !current || (!userTouched && current.inst === DEFAULT_LIVE_CONFIG.inst);
  const inst = currentInstIsPlaceholder
    ? defaultInst ?? feedInst ?? DEFAULT_LIVE_CONFIG.inst
    : current.inst;
  const currentBarIsPlaceholder =
    !current?.bar || (!userTouched && current.bar === DEFAULT_LIVE_BAR);
  const bar = currentBarIsPlaceholder
    ? defaultBar ?? feedBar ?? DEFAULT_LIVE_BAR
    : current.bar;
  return {
    ...DEFAULT_LIVE_CONFIG,
    ...current,
    inst,
    bar,
  };
}

export default function LiveDesk() {
  const { lang } = useLang();
  const l = labels[lang];
  const session = useLiveSession();
  const { run, fills, equityCurve, analyses: liveAnalyses, activeNodeIds, gaps } = session.state;

  const [defs, setDefs] = useState<Record<string, NodeDef>>({});
  const [gallery, setGallery] = useState<GalleryItem[]>([]);
  const [blueprint, setBlueprint] = useState<Loom>(EMPTY);
  const [config, setConfig] = useState<LiveConfig>(() => liveInitialConfig(EMPTY));
  // 用户是否显式改过市场坐标（inst/bar）——改过之后蓝图重载不再预填覆盖，
  // 即便选的值恰好等于占位默认（liveInitialConfig 的 userTouched 判据）。
  const marketTouchedRef = useRef(false);
  const [previewCandles, setPreviewCandles] = useState<Candle[]>([]);
  // 预览竞态守卫（Round 2 审计 minor）：市场/蓝图切换自增 seq，旧坐标的迟到响应
  // 一律丢弃——否则慢网下 BTC 的 K 线会顶着 ETH 的「已就绪」横幅落屏，还会被
  // 启动播种进新会话的图表。
  const previewSeqRef = useRef(0);
  const [candlePreviewStatus, setCandlePreviewStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("analysis");
  const [spineFocusNodeId, setSpineFocusNodeId] = useState<string | null>(null);
  const [compileErrors, setCompileErrors] = useState<{ node_id?: string; message: string }[]>([]);
  // `/api/compile` returns these and the desk used to throw both away. They are the
  // product's whole thesis: the certified bill, and the proven derivation order.
  const [certificate, setCertificate] = useState<CostCertificate | null>(null);
  const [derivationOrder, setDerivationOrder] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  // 运行模式来自 App 的 context（Round 2 审计 major）：头部 离线/实时/无LLM 切换
  // 立即到达本页徽章与启动前检查——不再 mount 时 getStatus 一次然后永远陈旧。
  const { llmMode } = useRuntimeMode();
  // 运行中会话的冻结节奏：后端 LiveParams 在 start 后整场冻结（live.py），表单值
  // 只影响下一次会话——「下一次 LLM」预报必须读会话真正在用的冻结副本，否则
  // 表单一改，预报立刻替一个后端不在执行的节奏背书（Round 2 审计 major）。
  const [frozenAnalysisEvery, setFrozenAnalysisEvery] = useState<number | null>(null);
  // 审计 A：同一条冻结纪律的第二个字段——本次会话到底开没开 LLM 侧栏解说
  // （启动时发的 `analysis`，后端 LiveParams.to_dict 原样落库）。"下一次 LLM" 那格
  // 描述的正是侧栏的排期；侧栏没开时它在预报一个永远不会发生的事件。
  const [frozenSidecarOn, setFrozenSidecarOn] = useState<boolean | null>(null);
  // 审计 A：运行中会话**真正在跑**的那份蓝图（start 时冻结、随 run 落库，getRun 原样
  // 返回）。桌面此前只拿 blueprint_id 去 getBlueprint，取回的是**画廊里的当前版本**
  // ——成本证书、推导序、节点高亮、hasPaAgent 于是全在描述另一个程序。两槽模型：
  // 这一槽是「正在跑的」（证明侧只读它），下面的 blueprint 仍是「将要发射的」草稿
  //（启动按钮只发它）。legacy/脏行（后端返回 null）时保持 null，如实回落草稿。
  const [runningBlueprint, setRunningBlueprint] = useState<Loom | null>(null);
  // 启动配置默认展开、只随用户手动「收起/展开」变化（用户裁定 2026-07-12）。
  // 曾有「会话一开始运行就自动收起」的效果，但刷新续跑会在挂载后触发它——
  // 每次刷新运行中会话都被收起。用户要的是永远展开、自己控制，故移除自动收起。
  const [setupOpen, setSetupOpen] = useState(true);

  const streaming = session.streaming;

  useEffect(() => {
    let alive = true;
    getNodes().then((ns) => {
      if (alive) setDefs(Object.fromEntries(ns.map((node) => [node.type, node])));
    }).catch((err) => {
      if (alive) setLoadError(String((err as Error).message ?? err));
    });
    listBlueprints().then((items) => { if (alive) setGallery(items); }).catch((err) => {
      if (alive) setLoadError(String((err as Error).message ?? err));
    });
    return () => { alive = false; };
  }, []);

  // reset 默认 true：用户切换蓝图要清掉旧会话。续跑装载运行中会话的蓝图时
  // 传 false——那正是要**保留**刚重连的会话，绝不能 reset 把它拆掉（评审 critical）。
  const loadBlueprint = useCallback(async (id: string, opts?: { reset?: boolean }) => {
    const loom = await getBlueprint(id);
    setBlueprint(loom);
    setConfig((current) => liveInitialConfig(loom, current, marketTouchedRef.current));
    previewSeqRef.current += 1;   // 预览坐标可能随蓝图预填变化：作废在途响应
    setPreviewCandles([]);
    setCandlePreviewStatus("idle");
    if (opts?.reset !== false) session.reset();
  }, [session]);

  // 刷新续跑决策（页面主导，因为只有它知道该载哪个蓝图）：挂载时若有持久化的
  // 会话 id 且后端确认仍 running，就载回**该会话的蓝图**（不 reset）并重连；
  // 否则清续跑意图。null=未决，阻塞下方默认蓝图自动装载，避免两个挂载 effect
  // 打架（评审 critical：自动装载的 reset 曾把刚重连的会话拆掉）。
  // ── 裁定 C先③：未附着的运行中实盘会话 ────────────────────────────────────────
  // 形状（会话列表 / 附着 UI）与 max_active_sessions 都被明确推迟了；这一步只做诚实：
  // **让它可见**。
  //
  // 被修的洞：续跑槽（useLiveSession 的 RESUME_KEY）是一个进程级的 localStorage 单槽。
  // 标签页 A 起了 S1（key=S1），标签页 B 起了 S2（key=S2，后端默认允许 3 路并发）。A 一
  // 刷新，挂载效应读到的是 S2、载回 S2 的蓝图、重连 S2——S1 于此刻起在**任何**桌面上都
  // 没有身份，而它仍在轮询行情、仍在烧 LLM 额度（它不会自行收束，见 useLiveSession
  // detach 处那段更正）。第三次启动撞上 429「stop one first」时，界面并不提供"停哪一
  // 个"的任何入口。
  //
  // 判据：/api/runs 里 status === "running" 且 params.mode === "live" 的行，减去本页此刻
  // 附着的那一个。刻意**不**做成会话列表/附着 UI——那是被推迟的那一半。只有一个横幅
  // 点名它、和一个能真的停掉它的链接（stopLive 只需要 id，后端不要求持有 socket）。
  const [orphans, setOrphans] = useState<string[]>([]);
  const [orphanStopping, setOrphanStopping] = useState<string | null>(null);
  const [orphanStopErr, setOrphanStopErr] = useState<string | null>(null);
  const [orphanAttaching, setOrphanAttaching] = useState<string | null>(null);
  const [orphanAttachErr, setOrphanAttachErr] = useState<string | null>(null);
  const [rehydrated, setRehydrated] = useState<boolean | null>(null);
  // 取号纪律：挂载与启动都会发这个请求，晚到的那一份不许覆盖新的判定。
  const orphanSeqRef = useRef(0);
  const checkOrphans = useCallback((attachedId: string | null) => {
    const seq = ++orphanSeqRef.current;
    listRuns()
      .then((rows) => {
        if (orphanSeqRef.current !== seq) return;
        setOrphans((rows as RunListRow[])
          .filter((r) => String((r as { status?: unknown }).status ?? "") === "running"
            && isLiveSessionRow(r)
            && (r as { run_id?: unknown }).run_id !== attachedId)
          .map((r) => String((r as { run_id?: unknown }).run_id ?? ""))
          .filter(Boolean));
      })
      // 拉不到运行列表就不下任何结论：宁可不报，也不谎报"没有孤儿会话"。
      .catch(() => { if (orphanSeqRef.current === seq) setOrphans([]); });
  }, []);

  const stopOrphan = useCallback((sessionId: string) => {
    setOrphanStopping(sessionId);
    setOrphanStopErr(null);
    stopLive(sessionId)
      .then(() => {
        // 停止是异步收束的（worker 可能正卡在一次决策里）——但这一行从名单里撤下：
        // 用户的这次动作已经落地，再留着它会让人以为没生效。下一次挂载/启动的复查
        // 才是权威判定。
        setOrphans((prev) => prev.filter((id) => id !== sessionId));
      })
      .catch((err) => setOrphanStopErr(String((err as Error).message ?? err)))
      .finally(() => setOrphanStopping(null));
  }, []);

  const attachOrphan = useCallback((sessionId: string) => {
    if (streaming) return;
    setOrphanAttaching(sessionId);
    setOrphanAttachErr(null);
    getRun(sessionId).then(async (r) => {
      if (String(r?.status ?? "") !== "running") throw new Error(`session ${sessionId} is no longer running`);
      const params = r?.params as Record<string, unknown> | undefined;
      const bpId = typeof r?.blueprint_id === "string" ? r.blueprint_id : null;
      const inst = typeof params?.inst === "string" ? params.inst : null;
      const bar = typeof params?.bar === "string" ? params.bar : null;
      if (inst || bar) {
        marketTouchedRef.current = true;
        setConfig((current) => ({ ...current, ...(inst ? { inst } : {}), ...(bar ? { bar } : {}) }));
      }
      if (bpId) await loadBlueprint(bpId, { reset: false });
      const frozen = r?.blueprint;
      setRunningBlueprint(frozen && typeof frozen === "object" && !Array.isArray(frozen)
        && Array.isArray((frozen as Loom).nodes) ? frozen as Loom : null);
      const every = Number(params?.analysis_every);
      setFrozenAnalysisEvery(Number.isFinite(every) && every >= 1 ? every : null);
      setFrozenSidecarOn(typeof params?.analysis === "boolean" ? params.analysis : null);
      session.resume(sessionId);
      setRehydrated(true);
      checkOrphans(sessionId);
    }).catch((err) => setOrphanAttachErr(String((err as Error).message ?? err)))
      .finally(() => setOrphanAttaching(null));
  }, [checkOrphans, loadBlueprint, session, streaming]);

  useEffect(() => {
    const sid = getResumableSessionId();
    // 裁定 C先③：没有续跑意图 ≠ 后端没有在跑的会话。这条早退恰恰是"另一个标签页把槽
    // 清了/覆盖了"之后本页的样子，孤儿检查必须照做。
    if (!sid) { setRehydrated(false); checkOrphans(null); return; }
    let alive = true;
    getRun(sid).then((r) => {
      if (!alive) return;
      if (String(r?.status ?? "") === "running") {
        const bpId = typeof r?.blueprint_id === "string" ? r.blueprint_id : null;
        const params = r?.params as Record<string, unknown> | undefined;
        // 续跑会话的冻结市场坐标（审计 W1 major）：锁死的 市场/周期 selects、
        // ProofHeader 市场标签、下一根倒计时（barToMs）、成本证书（compileLoom
        // 按 config.bar 算）全都读 config.inst/bar——不冻结就退回蓝图作者默认
        // 值，与 /ws/live 正在重放的会话真实坐标对不上（frozenAnalysisEvery 修
        // 过的同一类陈旧）。标记 marketTouched：会话坐标是 start 时的显式承诺，
        // 随后 loadBlueprint 的预填不得覆盖（即便坐标恰好等于占位默认）；会话
        // 结束后切蓝图也保持这套坐标——宁可沿用会话真跑过的，不悄悄换。
        const inst = typeof params?.inst === "string" ? params.inst : null;
        const bar = typeof params?.bar === "string" ? params.bar : null;
        if (inst || bar) {
          marketTouchedRef.current = true;
          setConfig((current) => ({
            ...current,
            ...(inst ? { inst } : {}),
            ...(bar ? { bar } : {}),
          }));
        }
        if (bpId) void loadBlueprint(bpId, { reset: false });
        // 审计 A：同一份响应里已经带着会话**冻结的那张蓝图**（app.py 的
        // _parse_frozen_blueprint，start 时随 run 落库），此前被整个丢掉。运行期的
        // 证明侧一律读它；只有 legacy/脏行（后端已降级成 null）才回落草稿。
        const frozen = r?.blueprint;
        if (frozen && typeof frozen === "object" && !Array.isArray(frozen)
          && Array.isArray((frozen as Loom).nodes)) {
          setRunningBlueprint(frozen as Loom);
        }
        // 续跑会话的冻结节奏来自后端存的 params（表单此刻还是默认值）——
        // 预报必须按会话真正在用的 analysis_every 算。
        const every = Number(params?.analysis_every);
        setFrozenAnalysisEvery(Number.isFinite(every) && every >= 1 ? every : null);
        // 侧栏开关同理：params.analysis 是会话整场认的那一份（LiveParams.to_dict）。
        setFrozenSidecarOn(typeof params?.analysis === "boolean" ? params.analysis : null);
        session.resume(sid);
        setRehydrated(true);
        // 裁定 C先③：本页附着的是 sid——除它以外仍在跑的实盘会话都不由本页控制。
        checkOrphans(sid);
      } else {
        session.dropResume();         // 僵尸/终态会话：清 key，不留幻影 running
        setRehydrated(false);
        // 本页什么都没附着上：任何还在跑的实盘会话都是"别处的"。
        checkOrphans(null);
      }
    }).catch(() => {
      if (alive) setRehydrated(false);  // 后端不可达：走常规装载，但保留 key 下次再试
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (rehydrated === null) return;                         // 等续跑决策
    if (!Object.keys(defs).length || !gallery.length || blueprint !== EMPTY) return;
    if (rehydrated) return;                                  // 已由续跑载回运行中蓝图
    const id = pickDefaultBlueprint(gallery) ?? gallery[0]?.id;
    // reset:false——挂载期装默认蓝图**绝不** reset：此刻要么已重连（上面 return），
    // 要么无会话。若 getRun 瞬断（catch→rehydrated=false，key 仍在准备重试），
    // 默认装载的 reset() 会 persistSession(null) 清掉 key、让还在跑的会话变永久
    // 孤儿——正是本功能要根治的痛点（评审 v3 确认）。reset 只留给用户切换蓝图。
    if (id) void loadBlueprint(id, { reset: false });
  }, [rehydrated, blueprint, defs, gallery, loadBlueprint]);

  // 审计 A（两槽模型）：证明侧——成本证书、推导序、hasPaAgent、画布节点/边——一律
  // 读**正在跑的那张图**；没有活跃会话（或后端没给冻结图）时它就是草稿本身。
  // 发射侧（runLive 的 POST body、市场预填、蓝图下拉）仍然只认草稿 `blueprint`。
  const effectiveBlueprint = streaming && runningBlueprint ? runningBlueprint : blueprint;

  // 会话不再活跃（收束 / 被重置 / 启动失败）→ 冻结图退场，画布与证书回到草稿。
  // runLive 在 await 之后才置这一槽，所以 run.id 落地前它必为 null，本效应不会
  // 在启动窗口里把刚冻结的图清掉。
  useEffect(() => {
    if (runningBlueprint && (!run.id || !streaming)) setRunningBlueprint(null);
  }, [run.id, streaming, runningBlueprint]);

  useEffect(() => {
    if (!effectiveBlueprint.nodes.length) return;
    let cancelled = false;
    compileLoom(effectiveBlueprint, config.bar)
      .then((result) => {
        if (cancelled) return;
        setCompileErrors(result.ok ? [] : result.errors);
        setCertificate((result.certificate ?? null) as CostCertificate | null);
        setDerivationOrder(result.order ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        setCompileErrors([{ message: String((err as Error).message ?? err) }]);
        setCertificate(null);
        setDerivationOrder([]);
      });
    return () => { cancelled = true; };
  }, [effectiveBlueprint, config.bar]);

  const fetchCandlesPreview = useCallback(async () => {
    const seq = ++previewSeqRef.current;
    setCandlePreviewStatus("loading");
    try {
      const rows = await fetchLiveCandles(config.inst, config.bar, 120);
      if (previewSeqRef.current !== seq) return;   // 已切换：丢弃过期响应
      setPreviewCandles(rows);
      setCandlePreviewStatus("ready");
    } catch {
      if (previewSeqRef.current !== seq) return;
      setCandlePreviewStatus("error");
    }
  }, [config.bar, config.inst]);

  // idle 快照自刷（5s）：抓取过一次（ready）且 Agent 未启动时，静默重拉快照——
  // 不动 status（按钮不闪"抓取中"），失败保留上一帧（下个周期再试）。
  // Agent 启动后图切换到会话流（candles = session.state.candles），本效果停摆。
  const runActive = !!run.id;
  useEffect(() => {
    if (candlePreviewStatus !== "ready" || runActive) return;
    const id = window.setInterval(() => {
      const seq = previewSeqRef.current;   // cleanup 只清 interval，在途响应靠 seq 拦
      fetchLiveCandles(config.inst, config.bar, 120)
        .then((rows) => { if (previewSeqRef.current === seq) setPreviewCandles(rows); })
        .catch(() => {});
    }, 5_000);
    return () => window.clearInterval(id);
  }, [candlePreviewStatus, runActive, config.inst, config.bar]);

  // L3：分析历史回填——挂到一个**不在流式**的会话上（结算后 / 续跑进一个已收束的
  // 会话）时，从 GET /api/live/{sid}/analysis 取回历史铺进侧栏。latest-wins：seq
  // 守卫丢弃迟到响应。流式期间不取——WS 直播就是真源。
  // review fold 6：这条路径**取不到"全量"**——端点默认 limit=200、硬钳到 2000
  //（LiveAnalysisStore.list），取的永远是**最近若干条**。所以：显式按后端硬上限
  // 请求（要更多也没有），文案一律以"最近 N 条"叙述，取满上限时另挂一句"更早的
  // 未取回"。此前"+N"与导出都自称全量，那是数据支撑不了的说法。
  const [analysisHistory, setAnalysisHistory] = useState<Record<string, any>[] | null>(null);
  const analysisSeqRef = useRef(0);
  useEffect(() => {
    const sid = run.id;
    if (!sid || streaming) {
      analysisSeqRef.current += 1;   // 作废在途响应
      setAnalysisHistory(null);
      return;
    }
    const seq = ++analysisSeqRef.current;
    getLiveAnalysis(sid, LIVE_ANALYSIS_FETCH_LIMIT)
      .then((rows) => {
        if (analysisSeqRef.current === seq && Array.isArray(rows)) setAnalysisHistory(rows);
      })
      .catch(() => { /* 拿不到历史就沿用 WS 攒下的那份，不清、不谎报 */ });
  }, [run.id, streaming]);

  // 导出的是**这次取回的那些行**（最近 N 条），不是会话的全部分析——按钮上写的
  // 也是这个数（fold 6）。
  const exportAnalysisJson = useCallback(() => {
    if (!analysisHistory || !run.id) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(analysisHistory, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url; a.download = `live_analysis_${run.id}.json`; a.click();
    URL.revokeObjectURL(url);
  }, [analysisHistory, run.id]);

  // pa_agent already narrates its own diagnosis, decision and forecast into `pa_trace`.
  // Running the LLM sidecar on top would fire a *third* ~28k-token call every bar to
  // re-describe what the blueprint just told us. Don't.
  const hasPaAgent = useMemo(
    () => effectiveBlueprint.nodes.some((node) => node.type === "pa_agent"),
    [effectiveBlueprint.nodes]);

  const runLive = useCallback(async () => {
    if (!blueprint.nodes.length || compileErrors.length) return;
    setFrozenAnalysisEvery(config.analysis_every);   // 本次会话的节奏就此冻结
    setFrozenSidecarOn(!hasPaAgent);                 // 侧栏开关同样整场冻结
    // 预览横幅是**起飞前**的确认，会话一开就该离场（下面的计数也已改回预览自己的
    // 行数）——否则它会顶着已禁用的「抓取 K 线」按钮陪跑一整场。
    setCandlePreviewStatus("idle");
    await session.start({
      blueprint,
      inst: config.inst,
      bar: config.bar,
      cash: config.cash,
      fee_rate: config.fee_rate,
      poll_ms: config.poll_ms,
      analysis: !hasPaAgent,
      analysis_every: config.analysis_every,
      context_bars: config.context_bars,
      fetch_limit: config.fetch_limit,
      closed_only: config.closed_only,
    }, previewCandles);
    // 冻结「正在跑的那张图」——发出去的就是这一份。置于 await 之后，run.id 才不会
    // 晚于本槽落地（见上面清理效应的注释）。
    setRunningBlueprint(blueprint);
    // 裁定 C先③：启动之后复查。这里读续跑槽而不是 state 里的 run.id——start() 刚
    // 同步写过它（persistSession(sessionId)），而 setState 排在本闭包之后，run.id 此刻
    // 还是上一发的值。启动失败时 start 不写槽，读回来的仍是旧值/null，横幅因此至多
    // 多列一条真在跑的会话，绝不会漏报。
    checkOrphans(getResumableSessionId());
  }, [blueprint, checkOrphans, compileErrors.length, config, hasPaAgent, previewCandles, session]);

  const updateMarket = (inst: string, bar: string) => {
    marketTouchedRef.current = true;   // 显式操作：此后蓝图重载不再预填覆盖
    previewSeqRef.current += 1;        // 作废在途预览响应：旧市场的迟到 K 线不得上屏
    setConfig((current) => ({ ...current, inst, bar }));
    setPreviewCandles([]);
    setCandlePreviewStatus("idle");
    session.reset();
  };

  const feedInst = typeof blueprint.nodes.find((node) => node.type === "candle_feed")?.params.inst === "string"
    ? String(blueprint.nodes.find((node) => node.type === "candle_feed")?.params.inst)
    : undefined;
  const marketOptions = [...new Set([config.inst, feedInst, ...LIVE_INST_OPTIONS].filter(Boolean) as string[])];
  const barOptions = [...new Set([...LIVE_BAR_OPTIONS])];
  // 画布也走两槽：activeNodeIds 来自**运行中会话**的 compiled.order，拿草稿去点亮
  // 只会点亮一批可能已经不存在的节点 id。
  const flow = useMemo(() => loomToFlow(effectiveBlueprint, defs), [effectiveBlueprint, defs]);
  const blockedIds = useMemo(() => new Set(compileErrors.map((err) => err.node_id).filter(Boolean)), [compileErrors]);
  const nodes = useMemo(() => flow.nodes.map((node) => ({
    ...node,
    selected: spineFocusNodeId === node.id,
    data: { ...node.data, active: activeNodeIds.includes(node.id), blocked: blockedIds.has(node.id) },
  })) as Node[], [activeNodeIds, blockedIds, flow.nodes, spineFocusNodeId]);
  const edges = useMemo(() => flow.edges.map((edge) => ({
    ...edge,
    animated: activeNodeIds.includes(edge.source) || edge.data.feedback,
    style: activeNodeIds.includes(edge.source) ? { stroke: "#147a68", strokeWidth: 2 } : undefined,
  })) as Edge[], [activeNodeIds, flow.edges]);

  const candles = run.id ? session.state.candles : previewCandles;
  const currentCandle = candles.at(-1);
  const visibleLastTs = candles.at(-1)?.ts;
  const visibleFills = visibleLastTs === undefined ? fills : fills.filter((fill) => fill.ts <= visibleLastTs);
  const lastFill = visibleFills.at(-1);
  const barTape = useMemo(() => buildLiveBarTape(candles, currentCandle?.ts, 6),
    [candles, currentCandle?.ts]);
  const stages = useMemo(() => buildLiveStageSnapshots({
    loom: effectiveBlueprint, activeNodeIds, traceRows: session.traceRows,
  }), [activeNodeIds, effectiveBlueprint, session.traceRows]);
  const insights = useMemo(() => parseInsights(session.traceRows), [session.traceRows]);
  const paTrace = useMemo(() => parsePaTrace(session.traceRows), [session.traceRows]);
  const latestAnalysis = liveAnalyses.at(-1);
  // L3：侧栏卡片行——回填历史在手时用它（按 MAX_ANALYSES 截尾），否则用 WS 直播攒的。
  const shownAnalyses = analysisHistory ? analysisHistory.slice(-MAX_ANALYSES) : liveAnalyses;
  const hiddenAnalyses = analysisHistory ? analysisHistory.length - shownAnalyses.length : 0;
  const barsSeen = Math.max(0, (run.cursor ?? -1) + 1);
  // 预报读会话冻结的节奏，不读表单：后端整场只认 start 时那份 LiveParams。
  const effectiveAnalysisEvery = streaming && frozenAnalysisEvery !== null
    ? frozenAnalysisEvery
    : config.analysis_every;
  // 审计 A：侧栏开关同样只认会话冻结的那一份；没有活跃会话时按当前草稿预判
  //（PA 蓝图下 runLive 会发 analysis:false，所以 !hasPaAgent 就是将来的值）。
  const effectiveSidecarOn = streaming && frozenSidecarOn !== null
    ? frozenSidecarOn
    : !hasPaAgent;
  // 数据闸门期间的 CADENCE 必须诚实：占位的"下一次 LLM: bar #N"只做节奏算术，
  // 完全无视闸门（2026-07-12 用户实测：冷启动前 20 根实际一次都不会调）。
  // 预热已达标（seen≥need，只差首根实时收盘）→ 回退正常算术："bar #1"就是实话。
  const dataGate = paTrace?.dataGate ?? null;
  const gateSatisfied = dataGate !== null && dataGate.barsSeen !== null
    && dataGate.barsRequired !== null && dataGate.barsSeen >= dataGate.barsRequired;
  // 计数进度只对数量类闸门有意义（warmup / preflight bar_count_lt_20）；坏 OHLC、
  // 指标 NaN 这类 preflight 的 bars_seen 可能已达标，显示计数会自相矛盾（评审）。
  const gateIsCount = dataGate !== null
    && (dataGate.kind === "warmup" || dataGate.failedCheck === "bar_count_lt_20");
  const gateLabel = dataGate && !gateSatisfied
    ? dataGate.kind === "warmup"
      ? l.warmupSeeding
      : gateIsCount && dataGate.barsSeen !== null && dataGate.barsRequired !== null
        ? l.gateProgress(dataGate.barsSeen, dataGate.barsRequired)
        : l.gateWaiting
    : null;
  const cadenceLabels = buildCadenceLabels({
    lang,
    sidecarOn: effectiveSidecarOn,
    streaming,
    hasRun: !!run.id,
    gateLabel,
    barsSeen,
    analysisEvery: effectiveAnalysisEvery,
    latestAnalysisTs: typeof latestAnalysis?.bar_ts === "number" ? latestAnalysis.bar_ts : undefined,
    copy: {
      nextAnalysis: l.nextAnalysis,
      lastAnalysis: l.lastAnalysis,
      firstProcessedBar: l.firstProcessedBar,
      sidecarOff: l.sidecarOffCadence,
    },
  });
  // 状态值经 candleStatusLabel 本地化（审计 W2）——与状态轨徽章同一份映射，
  // 同一个 forming/closed 不再一屏两种语言；无值占位 "-" 原样透传。
  const candleStateLabel = `${l.candleState}: ${candleStatusLabel(
    run.candleStatus ?? (currentCandle ? currentCandle.confirmed === false ? "forming" : "closed" : "-"),
    lang,
  )}`;

  // FOLD 1：蓝图是否真的要用 LLM——真源是编译证书的 llm_calls_per_bar（与 ProofHeader
  // 同一来源，不新增取数）。无LLM 模式仅拦这类蓝图；确定性蓝图（0 次/bar）照常可启动。
  // 审计 W3（misleading-copy）：证书不存在（挂载初 / 编译失败清 null）时传 null，
  // 不再折叠成"不需要"——那会让 PA 蓝图在编译失败时顶着"确定性（0 次/bar）"的
  // 绿卡；未验证态由 llmPreflight 出保守拦截卡（summarizeLivePreflight 的契约）。
  const blueprintNeedsLlm: boolean | null =
    certificate ? (certificate.llm_calls_per_bar ?? 0) > 0 : null;
  const preflightItems = useMemo(() => summarizeLivePreflight({
    llmMode,
    blueprintNeedsLlm,
    hasBlueprint: blueprint.nodes.length > 0,
    compileErrors,
    inst: config.inst,
    bar: config.bar,
    marketPreviewStatus: candlePreviewStatus,
    cash: config.cash,
    feeRate: config.fee_rate,
  }), [blueprint.nodes.length, blueprintNeedsLlm, candlePreviewStatus, compileErrors, config.bar, config.cash, config.fee_rate, config.inst, llmMode]);
  const localizedPreflightItems = useMemo(
    () => localizePreflightItems(preflightItems, lang), [lang, preflightItems]);
  // 预检红牌必须真的拦住启动（Round 2 审计 minor）：无LLM 下 PA 会话曾照样启动、
  // 预热、然后死在首根实时棒。检查单亮了 blocked，启动键就按它说的办；诚实理由
  // 就在旁边的红卡上（按钮 title 再带一份）。
  const blockedPreflight = localizedPreflightItems.find((item) => item.state === "blocked");

  const liveStatus = useMemo(() => summarizeLiveRunStatus({
    status: run.status,
    message: run.message,
    attempt: run.attempt,
    barsSeen,
    lastBarTs: run.lastBarTs,
    latestTs: run.latestTs,
    candleStatus: run.candleStatus,
    nextRetryMs: run.nextRetryMs,
    activePath: activeNodeIds,
    latestAnalysisPrompt: typeof latestAnalysis?.prompt_hash === "string" ? latestAnalysis.prompt_hash : undefined,
    // L4：warmup 的目标根数 / 截断来源——轨道据此标 (N bars) 或琥珀"欠热"变体。
    warmupTargetBars: run.warmupTarget,
    warmupCappedFrom: run.warmupCappedFrom,
  }, lang), [activeNodeIds, barsSeen, lang, latestAnalysis, run.attempt, run.candleStatus,
    run.lastBarTs, run.latestTs, run.message, run.nextRetryMs, run.status,
    run.warmupTarget, run.warmupCappedFrom]);
  // 状态横杆事件驱动化（2026-07-11 用户裁定）：idle 的「Ready」与常规 running
  // 不再占一行（决策周期条/徽章已覆盖）；等待收盘、重试、错误、完成、断连这些
  // **有话可说**的状态才渲染。
  const statusNoteworthy = session.connectionLost
    || (!!run.status && run.status !== "running");
  // L1：结算证据链接——会话带着 run id 落进终态（done/stopped/halted，或"有报告
  // 证据"的 error）时，把 Terminal / Eval 的入口摆在状态区（Studio done 链接同款）。
  const runStatusStr = String(run.status ?? "");
  const settled = runStatusStr === "done" || runStatusStr === "stopped" || runStatusStr === "halted"
    || (runStatusStr.startsWith("error") && (fills.length > 0 || equityCurve.length > 0));
  const evidenceRunId = settled && run.id ? run.id : null;
  // L2：熔断横幅——status 落 halted，或报告摘要/事件带回了 haltReason（defined 即触发）。
  const killSwitchTripped = runStatusStr === "halted" || run.haltReason !== undefined;

  const liveNarrative = useMemo(() => {
    const path = activeNodeIds.length ? activeNodeIds.join(" -> ") : "-";
    if (!streaming) {
      return { title: l.gateIdleTitle, body: l.noTrace, path, fill: "-" };
    }
    const fillText = lastFill
      ? `${l.latestFill}: ${lastFill.side} ${lastFill.qty.toFixed(4)} @ ${lastFill.price.toFixed(2)}`
      : l.noFillYet;
    const analysisOutput = latestAnalysis?.output as Record<string, unknown> | undefined;
    if (analysisOutput) {
      return {
        title: String(analysisOutput.market_state ?? l.gateLiveTitle),
        body: `${analysisOutput.current_gate ?? "-"} · ${analysisOutput.risk_reason ?? "-"}`,
        path,
        fill: `${fillText} · ${analysisOutput.suggestion ?? ""}`,
      };
    }
    return {
      title: l.gateLiveTitle,
      body: currentCandle
        ? `${l.barExplain} close=${currentCandle.close.toFixed(2)} volume=${currentCandle.volume.toFixed(2)}`
        : l.barExplain,
      path,
      fill: fillText,
    };
  }, [activeNodeIds, currentCandle, l, lastFill, latestAnalysis, streaming]);

  /**
   * The seal is the one saturated point on this page, so it must never lie.
   * `sealed`  a fill landed on the latest bar — RiskGate stamped it and execution ran.
   * `blocked` the agent decided not to order (or RiskGate refused): nothing to seal.
   * `pending` a session is live but no decision has resolved yet.
   */
  const sealState: SealState = useMemo(() => {
    if (!run.id) return "idle";
    if (lastFill && visibleLastTs !== undefined && lastFill.ts >= visibleLastTs) return "sealed";
    const orderType = paTrace?.decision?.order_type;
    if (orderType && orderType === "不下单") return "blocked";
    return streaming ? "pending" : "idle";
  }, [lastFill, paTrace, run.id, streaming, visibleLastTs]);

  const sealedAt = sealState === "sealed" && lastFill
    ? formatTime(lastFill.ts, lang) : undefined;

  const tabButtons = ([
    ["analysis", l.workspaceAnalysis],
    ["gates", l.workspaceGates],
    ["blueprint", l.workspaceBlueprint],
  ] as [WorkspaceTab, string][]).map(([tab, label]) => (
    <button key={tab} type="button" onClick={() => setWorkspaceTab(tab)}
            aria-pressed={workspaceTab === tab}
            className={`rounded border px-3 py-1.5 text-xs font-semibold ${
              workspaceTab === tab
                ? "border-loom-blue/70 bg-loom-blue/20 text-loom-blue"
                : "border-edge bg-bg/40 text-slate-400 hover:text-slate-100"
            }`}>
      {label}
    </button>
  ));

  const proofQuestion = workspaceTab === "analysis"
    ? (lang === "zh" ? "Agent 看到了什么，意图是什么？" : "What did the Agent see and intend?")
    : workspaceTab === "gates"
      ? (lang === "zh" ? "为什么允许、拒绝或等待？" : "Why was it allowed, rejected, or left waiting?")
      : (lang === "zh" ? "哪一版蓝图产生了这项决策？" : "Which blueprint produced this decision?");

  const visitedNodeIds = useMemo(
    () => [...new Set(session.traceRows.map((row) => row.node_id).filter(Boolean))],
    [session.traceRows],
  );
  const graphSurface = useMemo<GraphSurfaceState>(() => ({
    lens: "live",
    documentState: !effectiveBlueprint.nodes.length
      ? "empty"
      : compileErrors.length
        ? "blocked"
        : streaming && runningBlueprint
          ? "frozen"
          : "compiled",
    evidenceState: run.id
      ? session.traceRows.length
        ? streaming ? "partial" : "complete"
        : streaming ? "loading" : "none"
      : "none",
    blueprint: effectiveBlueprint,
    blueprintId: effectiveBlueprint.id,
    blueprintName: effectiveBlueprint.name,
    fingerprint: fingerprintLoom(effectiveBlueprint),
    draftBlueprintId: streaming && runningBlueprint ? blueprint.id : null,
    draftFingerprint: streaming && runningBlueprint ? fingerprintLoom(blueprint) : null,
    runId: run.id ?? null,
    runStatus: run.status ?? null,
    market: { inst: config.inst, bar: config.bar },
    order: derivationOrder,
    activeNodeIds,
    visitedNodeIds,
    blockedNodeIds: [...blockedIds] as string[],
    focus: { nodeId: spineFocusNodeId ?? activeNodeIds.at(-1) ?? session.traceRows.at(-1)?.node_id ?? null },
    onNodeSelect: (nodeId) => {
      setSpineFocusNodeId(nodeId);
      setWorkspaceTab("blueprint");
    },
  }), [activeNodeIds, blockedIds, blueprint, compileErrors.length, config.bar, config.inst,
    derivationOrder, effectiveBlueprint, run.id, run.status, runningBlueprint, session.traceRows,
    spineFocusNodeId, streaming, visitedNodeIds]);
  usePublishGraphSurface("live-desk", graphSurface);

  return (
    // overflow-auto 全断点保留：xl:overflow-hidden 曾假设驾驶舱内容必装进视口，
    // 在「宽而矮」的窗口（如 2000×1088）里上方固定层吃掉高度后，下方行情/工作区
    // 被裁掉且滚轮失效。装得下时 auto 不出滚动条——两种情形都正确。
    <div className="al-page al-agent-desk h-full min-h-0 overflow-auto p-2">
      <div className="grid min-h-full grid-rows-[auto_auto_minmax(560px,1fr)_auto] gap-2">
        {/* ── COMMAND BAR ── */}
        <section className="panel px-3 py-2">
          <div className="flex flex-wrap items-center gap-3">
            <div className="w-full min-w-[220px] 2xl:mr-auto 2xl:w-auto">
              <div className="hud-label text-loom-blue">{l.liveControl}</div>
              <div className="font-display text-lg font-semibold text-slate-100">{l.title}</div>
              <div className="max-w-[620px] text-ascription leading-snug text-slate-500">{l.subtitle}</div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Badge text={l.okxStream} tone={streaming ? "green" : "blue"} />
                <Badge text={l.paperBroker} tone="green" />
                <Badge text={compileErrors.length ? l.failed : l.compiled} tone={compileErrors.length ? "slate" : "green"} />
                <Badge text={`LLM ${llmMode === "offline"
                  ? (lang === "zh" ? "离线回放" : "offline")
                  : llmMode === "live"
                    ? (lang === "zh" ? "实时" : "live")
                    : llmMode === "none"
                      ? (lang === "zh" ? "关闭" : "off") : "?"}`}
                       tone={llmMode === "live" ? "amber" : llmMode === "offline" ? "blue" : "slate"} />
              </div>
              {loadError && (
                <div className="max-w-[520px] truncate font-mono text-ascription text-loom-red">{loadError}</div>
              )}
            </div>
            {/* 蓝图/市场/周期在会话运行期一律锁死（Round 2 审计 minor）：任一
                onChange 都会 session.reset() 当场杀会话且清续跑 key——一次
                手滑换周期就毁掉预热了几小时的实时会话，没有确认、没有撤销。 */}
            <label className="min-w-[200px] flex-1 space-y-1 xl:flex-none">
              <span className="hud-label">{l.blueprint}</span>
              <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                      value={blueprint.id === EMPTY.id ? "" : blueprint.id}
                      disabled={streaming}
                      onChange={(event) => void loadBlueprint(event.target.value)}>
                {gallery.map((item) => (
                  <option key={`${item.source}:${item.id}`} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
            <label className="min-w-[150px] space-y-1">
              <span className="hud-label">{l.market}</span>
              <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                      value={config.inst}
                      disabled={streaming}
                      onChange={(event) => updateMarket(event.target.value, config.bar)}>
                {(marketOptions.length ? marketOptions : [config.inst]).map((inst) => (
                  <option key={inst} value={inst}>{inst}</option>
                ))}
              </select>
            </label>
            <label className="w-20 space-y-1">
              <span className="hud-label">{l.bar}</span>
              <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                      value={config.bar}
                      disabled={streaming}
                      onChange={(event) => updateMarket(config.inst, event.target.value)}>
                {(barOptions.length ? barOptions : [config.bar]).map((bar) => (
                  <option key={bar} value={bar}>{bar}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-[104px_128px_72px] gap-2">
              <button type="button" onClick={() => void fetchCandlesPreview()}
                      disabled={candlePreviewStatus === "loading" || streaming}
                      className="rounded bg-loom-blue/15 px-3 py-2 text-xs font-semibold text-loom-blue disabled:opacity-30">
                {candlePreviewStatus === "loading" ? l.fetchingCandles : l.fetchCandles}
              </button>
              {/* the primary action is verdigris, never gold: gold is the seal alone */}
              <button type="button" onClick={() => void runLive()}
                      disabled={!blueprint.nodes.length || !!compileErrors.length || streaming || !!blockedPreflight}
                      title={blockedPreflight ? `${blockedPreflight.label} — ${blockedPreflight.detail}` : undefined}
                      className="rounded border border-verdigris/60 bg-verdigris/15 px-3 py-2 text-ascription font-semibold text-verdigris disabled:opacity-30">
                ▶ {l.startLive}
              </button>
              {/* 审计 W3（dead-control）：停止只在会话未终态时亮。终态词表与 hook
                  清 sessionRef 的路径一一对应（done/stopped/error:* —— isSessionActive
                  的补集）：settleFromBackend 与 ws error 分支都已把 sessionRef 置 null，
                  此后点停止连一个网络请求都发不出去。disconnected **不**禁用——后端
                  不可达的盲连窗口里 sessionRef 仍在，停止仍是真实动作。
                  裁定 F·id5（option B）：停止已发出之后按钮**继续可点**，只换字面为
                  "正在停止…"。它是显式幂等的——再点一次重发同一条停止命令，而不是发起
                  一个新动作。禁用它会在"第一次停止被静默丢弃"（ws.send 在 CONNECTING
                  上丢包）时把桌面永久钉在绿灯 + 灰按钮上，对着一个还在烧配额的会话。 */}
              <button type="button" onClick={() => session.stop(false)}
                      disabled={!streaming}
                      title={session.stopping ? l.stopIdempotentHint : undefined}
                      data-testid="live-stop"
                      className="rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-2 text-ascription text-cinnabar disabled:opacity-30">
                {session.stopping ? l.stopping : l.stop}
              </button>
            </div>
          </div>
          {candlePreviewStatus !== "idle" && (
            <div data-testid="candle-preview-status"
                 role={candlePreviewStatus === "error" ? "alert" : "status"}
                 className={`mt-2 rounded border px-2 py-1.5 text-eyebrow ${
              candlePreviewStatus === "error"
                ? "border-loom-red/40 bg-loom-red/10 text-loom-red"
                : "border-loom-blue/35 bg-loom-blue/10 text-loom-blue"
            }`}>
              {/* 审计 A：数的是**预览抓取自己**的行数，不是图表深度。`candles` 在
                  run.id 落地那一刻就切成会话流，同一个"K 线已就绪"标签底下的数字
                  会随实时棒一路往上爬——标签说的是起飞前的一次抓取，值却在报运行
                  时状态。 */}
              {candlePreviewStatus === "ready" ? (
                <span className="font-mono">{l.candlesReady}: {config.inst} · {config.bar} · {previewCandles.length}</span>
              ) : candlePreviewStatus === "error" ? (
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <strong>{l.candlePreviewFailed}</strong>
                  <span className="text-current/80">{l.candlePreviewFailedHint}</span>
                </span>
              ) : (
                <span className="font-mono">{l.fetchingCandles}: {config.inst} · {config.bar}</span>
              )}
            </div>
          )}
          {/* 未附着的运行中 Paper-live 会话：点名、可重新接管观察，也保留远程停止出口。
              琥珀（不是红）：这不是一个错误，是一件用户必须知道并能处理的事实。 */}
          {orphans.length > 0 && (
            <div data-testid="orphan-live-banner"
                 className="mt-2 rounded border border-loom-amber/50 bg-loom-amber/10 px-2 py-1.5">
              <div className="text-eyebrow font-semibold text-loom-amber">{l.orphanLiveTitle}</div>
              <div className="mt-0.5 text-eyebrow leading-snug text-loom-amber/90">
                {l.orphanLiveNote}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {orphans.map((id) => (
                  <span key={id} className="flex items-center gap-1.5">
                    {/* 全 id 挂 title、短 id 上屏——与本仓库其他 run 链接同一惯例。 */}
                    <span className="font-mono text-eyebrow text-loom-amber" title={id}>
                      {shortRunId(id)}
                    </span>
                    <button type="button" onClick={() => attachOrphan(id)}
                            disabled={streaming || orphanAttaching === id}
                            title={streaming ? l.orphanLiveAttachBlocked : undefined}
                            data-testid={`orphan-attach-${id}`}
                            className="rounded border border-loom-blue/50 bg-loom-blue/10 px-1.5 py-0.5
                                       text-eyebrow font-semibold text-loom-blue disabled:opacity-40">
                      {orphanAttaching === id ? l.orphanLiveAttaching : l.orphanLiveAttach}
                    </button>
                    <button type="button" onClick={() => stopOrphan(id)}
                            disabled={orphanStopping === id}
                            data-testid={`orphan-stop-${id}`}
                            className="rounded border border-cinnabar/50 bg-cinnabar/10 px-1.5 py-0.5
                                       text-eyebrow font-semibold text-cinnabar disabled:opacity-40">
                      {orphanStopping === id ? l.orphanLiveStopping : l.orphanLiveStop}
                    </button>
                  </span>))}
              </div>
              {orphanStopErr && (
                <div data-testid="orphan-stop-error"
                     className="mt-1 font-mono text-eyebrow text-loom-red">
                  {l.orphanLiveStopFailed}: {orphanStopErr}
                </div>)}
              {orphanAttachErr && (
                <div data-testid="orphan-attach-error"
                     className="mt-1 font-mono text-eyebrow text-loom-red">
                  {l.orphanLiveAttachFailed}: {orphanAttachErr}
                </div>)}
            </div>)}
        </section>

        {/* ── THE PROOF: goal, invariant, certified bill ── */}
        <div className="space-y-2">
          <ProofHeader lang={lang} certificate={certificate} order={derivationOrder}
                       compileFailed={!!compileErrors.length} seal={sealState}
                       sealedAt={sealedAt} market={`${config.inst} · ${config.bar}`}
                       mode="live" barMs={barToMs(config.bar)} />
          {/* 审计 A：上面这张证书算的是**正在跑的那张图**（会话启动时冻结的那份），
              不是 Studio 里可能已经改过的当前版本——把这件事说出来。 */}
          {streaming && runningBlueprint && (
            <div data-testid="frozen-blueprint-note"
                 className="rounded border border-loom-blue/35 bg-loom-blue/10 px-2 py-1 text-eyebrow text-loom-blue">
              {runningBlueprint.name || runningBlueprint.id} · {l.frozenBlueprint}
            </div>
          )}

          {/* ── 决策周期 | 启动配置 合并一行两列（用户裁定；窄屏回退堆叠）——
              周期是"现在在干嘛"、配置是"起飞前清单"，同属启动带。 ── */}
          <div className="grid gap-2 xl:grid-cols-2">
          {/* ── THE CYCLE: what is it doing right now, and how long until the next bar ── */}
          <DecisionCycle lang={lang} streaming={streaming} thinking={run.thinking}
                         seal={sealState} barsSeen={barsSeen} lastBarTs={run.lastBarTs}
                         barMs={barToMs(config.bar)} candleStateLabel={candleStateLabel}
                         hasPaAgent={hasPaAgent}
                         nextAnalysisLabel={cadenceLabels.next}
                         lastAnalysisLabel={cadenceLabels.last}
                         narrative={liveNarrative} />

          {/* ── SETUP（前置）：使用流程是 配置 → 启动 → 监控，启动前检查天然属于
              动作按钮旁边。开跑自动折叠成细杆，行情面板随之回到视觉顶部。 ── */}
          <div className="panel p-3">
            <div className="mb-2 flex items-center gap-2">
              <div className="hud-label mr-auto">{l.setup}</div>
              <button type="button" onClick={() => setSetupOpen((open) => !open)}
                      className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300">
                {setupOpen ? l.collapse : l.expand}
              </button>
            </div>
            {setupOpen && (
              <div className="space-y-3">
                <LivePreflightPanel label={l.startupChecklist} items={localizedPreflightItems} />
                <div className="rounded border border-edge/70 bg-bg/35 p-2">
                  <div className="hud-label mb-2">{l.analysisSettings}</div>
                  {hasPaAgent && (
                    <div className="mb-2 text-eyebrow leading-snug text-muted">{l.analysisSettingsPaHint}</div>
                  )}
                  {/* 后端 LiveParams 在 start 后整场冻结（live.py）——这些控件在会话
                      运行期是「可编辑但完全无效」的谎言，锁死并明说下一次才生效。 */}
                  {streaming && (
                    <div className="mb-2 text-eyebrow leading-snug text-loom-gold">{l.settingsLockedHint}</div>
                  )}
                  <div className="grid gap-2 text-xs sm:grid-cols-2 min-[1400px]:grid-cols-[120px_140px_120px_minmax(160px,1fr)]">
                    <label className="space-y-1">
                      <span className="hud-label">{l.refreshInterval}</span>
                      <select aria-label={l.ariaRefreshInterval}
                              className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                              value={String(config.poll_ms)}
                              disabled={streaming}
                              onChange={(event) => setConfig((current) => ({ ...current, poll_ms: Number(event.target.value) }))}>
                        {POLL_OPTIONS.map((ms) => <option key={ms} value={ms}>{ms / 1000}s</option>)}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="hud-label">{l.analysisCadence}</span>
                      <select aria-label={l.ariaAnalysisCadence}
                              className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                              value={String(config.analysis_every)}
                              disabled={streaming}
                              onChange={(event) => setConfig((current) => ({ ...current, analysis_every: Number(event.target.value) }))}>
                        {ANALYSIS_EVERY_OPTIONS.map((count) => (
                          <option key={count} value={count}>{count === 1 ? l.cadenceEveryBar : l.cadenceEveryN(count)}</option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="hud-label">{l.contextWindow}</span>
                      <select aria-label={l.ariaContextWindow}
                              className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 disabled:opacity-40"
                              value={String(config.context_bars)}
                              disabled={streaming}
                              onChange={(event) => setConfig((current) => ({ ...current, context_bars: Number(event.target.value) }))}>
                        {CONTEXT_BAR_OPTIONS.map((count) => <option key={count} value={count}>{l.contextBarsOption(count)}</option>)}
                      </select>
                    </label>
                    <label className="flex min-h-[42px] items-end gap-2 rounded border border-edge bg-bg/40 px-2 py-1.5">
                      <input aria-label={l.ariaClosedOnly} type="checkbox"
                             checked={config.closed_only}
                             disabled={streaming}
                             onChange={(event) => setConfig((current) => ({ ...current, closed_only: event.target.checked }))}
                             className="h-4 w-4 accent-loom-green disabled:opacity-40" />
                      <span className="text-xs font-semibold text-slate-200">{l.closedOnly}</span>
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>
          </div>

          {/* 状态条只在非常态出现（等待收盘/重试/错误/完成/断连）——常驻
              「Ready」横杆已撤，正常时序一个像素都不占。 */}
          {statusNoteworthy && (
            <section className="panel space-y-2 px-3 py-2">
              {/* L2：熔断横幅——理由来自 mid-run 的 status:"halted" 事件（reason 字段）
                  或落库报告的 summary.halt_reason；后端没给理由就如实留白成 "-"。 */}
              {killSwitchTripped && (
                <div data-testid="kill-switch-banner"
                     className="rounded border border-loom-red/50 bg-loom-red/12 px-2 py-1.5 text-ascription font-semibold text-loom-red">
                  {l.killSwitch}{run.haltReason || "-"}
                </div>
              )}
              <div className="flex flex-wrap items-stretch gap-2">
                <div className="min-w-[280px] flex-1">
                  <LiveStatusRail label={l.liveStatus} summary={liveStatus} />
                </div>
                {session.connectionLost && (
                  <button type="button" onClick={() => session.reconnect()}
                          className="self-center rounded border border-ochre/60 bg-ochre/15 px-3 py-2 text-ascription font-semibold text-ochre">
                    {l.reconnect}
                  </button>
                )}
              </div>
              {/* L1：结算后的证据出口——同一 run id 直通 Terminal（成交/权益）与
                  Eval（保真度/记分卡），Studio done 链接同款。 */}
              {evidenceRunId && (
                <div className="flex flex-wrap gap-3 font-mono text-ascription text-loom-blue">
                  <a data-testid="evidence-terminal" className="underline"
                     href={`#/terminal?run=${evidenceRunId}`}>→ {l.toTerminal}</a>
                  <a data-testid="evidence-eval" className="underline"
                     href={`#/eval?run=${evidenceRunId}`}>→ {l.toEval}</a>
                </div>
              )}
              {session.connectionLost && (
                <div className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
                  {l.connectionLost}
                </div>
              )}
            </section>
          )}
        </div>

        {/* ── MAIN: market + setup | workspace ── */}
        <section className="grid min-h-0 grid-cols-1 gap-2 xl:grid-cols-[minmax(0,1.1fr)_minmax(420px,0.9fr)] 2xl:grid-cols-[minmax(720px,1.1fr)_minmax(520px,0.9fr)]">
          {/* the chart track needs a real floor: with minmax(0,1fr) + xl:min-h-0 it
              collapsed to ~18px whenever the chart was empty (no intrinsic height). */}
          <section className="grid min-h-[460px] grid-rows-[minmax(320px,1fr)_auto] gap-2 xl:min-h-0">
            {/* flex-col + fill 图表：固定 320px 图表在矮视口下会被面板裁掉时间轴 */}
            <div className={`panel flex min-h-0 flex-col overflow-hidden p-2 ${workspaceTab === "analysis" ? "al-proof-focus" : ""}`}>
              <div className="mb-2 flex items-center gap-3">
                <div className="hud-label mr-auto">{l.marketStream}</div>
                <Metric label={l.status} value={run.status ?? "idle"} tone={run.status === "running" ? "green" : "slate"} />
                <Metric label={l.progress} value={l.liveBars(barsSeen)} tone="amber" />
                <Metric label={l.equity} value={run.equity?.toFixed(2) ?? "-"} tone="green" />
              </div>
              {/* 审计 A：实时缺口的**常驻**披露。生产方是
                  backend/alphaloom/api/live.py::_gap_fields —— 它把 gap_before /
                  gap_from_ts / gap_to_ts 挂在恢复后那根 bar 的载荷上，reducer 累积成
                  LiveSessionState.gaps。常驻而非瞬态：状态轨结构上做不到这件事（bar 分支
                  无条件把 status 写成 running，任何 gap 状态都会被同一根恢复棒覆盖），
                  而被跳过的 bar 永远不会补发（live.py 的 `> last_ts` 过滤 + fetch_limit
                  不回补积压）。 */}
              {gaps.length > 0 && (
                <div data-testid="live-gap-chip"
                     className="mb-2 rounded border border-loom-amber/45 bg-loom-amber/10 px-2 py-1 font-mono text-eyebrow text-loom-amber">
                  {l.gapChip(
                    gaps.reduce((sum, gap) => sum + gap.bars, 0),
                    // 两端都是**含**的桶起点。半实现的载荷可能只带根数（契约保证同来同去，
                    // 但那是后端的保证，不是这里的假设）——那时如实说"范围未知"，
                    // 不把 null 当成 1970-01-01 画出来。
                    gaps.map((gap) => (gap.fromTs === null || gap.toTs === null
                      ? l.gapRangeUnknown
                      : `${hhmm(gap.fromTs)}→${hhmm(gap.toTs)}`)).join(", "),
                  )}
                </div>
              )}
              <div className="min-h-0 flex-1">
                {candles.length ? (
                  <CandleChart candles={candles} fills={visibleFills} height={320} fill />
                ) : (
                  <div className="grid h-full min-h-[240px] place-items-center px-6 text-center text-xs text-slate-500">
                    {l.noCandles}
                  </div>
                )}
              </div>
            </div>

            <div className="grid min-h-0 grid-cols-[1fr_1fr] gap-2">
              <div className="panel p-3">
                <div className="hud-label mb-2">{l.currentBar}</div>
                {currentCandle ? (
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <Metric label={l.time} value={formatDateTime(currentCandle.ts, lang)} tone="slate" />
                      <Metric label={l.volume} value={currentCandle.volume.toFixed(2)} tone="blue" />
                      <Metric label={l.ohlc} value={`${currentCandle.open.toFixed(2)} / ${currentCandle.high.toFixed(2)}`} tone="green" />
                      <Metric label="" value={`${currentCandle.low.toFixed(2)} / ${currentCandle.close.toFixed(2)}`} tone="amber" />
                    </div>
                    <LiveBarTape rows={barTape} label={l.liveBarTape} lang={lang} />
                  </div>
                ) : (
                  <div className="text-xs text-slate-500">{l.noActiveNodes}</div>
                )}
              </div>
              <div className="panel flex min-h-0 flex-col overflow-hidden p-3">
                <div className="hud-label mb-2">{l.equity}</div>
                <div className="min-h-0 flex-1">
                  <EquityChart curve={equityCurve} height={96} fill />
                </div>
              </div>
            </div>

          </section>

          {/* ── WORKSPACE ── */}
          {/* 不再内滚（overflow-auto + xl:min-h-0 已撤）：内层裁切会把门控/分析卡
              切半截且滚动条毫无存在感（用户实测「内容被吃+大段空白」）。整页可滚
              后，工作区按内容自然生长即可。 */}
          {workspaceTab !== "blueprint" && (
            <aside className={`min-h-[560px] space-y-2 ${workspaceTab === "gates" ? "al-proof-focus" : ""}`}>
              <section className="panel p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="mr-auto">
                    <div className="hud-label">{l.workspace}</div>
                    <div className="text-sm font-semibold text-slate-100">
                      {workspaceTab === "analysis" ? l.workspaceAnalysis : l.workspaceGates}
                    </div>
                    <div className="al-proof-question">{proofQuestion}</div>
                  </div>
                  {tabButtons}
                </div>
              </section>

              {workspaceTab === "analysis" && (
                <section className="panel p-3">
                  {/* PA 蓝图自述——这里显示的是蓝图权威输出，不是 sidecar，标题据此切换，
                      免得用户把「蓝图在做的决策」误当成「旁路解说」。 */}
                  <div className="hud-label mb-2">{hasPaAgent ? l.agentAnalysis : l.llmSidecar}</div>
                  {hasPaAgent && (
                    <div className="mb-2 text-eyebrow leading-snug text-muted">{l.agentAnalysisHint}</div>
                  )}
                  {paTrace && (
                    <div className="mb-3">
                      <PaCards pa={paTrace} lang={lang} gateActive={streaming} />
                    </div>
                  )}
                  {!!shownAnalyses.length && (
                    <LiveAnalysisCards rows={shownAnalyses} lang={lang}
                                       label={lang === "zh" ? "LLM 实时分析" : "LLM live analysis"} />
                  )}
                  {/* L3 + fold 6：回填历史在手——只按"取回的最近 N 条"叙述：
                      未展示的条数如实报，取满服务端上限时另说一句"更早的未取回"，
                      导出键写明导出的正是这 N 条（都不自称全量）。 */}
                  {analysisHistory && analysisHistory.length > 0 && (
                    <div className="mb-3 flex flex-wrap items-center gap-2 text-eyebrow text-slate-500">
                      {hiddenAnalyses > 0 && (
                        <span data-testid="analysis-more">
                          {l.analysisMore(hiddenAnalyses, analysisHistory.length)}
                        </span>
                      )}
                      {analysisHistory.length >= LIVE_ANALYSIS_FETCH_LIMIT && (
                        <span data-testid="analysis-at-cap" className="text-loom-gold">
                          {l.analysisAtCap(LIVE_ANALYSIS_FETCH_LIMIT)}
                        </span>
                      )}
                      <button type="button" data-testid="analysis-export" onClick={exportAnalysisJson}
                              className="ml-auto rounded border border-edge bg-bg/40 px-2 py-0.5 text-eyebrow text-slate-300 hover:border-loom-blue/45 hover:text-loom-blue">
                        {l.exportAnalysisJson(analysisHistory.length)}
                      </button>
                    </div>
                  )}
                  {insights.hasAny ? (
                    <div className="space-y-3">
                      {insights.committees.slice(0, 2).map((committee) => (
                        <div key={committee.nodeId} className="rounded border border-loom-amber/35 bg-loom-amber/10 p-2">
                          <div className="text-xs font-semibold text-slate-100">{l.committee} · {committee.nodeId}</div>
                          {committee.side && <div className="mt-1 font-mono text-xs text-loom-amber">{committee.side}</div>}
                          {committee.rationale && <div className="mt-1 text-ascription text-slate-400">{committee.rationale}</div>}
                        </div>
                      ))}
                      {insights.verdicts.slice(-3).map((verdict) => (
                        <div key={`${verdict.trade_key}:${verdict.verdict}`} className="rounded border border-loom-cyan/35 bg-loom-cyan/10 p-2">
                          <div className="text-xs font-semibold text-slate-100">{l.reflection} · {verdict.verdict}</div>
                          <div className={`mt-1 font-mono text-xs ${verdict.pnl >= 0 ? "text-loom-green" : "text-loom-red"}`}>
                            pnl {verdict.pnl.toFixed(2)} · {verdict.bucket}
                          </div>
                          {verdict.lesson && <div className="mt-1 text-ascription text-slate-400">{verdict.lesson}</div>}
                        </div>
                      ))}
                      {/* T6：引用可点开——徽章 class 取自 badgeClassName("violet")，
                          与旁边那些 <Badge> 一字不差，只是换成了可点的元素。 */}
                      {!!insights.citations.length && (
                        <div>
                          <div className="hud-label mb-1">{l.citations}</div>
                          <CitationChips citations={insights.citations}
                                         chipClassName={badgeClassName("violet")} />
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-xs leading-relaxed text-slate-500">{l.noTrace}</div>
                  )}
                </section>
              )}

              <section className="panel p-3">
                <div className="hud-label mb-3">{l.protocol}</div>
                <div className="space-y-2">
                  {stages.map((stage, idx) => (
                    <div key={stage.id}
                         className={`rounded border px-3 py-2 ${stage.state === "active"
                           ? "border-loom-green/70 bg-loom-green/10"
                           : stage.state === "seen"
                             ? "border-loom-blue/50 bg-loom-blue/10"
                             : "border-edge bg-bg/30"}`}>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-eyebrow text-slate-500">{String(idx + 1).padStart(2, "0")}</span>
                        <span className="text-xs font-semibold text-slate-100">{localize(stage.title, lang)}</span>
                        <span className="ml-auto"><Badge text={stage.state === "active" ? l.stageActive : stage.state === "seen" ? l.stageSeen : l.stageWaiting} tone={stage.state === "active" ? "green" : stage.state === "seen" ? "blue" : "slate"} /></span>
                      </div>
                      <div className="mt-1 text-ascription leading-snug text-slate-400">{localize(stage.body, lang)}</div>
                      <div className="mt-2 flex flex-wrap gap-1">
                        {stage.nodeIds.map((id) => <Badge key={id} text={id} tone={activeNodeIds.includes(id) ? "green" : "slate"} />)}
                      </div>
                      {stage.state === "active" && (
                        <div className="mt-2 rounded border border-loom-green/30 bg-loom-green/10 px-2 py-1 font-mono text-eyebrow text-loom-green">
                          bar #{barsSeen} · {activeNodeIds.join(" -> ") || "-"}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>

              <section className="panel p-3">
                <div className="hud-label mb-2">{l.fills}</div>
                <div className="max-h-40 overflow-auto">
                  {visibleFills.slice(-8).map((fill, idx) => (
                    <div key={`${fill.ts}:${idx}`} className="grid grid-cols-[48px_1fr_1fr] gap-2 border-b border-edge/50 py-1 text-ascription font-mono text-slate-300">
                      <span className={fill.side === "buy" ? "text-loom-green" : "text-loom-red"}>{fill.side}</span>
                      <span>{fill.qty.toFixed(4)}</span>
                      <span>{fill.price.toFixed(2)}</span>
                    </div>
                  ))}
                  {!visibleFills.length && <div className="text-xs text-slate-500">-</div>}
                </div>
              </section>
            </aside>
          )}

          {workspaceTab === "blueprint" && (
            // flex 列而非百分比高度：ReactFlow 是画布，必须由父级给确定高度。
            // 此前 h-[calc(100%-106px)] 的百分比在窄屏（单列堆叠、面板仅
            // min-h 无确定高）下解析失败 → 画布塌成 0 高、560px 面板下方全空
            // （用户实测「蓝图大片空白」）。flex-1+min-h-0 能吃 min-height 撑高，
            // xl 下仍随 grid 拉伸——同族问题第 4 例的解法。
            <section className="panel al-proof-focus flex min-h-[560px] flex-col overflow-hidden xl:min-h-0">
              <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-edge/70 px-3 py-2">
                <div className="min-w-0">
                  <div className="hud-label">{l.workspace}</div>
                  <div className="text-sm font-semibold text-slate-100">{l.workspaceBlueprint}</div>
                  <div className="al-proof-question">{proofQuestion}</div>
                </div>
                <div className="ml-auto flex flex-wrap gap-2">{tabButtons}</div>
              </div>
              <div className="flex shrink-0 items-center justify-between border-b border-edge/70 px-3 py-2">
                <div className="min-w-0">
                  <div className="hud-label">{l.blueprintInspector}</div>
                  <div className="truncate text-sm font-semibold text-slate-100">
                    {effectiveBlueprint.name || l.noBlueprint}
                  </div>
                  {/* 审计 A：画的是运行中会话冻结的那张图，不是画廊里的当前版本。 */}
                  {streaming && runningBlueprint && (
                    <div data-testid="frozen-blueprint-badge"
                         className="truncate text-eyebrow text-loom-blue">{l.frozenBlueprint}</div>
                  )}
                </div>
                <div className="text-right text-ascription">
                  <div className="hud-label">{l.compile}</div>
                  <div className={compileErrors.length ? "text-loom-red" : "text-loom-green"}>
                    {compileErrors.length ? l.failed : l.compiled}
                  </div>
                </div>
              </div>
              <div className="min-h-0 flex-1">
                {nodes.length ? (
                  <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes}
                             fitView nodesDraggable={false} nodesConnectable={false}
                             elementsSelectable={false} fitViewOptions={{ padding: 0.16 }}
                             proOptions={{ hideAttribution: true }}>
          <Background color="#dce4ee" gap={24} />
                    <Controls />
                  </ReactFlow>
                ) : (
                  <div className="grid h-full place-items-center text-xs text-slate-500">{l.noBlueprint}</div>
                )}
              </div>
            </section>
          )}
        </section>
        <details className={`al-risk-contract ${workspaceTab === "gates" ? "al-proof-focus" : ""}`}>
          <summary>
            <span>{lang === "zh" ? "底部风控契约" : "Risk contract"}</span>
            <strong>{sealState === "sealed" ? (lang === "zh" ? "已记录模拟成交" : "Simulated fill recorded")
              : sealState === "blocked" ? (lang === "zh" ? "本轮未下单" : "No order this cycle")
                : (lang === "zh" ? "Paper-live 边界生效" : "Paper-live boundary active")}</strong>
          </summary>
          <div className="al-risk-contract__body">
            <span>{lang === "zh" ? "市场数据" : "Market data"}</span><i>→</i>
            <span>{lang === "zh" ? "蓝图节点" : "Blueprint nodes"}</span><i>→</i>
            <span>{lang === "zh" ? "RiskGate 检查" : "RiskGate checks"}</span><i>→</i>
            <span>{lang === "zh" ? "模拟结果" : "Simulated outcome"}</span>
            {evidenceRunId && (
              <a href={`#/terminal?run=${evidenceRunId}`}>
                {lang === "zh" ? "回放本次证据" : "Replay this evidence"} →
              </a>
            )}
          </div>
        </details>
      </div>
    </div>
  );
}
