// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/loom.ts —— 锁定 TS 类型 + 映射 + 色板（契约区，见计划头）
export type PinType = "exec" | "candle" | "series" | "texts" | "signal" | "risk_stamped_signal" | "bool";
export type LocalizedText = string | { en?: string; zh?: string };
export interface Choice { value: string; label: LocalizedText; }
export type ParamWidget = "number" | "text" | "textarea" | "select" | "toggle";
export interface ParamSpecJSON {
  type: "int" | "float" | "str" | "bool";
  widget: ParamWidget;
  default?: unknown;
  required: boolean;
  advanced: boolean;
  unit: string;
  label: LocalizedText;
  help: LocalizedText;
  choices: Choice[];
  min: number | null;
  max: number | null;
  step: number | null;
}
export interface NodeDef {
  type: string; category: string;
  inputs: Record<string, PinType>; outputs: Record<string, PinType>;
  params: Record<string, ParamSpecJSON>;
  cost: Record<string, unknown>;
  title: LocalizedText; description: LocalizedText; icon: string;
  /**
   * 沙箱来源标记（true = 经 /api/nodes/custom 热注册的自定义节点，不受信）。
   * **由 GET /api/nodes 序列化下发**（api/app.py::nodes()，commit 31ce2bc 补上）：
   * 内置节点为 false，热注册的自定义节点为 true。调色板的「沙箱」徽标以它为权威
   * 真源，刷新/重启后仍认得出不受信节点。仍标可选，是给同会话「刚注册、还没重拉
   * /api/nodes」那个窗口留的 belt-and-suspenders 兜底（见 NodePalette 的
   * sandboxedTypes）——宁可早一步点亮，绝不给内置节点乱扣帽子。
   */
  sandboxed?: boolean;
}
export interface LoomNode { id: string; type: string; params: Record<string, unknown>; }
export interface LoomEdge { from: string; to: string; feedback?: boolean; }
export interface Loom {
  id: string; name: string; nodes: LoomNode[]; edges: LoomEdge[];
  meta: Record<string, unknown>;
  schema_version?: number;
}
export type GateProtocolTone = "data" | "stage" | "gate" | "risk" | "exec" | "fail" | "loop";
export interface GateProtocolCard {
  id: string;
  tone?: GateProtocolTone;
  eyebrow?: LocalizedText;
  title: LocalizedText;
  body: LocalizedText;
  nodes?: string[];
}
export interface GateProtocol {
  title?: LocalizedText;
  subtitle?: LocalizedText;
  evidence?: LocalizedText;
  steps?: GateProtocolCard[];
  sidecars?: GateProtocolCard[];
  invariant?: LocalizedText;
}

export function isGateProtocol(value: unknown): value is GateProtocol {
  return !!value && typeof value === "object" && Array.isArray((value as GateProtocol).steps);
}

export function localize(value: LocalizedText | undefined, lang: "zh" | "en", fallback = ""): string {
  // 空串视同缺失：未富化节点的 title="" 曾让节点库/检视器渲染成空白条目
  // （fallback 只对 undefined 生效）——统一在这里兜底到 fallback（通常是 type/id）。
  if (typeof value === "string") return value || fallback;
  if (!value) return fallback;
  return value[lang] || value.en || value.zh || fallback;
}

function pruneGateProtocolNodeRefs(
  meta: Record<string, unknown>,
  validNodeIds: Set<string>,
): Record<string, unknown> {
  const protocol = meta.gateProtocol;
  if (!isGateProtocol(protocol)) return meta;
  const pruneCards = (cards: unknown) => Array.isArray(cards)
    ? cards.map((card) => {
        if (!card || typeof card !== "object") return card;
        const nodes = Array.isArray((card as GateProtocolCard).nodes)
          ? (card as GateProtocolCard).nodes!.filter((id) => validNodeIds.has(id))
          : (card as GateProtocolCard).nodes;
        return { ...card, ...(Array.isArray((card as GateProtocolCard).nodes) ? { nodes } : {}) };
      })
    : cards;
  return {
    ...meta,
    gateProtocol: {
      ...protocol,
      steps: pruneCards(protocol.steps),
      ...(protocol.sidecars === undefined ? {} : { sidecars: pruneCards(protocol.sidecars) }),
    },
  };
}

