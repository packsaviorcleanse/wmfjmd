// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/pages/Studio.tsx
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ReactFlow, Background, Controls, addEdge, useEdgesState, useNodesState,
         ConnectionLineType, MarkerType,
         type Connection, type DefaultEdgeOptions, type Edge, type Node,
         type ReactFlowInstance } from "@xyflow/react";
import NodeCard from "../components/NodeCard";
import GateView from "../components/GateView";
import ErrorPanel, { type CompileError } from "../components/ErrorPanel";
import CertPanel from "../components/CertPanel";
import VariableInspector from "../components/VariableInspector";
import CopilotPanel, { type Preview } from "../components/CopilotPanel";
import ParamForm from "../components/ParamForm";
import NodePalette from "../components/NodePalette";
import NodeAuthorPanel from "../components/NodeAuthorPanel";
import ConfirmDialog, { type ConfirmDialogTone } from "../components/ConfirmDialog";
import { compileLoom, deleteBlueprint, deleteCustomNode, errorCodeOf, getBlueprint,
         getMarketCatalog, getNodes, getRun, listBlueprints, saveBlueprint,
         startRun } from "../lib/api";
import { pickDefaultBlueprint, type GalleryItem } from "../lib/demoDefaults";
import { buildBacktestRunBody, initialBacktestConfig,
         type MarketWindow } from "../lib/backtestConfig";
import { openRunSocket } from "../lib/ws";
import { PIN_COLORS, flowToLoom, loomToFlow, localize, nextNodeId, unknownNodeDef,
         layoutLoomPositions, pinTypeForHandle, validateFlowConnection,
         type ConnectionValidation, type Loom, type NodeDef } from "../lib/loom";
import { exportLoomFile, parseImportedLoom, type ImportFailure } from "../lib/portability";
import { clearDetachedStudioRun, clearSetAsideStudioDraft, clearStudioDraft,
         consumePendingStudioLoom, loadSetAsideStudioDraft, loadStudioDraft,
         peekDetachedStudioRun, saveStudioDraftJson, stashDetachedStudioRun,
         stashSetAsideStudioDraft } from "../lib/studioHandoff";
import { useLang, type LangKey } from "../lib/i18n";
import { errorText } from "../lib/runError";
import { createHistory, pushHistory, redoHistory, undoHistory, type HistoryState } from "../lib/history";
import { fingerprintLoom, usePublishGraphSurface, type GraphSurfaceState } from "../lib/graphContext";

const EMPTY: Loom = { id: "untitled", name: "Untitled", nodes: [], edges: [], meta: {} };
const nodeTypes = { loomNode: NodeCard };
const EDGE_PATH_OPTIONS = { offset: 34, borderRadius: 16 };
const DEFAULT_EDGE_OPTIONS: DefaultEdgeOptions = {
  type: "smoothstep",
  style: { stroke: "#64748b", strokeWidth: 2, opacity: 0.85 },
  markerEnd: { type: MarkerType.ArrowClosed, color: "#64748b", width: 16, height: 16 },
};
const GRAPH_FIT_OPTIONS = { padding: 0.14, minZoom: 0.08, maxZoom: 0.92, duration: 360 };

type EdgeInsertCandidate = {
  type: string;
  inputHandle: string;
  outputHandle: string;
};

type PendingConfirmation = {
  title: string;
  message: string;
  confirmLabel: string;
  tone: ConfirmDialogTone;
  resolve: (accepted: boolean) => void;
};

type LeftToolSection = "workspace" | "presets" | "nodes";

function readableEdge(edge: Edge, flowNodes: Node[]): Edge {
  const pin = pinTypeForHandle(
    flowNodes as never,
    edge.source,
    edge.sourceHandle,
    "out",
  );
  const fallbackStroke = pin ? PIN_COLORS[pin] : "#64748b";
  const stroke = typeof edge.style?.stroke === "string" ? edge.style.stroke : fallbackStroke;
  const feedback = !!(edge.data as { feedback?: boolean } | undefined)?.feedback;
  return {
    ...edge,
    type: "smoothstep",
    pathOptions: EDGE_PATH_OPTIONS,
    animated: feedback || edge.animated,
    markerEnd: edge.markerEnd ?? { type: MarkerType.ArrowClosed, color: stroke, width: 16, height: 16 },
    style: {
      stroke,
      strokeWidth: feedback ? 1.8 : 2.2,
      opacity: feedback ? 0.62 : 0.88,
      ...(feedback ? { strokeDasharray: "6 4" } : {}),
      ...(edge.style ?? {}),
    },
  } as Edge;
}

const STUDIO_COPY = {
  zh: {
    blueprintTools: "蓝图工具",
    workspace: "工作台",
    activeBlueprint: "当前蓝图",
    presets: "预设蓝图",
    nodeLibrary: "节点库",
    canvas: "蓝图画布",
    organizeLayout: "整理布局",
    autoFitCanvas: "自动适配",
    autoFitHint: "蓝图或画布尺寸变化时自动展示全部节点",
    autoFitOn: "自动适配已开启",
    autoFitOff: "自动适配已关闭；仍可使用画布内的手动适配按钮",
    copilotTab: "Copilot",
    inspectTab: "Inspect",
    inspectTitle: "编译与运行检查",
    newBlueprint: "新建",
    exportBlueprint: "导出",
    importBlueprint: "导入",
    runBlueprint: "▶ 运行",
    // review fold 5：确认框点名删的是**哪一张**，并说明这一步不可恢复（后端直接
    // unlink 文件）。两种语言各说全同一件事——en 此前漏了不可恢复那半句。
    confirmDeleteBlueprint: (name: string) =>
      `删除蓝图「${name}」？文件将被删除，不可恢复。`,
    confirmRemoveNode: (type: string) =>
      `从节点库移除自定义节点「${type}」？（同 type 可重新注册）`,
    // 审计 A：连线被拒的理由（第一次真正上屏——见 onConnectEnd）。
    connMissingPorts: "请先选中一个输出端口和一个输入端口。",
    connSelfLoop: "节点不能连到自己。",
    connUnknownPort: "源端口或目标端口未知。",
    connInputTaken: (pin: string) => `${pin} 已经有一条输入了。`,
    connTypeMismatch: (from: string, to: string) => `${from} 不能连到 ${to}。`,
    // 审计 A：Copilot 预览期的作用域限定（编译徽章 / 证书 / 导出）。
    previewQualifier: "预览前",
    exportBlockedByPreview: "导出与复制写的是已保存的图，不是预览——请先应用或放弃预览。",
    preCompilePreviewNote: "以下描述的是**预览之前**的图；画布上显示的是预览。",
    // 审计 A：另存会覆盖同 id 的既有用户蓝图——点名确认（与删除确认同一副口吻）。
    confirmOverwriteBlueprint: (name: string) =>
      `覆盖已保存的蓝图「${name}」？磁盘上的文件将被替换，不可恢复。`,
    // D（owner ruling id66）：未保存画布草稿的横幅。
    draftRestored: "已恢复未保存的草稿（上次离开本页时自动存下的画布）。保存即入库。",
    draftSetAside:
      "从测谎仪交接过来的蓝图占用了画布；你未保存的草稿已被搁置，没有丢。",
    draftRestore: "改回草稿",
    draftDiscard: "丢弃草稿",
    confirmCanvasTitle: "替换当前画布？",
    confirmCanvasMessage: "当前未保存编辑和自动草稿会被替换；蓝图库中已经保存的版本不会改变。",
    confirmCanvasAction: "替换画布",
    confirmDeleteTitle: "删除蓝图文件？",
    confirmDeleteAction: "删除蓝图",
    confirmNodeTitle: "移除自定义节点？",
    confirmNodeAction: "移除节点",
    confirmReplaceTitle: "覆盖已保存版本？",
    confirmReplaceAction: "覆盖版本",
    versionSaved: "已保存版本",
    versionDraft: "未入库草稿",
    canvasMatches: "画布与已保存版本一致",
    canvasDirty: "画布含未保存编辑",
    runSnapshot: "运行冻结快照",
    frozenAtLaunch: "启动时冻结",
    fingerprint: "指纹",
    expandSection: (name: string) => `展开${name}`,
    collapseSection: (name: string) => `折叠${name}`,
  },
  en: {
    blueprintTools: "Blueprint tools",
    workspace: "Workspace",
    activeBlueprint: "Active blueprint",
    presets: "Preset blueprints",
    nodeLibrary: "Node library",
    canvas: "Blueprint canvas",
    organizeLayout: "Auto layout",
    autoFitCanvas: "Auto fit",
    autoFitHint: "Keep every node visible when the graph or canvas size changes",
    autoFitOn: "Auto fit is on",
    autoFitOff: "Auto fit is off; the canvas fit control remains available",
    copilotTab: "Copilot",
    inspectTab: "Inspect",
    inspectTitle: "Compile and run checks",
    newBlueprint: "New",
    exportBlueprint: "Export",
    importBlueprint: "Import",
    runBlueprint: "▶ Run",
    confirmDeleteBlueprint: (name: string) =>
      `Delete blueprint "${name}"? The file is removed; this cannot be undone.`,
    confirmRemoveNode: (type: string) =>
      `Remove custom node "${type}" from the library? (the type can re-register)`,
    // audit A: connection-rejection reasons (first time they actually reach a screen)
    connMissingPorts: "Choose an output port and an input port.",
    connSelfLoop: "A node cannot connect to itself.",
    connUnknownPort: "Unknown source or target port.",
    connInputTaken: (pin: string) => `${pin} already has an input.`,
    connTypeMismatch: (from: string, to: string) => `${from} cannot connect to ${to}.`,
    // audit A: Copilot-preview scope qualifiers (compile badge / certificate / export)
    previewQualifier: "pre-preview",
    exportBlockedByPreview: "Export and Copy write the saved graph, not the preview — apply or discard the preview first.",
    preCompilePreviewNote: "These describe the graph BEFORE the preview; the canvas is showing the preview.",
    // audit A: saving over an existing user blueprint — name it, the way Delete does
    confirmOverwriteBlueprint: (name: string) =>
      `Replace the saved blueprint "${name}"? The file on disk is overwritten; this cannot be undone.`,
    draftRestored:
      "Unsaved draft restored (the canvas autosaved when you last left this page). Save to store it.",
    draftSetAside:
      "A blueprint handed off from the lie detector took the canvas; your unsaved draft is set aside, not lost.",
    draftRestore: "Switch back to draft",
    draftDiscard: "Discard draft",
    confirmCanvasTitle: "Replace the current canvas?",
    confirmCanvasMessage: "Current unsaved edits and the autosaved draft will be replaced. The version already stored in the blueprint library will not change.",
    confirmCanvasAction: "Replace canvas",
    confirmDeleteTitle: "Delete the blueprint file?",
    confirmDeleteAction: "Delete blueprint",
    confirmNodeTitle: "Remove the custom node?",
    confirmNodeAction: "Remove node",
    confirmReplaceTitle: "Overwrite the saved version?",
    confirmReplaceAction: "Overwrite version",
    versionSaved: "Saved version",
    versionDraft: "Unstored draft",
    canvasMatches: "Canvas matches the saved version",
    canvasDirty: "Canvas has unsaved edits",
    runSnapshot: "Frozen run snapshot",
    frozenAtLaunch: "frozen at launch",
    fingerprint: "fingerprint",
    expandSection: (name: string) => `Expand ${name}`,
    collapseSection: (name: string) => `Collapse ${name}`,
  },
} as const;

// 结构签名：只含影响编译的字段（不含瞬态 blocked/active，也不含 x/y 位置——位置
// 不影响编译）。做编译 effect 与结构历史 effect 的共同闸门，也供 restoreSnapshot 判断
// 一次 undo/redo 是否真的改了结构（决定要不要挡历史 push——见调用处注释）。
function structuralSignature(nodes: Node[], edges: Edge[]): string {
  return JSON.stringify({
    n: nodes.map((n) => ({ id: n.id, t: (n.data as { def: { type: string } }).def.type,
                           p: (n.data as { params: unknown }).params })),
    e: edges.map((e) => ({ s: e.source, sh: e.sourceHandle, t: e.target, th: e.targetHandle,
                           f: !!(e.data as { feedback?: boolean } | undefined)?.feedback })),
  });
}

// 审计 W3（contract-mismatch）+ review SHOULD-FIX 5（说清链的真实出处）：
// 成本证书的编译周期。证书的 daily_token_ceiling 由 bars_per_day 线性放大
//（backend cost.py），而 /api/compile 只看请求里的 bar、从不读蓝图自身——此前
// Studio 裸调 compileLoom() 吃 "1m" 默认（1440 根/天），三个 5m 预设（288 根/天）
// 的日上限被虚报 5 倍。
//
// 这里的三层链 meta.run_defaults.bar > feed params.bar > "1m" 与 **LiveDesk 的
// liveInitialConfig** 的 bar 权威链同构。它**不**等于 Studio 自己 ▶ 运行 的取法：
// run() 走 initialBacktestConfig → demoDefaults.runDefaultsFromLoom，后者只读
// feed params.bar（没有 run_defaults 一层），且目录无精确匹配时还会回退成
// catalog[0].bar。三个内置 5m 预设两层都写 5m，证书与本页 run 门因此一致；残余
// 分歧（有意接受）：① 用户蓝图 run_defaults.bar ≠ feed bar 时，证书按
// run_defaults、run 门按 feed；② 目录回退时 run 实际用 catalog[0].bar。证书报的
// 是**作者声明的坐标**下的成本预算（与 Agent Desk 同链），不追市场目录的运行时
// 回退——那属于发射台，不属于蓝图。
export function certCompileBar(loom: Loom): string {
  const runDefaults = loom.meta?.run_defaults as Record<string, unknown> | undefined;
  const metaBar = typeof runDefaults?.bar === "string" ? runDefaults.bar : undefined;
  const feed = loom.nodes.find((node) => node.type === "candle_feed");
  const feedBar = typeof feed?.params.bar === "string" ? feed.params.bar : undefined;
  return metaBar ?? feedBar ?? "1m";
}

// 保存时后端把 id 收成 slug（app.py::blueprint_save 的 `re.sub(r"[^a-z0-9_-]", "",
// id.lower())[:64]`）。前端要拿"落库后会是哪个文件名"去比对画廊，必须照抄同一条
// 规则——否则 "My BP" 与 "mybp" 在这边看着不同、在磁盘上是同一个文件。
export function slugifyBlueprintId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 64);
}

// 导入失败按稳定 code 本地化（portability 返回 zh 兜底串 + code/detail/version）。
function importFailureText(fail: ImportFailure, t: (k: LangKey) => string): string {
  switch (fail.code) {
    case "bad_json": return `${t("importBadJson")}: ${fail.detail ?? ""}`;
    case "missing_arrays": return t("importMissingArrays");
    case "bad_node": return t("importBadNode");
    case "bad_edge": return t("importBadEdge");
    case "too_new": return `${t("importTooNew")} (schema_version ${fail.version ?? "?"})`;
  }
}

export default function Studio() {
  const { t, lang } = useLang();
  const l = STUDIO_COPY[lang];
  const [defs, setDefs] = useState<Record<string, NodeDef>>({});
  const [gallery, setGallery] = useState<GalleryItem[]>([]);
  const [base, setBase] = useState<Loom>(EMPTY);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [errors, setErrors] = useState<CompileError[]>([]);
  // ③ 非致命一致性提示（WARMUP_WINDOW 等）——编译照过，琥珀色提示不拦人
  const [warnings, setWarnings] = useState<CompileError[]>([]);
  const [cert, setCert] = useState<Record<string, unknown> | null>(null);
  const [bps, setBps] = useState<Set<string>>(new Set());
  const [runState, setRunState] = useState<{ id?: string; bar?: number; equity?: number;
    status?: string; paused?: { node_id: string; ts: number; inputs: Record<string, unknown> } | null }>({});
  const sock = useRef<ReturnType<typeof openRunSocket> | null>(null);
  const glowTimer = useRef<number>();
  const didAutoLoad = useRef(false);
  const importInput = useRef<HTMLInputElement>(null);
  // 审计 A：这块画布**当前对应**的已落库蓝图 id（从服务端载入，或刚保存成功）。
  // 只有覆盖"不是这一张"的既有用户蓝图时才追问。New / 导入 / Copilot 应用 /
  // Eval→Studio 交接都置 null——那些图还没有归属，撞了 id 就必须问。
  const savedIdRef = useRef<string | null>(null);
  // Canvas undo/redo：结构状态（nodes/edges）的有界历史（≤50）。history/skipHistoryPush
  // 用 ref 而非 state——它们不驱动渲染，只在 structuralKey 变化时被动记录快照。
  const history = useRef<HistoryState<{ nodes: Node[]; edges: Edge[] }>>(createHistory());
  // undo/redo 落地 setNodes/setEdges 会再次改变 structuralKey；此闸门防止那次改变
  // 被误当作"新变更"重新入历史（会截断刚刚 undo 出来的 redo 分支）。
  const skipHistoryPush = useRef(false);
  // Run 模式：backtest（默认）| replay（加速回放，走真实 LLM/录制）。
  // 纯 run-time 参数——不进 structuralKey（切模式不触发重编译，防 D2 编译循环）。
  const [blueprintView, setBlueprintView] = useState<"gate" | "graph">("gate");
  const [flowKey, setFlowKey] = useState(0);
  const [autoFitCanvas, setAutoFitCanvas] = useState(() => {
    if (typeof window === "undefined") return true;
    try { return window.localStorage.getItem("alphaloom:studio:auto-fit") !== "0"; }
    catch { return true; }
  });
  const flowInstanceRef = useRef<ReactFlowInstance<Node, Edge> | null>(null);
  const graphCanvasRef = useRef<HTMLElement>(null);
  // Copilot：预览态 + 选中节点 + 最近报告（optimize 读它）。
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [marketCatalog, setMarketCatalog] = useState<MarketWindow[]>([]);
  // 右栏第三格：自定义节点作者（T4）。选它是因为这一列已经是"面板 + 页签"的既有形状
  // （宽 430–460、够放代码编辑器），而左列的节点库槽位有硬性行高约束，塞不下编辑器。
  const [rightTab, setRightTab] = useState<"copilot" | "inspect" | "author">("copilot");
  const [leftDrawerOpen, setLeftDrawerOpen] = useState(false);
  const [leftRailPersistent, setLeftRailPersistent] = useState(false);
  const [leftToolSections, setLeftToolSections] = useState<Record<LeftToolSection, boolean>>({
    workspace: false,
    presets: true,
    nodes: true,
  });
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false);
  const leftDrawerCloseRef = useRef<HTMLButtonElement>(null);
  const rightDrawerCloseRef = useRef<HTMLButtonElement>(null);
  const leftDrawerReturnFocusRef = useRef<HTMLElement | null>(null);
  const rightDrawerReturnFocusRef = useRef<HTMLElement | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<PendingConfirmation | null>(null);
  const pendingConfirmationRef = useRef<PendingConfirmation | null>(null);

  const requestConfirmation = useCallback((request: Omit<PendingConfirmation, "resolve">) =>
    new Promise<boolean>((resolve) => {
      pendingConfirmationRef.current?.resolve(false);
      const pending = { ...request, resolve };
      pendingConfirmationRef.current = pending;
      setPendingConfirmation(pending);
    }), []);

  const settleConfirmation = useCallback((accepted: boolean) => {
    const pending = pendingConfirmationRef.current;
    pendingConfirmationRef.current = null;
    setPendingConfirmation(null);
    pending?.resolve(accepted);
  }, []);

  useEffect(() => () => {
    pendingConfirmationRef.current?.resolve(false);
    pendingConfirmationRef.current = null;
  }, []);

  const openLeftDrawer = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) leftDrawerReturnFocusRef.current = document.activeElement;
    setLeftDrawerOpen(true);
  }, []);
  const closeLeftDrawer = useCallback(() => {
    setLeftDrawerOpen(false);
    queueMicrotask(() => leftDrawerReturnFocusRef.current?.focus());
  }, []);
  const openRightDrawer = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) rightDrawerReturnFocusRef.current = document.activeElement;
    setRightDrawerOpen(true);
  }, []);
  const closeRightDrawer = useCallback(() => {
    setRightDrawerOpen(false);
    queueMicrotask(() => rightDrawerReturnFocusRef.current?.focus());
  }, []);
  const toggleLeftToolSection = useCallback((section: LeftToolSection) => {
    setLeftToolSections((current) => ({ ...current, [section]: !current[section] }));
  }, []);

  const fitGraph = useCallback((duration = GRAPH_FIT_OPTIONS.duration) => {
    const instance = flowInstanceRef.current;
    if (!instance) return;
    const run = () => { void instance.fitView({ ...GRAPH_FIT_OPTIONS, duration }); };
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => window.requestAnimationFrame(run));
    } else {
      window.setTimeout(run, 0);
    }
  }, []);

  useEffect(() => {
    try { window.localStorage.setItem("alphaloom:studio:auto-fit", autoFitCanvas ? "1" : "0"); }
    catch { /* storage can be disabled; the in-session switch still works */ }
  }, [autoFitCanvas]);

  useEffect(() => {
    if (!autoFitCanvas || blueprintView !== "graph") return;
    fitGraph();
  }, [autoFitCanvas, blueprintView, fitGraph, flowKey]);

  useEffect(() => {
    if (!autoFitCanvas || blueprintView !== "graph" || !graphCanvasRef.current
        || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => fitGraph(220));
    });
    observer.observe(graphCanvasRef.current);
    return () => {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [autoFitCanvas, blueprintView, fitGraph]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(min-width: 1081px)");
    const sync = () => {
      setLeftRailPersistent(query.matches);
      if (query.matches) setLeftDrawerOpen(false);
    };
    sync();
    query.addEventListener?.("change", sync);
    return () => query.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    if (leftDrawerOpen) queueMicrotask(() => leftDrawerCloseRef.current?.focus());
  }, [leftDrawerOpen]);
  useEffect(() => {
    if (rightDrawerOpen) queueMicrotask(() => rightDrawerCloseRef.current?.focus());
  }, [rightDrawerOpen]);
  useEffect(() => {
    if (!leftDrawerOpen && !rightDrawerOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (rightDrawerOpen) closeRightDrawer();
      else closeLeftDrawer();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [closeLeftDrawer, closeRightDrawer, leftDrawerOpen, rightDrawerOpen]);
  // 本会话注册成功的自定义节点 type（调色板据此打「沙箱」徽标）。
  // GET /api/nodes 的序列化现在**已带** NodeDef.sandboxed（api/app.py::nodes()，
  // commit 31ce2bc）——那是权威真源。这份前端记账只是 belt-and-suspenders：覆盖
  // 「刚注册成功、还没重拉 /api/nodes」那个同会话窗口，让徽标早一步亮——见 NodePalette 的注释。
  const [sandboxedTypes, setSandboxedTypes] = useState<ReadonlySet<string>>(new Set());
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // 审计 W3（no-op-handler）：这里曾维护 fills/equityCurve 两份 state——每根 bar 的
  // WS 事件都写、done 还从 getRun 重写，但 Studio 的 JSX 没有任何图表读它们（图表
  // 属于 Backtest/LiveDesk）。写而不读的状态只花每棒一次重渲的钱，整套删除；
  // Copilot Optimize 的证据是 report+runId（setReport 保留）。
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>({});
  // Fix 5：预设 id 保存必 409。落在 409 上时展开一个就地改名字段（null=隐藏）。
  const [saveAsId, setSaveAsId] = useState<string | null>(null);
  // S3：当前画布的蓝图刚被从库里删掉——画布保留，挂一句"保存可重新入库"的诚实提示。
  const [baseUnsaved, setBaseUnsaved] = useState(false);
  // S3：工作台头部蓝图名就地改名（点击 → 输入框 → Enter/失焦落进 setBase）。
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  // S6：复制 loom JSON 后的短暂"已复制"闪烁。
  const [copied, setCopied] = useState(false);
  // S7：连线右键菜单（删除连线 / 切换反馈边）。null=收起。
  const [edgeMenu, setEdgeMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [edgeInsertPreview, setEdgeInsertPreview] = useState<EdgeInsertCandidate | null>(null);
  // F8（配对后端 B2）：断点的开跑前锁已撤除。此前后端只在**开跑就带断点**时接线
  // pause 钩子（service.py 的 want_break），零断点起跑的 run 永远不会停，于是前端
  // 诚实地把红点锁死。现在 pause 钩子恒接线（BreakBridge 起手空集合并按用户集合
  // 过滤），中途布防经既有的 {cmd:"breakpoints"} 活体同步（下面的 bps effect）真正
  // 生效——锁没有存在理由了，留着才是新的谎。
  const defsReady = Object.keys(defs).length > 0;

  const toggleBp = useCallback((id: string) => {
    setBps((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }, []);

  // Fix 1：放弃当前图（切蓝图/导入/新建/Copilot 应用）时收口旧 run 的 socket。否则
  // 旧 handler 继续 setValues/glow 到新画布，暂停在断点的 run 还永久占着 worker 槽。
  const closeRunSocket = useCallback(() => {
    sock.current?.send("stop");   // 先让后端停（暂停中的 run 否则永远阻塞在 _gate.wait）
    sock.current?.close();
    sock.current = null;
    window.clearTimeout(glowTimer.current);
  }, []);

  // ── A③（owner ruling ids 21/62）：离开本页 = detach，不是 kill ────────────────
  //
  // 与 closeRunSocket 是**两种语义**，所以是两个函数（同一条纪律的两半，理由必须
  // 写在代码里，否则读起来只是一处不一致）：
  //
  //  · closeRunSocket（放弃当前图：切蓝图/导入/新建/Copilot 应用）—— stop + close。
  //    图都不要了，跑它的 run 留在后端毫无意义，还会继续往一张新画布上喷 values。
  //
  //  · detachRunSocket（卸载 / 切页签）—— 只 close。send("stop") 不是"前端不看了"：
  //    它经 WS 转成 {"cmd":"stop"} → 棒循环截断 → 落库成 `stopped` + 残缺报告。
  //    于是"点一下 Backtest Lab 去看一眼窗口有没有数据"销毁了整场运行，而按 F5
  //    反而保住它——正是 useLiveSession 已被裁定为 Round-2 major 的那个语义倒置。
  //
  //  · detach 的**例外**：停在断点上的 run 仍然 stop。它定义上一根棒都没再产出，
  //    停它什么都不销毁；而 detach 它会让一个没人 resume 的 worker 槽（service.py
  //    只有 4 个）永久阻塞在 _gate.wait 上。保住计算 vs 释放死锁，取舍不同。
  //
  // runStatusRef 而非 runState.status：卸载清理是 effect 的闭包，读 state 会读到
  // 挂载那一刻的定格值（那时还没有 run）。
  const runStatusRef = useRef<string | undefined>(undefined);
  const detachRunSocket = useCallback(() => {
    const paused = runStatusRef.current === "paused";
    if (paused) sock.current?.send("stop");
    sock.current?.close();
    sock.current = null;
    window.clearTimeout(glowTimer.current);
  }, []);

  // runState.status / .id 的 ref 镜像——只为上面那条卸载路径存在（渲染一律读 state）。
  const runIdRef = useRef<string | undefined>(undefined);
  useEffect(() => { runStatusRef.current = runState.status; }, [runState.status]);
  useEffect(() => { runIdRef.current = runState.id; }, [runState.id]);
  // 这条 run 是**哪张蓝图**的：在 run() 里按发射那一刻的 loom 记下，卸载时随 run id
  // 一起写进便签，重连侧据此拒绝把它绑到别张蓝图的画布上（详见 stashDetachedStudioRun）。
  const runBlueprintIdRef = useRef<string | null>(null);
  const runBlueprintFingerprintRef = useRef<string | null>(null);

  // ── D（owner ruling id66）：未保存画布草稿 ─────────────────────────────────
  //
  // 真正的"脏"判据（**不是** baseUnsaved——那个字段的意思是"底图已从画廊里被删"，
  // 与"作者改过画布"毫无关系）：把当前画布序列化，与最后一次**干净播种**的序列化
  // 逐字比。这样它对"改了什么"完全不敏感却完全准确——加节点、连线、改参数、拖位置
  // （位置在 flowToLoom 的 meta.positions 里）一律算脏，而运行期每棒都在写的
  // active/blocked 装饰字段一律不算（它们不进 loom）。
  //
  // 为什么不监听 onNodesChange/onEdgesChange：React Flow 在挂载时就会为选中态与
  // 尺寸测量各发一批 change，拿它当"作者动过"会让每一次载入都立刻变脏，于是每次
  // 返回都弹一条"恢复了草稿"的横幅——把一个诚实机制做成噪音。
  const draftBaselineRef = useRef<string | null>(null);
  // 横幅：草稿被自动恢复了 / 草稿被一次交接顶到一边去了（两种都带丢弃控件）。
  const [draftBanner, setDraftBanner] = useState<"restored" | "setAside" | null>(null);
  // setAside 时把那份草稿留在手边——横幅上的"恢复"要用它（键本身也还在）。
  const setAsideDraftRef = useRef<Loom | null>(null);

  /**
   * 重建"干净基线"。必须与 currentLoom() 走同一条序列化管线，否则第一次比较就会
   * 假阳性。播种时同步算（而不是等自动存盘的防抖里去捕获第一帧）——防抖窗口内的
   * 一次编辑否则会被吞进基线，从此那处改动永远不算脏。
   */
  const rebaseDraftBaseline = useCallback((n: Node[], e: Edge[], b: Loom) => {
    draftBaselineRef.current = JSON.stringify(flowToLoom(n as never, e as never, b));
  }, []);

  // 节点库拉取（挂载一次 + 自定义节点注册成功后重拉——热注册进的是同一个进程级
  // REGISTRY，重拉一次调色板就长出新节点）。身份稳定（无依赖），故进 mount effect
  // 的依赖数组也只跑一次。
  const refreshNodes = useCallback(() =>
    getNodes()
      .then((ns) => { setDefs(Object.fromEntries(ns.map((n) => [n.type, n]))); })
      .catch((err) => setLoadError(String((err as Error).message ?? err))), []);

  /** 自定义节点注册成功：记下沙箱来源 + 重拉节点库（面板等这个 Promise 再报"已注册"）。 */
  const onNodeRegistered = useCallback((type: string, _category: string) => {
    setSandboxedTypes((s) => new Set(s).add(type));
    return refreshNodes();
  }, [refreshNodes]);

  /**
   * S4：移除热注册的自定义节点（调色板 × 与作者面板成功卡共用这一份）。确认 →
   * DELETE /api/nodes/custom/{type} → 重拉 /api/nodes（调色板当场掉行）。返回
   * false = 取消或失败。422 builtin_immutable 按**稳定码**（errorCodeOf，见 review
   * fold 3）翻成本地化的"内置节点不可删除"，其余错误如实带出服务端消息。
   * 删除后同一 type 经既有 POST 可再注册。
   */
  const removeCustomNode = useCallback(async (type: string): Promise<boolean> => {
    if (!(await requestConfirmation({
      title: l.confirmNodeTitle,
      message: l.confirmRemoveNode(type),
      confirmLabel: l.confirmNodeAction,
      tone: "danger",
    }))) return false;
    try {
      await deleteCustomNode(type);
    } catch (err) {
      setLoadError(errorCodeOf(err) === "builtin_immutable"
        ? t("builtinImmutable") : errorText(err));
      return false;
    }
    setSandboxedTypes((s) => { const n = new Set(s); n.delete(type); return n; });
    setLoadError(null);
    await refreshNodes();
    return true;
  }, [refreshNodes, l, requestConfirmation, t]);

  useEffect(() => {
    void refreshNodes();
    listBlueprints().then(setGallery)
      .catch((err) => setLoadError(String((err as Error).message ?? err)));
    getMarketCatalog().then(setMarketCatalog)
      .catch((err) => setLoadError(String((err as Error).message ?? err)));
    return () => {
      // A③：卸载 = detach，不是 kill（完整理由见 detachRunSocket）。running 的 run
      // 留在后端跑完并落一份**完整**报告；停在断点上的仍 stop（释放 worker 槽）。
      // 还在跑的那条要记下 id——本页没有历史轨，不记就再也找不回来（那才是把一个
      // major 换成另一个：既看不见、也停不掉）。
      if (runStatusRef.current === "running") {
        // 便签必须带上"这是**哪张蓝图**的 run"（见 stashDetachedStudioRun 的说明）。
        // 身份取开跑那一刻的 loom id（runBlueprintIdRef），而不是此刻的 base.id：
        // 作者完全可以边跑边改画布、甚至载入另一张图，那时 base.id 早已不是这条 run 的图。
        stashDetachedStudioRun(runIdRef.current, runBlueprintIdRef.current);
      } else {
        // 不是 running（done/error/paused-已停/从未跑过）：把上一次的便签撤掉，
        // 别让下一次挂载去重连一条早已收场的 run。
        clearDetachedStudioRun();
      }
      detachRunSocket();
    };
  }, [refreshNodes, detachRunSocket]);

  const currentLoom = useCallback(() =>
    flowToLoom(nodes as never, edges as never, base), [nodes, edges, base]);
  const currentBlueprint = currentLoom();
  const currentBlueprintJson = JSON.stringify(currentBlueprint);
  const draftDirty = draftBaselineRef.current !== null
    && currentBlueprintJson !== draftBaselineRef.current;
  const currentFingerprint = fingerprintLoom(currentBlueprint) ?? "—";
  const savedFingerprint = draftBaselineRef.current
    ? fingerprintLoom(JSON.parse(draftBaselineRef.current) as Loom) ?? currentFingerprint
    : currentFingerprint;

  // —— Copilot diff 预览：派生渲染层，绝不 setNodes/setEdges，故不参与 structuralKey，
  // 不触发编译（避免重蹈 D2 编译循环）。预览态下画布只读展示"将变什么"。 ——
  const displayNodes = useMemo(() => {
    if (!preview) return nodes;
    const kind = preview.diff.nodeKind;
    // 现有节点：打 diff 标记（removed/changed；added 属于新图，下面补）。
    const marked = nodes.map((n) => ({ ...n,
      data: { ...n.data, diff: kind[n.id] === "changed" || kind[n.id] === "removed"
        ? kind[n.id] : undefined } }));
    // 新增节点：来自预览 loom，用其 meta.positions 定位，绿高亮。
    const existing = new Set(nodes.map((n) => n.id));
    const pos = (preview.loom.meta?.positions ?? {}) as Record<string, { x: number; y: number }>;
    const addable = loomToFlow(preview.loom, defs).nodes
      .filter((fn) => kind[fn.id] === "added" && !existing.has(fn.id))
      .map((fn) => ({ ...fn, position: pos[fn.id] ?? fn.position,
        data: { ...fn.data, diff: "added" as const } }));
    return [...marked, ...addable] as typeof nodes;
  }, [preview, nodes, defs]);

  const displayEdges = useMemo(() => {
    if (!preview) return edges.map((edge) => readableEdge(edge, nodes as Node[])) as typeof edges;
    const pf = loomToFlow(preview.loom, defs);
    // 预览态下展示新图的边（新增绿虚线），叠加当前边。去重按 handle 三元组。
    const seen = new Set(edges.map((e) => `${e.source}|${e.sourceHandle}|${e.target}|${e.targetHandle}`));
    const addedEdges = pf.edges
      .filter((e) => !seen.has(`${e.source}|${e.sourceHandle}|${e.target}|${e.targetHandle}`))
      .map((e) => readableEdge({
        ...e,
        animated: true,
        style: { stroke: "#34d399", strokeDasharray: "5 3", strokeWidth: 2.2 },
        markerEnd: { type: MarkerType.ArrowClosed, color: "#34d399", width: 16, height: 16 },
      } as Edge, pf.nodes as unknown as Node[]));
    // 审计（studio）：DiffSummary 一直在报 "-N edges"，画布却从不标出是哪一根——
    // 待删的线与幸存的线画得一模一样，预览因此审不动（而审得动正是预览存在的理由）。
    // 键必须与 computeDiff 同一个键空间：照抄 flowToLoom 拼 loom 边的那道公式
    //（去 out:/in: 前缀 + feedback 位），两侧字符串因此逐字相等。
    const removedKey = (e: Edge) =>
      `${e.source}.${(e.sourceHandle ?? "").replace(/^out:/, "")}`
      + `|${e.target}.${(e.targetHandle ?? "").replace(/^in:/, "")}`
      + `|${(e.data as { feedback?: boolean } | undefined)?.feedback ? 1 : 0}`;
    const doomed = preview.diff.removedEdges;
    const current = edges.map((edge) => {
      if (!doomed.has(removedKey(edge as Edge))) return readableEdge(edge as Edge, nodes as Node[]);
      // 红 + 更疏的虚线 + 压暗：与 NodeCard 的 DIFF_RING.removed 同一支红（#ef4444），
      // 与"新增"的绿虚线同一套词汇，只是方向相反。整份 style 换新，顺带把存量边上
      // 那些算出来的旧键一并盖掉（读渲染层，不写 state——预览仍是纯派生的）。
      return readableEdge({
        ...(edge as Edge),
        style: { stroke: "#ef4444", strokeDasharray: "2 4", strokeWidth: 2.2, opacity: 0.55 },
        markerEnd: { type: MarkerType.ArrowClosed, color: "#ef4444", width: 16, height: 16 },
      } as Edge, nodes as Node[]);
    });
    return [...current, ...addedEdges] as typeof edges;
  }, [preview, edges, defs, nodes]);

  // Fix 3：位置移出结构签名后，拖拽帧不再触发编译/历史 effect；拖拽落点/自动布局各自
  // 显式记一条历史（见 onNodeDragStop / organizeLayout），从而"一次拖拽=一条 undo"。
  const structuralKey = useMemo(
    () => structuralSignature(nodes as Node[], edges as Edge[]),
    [nodes, edges],
  );

  // 500ms 防抖编译
  const gateLoom = useMemo(() => currentLoom(), [currentLoom, structuralKey]);

  useEffect(() => {
    if (!nodes.length) { setErrors([]); setWarnings([]); setCert(null); return; }  // M2：清掉旧图警告徽章
    const h = setTimeout(() => {
      const loom = currentLoom();
      // certCompileBar：证书按蓝图自己的周期算（见函数注释）——5m 预设的日 token
      // 上限不再按 1m 虚报 5 倍，Inspect 面板与 run 门看到的是同一张证书。
      compileLoom(loom, certCompileBar(loom)).then((r) => {
        setErrors(r.errors);
        setWarnings(r.warnings ?? []);
        setCert(r.ok ? r.certificate : null);
        const bad = new Set(r.errors.map((e) => e.node_id).filter(Boolean));
        setNodes((ns) => ns.map((n) => ({ ...n,
          data: { ...n.data, blocked: bad.has(n.id) } })));
      }).catch((err) => {
        const message = String((err as Error).message ?? err);
        setErrors([{ code: "COMPILE_UNREACHABLE", message }]);
        setWarnings([]);
        setCert(null);
        setNodes((ns) => ns.map((n) => ({ ...n,
          data: { ...n.data, blocked: true } })));
      });
    }, 500);
    return () => clearTimeout(h);
    // 闸门是 structuralKey **加 defs**；currentLoom()/nodes 经闭包取最新值。
    // 切勿把 currentLoom 加回依赖——它身份每次 setNodes(blocked/active) 都变，会造成 500ms 无限编译。
    // 审计 A（defs 必须在闸门里）：structuralSignature 只读 def.type + params，所以
    // 「移除/重新注册一个自定义节点」不改变它，一次重编译都不会发生——画布上那个
    // 节点顶着绿点 + "compile OK"，证书还是旧的，▶ 运行 一直亮到服务端 422
    // UNKNOWN_NODE_TYPE。defs 只由 refreshNodes 写（编译路径从不写它），因此把它
    // 放进闸门不会重蹈 D2 的 500ms 编译循环。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [structuralKey, defs, setNodes]);

  /**
   * 审计 A：画布节点在 loomToFlow/addNode 时**捕获**了一份 NodeDef 对象，注册表变了
   * 也不会跟着变——移除一个自定义节点后，它在画布上照旧渲染出全套引脚（一个已经
   * 不存在的定义）；改过引脚重新注册后，画的还是旧引脚。这里在 defs 每次刷新后把
   * 每个节点重新绑到当前注册表（消失的 type 落到 unknownNodeDef，与导入未知节点
   * 同一条已有路径）。
   * · defs 还空（首次拉取未回）时跳过——否则整张画布会先闪成 unknown。
   * · 只在真的换了对象时才复制节点，身份不变就返回原数组：避免无谓重渲。
   * · 不改 structuralKey（它只读 def.type + params），所以历史轨不会被搅动。
   * · **不**自动删除因引脚改名而悬空的边：那种破坏只能靠历史轨撤销，比 bug 本身更
   *   狠；上面那次重编译会把它们报成错误并把节点标红。
   */
  useEffect(() => {
    if (!Object.keys(defs).length) return;
    setNodes((ns) => {
      let changed = false;
      const next = ns.map((n) => {
        const data = n.data as { def: NodeDef };
        const type = data.def.type;
        const nextDef = defs[type] ?? unknownNodeDef(type);
        if (nextDef === data.def) return n;
        changed = true;
        return { ...n, data: { ...n.data, def: nextDef } };
      });
      return changed ? next : ns;
    });
  }, [defs, setNodes]);

  // 结构历史：与编译 effect 平行，同一闸门（structuralKey）。undo/redo 自身触发的
  // structuralKey 变化由 skipHistoryPush 挡掉，否则会把刚 undo 出来的 redo 分支截断。
  useEffect(() => {
    if (skipHistoryPush.current) { skipHistoryPush.current = false; return; }
    if (history.current.index === -1 && !nodes.length && !edges.length) return; // 尚无可锚定的画布状态
    history.current = pushHistory(history.current, { nodes, edges });
    // nodes/edges 经闭包取最新值；只以 structuralKey 为闸门（同上一效应的理由）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [structuralKey]);

  const restoreSnapshot = useCallback((snapshot: { nodes: Node[]; edges: Edge[] }) => {
    // Only STRUCTURAL restores change structuralKey and would re-fire the history
    // push effect (double-recording / truncating the redo branch) — those need the
    // skip guard. A POSITION-ONLY restore (undo/redo of a drag or auto-layout) keeps
    // the same key (position isn't in it) so the push effect never runs; setting the
    // flag there would strand it true and silently drop the NEXT structural edit AND
    // break the load/import/new reseed (review: skipHistoryPush stuck-true chain).
    if (structuralSignature(snapshot.nodes, snapshot.edges) !== structuralKey) {
      skipHistoryPush.current = true;
    }
    const restoredNodes = snapshot.nodes.map((n) => ({ ...n, data: { ...n.data,
      breakpoint: bps.has(n.id), onToggleBreakpoint: toggleBp } })) as unknown as Node[];
    setNodes(restoredNodes as never);
    setEdges(snapshot.edges as never);
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setConnectionError(null);
  }, [bps, toggleBp, setNodes, setEdges, structuralKey]);

  const doUndo = useCallback(() => {
    const { state, snapshot } = undoHistory(history.current);
    if (!snapshot) return;
    history.current = state;
    restoreSnapshot(snapshot);
  }, [restoreSnapshot]);

  const doRedo = useCallback(() => {
    const { state, snapshot } = redoHistory(history.current);
    if (!snapshot) return;
    history.current = state;
    restoreSnapshot(snapshot);
  }, [restoreSnapshot]);

  useEffect(() => {
    if (preview) return; // 预览态画布只读，undo/redo 不生效
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "z" && e.shiftKey) { e.preventDefault(); doRedo(); }
      else if (key === "z") { e.preventDefault(); doUndo(); }
      else if (key === "y") { e.preventDefault(); doRedo(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [preview, doUndo, doRedo]);

  const load = async (id: string) => {
    if (!defsReady) return;
    if (draftDirty && !(await requestConfirmation({
      title: l.confirmCanvasTitle,
      message: l.confirmCanvasMessage,
      confirmLabel: l.confirmCanvasAction,
      tone: "default",
    }))) return;
    let loom: Loom;
    try {
      loom = await getBlueprint(id);      // M3：画廊点击失败不再是未处理的 rejection
    } catch (err) {
      setLoadError(errorText(err));
      return;
    }
    closeRunSocket();                      // Fix 1：收口旧 run 的 socket/worker
    setBase(loom);
    const f = loomToFlow(loom, defs);
    const nextNodes = f.nodes.map((n) => ({ ...n, data: { ...n.data,
      breakpoint: false, onToggleBreakpoint: toggleBp } })) as unknown as Node[];
    const nextEdges = f.edges.map((e) => readableEdge(e as unknown as Edge, nextNodes));
    setNodes(nextNodes as never);
    setEdges(nextEdges as never);
    // 整图切换必须让 React Flow 重新 fitView。否则节点视图已经打开时会沿用上一张图的
    // 缩放/平移，文件里的 9 个 Augur 节点仍在，却可能只露出旧视口覆盖到的一个。
    setFlowKey((key) => key + 1);
    history.current = createHistory();     // Fix 2：新图=新历史基线，Ctrl+Z 不跨蓝图边界
    // D：明确地"画布现在就是这张干净的图"——重建脏判据基线，并撤下旧草稿与横幅
    // （载入画廊图是一件明确的取代，留着上一份草稿只会在下次返回时把它盖回来）。
    rebaseDraftBaseline(nextNodes, nextEdges as Edge[], loom);
    clearStudioDraft();
    setDraftBanner(null);
    setAsideDraftRef.current = null;
    savedIdRef.current = id;               // 审计 A：这张来自服务端，覆盖它自己不必追问
    setBps(new Set());
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setConnectionError(null);
    setRunState({});
    setReport(null);
    setValues({});
    setWarnings([]);                        // M2：新图清掉旧图的编译警告徽章
    setSaveAsId(null);
    setLoadError(null);
    setBaseUnsaved(false);
    setRenaming(false);
    setEdgeMenu(null);
  };

  const onExport = useCallback(() => {
    const f = exportLoomFile(currentLoom());
    const url = URL.createObjectURL(new Blob([f.json], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url; a.download = f.name; a.click();
    URL.revokeObjectURL(url);
  }, [currentLoom]);

  // S6：整份 loom JSON 进剪贴板（与导出同一份 exportLoomFile 序列化），短暂闪"已复制"。
  const onCopyJson = useCallback(() => {
    const f = exportLoomFile(currentLoom());
    void navigator.clipboard?.writeText(f.json).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => { /* 剪贴板被浏览器拒绝：不闪假"已复制" */ });
  }, [currentLoom]);

  // 一次性把一份 loom 落上画布：**onImportFile 与 Eval→Studio 交接（W2）共用的唯一实现**。
  // 含与导入同款的 loomToFlow 防御守卫（loom.nodes/edges 非数组、坏边等会抛）——失败
  // 时 setLoadError 后返回 false，让调用方诚实回退（交接：回落默认预设；导入：显示错误）。
  // 成功走 load()/onImportFile 既有的全套复位（closeRunSocket + 新历史基线 + 清 run/报告/
  // 断点/图表/警告），返回 true。会话画布纪律（Fix 1/2、M2）全部保留、只此一份。
  const loadLoomOntoCanvas = useCallback((loom: Loom): boolean => {
    let f: ReturnType<typeof loomToFlow>;
    try {
      f = loomToFlow(loom, defs);
    } catch (e) {
      setLoadError(`${t("importFailed")}${String((e as Error).message ?? e)}`);
      return false;
    }
    closeRunSocket();                        // Fix 1
    setBase(loom);
    const nextNodes = f.nodes.map((n) => ({ ...n, data: { ...n.data,
      breakpoint: false, onToggleBreakpoint: toggleBp } })) as unknown as Node[];
    const nextEdges = f.edges.map((e) => readableEdge(e as unknown as Edge, nextNodes));
    setNodes(nextNodes as never);
    setEdges(nextEdges as never);
    setFlowKey((key) => key + 1);           // 新整图 → 重做 fitView，不继承旧画布视口
    history.current = createHistory();       // Fix 2
    // D：刚落上画布的这张图就是新的干净基线。**注意这里不清草稿键**——本函数有三个
    // 调用方，"这张图是否取代草稿"的答案各不相同（导入 = 取代；交接 = 把草稿顶到一边
    // 但保住它；恢复草稿 = 它本来就是草稿）。所以清键的决定留在各调用点上。
    rebaseDraftBaseline(nextNodes, nextEdges as Edge[], loom);
    // 审计 A：导入 / Eval→Studio 交接的图还没有归属——它的 id 若撞上一张已保存的
    // 用户蓝图，保存前必须点名追问。
    savedIdRef.current = null;
    setBps(new Set());
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setConnectionError(null);
    setRunState({});
    setReport(null);
    setValues({});
    setWarnings([]);                          // M2
    setSaveAsId(null);
    setLoadError(null);
    setBaseUnsaved(false);
    setRenaming(false);
    setEdgeMenu(null);
    return true;
  }, [defs, setNodes, setEdges, toggleBp, t, closeRunSocket, rebaseDraftBaseline]);

  const onImportFile = useCallback(async (file: File) => {
    const r = parseImportedLoom(await file.text());
    if (!r.ok) { setLoadError(importFailureText(r, t)); return; }   // M4：本地化导入错误
    setLoadError(null);
    if (draftDirty && !(await requestConfirmation({
      title: l.confirmCanvasTitle,
      message: l.confirmCanvasMessage,
      confirmLabel: l.confirmCanvasAction,
      tone: "default",
    }))) return;
    // 失败已在内部 setLoadError（导入错误如实显示）。
    if (!loadLoomOntoCanvas(r.loom)) return;
    // D：导入是一件明确的取代（而且它本来就有 confirmOverwrite 把关）——撤下草稿。
    clearStudioDraft();
    setDraftBanner(null);
    setAsideDraftRef.current = null;
  }, [draftDirty, l, loadLoomOntoCanvas, requestConfirmation, t]);

  // 新建空白蓝图：手搭起点（此前只能导入空 .loom 或改造预设）。id 带时间戳后缀，
  // 连续保存互不覆盖；复位清单与 load()/onImportFile 保持一致。
  const onNewBlueprint = useCallback(async () => {
    if (draftDirty && !(await requestConfirmation({
      title: l.confirmCanvasTitle,
      message: l.confirmCanvasMessage,
      confirmLabel: l.confirmCanvasAction,
      tone: "default",
    }))) return;
    closeRunSocket();                        // Fix 1
    const blank: Loom = { ...EMPTY, id: `untitled_${Date.now().toString(36)}` };
    setBase(blank);
    setNodes([] as never);
    setEdges([] as never);
    setFlowKey((key) => key + 1);
    history.current = createHistory();       // Fix 2
    // D：新建是一件明确的取代（同样有 confirmOverwrite 把关）——空画布成为新基线，
    // 草稿撤下。
    rebaseDraftBaseline([], [], blank);
    clearStudioDraft();
    setDraftBanner(null);
    setAsideDraftRef.current = null;
    savedIdRef.current = null;               // 审计 A：新图无归属
    setBps(new Set());
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setConnectionError(null);
    setRunState({});
    setReport(null);
    setValues({});
    setErrors([]);                           // M2：空画布显式清编译态（避免闪烁）
    setWarnings([]);
    setCert(null);
    setSaveAsId(null);
    setLoadError(null);
    setBaseUnsaved(false);
    setRenaming(false);
    setEdgeMenu(null);
  }, [closeRunSocket, draftDirty, l, rebaseDraftBaseline, requestConfirmation, setEdges, setNodes]);

  useEffect(() => {
    if (didAutoLoad.current || !defsReady || nodes.length) return;
    // ── 挂载优先级（D，owner ruling id66）：交接 > 草稿 > 默认预设 ────────────────
    //
    // 为什么交接赢过草稿（这是个**被要求写下来**的显式决定）：
    //  1. 交接是用户**刚刚**表达的意图（"在 Studio 打开这个进化胜者"），而草稿是他
    //     离开之前留下的。让旧意图压掉新意图，就是在无声地撤销一次用户刚做的导航——
    //     正是本轮要修的那类 bug。
    //  2. 交接键是**一次性**的（consume 读到即删）。若让草稿赢，那份胜者 loom 会被
    //     读出来又扔掉，不可恢复；而草稿留在自己的键里毫发无损。拿"可恢复的"去换
    //     "不可恢复的"，方向是明确的。
    //
    // 但交接赢**不等于**草稿被销毁：草稿键原样留着，横幅改说"被顶到一边"并给一个
    // 恢复按钮。两份工作一份都没丢，用户自己选哪份该在画布上。
    //
    // 草稿恢复走 loadLoomOntoCanvas（而不是自己再拼一遍 setNodes/setEdges）——
    // schema_version / 未知节点类型 / 参数归一化 这套守卫因此原样适用。过不了守卫的
    // 草稿（存的时候节点类型还在、回来时已被移除等）：内部已 setLoadError，这里把
    // 那个坏键清掉并回落默认预设——诚实降级，而不是白屏或卡在空画布。
    // 先看有没有**上一次访问就已经被搁置**的草稿（F5 / 来回切页之后）：它待在自己的键里，
    // 与主草稿键彻底分开，所以自动存盘怎么写主键都盖不到它。有则先接回内存，横幅在下面
    // 按处境决定说哪句话。
    const carriedSetAside = loadSetAsideStudioDraft();
    if (carriedSetAside) setAsideDraftRef.current = carriedSetAside;
    const pending = consumePendingStudioLoom();
    if (pending && loadLoomOntoCanvas(pending)) {
      didAutoLoad.current = true;
      // 交接落地了，但草稿还在——如实说一声，并留一条回去的路。
      //
      // 审计复审：把它**搬进搁置键**。此前只放进一个 ref、主草稿键原样留着，于是作者对
      // 交接图动第一笔，自动存盘就把交接图写进那同一个键，把搁置的草稿盖掉；一次 F5 就
      // 让横幅承诺"没丢"的工作彻底不可恢复，而画布反过来"恢复"出作者刚放弃的交接图。
      const setAside = carriedSetAside ?? loadStudioDraft();
      if (setAside) {
        setAsideDraftRef.current = setAside;
        // carriedSetAside 已经在搁置键里，不必重写；只有刚从主键搬过来的才需要落键。
        if (!carriedSetAside) {
          try {
            stashSetAsideStudioDraft(JSON.stringify(setAside));
          } catch { /* 序列化失败：至少内存那份还在（尽力而为） */ }
        }
        setDraftBanner("setAside");
      }
      return;
    }
    // Graph Passport 的蓝图链接：显式 `?bp=` 只打开那张已保存蓝图。它的优先级低于
    // Eval→Studio 的一次性交接（上面），高于本地草稿；草稿与交接同样先搬入搁置键，
    // 绝不因为一次审计下钻被销毁。`load()` 会清主草稿，所以先完成搬运，落地后再把
    // 横幅与内存入口接回来。
    const requestedBlueprintId = new URLSearchParams(location.hash.split("?")[1] ?? "").get("bp");
    if (requestedBlueprintId) {
      const setAside = carriedSetAside ?? loadStudioDraft();
      if (setAside && !carriedSetAside) {
        try { stashSetAsideStudioDraft(JSON.stringify(setAside)); } catch { /* best effort */ }
      }
      didAutoLoad.current = true;
      void load(requestedBlueprintId).then(() => {
        if (!setAside) return;
        setAsideDraftRef.current = setAside;
        setDraftBanner("setAside");
      });
      return;
    }
    const draft = loadStudioDraft();
    if (draft) {
      if (loadLoomOntoCanvas(draft)) {
        didAutoLoad.current = true;
        // 没有交接、但上一次的搁置草稿还在（F5 / 来回切页落在搁置状态）：横幅仍说
        // "被搁置"而不是"已恢复"。两句话此刻都为真，但只有前者带着那颗恢复键——
        // 没有它，被搁置的那份工作在屏上就没有任何入口，横幅承诺的"没有丢"也就不成立。
        setDraftBanner(carriedSetAside ? "setAside" : "restored");
        return;
      }
      // 守卫拦下了这份草稿：它已经不是一份能落上今天这张画布的图。清掉坏键
      // （否则每次返回都重演一次同样的失败），然后照常回落默认预设。
      // 这一行在有画廊时确实与 load() 的清草稿重复；但**没有**画廊可回落时函数就在
      // 下一行返回了，那时它是唯一把毒键清掉的人（见对应用例）。
      clearStudioDraft();
    }
    // 回落默认预设，但搁置的那份草稿仍要有入口（主草稿键已被丢弃/坏掉的路径）。
    if (carriedSetAside) setDraftBanner("setAside");
    if (!gallery.length) return;
    const id = pickDefaultBlueprint(gallery);
    if (!id) return;
    didAutoLoad.current = true;
    void load(id);
    // load captures current defs/nodes intentionally; this effect is one-shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [defsReady, gallery, nodes.length]);

  // ── D：自动存盘 ────────────────────────────────────────────────────────────
  //
  // 闸门是**内容签名**（结构 + 位置 + base.id），刻意**不是** nodes/edges 的对象身份。
  // 理由是一个真实的坑：运行期每一棒的 WS 事件都 setNodes 一次（active 高亮），拿身份
  // 当闸门的话防抖计时器会被每一棒重置，于是"边跑边改图"这段时间里存盘**永远不会
  // 触发**——D 要修的丢工作恰好在这里原样复现。active/blocked 不进 loom，所以它们
  // 不改签名，effect 也就不再被它们唤醒。
  const draftSignature = useMemo(
    () => `${base.id}|${structuralKey}|` + (nodes as Node[])
      .map((n) => `${n.id}:${Math.round(n.position.x)},${Math.round(n.position.y)}`).join(";"),
    [base.id, structuralKey, nodes]);

  // 防抖 800ms（比编译的 500ms 更钝：存盘不喂任何 UI，没理由跟着每一帧走）。写之前
  // 仍与干净基线逐字比：签名相同但 loom 其它部分变了（例如改名进了 base.name）也不会
  // 漏，而画布回到与基线一字不差的状态时不会白写一次。
  useEffect(() => {
    // 预览态的画布是 Copilot diff 的只读派生层，不是作者的图——绝不存它。
    if (preview) return;
    // 基线还没建立（首帧 / 默认加载还在飞）：此时的画布不是任何人编辑出来的。
    if (draftBaselineRef.current === null) return;
    const h = setTimeout(() => {
      const json = JSON.stringify(currentLoom());
      if (json === draftBaselineRef.current) return;   // 不脏
      saveStudioDraftJson(json);                       // 失败静默（超限/无 storage）
    }, 800);
    return () => clearTimeout(h);
    // currentLoom 经闭包取最新值；闸门只有签名与 preview（同编译 effect 的写法）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftSignature, preview]);

  // 卸载时补一次**同步**存盘：防抖天生有一个 800ms 的窗口，"改一笔立刻切页签"正落在
  // 里面，而那恰恰是 D 要救的动作。每次渲染刷新这个闭包（只是赋一个函数，很便宜），
  // 空依赖的 effect 让它的 cleanup 在整页卸载时**只跑一次**。
  const draftFlushRef = useRef<() => void>(() => {});
  draftFlushRef.current = () => {
    if (preview || draftBaselineRef.current === null) return;
    const json = JSON.stringify(currentLoom());
    if (json !== draftBaselineRef.current) saveStudioDraftJson(json);
  };
  useEffect(() => () => { draftFlushRef.current(); }, []);

  /** 丢弃草稿：撤下键与横幅，画布退回默认预设（横幅上的"丢弃"控件）。 */
  const discardDraft = useCallback(() => {
    clearStudioDraft();
    // 搁置键与主键一起撤：作者按的是"丢弃草稿"，而被搁置的那份也是草稿——留着它会在
    // 下一次挂载重新弹出一句作者刚刚明确否掉的横幅。
    clearSetAsideStudioDraft();
    setDraftBanner(null);
    setAsideDraftRef.current = null;
    const id = pickDefaultBlueprint(gallery);
    if (id) void load(id);
    // load 是页内普通函数（非 useCallback），闭包取当前 defs/nodes——与挂载 effect 同纪律。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gallery]);

  /**
   * 恢复被交接顶到一边的那份草稿（setAside 横幅上的"恢复"控件）。
   *
   * 审计复审：恢复之后必须**重新落进主草稿键**。loadLoomOntoCanvas 会 rebaseDraftBaseline，
   * 于是画布当场"不脏"——防抖存盘与卸载补写都会因为 `json === draftBaselineRef.current`
   * 而一个字不写，而主键此刻装的是作者刚刚否掉的那张交接图。结果是按下"恢复"看着成功，
   * 下一次返回却又拿回被否掉的图，被恢复的这份则彻底没了。
   */
  const restoreSetAsideDraft = useCallback(() => {
    const draft = setAsideDraftRef.current;
    if (!draft) return;
    if (!loadLoomOntoCanvas(draft)) {
      clearStudioDraft();
      clearSetAsideStudioDraft();
      setDraftBanner(null);
      return;
    }
    // 写的是 loadLoomOntoCanvas 刚刚 rebase 出来的那个基线串——与自动存盘的比较基准
    // 逐字同源，所以恢复之后既不会白写一次，也不会留下一份与基线不等的持久化草稿。
    if (draftBaselineRef.current) saveStudioDraftJson(draftBaselineRef.current);
    clearSetAsideStudioDraft();
    setAsideDraftRef.current = null;
    setDraftBanner("restored");
  }, [loadLoomOntoCanvas]);

  useEffect(() => {
    setNodes((ns) => ns.map((n) => ({ ...n, data: { ...n.data, breakpoint: bps.has(n.id),
      onToggleBreakpoint: toggleBp } })));
  }, [bps, setNodes, toggleBp]);

  const nodeIdKey = useMemo(() => nodes.map((n) => n.id).join("|"), [nodes]);
  /**
   * 审计 A：断点从不随节点一起消失。删节点走的是 React Flow 的 onNodesChange，
   * 它一个字都不碰 `bps`——于是检查器列出一个映射不到任何节点的裸 id，下一次 run
   * 与每次活体同步（{cmd:"breakpoints"}）都把这个孤儿发给后端；更糟的是 nextNodeId
   * 会**复用**被释放的序号，于是"删掉 ema_1、再加一个 EMA"得到的新节点一出生就
   * 带着用户从未布下的断点。这里按活节点集合裁剪。
   * 两道守卫是必需的：
   *  (a) 没裁掉任何东西时返回**同一个 Set 引用**——否则下面那条 [bps] 活体同步
   *      effect 会在每次渲染都发一帧 {cmd:"breakpoints"}；
   *  (b) nodes 为空时早退——load/import/new/Copilot 应用序列里都有一帧空画布，
   *      而它们各自已经 setBps(new Set())，这里再插一脚只会误清用户刚布的集合。
   * 已接受的代价：删除后 Ctrl+Z 把节点带回来时它是**未布防**的——restoreSnapshot
   * 只能从 `bps` 重新盖章，而那个 id 已经被裁掉了。
   */
  useEffect(() => {
    if (!nodes.length) return;
    const live = new Set(nodes.map((n) => n.id));
    setBps((s) => {
      if (!s.size) return s;
      const next = new Set([...s].filter((id) => live.has(id)));
      return next.size === s.size ? s : next;
    });
    // nodes 经闭包取最新值；只以 id 集合为闸门（拖拽帧不该触发裁剪）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeIdKey]);

  // 活体断点同步（Fix 3 / F8）：断点集合变化时，若有运行正在进行/暂停，立刻把新集合
  // 下发给 bridge——此前 user_breakpoints 在 run 开始时就固定，中途摘掉的断点仍会命中。
  // F8：这条路径对**所有**在跑的 run 都发（它只看 runState.status，从不看开跑时带没
  // 带断点），后端 pause 钩子恒接线之后，它同时也是中途布防的那条路径。
  useEffect(() => {
    if (runState.status === "running" || runState.status === "paused") {
      sock.current?.send({ cmd: "breakpoints", ids: [...bps] });
    }
    // runState 经闭包取最新值；只以 bps 为触发闸门（断点变了才需要下发）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bps]);

  const addNode = (type: string) => {
    const def = defs[type];
    if (!def) return;
    const id = nextNodeId(new Set(nodes.map((n) => n.id)), type);
    setNodes((ns) => [...ns, { id, type: "loomNode",
      position: { x: 120 + Math.random() * 240, y: 120 + Math.random() * 160 },
      data: { def, params: {}, onToggleBreakpoint: toggleBp } } as never]);
  };

  const isValidConnection = useCallback((c: Connection | Edge) =>
    validateFlowConnection(nodes as never, edges as never, c).ok, [nodes, edges]);

  // 审计 A：拒绝理由的本地化（真源是 validateFlowConnection 的稳定码；`reason` 只是
  // 英文兜底散文，不许直接甩到中文界面上）。
  const connectionRejectionText = useCallback((v: ConnectionValidation): string => {
    switch (v.code) {
      case "self_loop": return l.connSelfLoop;
      case "unknown_port": return l.connUnknownPort;
      case "input_taken": return l.connInputTaken(v.detail ?? "");
      case "type_mismatch":
        return l.connTypeMismatch(String(v.sourceType ?? "?"), String(v.targetType ?? "?"));
      default: return l.connMissingPorts;
    }
  }, [l]);

  // 提示会自己退场（5s）；点空白画布也清（既有 onPaneClick）。
  const connectionErrorTimer = useRef<number>();
  const showConnectionError = useCallback((message: string) => {
    window.clearTimeout(connectionErrorTimer.current);
    setConnectionError(message);
    connectionErrorTimer.current = window.setTimeout(() => setConnectionError(null), 5_000);
  }, []);
  useEffect(() => () => window.clearTimeout(connectionErrorTimer.current), []);

  /**
   * 审计 A：被拒的连线第一次说出理由。
   *
   * React Flow 用 `isValidConnection` 同时把 onConnect 挡在门外（拖拽与点连两条路
   * 都是），所以 onConnect 里那条 `setConnectionError(validation.reason)` 分支永远
   * 执行不到，红色提示框是死的——非法连线只是"啪"地消失，什么都不说。
   * `onConnectEnd` 不受该谓词约束：它在 onConnect **之后**无条件触发，正好用来解释。
   * 落在空白画布（没有 toHandle）是正当的取消动作，一个字都不该说。
   */
  const onConnectEnd = useCallback((_event: unknown, state: {
    fromHandle?: { id?: string | null; type?: string; nodeId?: string } | null;
    toHandle?: { id?: string | null; type?: string; nodeId?: string } | null;
  } | undefined) => {
    const from = state?.fromHandle;
    const to = state?.toHandle;
    if (!from?.nodeId || !to?.nodeId) return;      // 拖到空白 = 取消，不是错误
    const fromIsSource = from.type === "source";
    const c: Connection = {
      source: (fromIsSource ? from.nodeId : to.nodeId) as string,
      sourceHandle: (fromIsSource ? from.id : to.id) ?? null,
      target: (fromIsSource ? to.nodeId : from.nodeId) as string,
      targetHandle: (fromIsSource ? to.id : from.id) ?? null,
    };
    const validation = validateFlowConnection(nodes as never, edges as never, c);
    // 合法连线由刚跑过的 onConnect 负责（它已 setConnectionError(null)）——别盖回去。
    if (validation.ok) return;
    showConnectionError(connectionRejectionText(validation));
  }, [nodes, edges, connectionRejectionText, showConnectionError]);

  const onConnect = useCallback((c: Connection) => {
    const validation = validateFlowConnection(nodes as never, edges as never, c);
    if (!validation.ok) {
      // 纵深防御：@xyflow 今天不会走到这里（isValidConnection 先拦），但这条路径
      // 若哪天被程序化调用，理由同样要说得出口——与 onConnectEnd 共用一份本地化。
      showConnectionError(connectionRejectionText(validation));
      return;
    }
    window.clearTimeout(connectionErrorTimer.current);
    setConnectionError(null);
    setEdges((es) => addEdge(
      readableEdge({ ...c, data: { feedback: false } } as unknown as Edge, nodes as Node[]),
      es,
    ));
  }, [edges, nodes, setEdges, connectionRejectionText, showConnectionError]);

  // S7：右键连线不再是无名的静默切换——弹一个两项小菜单（删除连线 / 切换反馈边），
  // 把这两个动作变成看得见、叫得出名字的操作。Backspace 删边照旧（画布脚注有一行提示）。
  const onEdgeContextMenu = useCallback((e: React.MouseEvent, edge: Edge) => {
    e.preventDefault();
    setEdgeInsertPreview(null);
    setEdgeMenu({ id: edge.id, x: e.clientX, y: e.clientY });
  }, []);

  const deleteEdgeById = useCallback((id: string) => {
    setEdges((es) => es.filter((x) => x.id !== id));
    setEdgeInsertPreview(null);
    setEdgeMenu(null);
  }, [setEdges]);

  // 审计（studio）：readableEdge 把 ...edge.style 铺在算出来的键**之后**（那是给
  // 作者/预览覆写留的通道），而入库的边存的正是 readableEdge 自己的输出——于是反馈
  // 边打开时写进去的 strokeDasharray:"6 4" 会在关掉时被自己那份 style 顶回来：缺席
  // 的键删不掉在场的键，线永远虚着，可 data.feedback 已是 false（flowToLoom 不再导出
  // feedback，编译器按硬边处理，甚至可能报 ILLEGAL_CYCLE——而画布正指着那条虚线说
  //"我已经标了"）。这里在重算前把三个**计算键**从存量 style 里摘掉，覆写通道原样
  // 保留（预览态那条绿色 "5 3" 新增边不受影响——它不走这条路径）。
  const toggleFeedbackEdge = useCallback((id: string) => {
    setEdges((es) => es.map((x) => {
      if (x.id !== id) return x;
      const feedback = !(x.data as { feedback?: boolean } | undefined)?.feedback;
      const { strokeDasharray: _dash, strokeWidth: _w, opacity: _o,
              ...restStyle } = (x.style ?? {});
      return readableEdge({
        ...x,
        style: restStyle,
        data: { ...x.data, feedback },
        animated: feedback,
      } as Edge, nodes as Node[]);
    }));
    setEdgeInsertPreview(null);
    setEdgeMenu(null);
  }, [nodes, setEdges]);

  const edgeInsertCandidates = useMemo<EdgeInsertCandidate[]>(() => {
    if (!edgeMenu) return [];
    const edge = edges.find((item) => item.id === edgeMenu.id);
    if (!edge) return [];
    const sourceType = pinTypeForHandle(nodes as never, edge.source, edge.sourceHandle, "out");
    const targetType = pinTypeForHandle(nodes as never, edge.target, edge.targetHandle, "in");
    if (!sourceType || !targetType) return [];
    return Object.values(defs).flatMap((def) => {
      const input = Object.entries(def.inputs).find(([, pin]) => pin === sourceType);
      const output = Object.entries(def.outputs).find(([, pin]) => pin === targetType);
      return input && output
        ? [{ type: def.type, inputHandle: `in:${input[0]}`, outputHandle: `out:${output[0]}` }]
        : [];
    });
  }, [defs, edgeMenu, edges, nodes]);

  const applyEdgeInsertion = useCallback(() => {
    if (!edgeMenu || !edgeInsertPreview) return;
    const edge = edges.find((item) => item.id === edgeMenu.id);
    const def = defs[edgeInsertPreview.type];
    if (!edge || !def) return;
    const id = nextNodeId(new Set(nodes.map((node) => node.id)), def.type);
    const source = nodes.find((node) => node.id === edge.source);
    const target = nodes.find((node) => node.id === edge.target);
    const position = source && target
      ? { x: (source.position.x + target.position.x) / 2, y: (source.position.y + target.position.y) / 2 }
      : { x: 320, y: 220 };
    const params = Object.fromEntries(Object.entries(def.params)
      .filter(([, spec]) => spec.default !== undefined)
      .map(([key, spec]) => [key, spec.default]));
    const nextNode = {
      id,
      type: "loomNode",
      position,
      data: { def, params, breakpoint: false, onToggleBreakpoint: toggleBp },
    } as Node;
    const feedback = !!(edge.data as { feedback?: boolean } | undefined)?.feedback;
    const first = readableEdge({
      id: `${edge.id}:before`, source: edge.source, sourceHandle: edge.sourceHandle,
      target: id, targetHandle: edgeInsertPreview.inputHandle,
      data: { feedback: false },
    } as Edge, [...nodes, nextNode]);
    const second = readableEdge({
      id: `${edge.id}:after`, source: id, sourceHandle: edgeInsertPreview.outputHandle,
      target: edge.target, targetHandle: edge.targetHandle,
      data: { feedback }, animated: feedback,
    } as Edge, [...nodes, nextNode]);
    setNodes((current) => [...current, nextNode]);
    setEdges((current) => [...current.filter((item) => item.id !== edge.id), first, second]);
    setSelectedNodeId(id);
    setSelectedNodeIds([id]);
    setEdgeInsertPreview(null);
    setEdgeMenu(null);
    openRightDrawer();
  }, [defs, edgeInsertPreview, edgeMenu, edges, nodes, openRightDrawer, setEdges, setNodes, toggleBp]);

  const focusProtocolNodes = useCallback((ids: string[]) => {
    if (!ids.length) return;
    const wanted = new Set(ids);
    setSelectedNodeId(ids[0]);
    setSelectedNodeIds(ids);
    setBlueprintView("graph");
    setNodes((ns) => ns.map((n) => ({ ...n, selected: wanted.has(n.id) })));
  }, [setNodes]);

  const organizeLayout = useCallback(() => {
    const positions = layoutLoomPositions(currentLoom());
    setBlueprintView("graph");
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setConnectionError(null);
    // Fix 3：位置不再进 structuralKey，故布局不会经历史 effect——显式记一条（=一次布局
    // 一步 undo）。用当前 nodes 闭包算 next 后再 setNodes，避免在 updater 里做副作用。
    const next = nodes.map((node) => ({ ...node, selected: false,
      position: positions[node.id] ?? node.position }));
    history.current = pushHistory(history.current, { nodes: next, edges });
    setNodes(next as never);
    setFlowKey((key) => key + 1);
  }, [currentLoom, nodes, edges, setNodes]);

  // Fix 3：一次拖拽只入一条历史。位置已移出 structuralKey，拖拽帧不触发历史/编译
  // effect；落点时显式记一条，Ctrl+Z 一步复位整段拖拽，而非逐帧像素回退刷爆历史。
  const onNodeDragStop = useCallback(() => {
    history.current = pushHistory(history.current, { nodes, edges });
  }, [nodes, edges]);

  // ── A③：一条 run 的 WS 布线（提取自 run()）────────────────────────────────────
  // 两个调用方，所以只有一份：
  //   1. run() —— 刚 POST 出去的新 run；
  //   2. 下面的重连 effect —— 上次离开本页时被 detach 保下来的那条 run。
  // 重连是 detach 语义的**前置条件**：Studio 只有一个 停止 按钮，而后端停 run 的
  // 唯一通道就是这条 WS。不重连的话，detach 保下来的 run 在本页既看不见、也停不掉。
  // ws_run 会重放该 run 的 event_log，所以状态/变量面板/节点高亮都自然回填；那条 run
  // 若其实已经跑完，重放里的 done 帧会把状态如实收成 done（不需要额外问一次 REST）。
  const attachRunSocket = useCallback((run_id: string) => {
    sock.current = openRunSocket(run_id, (ev) => {
      if (ev.type === "bar") {
        // M1：摘掉最后一个断点后 resume，后端不发 resumed 事件——bar 又流起来即视为已
        // 继续，就地清掉陈旧的 paused 状态与面板（否则表头一直显示 paused 到 done）。
        setRunState((s) => ({ ...s, bar: ev.idx, equity: ev.equity,
          ...(s.status === "paused" ? { status: "running", paused: null } : {}) }));
        if (ev.values) setValues(ev.values as Record<string, Record<string, unknown>>);
        setNodes((ns) => ns.map((n) => ({ ...n,
          data: { ...n.data, active: (ev.active as string[] | undefined)?.includes(n.id) } })));
        window.clearTimeout(glowTimer.current);
        glowTimer.current = window.setTimeout(() => setNodes((ns) =>
          ns.map((n) => ({ ...n, data: { ...n.data, active: false } }))), 150);
      } else if (ev.type === "paused") {
        if (ev.values) setValues(ev.values as Record<string, Record<string, unknown>>);
        setRunState((s) => ({ ...s, status: "paused", paused: ev as unknown as
          { node_id: string; ts: number; inputs: Record<string, unknown> } }));
      } else if (ev.type === "done") {
        setRunState((s) => ({ ...s, status: "done", paused: null }));
        // report 是 Copilot Optimize 的运行证据（runId+report 一起递给 CopilotPanel）。
        getRun(run_id).then((r) => {
          setReport((r.report as Record<string, unknown>) ?? null);
        }).catch(() => {});
      } else if (ev.type === "error") {
        setRunState((s) => ({ ...s, status: `error: ${ev.message}`, paused: null }));
      } else if (ev.type === "status") {
        setRunState((s) => ({ ...s, status: ev.status }));
      }
    }, () => {
      setRunState((s) => {
        if (s.status !== "running" && s.status !== "paused") return s;
        return { ...s, status: "disconnected", paused: null };
      });
    });
  }, [setNodes]);

  // ── A③：重连上次被 detach 保下来的那条 run（Studio 没有历史轨，靠便签找回）──
  // 一次性、读到即删。那条 run 若其实已经收场，ws_run 重放的 done/error 帧会把状态
  // 如实收成终态——所以这里不需要先问一次 REST 再决定连不连。
  //
  // **必须等画布先播种完**（nodes.length 才是闸门，不是裸挂载）：上面那条自动加载
  // effect 的落地路径（load() / loadLoomOntoCanvas）都会 setRunState({})——它们是
  // "换了一张图，旧 run 的证据作废"的既有纪律。抢在它们之前重连，状态字会被当场
  // 抹掉：socket 还连着，可 停止 又变成一个禁用的死键，等于白重连一场。
  // 审计复审：**画布上的图必须真是这条 run 的图，不能假定**。此前这里的理由只列了
  // 两种播种（"恢复的草稿，或与开跑时同一张的默认预设"），漏掉了本分支自己造的第三种
  // ——Eval→Studio 交接，而它在挂载优先级里**故意**赢过前两种。于是"在蓝图 A 上开跑 →
  // 去 Eval → 在进化胜者 B 上点『在 Studio 打开』"会把 A 的 run 绑到 B 的画布上，节点
  // 高亮、状态行、以及 done 时 getRun(A) 的报告（CopilotPanel Optimize 的证据）全都
  // 记在 B 名下。所以便签现在带着蓝图身份，这里比对之后才绑。
  //
  // 不匹配时**不删便签**：那条 run 是真的、也真的只能从这条 WS 停掉，把便签吃掉等于
  // 让它彻底失联。留着它，等作者哪次挂载真的落在那张蓝图上再接管。
  // 旧格式便签（裸 run id，身份未知）照旧重连：在没有交接的普通路径上既有语义仍然成立，
  // 而把"未知"当"不匹配"会白丢一条停不掉的 run。
  const didReattachRun = useRef(false);
  useEffect(() => {
    if (didReattachRun.current || !nodes.length) return;
    const note = peekDetachedStudioRun();
    if (!note) { didReattachRun.current = true; return; }
    if (note.blueprintId !== null && note.blueprintId !== base.id) return;
    didReattachRun.current = true;
    clearDetachedStudioRun();
    setRunState({ id: note.runId, status: "running", bar: -1 });
    attachRunSocket(note.runId);
    // nodes 只作闸门（长度 0→非 0 一次）；didReattachRun 才是真正的一次性锁。
    // base.id 进依赖：不匹配时闸门**不**落，作者随后载入那张蓝图仍能接管。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachRunSocket, nodes.length, base.id]);

  // bpsOverride：调用方**已经**决定了这一发该带哪些断点，不要读 bps。
  // 审计（studio）：onCopilotApplyRun 在同一个事件里先 applyPreview()（其中
  // setBps(new Set())）再 run()——React 批量更新，run 执行时那次 setBps 还没提交，
  // 闭包里的 bps 仍是旧图的集合，于是 POST body 带着一批 UI 上已经不存在的断点
  // （applyPreview 把每个节点都重建成 breakpoint:false，检查器读到 "(none)"）。
  // 活体重同步 effect 也救不回来：它只在 bps **变化**时触发，而那一刻
  // runState.status 刚被 applyPreview 清成 undefined，什么都不会下发。
  const run = useCallback(async (loom?: Loom, bpsOverride?: string[]) => {
    if (!loom && (errors.length || !nodes.length || preview)) return;
    sock.current?.close();               // 关旧连接，防重复 Run 泄漏 WS（T6 审查 Important）
    // Backtest Lab owns the explicit market window and playback speed.
    const blueprint = loom ?? currentLoom();
    const config = initialBacktestConfig(blueprint, marketCatalog);
    setReport(null);
    setValues({});
    let run_id: string;
    try {
      ({ run_id } = await startRun(
        buildBacktestRunBody(blueprint, config, bpsOverride ?? [...bps])));
    } catch (err) {
      // Fix 4：开跑失败以前完全隐形（状态只在 runState.id 存在时渲染，错误分支没有 id）。
      // 现在把编译/连接/POST 失败诚实写进状态区（下方渲染新增无-id 错误分支）。
      setRunState({ status: `error: ${errorText(err)}` });
      return;
    }
    // 这条 run 的蓝图身份 = 真正被 POST 出去的那张图的 id（loomOverride 也算）。
    runBlueprintIdRef.current = blueprint.id ?? null;
    runBlueprintFingerprintRef.current = fingerprintLoom(blueprint);
    setRunState({ id: run_id, status: "running", bar: -1 });
    attachRunSocket(run_id);
  }, [attachRunSocket, bps, currentLoom, errors.length, marketCatalog, nodes.length, preview]);

  // —— Copilot 应用：把预览 loom 一次性落地画布（setNodes/setEdges 各一次，
  // structuralKey 变一次 → 编译触发一次，非循环）。base 同步为新 loom 保证 roundtrip 一致。 ——
  const applyPreview = useCallback((): Loom | null => {
    if (!preview) return null;
    const loom = preview.loom;
    closeRunSocket();                        // Fix 1：Copilot 应用也放弃当前图 → 收口旧 run
    setBase(loom);
    const f = loomToFlow(loom, defs);
    const nextNodes = f.nodes.map((n) => ({ ...n, data: { ...n.data,
      breakpoint: false, onToggleBreakpoint: toggleBp } })) as unknown as Node[];
    const nextEdges = f.edges.map((e) => readableEdge(e as unknown as Edge, nextNodes));
    setNodes(nextNodes as never);
    setEdges(nextEdges as never);
    setFlowKey((key) => key + 1);           // 应用后展示新图全貌
    history.current = createHistory();       // Fix 2：应用后=新历史基线
    // D：Copilot 应用同样是一件明确的取代（与 load/import/new 同组）——新基线，
    // 旧草稿撤下。此后作者在这张新图上的编辑会重新把草稿武装起来。
    rebaseDraftBaseline(nextNodes, nextEdges as Edge[], loom);
    clearStudioDraft();
    setDraftBanner(null);
    setAsideDraftRef.current = null;
    savedIdRef.current = null;               // 审计 A：Copilot 产出的图无归属
    setBps(new Set());
    setPreview(null);
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setConnectionError(null);
    // Fold（review）：bare Apply（不 Run）也放弃当前图 → 必须像 load/import/new 一样清掉
    // 旧 run 的证据，否则新图 B 顶着旧图 A 的报告/图表，Copilot Optimize 还会拿 A 的
    // report+runId 当 B 的证据（正是 Fix 1 要堵的证据外泄）。
    setRunState({});
    setReport(null);
    setValues({});
    setWarnings([]);
    setBaseUnsaved(false);
    setRenaming(false);
    setEdgeMenu(null);
    return loom;
  }, [preview, defs, setNodes, setEdges, toggleBp, closeRunSocket, rebaseDraftBaseline]);

  // Fix 5：保存。预设 id 后端必 409（"reserved by a preset; choose a new id"）——落在
  // 409 上就地展开一个改名字段并回填建议 id；改名后带新 id 重试。成功后把 base.id 对齐
  // 落库 id，后续保存不再撞预设。
  //
  // 审计 A（不可逆数据丢失）：后端只挡预设 id，随后**无条件**写
  // user_dir/{slug}.loom——没有存在性检查、没有 overwrite 标志、没有备份。于是
  // 「导入一份 id 恰好撞车的 .loom → 保存」，或在另存输入框里敲下任意一个既有 id，
  // 都会静默替换掉别人（或自己）已保存的那张蓝图；而**删除**同一张蓝图却要点名确认
  // 并明说不可恢复。这里按画廊清单点名确认，覆盖自己刚保存/刚载入的那张时不打扰
  // （savedIdRef = 这次会话里"保存到"或"从服务端载入"的那个 id）。
  // 仍待后端补齐的另一半（不在本次前端范围内）：POST /api/blueprints 的存在性
  // 409 + overwrite 标志——只有它能挡住 curl 与其它客户端的裸覆盖。
  const doSave = useCallback(async (overrideId?: string) => {
    const loom = overrideId ? { ...currentLoom(), id: overrideId } : currentLoom();
    const slug = slugifyBlueprintId(loom.id);
    if (slug && slug !== savedIdRef.current) {
      const clash = gallery.find((g) => g.source === "user" && g.id === slug);
      if (clash && !(await requestConfirmation({
        title: l.confirmReplaceTitle,
        message: l.confirmOverwriteBlueprint(clash.name || clash.id),
        confirmLabel: l.confirmReplaceAction,
        tone: "danger",
      }))) return;
    }
    return saveBlueprint(loom)
      .then((res) => {
        setSaveAsId(null);
        setLoadError(null);
        setBaseUnsaved(false);           // S3：重新入库，"已删除"提示撤下
        savedIdRef.current = res?.id ?? slug;   // 这张从此归本会话所有：再存不再追问
        // D：**保存成功 = 不再"未保存"**，这是草稿存在的唯一理由消失的那一刻。
        // 基线用刚落库的这份 loom（含服务端可能改写过的 id），草稿键撤下。
        rebaseDraftBaseline(nodes as Node[], edges as Edge[],
                            { ...loom, id: res?.id ?? loom.id });
        clearStudioDraft();
        setDraftBanner(null);
        setAsideDraftRef.current = null;
        setBase((b) => ({ ...b, id: res?.id ?? loom.id }));
        return listBlueprints().then(setGallery);
      })
      .catch((err) => {
        if ((err as { status?: number }).status === 409) {
          setSaveAsId((cur) => cur ?? `${base.id}_v2`);
        }
        setLoadError(errorText(err));
      });
  }, [currentLoom, base.id, gallery, l, nodes, edges, rebaseDraftBaseline, requestConfirmation]);

  // S3：删除用户蓝图（预设行根本不长删除键；后端 422 preset_immutable 是纵深防御，
  // 万一出现按**稳定码**翻成本地化文案——见 review fold 3：比对 message 永远为假）。
  // 删的恰是当前画布的蓝图时**不动画布**——只挂"已删除，保存可重新入库"的提示，
  // 未保存的编辑一根线都不丢。确认对话框点名删的是哪张、并说明不可恢复（fold 5）。
  const deleteGalleryBlueprint = useCallback(async (id: string, name: string) => {
    if (!(await requestConfirmation({
      title: l.confirmDeleteTitle,
      message: l.confirmDeleteBlueprint(name || id),
      confirmLabel: l.confirmDeleteAction,
      tone: "danger",
    }))) return;
    try {
      await deleteBlueprint(id);
    } catch (err) {
      setLoadError(errorCodeOf(err) === "preset_immutable"
        ? t("presetImmutable") : errorText(err));
      return;
    }
    setLoadError(null);
    if (base.id === id) setBaseUnsaved(true);
    listBlueprints().then(setGallery)
      .catch((err) => setLoadError(errorText(err)));
  }, [base.id, l, requestConfirmation, t]);

  // S3：工作台头部蓝图名就地改名——落进 setBase，既有 保存 键负责持久化。
  const commitRename = useCallback(() => {
    setRenaming(false);
    const name = nameDraft.trim();
    if (name) setBase((b) => (b.name === name ? b : { ...b, name }));
  }, [nameDraft]);

  // S5：复制选中节点——def 引用共享（注册表对象只读），params 深拷贝（两份配置
  // 从此各改各的），id 走 nextNodeId，落点右下错开一格。
  const duplicateSelected = useCallback(() => {
    const node = nodes.find((n) => n.id === selectedNodeId);
    if (!node) return;
    const data = node.data as { def: NodeDef; params?: Record<string, unknown> };
    const params = JSON.parse(JSON.stringify(data.params ?? {})) as Record<string, unknown>;
    const id = nextNodeId(new Set(nodes.map((n) => n.id)), data.def.type);
    setNodes((ns) => [...ns, { id, type: "loomNode",
      position: { x: node.position.x + 48, y: node.position.y + 48 },
      data: { def: data.def, params, breakpoint: false, onToggleBreakpoint: toggleBp } } as never]);
  }, [nodes, selectedNodeId, setNodes, toggleBp]);

  const onCopilotPreview = useCallback((p: Preview) => {
    setBlueprintView("graph");
    setRightTab("copilot");
    setPreview(p);
    // 预览也是一张新的派生图：若节点视图已挂载，须重新适配它的边界。
    setFlowKey((key) => key + 1);
  }, []);
  const onCopilotApply = useCallback(() => { applyPreview(); }, [applyPreview]);
  const onCopilotDiscard = useCallback(() => setPreview(null), []);
  const onCopilotApplyRun = useCallback(() => {
    const loom = applyPreview();
    // 用刚落地的 loom 直接回测（不依赖异步 state）。断点同理：applyPreview 刚刚
    // 把断点集合清空、并把每个重建节点标成 breakpoint:false，那才是 UI 已经认下的
    // 真相；此刻 bps 那次 setState 还没提交，显式传 [] 才与画布说的一致。
    if (loom) run(loom, []);
  }, [applyPreview, run]);

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? null, [nodes, selectedNodeId]);
  // 审计 W1（dead-control major）：右栏内容三元里「选中节点 → ParamForm」压过
  // copilot/inspect——节点选中时点这两个页签只换按钮高亮，Inspect 里的
  // resume/step/stop、CertPanel、ErrorPanel 和 Copilot 聊天全都够不着，唯一出路
  // 是"碰巧点一下空画布"。点页签 = 用户要看页签内容：顺手清掉节点选择
  // （ParamForm 的编辑经 onChange 实时写进节点 state，无草稿可丢），ReactFlow
  // 内部的 selected 标记一并清掉，画布高亮不残留。author 页签不动选择——
  // 它在三元里本就压过 ParamForm（T4），且离开它时选中节点应照旧回到参数表。
  const showRightTab = useCallback((tab: "copilot" | "inspect" | "author") => {
    setRightTab(tab);
    openRightDrawer();
    if (tab === "author") return;
    // review NOTE 13：预览态下 ParamForm 根本不渲染（右栏三元先判 preview），
    // 清选择解决不了任何"页签够不着"的问题；此刻 selectedNodeId 唯一的消费方是
    // CopilotPanel 的 SignalInspector——点一下本就激活的 Copilot 页签把检查器
    // 清成空白，纯属误伤。预览态跳过清选择；预览关闭后恢复既有语义。
    if (preview) return;
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setNodes((ns) => ns.map((n) => (n.selected ? { ...n, selected: false } : n)));
  }, [openRightDrawer, setNodes, preview]);
  const setSelectedParams = useCallback((next: Record<string, unknown>) => {
    if (!selectedNodeId) return;
    setNodes((ns) => ns.map((n) => n.id === selectedNodeId
      ? { ...n, data: { ...n.data, params: next } } : n));
  }, [selectedNodeId, setNodes]);

  const graphSurface = useMemo<GraphSurfaceState>(() => ({
    lens: "author",
    documentState: !nodes.length
      ? "empty"
      : errors.length
        ? "blocked"
        : cert && !draftDirty && !baseUnsaved
          ? "compiled"
          : "draft",
    blueprint: gateLoom,
    blueprintId: gateLoom.id,
    blueprintName: gateLoom.name,
    fingerprint: fingerprintLoom(gateLoom),
    runId: runState.id ?? null,
    runStatus: runState.status ?? null,
    activeNodeIds: nodes
      .filter((node) => Boolean((node.data as { active?: boolean }).active))
      .map((node) => node.id),
    blockedNodeIds: errors
      .map((error) => error.node_id)
      .filter((id): id is string => Boolean(id)),
    focus: { nodeId: selectedNodeId },
    onNodeSelect: (nodeId) => focusProtocolNodes([nodeId]),
    note: runState.id && runBlueprintFingerprintRef.current
      && runBlueprintFingerprintRef.current !== fingerprintLoom(gateLoom)
      ? (lang === "zh"
        ? "当前 Run 仍使用启动时冻结的图；画布修改不会追写运行证据。"
        : "This run still uses its launch-time frozen graph; canvas edits do not rewrite run evidence.")
      : null,
  }), [baseUnsaved, cert, currentFingerprint, draftDirty, errors, focusProtocolNodes,
    gateLoom, lang, nodes, runState.id, runState.status, selectedNodeId]);
  usePublishGraphSurface("studio", graphSurface);

  const leftToolsVisible = leftRailPersistent || leftDrawerOpen;

  return (
    <div className={`al-page al-studio relative h-full min-h-0 overflow-hidden p-3 2xl:p-4 ${
      leftRailPersistent ? "has-persistent-tools" : ""
    }`}>
      <aside ref={(element) => element?.toggleAttribute("inert", !leftToolsVisible)}
             data-testid="studio-left-tools"
             className={`panel al-studio-drawer al-studio-library min-h-0 overflow-hidden ${
               leftDrawerOpen ? "is-open" : ""
             } ${leftRailPersistent ? "is-persistent" : ""}`}
             aria-hidden={!leftToolsVisible}
             aria-label={l.blueprintTools}>
        <div className="al-studio-library__drawer-head">
          <div className="hud-label text-loom-blue">{l.blueprintTools}</div>
          <button ref={leftDrawerCloseRef} type="button" onClick={closeLeftDrawer}
                  className="al-drawer-close"
                  aria-label={lang === "zh" ? "关闭蓝图工具" : "Close blueprint tools"}>×</button>
        </div>
        <div className="al-studio-tool-stack">
          <section className={`al-studio-tool-section al-studio-tool-section--workspace ${
            leftToolSections.workspace ? "is-expanded" : "is-collapsed"
          }`} data-testid="studio-tool-section-workspace">
            <div className="al-studio-tool-section__header">
              <button type="button" className="al-studio-tool-section__toggle"
                      aria-expanded={leftToolSections.workspace}
                      aria-controls="studio-workspace-panel"
                      aria-label={(leftToolSections.workspace ? l.collapseSection : l.expandSection)(l.workspace)}
                      onClick={() => toggleLeftToolSection("workspace")}>
                <span className="al-studio-tool-section__chevron" aria-hidden="true">⌄</span>
                <span>{l.workspace}</span>
                <span className="al-studio-tool-section__meta">{base.name || EMPTY.name}</span>
              </button>
            </div>
            <div id="studio-workspace-panel" data-testid="studio-workspace-panel"
                 className="al-studio-tool-section__body al-studio-workspace-body"
                 hidden={!leftToolSections.workspace}>
              {/* S3：蓝图名就地改名——点击变输入框，Enter/失焦落进 setBase；保存 键持久化。 */}
              {renaming ? (
                <input autoFocus value={nameDraft} aria-label={t("renameBlueprintAria")}
                       onChange={(e) => setNameDraft(e.target.value)}
                       onBlur={commitRename}
                       onKeyDown={(e) => {
                         if (e.key === "Enter") commitRename();
                         else if (e.key === "Escape") setRenaming(false);
                       }}
                       className="w-full rounded border border-loom-blue/50 bg-bg/30 px-1.5 py-0.5 text-sm font-semibold text-slate-100 focus:outline-none" />
              ) : (
                <button type="button" data-testid="blueprint-name" title={t("renameBlueprintTip")}
                        onClick={() => { setNameDraft(base.name || ""); setRenaming(true); }}
                        className="block w-full truncate text-left text-sm font-semibold text-slate-100 hover:text-loom-blue">
                  {base.name || EMPTY.name}
                </button>
              )}
              <div className="mt-1 truncate font-mono text-xs text-slate-500">{base.id}</div>
              <dl className="al-blueprint-version-ledger" data-testid="blueprint-version-ledger">
                <div>
                  <dt>{savedIdRef.current && !baseUnsaved ? l.versionSaved : l.versionDraft}</dt>
                  <dd>{savedIdRef.current && !baseUnsaved ? savedIdRef.current : base.id}</dd>
                </div>
                <div>
                  <dt>{draftDirty ? l.canvasDirty : l.canvasMatches}</dt>
                  <dd>{l.fingerprint} {draftDirty ? currentFingerprint : savedFingerprint}</dd>
                </div>
                {runState.id && (
                  <div>
                    <dt>{l.runSnapshot}</dt>
                    <dd>{runBlueprintIdRef.current ?? base.id} · {runBlueprintFingerprintRef.current ?? "—"} · {l.frozenAtLaunch}</dd>
                  </div>
                )}
              </dl>
              {baseUnsaved && (
                <div data-testid="base-unsaved-hint"
                     className="mt-1 text-xs leading-snug text-loom-amber">{t("deletedBaseHint")}</div>
              )}
              {draftBanner && (
                <div data-testid="studio-draft-banner"
                     className="mt-2 rounded border border-loom-amber/40 bg-loom-amber/10 p-2">
                  <div className="text-xs leading-snug text-loom-amber">
                    {draftBanner === "restored" ? l.draftRestored : l.draftSetAside}
                  </div>
                  <div className="mt-1 flex gap-2">
                    {draftBanner === "setAside" && (
                      <button type="button" data-testid="studio-draft-restore"
                              onClick={restoreSetAsideDraft}
                              className="text-xs font-semibold text-loom-blue underline decoration-dotted">
                        {l.draftRestore}
                      </button>
                    )}
                    <button type="button" data-testid="studio-draft-discard"
                            onClick={discardDraft}
                            className="text-xs font-semibold text-slate-400 underline decoration-dotted">
                      {l.draftDiscard}
                    </button>
                  </div>
                </div>
              )}
              {loadError && (
                <div className="mt-2 truncate font-mono text-xs text-loom-red">{loadError}</div>
              )}
              <button onClick={() => void doSave()}
                      className="mt-3 w-full rounded bg-loom-blue/20 px-2 py-1.5 text-xs font-semibold text-loom-blue">
                {t("save")}
              </button>
              {saveAsId !== null && (
                <div className="mt-2 rounded border border-loom-amber/40 bg-loom-amber/10 p-2">
                  <div className="hud-label mb-1 text-loom-amber">{t("saveAsIdLabel")}</div>
                  <input value={saveAsId} onChange={(e) => setSaveAsId(e.target.value)}
                         aria-label={t("newBlueprintIdAria")} spellCheck={false}
                         className="w-full rounded border border-edge bg-bg/30 px-2 py-1 font-mono text-xs" />
                  <div className="mt-1 text-xs text-slate-500">{t("saveAsIdHint")}</div>
                  <div className="mt-2 flex gap-2">
                    <button type="button" disabled={!saveAsId.trim()}
                            onClick={() => void doSave(saveAsId.trim())}
                            className="flex-1 rounded bg-loom-blue/20 px-2 py-1 text-xs font-semibold text-loom-blue disabled:opacity-40">
                      {t("saveAsAction")}
                    </button>
                    <button type="button" onClick={() => { setSaveAsId(null); setLoadError(null); }}
                            className="rounded border border-edge px-2 py-1 text-xs text-slate-400">
                      {t("cancel")}
                    </button>
                  </div>
                </div>
              )}
              <div className="mt-2 grid grid-cols-4 gap-1.5">
                <button type="button" onClick={onNewBlueprint} disabled={!defsReady}
                        className="rounded bg-bg/40 border border-edge px-1.5 py-1.5 text-xs text-slate-300 hover:border-loom-blue/45 disabled:opacity-40">
                  {l.newBlueprint}
                </button>
                <button onClick={onExport} disabled={!nodes.length || !!preview}
                        title={preview ? l.exportBlockedByPreview : undefined}
                        className="rounded bg-bg/40 border border-edge px-1.5 py-1.5 text-xs text-slate-300 hover:border-loom-blue/45 disabled:opacity-40">
                  {l.exportBlueprint}
                </button>
                <button onClick={onCopyJson} disabled={!nodes.length || !!preview}
                        data-testid="copy-loom-json"
                        title={preview ? l.exportBlockedByPreview : undefined}
                        className="rounded bg-bg/40 border border-edge px-1.5 py-1.5 text-xs text-slate-300 hover:border-loom-blue/45 disabled:opacity-40">
                  {copied ? t("copiedFlash") : t("copyJson")}
                </button>
                <button onClick={() => importInput.current?.click()} disabled={!defsReady}
                        className="rounded bg-bg/40 border border-edge px-1.5 py-1.5 text-xs text-slate-300 hover:border-loom-blue/45 disabled:opacity-40">
                  {l.importBlueprint}
                </button>
                <input ref={importInput} type="file" accept=".loom,.json" className="hidden"
                       onChange={(e) => { const f = e.target.files?.[0];
                         if (f) void onImportFile(f); e.target.value = ""; }} />
              </div>
            </div>
          </section>

          <section className={`al-studio-tool-section al-studio-tool-section--presets ${
            leftToolSections.presets ? "is-expanded" : "is-collapsed"
          }`} data-testid="studio-tool-section-presets">
            <div className="al-studio-tool-section__header">
              <button type="button" className="al-studio-tool-section__toggle"
                      aria-expanded={leftToolSections.presets}
                      aria-controls="studio-presets-panel"
                      aria-label={(leftToolSections.presets ? l.collapseSection : l.expandSection)(l.presets)}
                      onClick={() => toggleLeftToolSection("presets")}>
                <span className="al-studio-tool-section__chevron" aria-hidden="true">⌄</span>
                <span>{l.presets}</span>
                <span className="al-studio-tool-section__count">{gallery.length}</span>
              </button>
            </div>
            <div id="studio-presets-panel" data-testid="studio-presets-panel"
                 className="al-studio-tool-section__body al-studio-presets-body"
                 hidden={!leftToolSections.presets}>
              {gallery.map((g) => (
                <div key={`${g.source}:${g.id}`} className="mb-1 flex items-stretch gap-1">
                  <button onClick={() => load(g.id)} disabled={!defsReady}
                          className={`block min-w-0 flex-1 rounded border px-2 py-2 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                            g.id === base.id
                              ? "border-loom-blue/50 bg-loom-blue/12 text-slate-100"
                              : "border-edge/50 bg-bg/20 text-slate-400 hover:border-loom-blue/35 hover:text-slate-100"
                          }`}>
                    <span className="block truncate font-semibold">{g.name}</span>
                    <span className="font-mono text-xs text-slate-600">{g.source}</span>
                  </button>
                  {g.source === "user" && (
                    <button type="button" data-testid={`delete-bp-${g.id}`}
                            title={t("deleteBlueprint")} aria-label={t("deleteBlueprint")}
                            onClick={() => void deleteGalleryBlueprint(g.id, g.name)}
                            className="shrink-0 rounded border border-edge/50 px-1.5 text-xs text-slate-500 transition-colors hover:border-loom-red/50 hover:text-loom-red">
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className={`al-studio-tool-section al-studio-tool-section--nodes ${
            leftToolSections.nodes ? "is-expanded" : "is-collapsed"
          }`} data-testid="studio-tool-section-nodes">
            <div className="al-studio-tool-section__header">
              <button type="button" className="al-studio-tool-section__toggle"
                      aria-expanded={leftToolSections.nodes}
                      aria-controls="studio-nodes-panel"
                      aria-label={(leftToolSections.nodes ? l.collapseSection : l.expandSection)(l.nodeLibrary)}
                      onClick={() => toggleLeftToolSection("nodes")}>
                <span className="al-studio-tool-section__chevron" aria-hidden="true">⌄</span>
                <span>{l.nodeLibrary}</span>
                <span className="al-studio-tool-section__count">{Object.keys(defs).length}</span>
              </button>
              <button type="button" data-testid="open-node-author"
                      onClick={() => showRightTab("author")}
                      className="al-studio-node-author-link">
                ＋ {t("customNode")}
              </button>
            </div>
            <div id="studio-nodes-panel" data-testid="studio-nodes-panel"
                 className="al-studio-tool-section__body al-studio-nodes-body"
                 hidden={!leftToolSections.nodes}>
              <NodePalette defs={defs} onAdd={addNode} sandboxedTypes={sandboxedTypes}
                           onRemove={(type) => void removeCustomNode(type)} />
            </div>
          </section>
        </div>
      </aside>
      <section ref={graphCanvasRef} className="al-studio-main h-full min-h-0">
      <section className="panel relative h-full overflow-hidden">
        {/* 预览态下画布只读展示 diff（onNodesChange/onConnect 挂空避免误编辑派生层）。 */}
        {blueprintView === "gate" ? (
          <GateView loom={gateLoom} selectedNodeIds={selectedNodeIds} onFocusNodes={focusProtocolNodes} />
        ) : (
        <ReactFlow key={flowKey} nodes={displayNodes} edges={displayEdges} nodeTypes={nodeTypes}
                   defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
                   connectionLineType={ConnectionLineType.SmoothStep}
                   connectionLineStyle={{ stroke: "#145ce6", strokeWidth: 2, opacity: 0.75 }}
                   isValidConnection={preview ? undefined : isValidConnection}
                   onNodesChange={preview ? undefined : onNodesChange}
                   onNodeDragStop={preview ? undefined : onNodeDragStop}
                   onEdgesChange={preview ? undefined : onEdgesChange}
                   onConnect={preview ? undefined : onConnect}
                   onConnectEnd={preview ? undefined : onConnectEnd}
                   onEdgeContextMenu={preview ? undefined : onEdgeContextMenu}
                   onNodeClick={(_, n) => { setSelectedNodeId(n.id); setSelectedNodeIds([n.id]); setEdgeMenu(null); openRightDrawer(); }}
                   onPaneClick={() => { setSelectedNodeId(null); setSelectedNodeIds([]); setConnectionError(null); setEdgeInsertPreview(null); setEdgeMenu(null); }}
                   onInit={(instance) => {
                     flowInstanceRef.current = instance;
                     if (autoFitCanvas) void instance.fitView(GRAPH_FIT_OPTIONS);
                   }}
                   minZoom={0.08} maxZoom={1.5}
                   fitView={autoFitCanvas} fitViewOptions={GRAPH_FIT_OPTIONS}
                   proOptions={{ hideAttribution: true }}>
          <Background color="#dce4ee" gap={24} />
          <Controls />
        </ReactFlow>
        )}
        {/* S7：连线右键菜单——删除连线 / 切换反馈边（后者以前是无名的静默右键行为）。 */}
        {edgeMenu && !preview && blueprintView === "graph" && (
          <div data-testid="edge-menu"
               style={{ position: "fixed", left: edgeMenu.x, top: edgeMenu.y, zIndex: 60 }}
               className="w-[310px] max-w-[calc(100vw-24px)] rounded border border-edge bg-bg/95 py-1 text-xs shadow-glow">
            <button type="button" onClick={() => deleteEdgeById(edgeMenu.id)}
                    className="block w-full px-3 py-1 text-left text-loom-red hover:bg-loom-red/10">
              {t("edgeMenuDelete")}
            </button>
            <button type="button" onClick={() => toggleFeedbackEdge(edgeMenu.id)}
                    className="block w-full px-3 py-1 text-left text-slate-300 hover:bg-loom-blue/10">
              {t("edgeMenuToggleFeedback")}
            </button>
            <div className="mt-1 border-t border-edge/70 px-3 py-2">
              <div className="hud-label text-loom-blue">{t("edgeMenuInsert")}</div>
              {!edgeInsertPreview ? (
                <div className="mt-2 max-h-40 space-y-1 overflow-auto">
                  {edgeInsertCandidates.length ? edgeInsertCandidates.map((candidate) => {
                    const def = defs[candidate.type];
                    return (
                      <button key={candidate.type} type="button"
                              data-testid={`edge-insert-${candidate.type}`}
                              onClick={() => setEdgeInsertPreview(candidate)}
                              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-slate-300 hover:bg-loom-blue/10 hover:text-loom-blue">
                        <span aria-hidden="true">{def?.icon || "◇"}</span>
                        <span className="min-w-0 flex-1 truncate">{localize(def?.title, lang, candidate.type)}</span>
                        <span className="font-mono text-xs text-slate-500">{candidate.type}</span>
                      </button>
                    );
                  }) : <div className="py-2 text-slate-500">{t("edgeInsertNoMatch")}</div>}
                </div>
              ) : (
                <div className="mt-2 rounded border border-loom-blue/35 bg-loom-blue/8 p-2">
                  <div className="hud-label text-loom-blue">{t("edgeInsertImpact")}</div>
                  <div className="mt-1 font-mono text-xs text-slate-200">
                    {edges.find((item) => item.id === edgeMenu.id)?.source} → {edgeInsertPreview.type} → {edges.find((item) => item.id === edgeMenu.id)?.target}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-slate-400">{t("edgeInsertImpactNote")}</p>
                  <div className="mt-2 flex gap-2">
                    <button type="button" onClick={applyEdgeInsertion}
                            data-testid="edge-insert-apply"
                            className="rounded bg-loom-blue/18 px-2 py-1 font-semibold text-loom-blue">
                      {t("edgeInsertApply")}
                    </button>
                    <button type="button" onClick={() => setEdgeInsertPreview(null)}
                            className="rounded border border-edge px-2 py-1 text-slate-400">
                      {t("edgeInsertCancel")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        {/* S7：Backspace 删边一直都在——这里第一次把它写在明面上。 */}
        {blueprintView === "graph" && (
          <div className="pointer-events-none absolute bottom-2 left-3 text-xs text-slate-600">
            {t("edgeHint")}
          </div>
        )}
        {preview && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 px-3 py-1 rounded
                          bg-loom-amber/20 text-loom-amber text-xs pointer-events-none">
            {t("diffPreview")}
          </div>)}
        {connectionError && !preview && blueprintView === "graph" && (
          <div className="pointer-events-none absolute bottom-3 left-1/2 max-w-[560px] -translate-x-1/2 rounded border border-loom-red/40 bg-loom-red/14 px-3 py-2 text-center text-xs font-semibold text-loom-red shadow-glow">
            {connectionError}
          </div>)}
        <div className="absolute top-3 left-3 right-3 flex items-center gap-3 pointer-events-none">
          <button type="button" onClick={openLeftDrawer}
                  className="al-canvas-tool al-open-studio-library pointer-events-auto">
            {lang === "zh" ? "蓝图库" : "Blueprints"}
          </button>
          <div>
            <div className="hud-label text-xs">{l.canvas}</div>
            <div className="max-w-[360px] truncate text-sm font-semibold text-slate-100">{base.name || EMPTY.name}</div>
          </div>
          {/* 审计 A：预览是纯派生渲染层（不写 nodes/edges，故 structuralKey 不变、
              编译不重跑）——这个点与文字描述的始终是**预览之前**的图。压暗并挂上
              限定词，别让它读起来像在给画布上那张图背书。 */}
          <span className={`w-2 h-2 rounded-full ${errors.length ? "bg-loom-red" : "bg-loom-green"} ${
            preview ? "opacity-40" : ""}`} />
          <span className={`text-xs ${preview ? "text-slate-500" : "text-slate-400"}`}
                data-testid="compile-badge">
            {errors.length ? t("compileFail") : t("compileOk")}
            {preview && <span className="ml-1 text-loom-amber">· {l.previewQualifier}</span>}
          </span>
          {!errors.length && warnings.length > 0 && (
            <span className={`rounded bg-loom-amber/15 px-1.5 py-0.5 text-xs text-loom-amber ${
                    preview ? "opacity-50" : ""}`}
                  title={warnings.map((w) => w.message).join("\n")}>
              ⚠ {warnings.length}
            </span>)}
          <div className="pointer-events-auto flex items-center rounded border border-edge overflow-hidden text-xs">
            {(["gate", "graph"] as const).map((v) => (
              <button key={v} onClick={() => setBlueprintView(v)}
                      disabled={!!preview && v === "gate"}
                      className={`px-2 py-1 ${blueprintView === v
                        ? "bg-loom-blue/18 text-loom-blue" : "text-slate-500 hover:text-slate-300"}
                        disabled:cursor-not-allowed disabled:opacity-35`}>
                {v === "gate" ? t("gateView") : t("graphView")}
              </button>))}
          </div>
          <button type="button" onClick={organizeLayout}
                  disabled={!!preview || !nodes.length}
                  className="pointer-events-auto rounded border border-edge bg-bg/45 px-2 py-1 text-xs text-slate-300 transition-colors hover:border-loom-blue/45 hover:text-loom-blue disabled:cursor-not-allowed disabled:opacity-35">
            {l.organizeLayout}
          </button>
          <button type="button" role="switch" data-testid="canvas-auto-fit"
                  aria-checked={autoFitCanvas}
                  aria-label={l.autoFitHint}
                  title={autoFitCanvas ? l.autoFitOn : l.autoFitOff}
                  onClick={() => setAutoFitCanvas((enabled) => !enabled)}
                  className={`pointer-events-auto inline-flex items-center gap-1.5 rounded border px-2 py-1 text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-loom-blue/45 ${
                    autoFitCanvas
                      ? "border-loom-blue/50 bg-loom-blue/12 text-loom-blue"
                      : "border-edge bg-bg/45 text-slate-500 hover:text-slate-300"
                  }`}>
            <span aria-hidden="true"
                  className={`relative h-3.5 w-6 rounded-full transition-colors ${
                    autoFitCanvas ? "bg-loom-blue" : "bg-slate-600"
                  }`}>
              <span className={`absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white shadow-sm transition-transform ${
                autoFitCanvas ? "translate-x-3" : "translate-x-0.5"
              }`} />
            </span>
            <span>{l.autoFitCanvas}</span>
          </button>
          {/* 手搭作者的直接运行入口（此前 run() 只有 Copilot apply+run 一条通路）。
              断点(bps)随 run() 带入 → VariableInspector 的步进闭环无需 Copilot 即可用。 */}
          <button type="button" onClick={() => void run()}
                  disabled={!!preview || !nodes.length || !!errors.length
                            || runState.status === "running" || runState.status === "paused"}
                  className="pointer-events-auto rounded border border-loom-green/50 bg-loom-green/15 px-2 py-1 text-xs font-semibold text-loom-green transition-colors hover:bg-loom-green/25 disabled:cursor-not-allowed disabled:opacity-35">
            {l.runBlueprint}
          </button>
          {/* S1：运行中的逃生口——与 VariableInspector 暂停态按钮同一条 ws 命令
              （send("stop")），不必先命中断点才能停一个跑偏的回测。 */}
          <button type="button" data-testid="canvas-stop"
                  onClick={() => sock.current?.send("stop")}
                  disabled={!(runState.status === "running" || runState.status === "paused")}
                  title={runState.status === "running" || runState.status === "paused"
                    ? undefined : t("stopNoRun")}
                  className="pointer-events-auto rounded border border-loom-red/50 bg-loom-red/10 px-2 py-1 text-xs font-semibold text-loom-red transition-colors hover:bg-loom-red/20 disabled:cursor-not-allowed disabled:opacity-35">
            {t("stop")}
          </button>
          {runState.id ? (
            <span className="text-xs text-loom-blue font-mono">
              bar {runState.bar ?? "-"} · eq {runState.equity?.toFixed(2) ?? "-"} · {runState.status}
              {runState.status === "done" && (
                <a className="pointer-events-auto underline ml-2"
                   href={`#/terminal?run=${runState.id}`}>→ {t("terminal")}</a>)}
            </span>
          ) : runState.status ? (
            // Fix 4：无 id 的错误态（编译/连接/POST 失败）也要显出来，别静默 re-enable。
            <span role="alert" className="max-w-[420px] truncate font-mono text-xs text-loom-red"
                  title={runState.status}>{runState.status}</span>
          ) : null}
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {runState.status
              ? (lang === "zh" ? `蓝图运行状态：${runState.status}` : `Blueprint run status: ${runState.status}`)
              : ""}
          </span>
          <div className="ml-auto" />
          <button type="button" onClick={openRightDrawer}
                  className="al-canvas-tool pointer-events-auto">
            {lang === "zh" ? "证据工具" : "Evidence tools"}
          </button>
        </div>
        <div className="al-studio-proof-strip">
          <span><b>{errors.length ? (lang === "zh" ? "需修正" : "Needs review") : (lang === "zh" ? "编译通过" : "Compile passed")}</b></span>
          <span>{nodes.length} {lang === "zh" ? "节点" : "nodes"}</span>
          <span>{edges.length} {lang === "zh" ? "连接" : "links"}</span>
          <span>{warnings.length} {lang === "zh" ? "提示" : "notes"}</span>
          <button type="button" onClick={() => showRightTab("inspect")}>{lang === "zh" ? "查看证据与变量" : "Inspect evidence & variables"} →</button>
        </div>
      </section>
      </section>
      <aside ref={(element) => element?.toggleAttribute("inert", !rightDrawerOpen)}
             className={`panel al-studio-drawer al-studio-inspector mt-0 flex min-h-[620px] flex-col overflow-hidden ${rightDrawerOpen ? "is-open" : ""}`}
             aria-hidden={!rightDrawerOpen}
             aria-label={lang === "zh" ? "证据工具" : "Evidence tools"}>
        <div className="flex flex-wrap items-center gap-2 border-b border-edge/70 p-3">
          <div className="mr-auto">
            <div className="hud-label text-loom-blue">{l.activeBlueprint}</div>
            <div className="max-w-[150px] truncate text-sm font-semibold text-slate-100">{base.name || EMPTY.name}</div>
          </div>
          {(["copilot", "inspect", "author"] as const).map((tab) => (
            <button key={tab} type="button" onClick={() => showRightTab(tab)}
                    className={`rounded border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                      rightTab === tab
                        ? "border-loom-blue/50 bg-loom-blue/18 text-loom-blue"
                        : "border-edge/70 bg-bg/20 text-slate-500 hover:text-slate-200"
                    }`}>
              {tab === "copilot" ? l.copilotTab : tab === "inspect" ? l.inspectTab : t("customNode")}
            </button>
          ))}
          <button ref={rightDrawerCloseRef} type="button" onClick={closeRightDrawer}
                  className="al-drawer-close" aria-label={lang === "zh" ? "收起证据工具" : "Close evidence tools"}>×</button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden p-3">
          {/* 作者页签压过节点参数表：面板里躺着一段没注册的源码，随手点一下画布就把
              它连同这个组件一起卸掉，是不能接受的（那份源码不落任何盘）。 */}
          {rightTab === "author" ? (
            <div className="h-full overflow-auto pr-1">
              <NodeAuthorPanel onRegistered={onNodeRegistered} onRemove={removeCustomNode} />
            </div>
          ) : selectedNode && !preview ? (
            <div className="h-full overflow-auto pr-1">
              <div className="mb-2 flex items-center gap-2">
                <div className="hud-label">
                  {(selectedNode.data as { def: NodeDef }).def.icon}{" "}
                  {(selectedNode.data as { def: NodeDef }).def.type}
                </div>
                {/* S5：克隆选中节点（def 共享、params 深拷贝、落点错开）。 */}
                <button type="button" data-testid="duplicate-node" onClick={duplicateSelected}
                        className="ml-auto rounded border border-edge px-1.5 py-0.5 text-xs text-slate-300 transition-colors hover:border-loom-blue/45 hover:text-loom-blue">
                  {t("duplicateNode")}
                </button>
              </div>
              <ParamForm key={selectedNode.id}
                         def={(selectedNode.data as { def: NodeDef }).def}
                         params={(selectedNode.data as { params: Record<string, unknown> }).params}
                         onChange={setSelectedParams} />
            </div>
          ) : rightTab === "copilot" ? (
          <CopilotPanel getCurrentLoom={currentLoom}
                        onPreview={onCopilotPreview} onApply={onCopilotApply}
                        onApplyRun={onCopilotApplyRun} onDiscard={onCopilotDiscard}
                        preview={preview} selectedNodeId={selectedNodeId}
                        runId={runState.id} report={report} />
          ) : (
            <div className="h-full overflow-auto pr-1">
              <div className="hud-label mb-2">{l.inspectTitle}</div>
              <div className="space-y-2">
                <VariableInspector values={values}
                                   nodes={nodes.map((n) => ({ id: n.id,
                                     def: (n.data as { def: NodeDef }).def }))}
                                   paused={runState.paused ?? null}
                                   breakpoints={bps}
                                   onRemoveBreakpoint={toggleBp}
                                   onCmd={(c) => sock.current?.send(c)} />
                {/* 审计 A：预览态下证书与错误面板描述的是预览**之前**的图——说出来。 */}
                {preview && (
                  <div data-testid="preview-scope-note"
                       className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs leading-snug text-loom-amber">
                    {l.preCompilePreviewNote}
                  </div>
                )}
                <CertPanel cert={cert} />
                <ErrorPanel errors={errors} onFocus={(id) => focusProtocolNodes([id])} />
                {/* F8：只剩一条无条件的操作提示——断点随时可布防/撤防（含运行中）。 */}
                <div className="rounded border border-edge/70 bg-bg/25 p-2 text-xs text-slate-500">
                  {t("breakpointHint")}
                </div>
              </div>
            </div>
          )}
        </div>
      </aside>
      {pendingConfirmation && (
        <ConfirmDialog
          title={pendingConfirmation.title}
          message={pendingConfirmation.message}
          confirmLabel={pendingConfirmation.confirmLabel}
          cancelLabel={t("cancel")}
          tone={pendingConfirmation.tone}
          onConfirm={() => settleConfirmation(true)}
          onCancel={() => settleConfirmation(false)}
        />
      )}
    </div>
  );
}