export const PIN_COLORS: Record<PinType, string> = {
  exec: "#e2e8f0", candle: "#38bdf8", series: "#a78bfa", texts: "#f472b6",
  signal: "#fbbf24", risk_stamped_signal: "#f59e0b", bool: "#34d399",
};
export const CATEGORY_COLORS: Record<string, string> = {
  data: "#0ea5e9", indicator: "#8b5cf6", decision: "#f59e0b",
  risk: "#ef4444", execution: "#22c55e", reflection: "#14b8a6",
  rag: "#6366f1",
};
// Category pins sit on dark graph cards. Palette headings sit on the white
// clearinghouse sheet and therefore need a separate, darker ink set. Reusing
// the bright pin colors there made several labels fall below WCAG AA.
export const CATEGORY_TEXT_COLORS: Record<string, string> = {
  data: "#0369a1", indicator: "#6d28d9", decision: "#92400e",
  risk: "#b91c1c", execution: "#166534", reflection: "#0f766e",
  rag: "#4338ca",
};

export interface FlowNode {
  id: string; type: "loomNode"; position: { x: number; y: number };
  data: { def: NodeDef; params: Record<string, unknown> };
}
export interface FlowEdge {
  id: string; source: string; sourceHandle: string;
  target: string; targetHandle: string;
  data: { feedback: boolean };
}

export interface ConnectionLike {
  source?: string | null;
  sourceHandle?: string | null;
  target?: string | null;
  targetHandle?: string | null;
}

export interface EdgeLike {
  source: string;
  sourceHandle?: string | null;
  target: string;
  targetHandle?: string | null;
}

/**
 * 连线被拒的**稳定机器码**。审计 A：这些理由是写来给人看的，可在此之前它们
 * 一个都到不了屏幕上（React Flow 用同一个谓词把 onConnect 挡在门外，于是唯一
 * 写 reason 的那条分支永远不执行）。现在 Studio 的 onConnectEnd 会把它们说出来
 * ——既然要上屏，就必须能本地化，所以真源改成码 + 插值参数，`reason` 退化为
 * 英文兜底散文（旧调用方与既有单测继续可用）。
 */
export type ConnectionRejection =
  | "missing_ports" | "self_loop" | "unknown_port" | "input_taken" | "type_mismatch";

export interface ConnectionValidation {
  ok: boolean;
  reason?: string;
  /** 拒绝原因的稳定码（ok 时缺席）。 */
  code?: ConnectionRejection;
  /** input_taken 的插值参数：已被占用的 `<node>.<pin>`。 */
  detail?: string;
  sourceType?: PinType;
  targetType?: PinType;
}

const GRID_X = 260, GRID_Y = 150;

export function unknownNodeDef(type: string): NodeDef {
  return {
    type,
    category: "unknown",
    inputs: {},
    outputs: {},
    params: {},
    cost: { unknown: true },
    title: type,
    description: "",
    icon: "",
  };
}

function nodeIdOf(ref: string): string {
  return ref.split(".")[0];
}

export function layoutLoomPositions(loom: Pick<Loom, "nodes" | "edges">):
    Record<string, { x: number; y: number }> {
  const ids = loom.nodes.map((n) => n.id);
  const known = new Set(ids);
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, [] as string[]]));
  const depth = new Map(ids.map((id) => [id, 0]));

  for (const edge of loom.edges) {
    if (edge.feedback) continue;
    const source = nodeIdOf(edge.from);
    const target = nodeIdOf(edge.to);
    if (!known.has(source) || !known.has(target) || source === target) continue;
    outgoing.get(source)!.push(target);
    indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }

  const queue = ids.filter((id) => (indegree.get(id) ?? 0) === 0);
  for (let i = 0; i < queue.length; i += 1) {
    const source = queue[i];
    const sourceDepth = depth.get(source) ?? 0;
    for (const target of outgoing.get(source) ?? []) {
      depth.set(target, Math.max(depth.get(target) ?? 0, sourceDepth + 1));
      indegree.set(target, (indegree.get(target) ?? 0) - 1);
      if ((indegree.get(target) ?? 0) === 0) queue.push(target);
    }
  }

  const rowByCol = new Map<number, number>();
  const positions: Record<string, { x: number; y: number }> = {};
  for (const id of ids) {
    const col = depth.get(id) ?? 0;
    const row = rowByCol.get(col) ?? 0;
    rowByCol.set(col, row + 1);
    positions[id] = { x: 40 + col * GRID_X, y: 40 + row * GRID_Y };
  }
  return positions;
}

export function loomToFlow(loom: Loom, defs: Record<string, NodeDef>):
    { nodes: FlowNode[]; edges: FlowEdge[] } {
  const pos = (loom.meta?.positions ?? {}) as Record<string, { x: number; y: number }>;
  const fallback = layoutLoomPositions(loom);
  const nodes: FlowNode[] = loom.nodes.map((n, i) => ({
    id: n.id, type: "loomNode",
    position: pos[n.id] ?? fallback[n.id] ?? { x: i * GRID_X + 40, y: 40 },
    // 审计（studio）：params 在这里补默认值，而不是在导入器里。后端 loads_loom 本就
    // 做 dict(n.get("params", {}))，架构文档明说"最小合法 .loom 只需要 id / nodes[].id /
    // nodes[].type"——那样一份文件 /api/compile 收得下，前端却会在画布首帧
    // Object.keys(undefined) 抛出去（NodeCard），全站无错误边界 → 整个 SPA 白屏、
    // 未保存的画布全丢。loomToFlow 是所有上画布路径的唯一咽喉（导入 / Eval→Studio
    // 交接 / 后端画廊加载），补在这里一处就把三条路一起堵上。
    data: {
      def: defs[n.type] ?? unknownNodeDef(n.type),
      params: (n.params && typeof n.params === "object" && !Array.isArray(n.params))
        ? n.params as Record<string, unknown> : {},
    },
  }));
  const edges: FlowEdge[] = loom.edges.map((e, i) => {
    const [sn, sp] = e.from.split(".");
    const [tn, tp] = e.to.split(".");
    return { id: `e${i}`, source: sn, sourceHandle: `out:${sp}`,
             target: tn, targetHandle: `in:${tp}`, data: { feedback: !!e.feedback } };
  });
  return { nodes, edges };
}

export function flowToLoom(nodes: FlowNode[], edges: FlowEdge[], base: Loom): Loom {
  const positions: Record<string, { x: number; y: number }> = {};
  for (const n of nodes) positions[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
  const meta = pruneGateProtocolNodeRefs(base.meta, new Set(nodes.map((n) => n.id)));
  return {
    ...base,
    nodes: nodes.map((n) => ({ id: n.id, type: n.data.def.type, params: n.data.params })),
    edges: edges.map((e) => ({
      from: `${e.source}.${(e.sourceHandle ?? "").replace(/^out:/, "")}`,
      to: `${e.target}.${(e.targetHandle ?? "").replace(/^in:/, "")}`,
      ...(e.data?.feedback ? { feedback: true } : {}),
    })),
    meta: { ...meta, positions },
  };
}

function portFromHandle(handle: string | null | undefined, side: "in" | "out"): string | null {
  const prefix = `${side}:`;
  if (!handle?.startsWith(prefix)) return null;
  const port = handle.slice(prefix.length);
  return port || null;
}

export function pinTypeForHandle(
  nodes: Pick<FlowNode, "id" | "data">[],
  nodeId: string | null | undefined,
  handle: string | null | undefined,
  side: "in" | "out",
): PinType | undefined {
  if (!nodeId) return undefined;
  const port = portFromHandle(handle, side);
  if (!port) return undefined;
  const node = nodes.find((n) => n.id === nodeId);
  const pins = side === "out" ? node?.data.def.outputs : node?.data.def.inputs;
  return pins?.[port];
}

export function validateFlowConnection(
  nodes: Pick<FlowNode, "id" | "data">[],
  edges: EdgeLike[],
  c: ConnectionLike,
): ConnectionValidation {
  const { source, sourceHandle, target, targetHandle } = c;
  if (!source || !target || !sourceHandle || !targetHandle) {
    return { ok: false, code: "missing_ports",
      reason: "Choose an output port and an input port." };
  }
  if (source === target) {
    return { ok: false, code: "self_loop", reason: "A node cannot connect to itself." };
  }
  const sourceType = pinTypeForHandle(nodes, source, sourceHandle, "out");
  const targetType = pinTypeForHandle(nodes, target, targetHandle, "in");
  if (!sourceType || !targetType) {
    return { ok: false, code: "unknown_port", reason: "Unknown source or target port." };
  }
  const targetTaken = edges.some((edge) =>
    edge.target === target && edge.targetHandle === targetHandle);
  if (targetTaken) {
    const pin = `${target}.${targetHandle.replace(/^in:/, "")}`;
    return { ok: false, sourceType, targetType, code: "input_taken", detail: pin,
      reason: `${pin} already has an input.` };
  }
  if (sourceType !== targetType) {
    return { ok: false, sourceType, targetType, code: "type_mismatch",
      reason: `${sourceType} cannot connect to ${targetType}.` };
  }
  return { ok: true, sourceType, targetType };
}

export function nextNodeId(existing: Set<string>, type: string): string {
  let i = 1;
  while (existing.has(`${type}_${i}`)) i += 1;
  return `${type}_${i}`;
}
