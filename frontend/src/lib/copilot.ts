// frontend/src/lib/copilot.ts —— Copilot 元 Agent API 调用（D3 Task 9）
// 后端契约见 api/app.py + copilot/blueprint.py：
//   POST /api/copilot/blueprint  {nl}                 -> {loom, notes}
//   POST /api/copilot/explain    {blueprint, lang?}   -> {explanation}
//   POST /api/copilot/optimize   {blueprint, report}  -> {loom, diff, notes}
// 失败（生成不出可编译图 / 无 LLM 客户端）→ 非 2xx，j() 抛带 status/body 的 Error。
//
// 流式（Copilot 直播）：同样的请求体，另两条 NDJSON 路由
//   POST /api/copilot/blueprint/stream
//   POST /api/copilot/optimize/stream
//   POST /api/copilot/node/stream        （T4「文字→节点」草稿；done 带 source/type/category）
// 一行一个 JSON：过程事件（attempt/compiling/compile_failed/bad_json/compiled）+
// 一个终止事件（done 带最终 payload / error 带 message）。一次生成可能跑 30~60 秒，
// 此前 UI 只有一个"思考中…"，用户无从判断是在重试、在编译，还是已经死了。
import { pydanticArrayDetailText } from "./httpDetail";
import type { Loom, LoomEdge, LoomNode } from "./loom";

async function j<T>(r: Promise<Response>): Promise<T> {
  const res = await r;
  if (!res.ok)
    throw Object.assign(new Error(`HTTP ${res.status}`),
      { status: res.status, body: await res.text() });
  return res.json();
}

// 裁定 F·id17（option A）：`signal` 从这里一路通到 fetch。此前 post 完全没有中断
// 通道，于是 explain 一旦打在一个被限流的 provider 上（llm/retry.py 的 TRANSIENT_WAITS
// 退避阶梯自陈"约 12 分钟"），整个 Copilot 面板被那把共享 busy 锁钉死，三个按钮全灰。
// 与 S2 的流式取消同一姿态、同一诚实边界：断开的只是**客户端的等待**——服务端这次
// 生成会自行跑完（实时模式下照常消耗配额），客户端不应用任何结果。这句话已经写在
// t("copilotCancelled") 里，取消 explain 复用的就是它，不另造一句更软的说法。
function post<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return j<T>(fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  }));
}

// 后端 diff_blueprints 的结构化 diff（copilot/blueprint.py::diff_blueprints）。
export interface LoomDiff {
  added: LoomNode[];
  removed: LoomNode[];
  changed: { id: string; before: LoomNode; after: LoomNode }[];
  added_edges: LoomEdge[];
  removed_edges: LoomEdge[];
}

export interface BlueprintResult {
  loom: Loom;
  /** 每次尝试一行的自修复轨迹（"attempt 1: compile failed -> […] FIX: …" / "attempt 2: compiled OK (6 nodes)"）。 */
  notes: string[];
}
export interface OptimizeResult {
  loom: Loom;
  diff: LoomDiff;
  notes: string[];
}

/** explain 的输出语言（后端可选参数，缺省 en）。 */
export type CopilotLang = "en" | "zh";

// lang 不传 = 后端缺省 en（旧行为）；传 zh 时后端用中文写解释。
// blueprint/optimize 的非流式孪生路由后端仍然保留（API 稳定性），但前端一律走流式，
// 所以这里不再留下没人调用的包装函数——只有 explain 还是一发一收。
// signal（裁定 F·id17）：explain 无流可断，但**等待**可断——中断后 fetch 抛
// AbortError，调用方按 ctrl.signal.aborted 分流（取消不是错误，不渲染红字）。
export const postExplain = (blueprint: Loom, lang?: CopilotLang, signal?: AbortSignal) =>
  post<{ explanation: string }>("/api/copilot/explain",
                                lang ? { blueprint, lang } : { blueprint }, signal);

// —— NDJSON 流式进度 ——

/**
 * 过程事件（非终止）：一次 attempt 的四拍——调模型 / 编译 / 编译失败或解析失败 / 通过。
 * 蓝图流与节点流（/api/copilot/node/stream）共用这一套词汇，只有两处载荷不同：
 *   bad_json（回复不是合法 JSON）↔ bad_source（回复不是合法节点源码）
 *   compiled.nodes（编出几个节点）↔ compiled.type（编出哪个节点 type）
 * 故 compiled 的两个字段各自可选——消费方按"哪个在就报哪个"渲染，不填 undefined。
 */
export type CopilotProgress =
  | { event: "attempt"; attempt: number }
  | { event: "compiling"; attempt: number }
  | { event: "compile_failed"; attempt: number; detail: string }
  | { event: "bad_json"; attempt: number }
  | { event: "bad_source"; attempt: number }
  | { event: "compiled"; attempt: number; nodes?: number; type?: string };

/**
 * 终止事件：done 带最终 payload（blueprint 的 loom/notes、optimize 再多一个 diff）；
 * error 帧则是后端把同步路径的结构化报错原样搬进了流——除了 message 还带 error 码和
 * hint（offline_replay_miss / llm_connection_failed 这两类恰恰都有 hint）。
 */
export type CopilotStreamEvent =
  | CopilotProgress
  | ({ event: "done" } & Record<string, unknown>)
  | { event: "error"; message: string; error?: string; hint?: string };

export type CopilotProgressHandler = (p: CopilotProgress) => void;

/** 流走完了却没见到 done/error——如实说，不假装成功也不假装某个具体错误。 */
export const STREAM_ENDED_EARLY = "stream ended unexpectedly";

function parseLine(line: string): CopilotStreamEvent | null {
  const s = line.trim();
  if (!s) return null;   // 空行/收尾多余的 \n：NDJSON 里没有意义，跳过
  try {
    return JSON.parse(s) as CopilotStreamEvent;
  } catch {
    // 坏行不能静默丢：丢了就等于把后端的一次发言吞掉，用户看到的进度会缺一拍。
    throw new Error(`malformed stream line: ${s.slice(0, 120)}`);
  }
}

/**
 * 增量切帧器：喂进解码后的文本块，吐出本块里已经完整的行。
 * 关键在于跨块缓冲——一个 JSON 对象被 TCP 切成两块是常态，按块 JSON.parse 必炸。
 */
export function makeNdjsonFramer() {
  let buf = "";
  return {
    /** 喂一块文本 → 本块内闭合的所有事件（残行留在缓冲里）。 */
    push(chunk: string): CopilotStreamEvent[] {
      buf += chunk;
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";           // 最后一段没见到 \n = 残行，留到下一块
      return parts.map(parseLine).filter((e): e is CopilotStreamEvent => e !== null);
    },
    /**
     * 流关闭时收尾：容忍最后一行没有换行符（后端 flush 完直接关连接是合法的）。
     * 但缓冲里剩下的是半个 JSON 对象时不能报"报文损坏"——那是连接被切断的形状，
     * 不是后端写了坏行。这里静静丢掉残渣，让消费方按"提前断流"定性（push 里的
     * 坏行——带换行符、写完整了却解析不了——仍然照吵不误）。
     */
    flush(): CopilotStreamEvent[] {
      const rest = buf;
      buf = "";
      try {
        const e = parseLine(rest);
        return e ? [e] : [];
      } catch { return []; }
    },
  };
}

/**
 * 纯函数切帧（不碰 fetch）：把一串任意切分的文本块还原成事件序列。
 * 流式代码最容易错的就是这一层，所以把它单独拎出来做可测的缝。
 */
export function parseNdjsonChunks(chunks: Iterable<string>): CopilotStreamEvent[] {
  const framer = makeNdjsonFramer();
  const out: CopilotStreamEvent[] = [];
  for (const c of chunks) out.push(...framer.push(c));
  out.push(...framer.flush());
  return out;
}

async function streamNdjson<T>(url: string, body: unknown,
                               onProgress?: CopilotProgressHandler,
                               signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  // 非 2xx 与 j() 同形（status + body），面板的 errText 才认得出后端的结构化报错。
  if (!res.ok)
    throw Object.assign(new Error(`HTTP ${res.status}`),
      { status: res.status, body: await res.text() });
  if (!res.body) throw new Error(`${STREAM_ENDED_EARLY} (no response body)`);

  const reader = res.body.getReader();
  // 取消（S2）：fetch 的 signal 只覆盖"响应还没回来"的窗口；正在读流时要靠
  // reader.cancel() 让挂起的 read() 立刻收尾（resolve {done:true}），随后统一以
  // AbortError 拒绝。服务端线程会自行把这次生成跑完并丢弃——客户端不应用任何结果。
  const onAbort = () => { void reader.cancel().catch(() => { /* 已关闭无所谓 */ }); };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const decoder = new TextDecoder();
  const framer = makeNdjsonFramer();
  let result: T | undefined;
  let failure: Error | undefined;

  // 见到终止事件即收工（返回 true）；此后同一批里剩下的事件不再上报——终止之后
  // 还播进度就是在骗人。
  const take = (events: CopilotStreamEvent[]): boolean => {
    for (const ev of events) {
      if (ev.event === "done") {
        const { event: _drop, ...payload } = ev as Record<string, unknown> & { event: string };
        result = payload as T;
        return true;
      }
      if (ev.event === "error") {
        // 整帧塞进 .body：面板的 errText 认的就是这个形状（detail.error / message /
        // hint），于是流式失败与同步 4xx 渲染成同一句话。只留 message 会把
        // offline_replay_miss 那句"切到 Live 模式，或录下这条 prompt"的指路弄丢——
        // 而同一个面板里没改成流式的 Explain 仍然会把它显示出来，一眼就是两套嘴脸。
        failure = Object.assign(new Error(String(ev.message ?? "copilot stream failed")),
                                { body: JSON.stringify(ev) });
        return true;
      }
      // 观察者抛异常不该把后端已经跑完的一次生成掀翻（对齐后端 _emitter 的护甲）：
      // UI 侧的画线失败是 UI 的事，流照读，done 照兑现。
      try { onProgress?.(ev); } catch { /* 直播掉一行，总好过整次生成作废 */ }
    }
    return false;
  };

  try {
    let settled = false;
    while (!settled) {
      const { value, done } = await reader.read();
      if (done) {
        // decode() 无参 = 冲掉可能残留的半个多字节字符，再收尾最后一行。
        settled = take([...framer.push(decoder.decode()), ...framer.flush()]);
        break;
      }
      settled = take(framer.push(decoder.decode(value, { stream: true })));
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try { await reader.cancel(); } catch { /* 已关闭的流 cancel 失败无所谓 */ }
  }

  // 取消赢过一切定性：哪怕流恰好在 abort 前后凑齐了 done/error，用户已经撤回等待，
  // 结果不兑现（面板据 AbortError/signal.aborted 判"取消"，不当故障渲染）。
  if (signal?.aborted) throw new DOMException("copilot stream aborted", "AbortError");
  if (failure) throw failure;
  if (result === undefined) throw new Error(STREAM_ENDED_EARLY);
  return result;
}

export const streamCopilotBlueprint = (nl: string, onProgress?: CopilotProgressHandler,
                                       signal?: AbortSignal) =>
  streamNdjson<BlueprintResult>("/api/copilot/blueprint/stream", { nl }, onProgress, signal);

export const streamOptimize = (blueprint: Loom, report?: Record<string, unknown>,
                               onProgress?: CopilotProgressHandler, signal?: AbortSignal) =>
  streamNdjson<OptimizeResult>("/api/copilot/optimize/stream",
                               { blueprint, report: report ?? {} }, onProgress, signal);

/**
 * 「文字→节点」草稿（T4）：POST /api/copilot/node/stream {nl} → 同一套 NDJSON 词汇，
 * 终止 done 带 {source, type, category, notes}。
 * **起草不等于注册**——后端只是编出一段源码并声明它自称的 type/category；真正让它
 * 进注册表的是随后那一发 POST /api/nodes/custom（沙箱把关，见 api.registerCustomNode）。
 */
export interface NodeDraftResult {
  /** 可编译的节点源码（前端把它灌进可编辑的编辑器——作者有最终决定权）。 */
  source: string;
  /** 草稿自称的 type/category（起草阶段的说法，注册响应才是权威）。 */
  type: string;
  category: string;
  notes: string[];
}

export const streamCopilotNode = (nl: string, onProgress?: CopilotProgressHandler,
                                  signal?: AbortSignal) =>
  streamNdjson<NodeDraftResult>("/api/copilot/node/stream", { nl }, onProgress, signal);

/**
 * Copilot 家族的异常 → 一行人读文字（蓝图/优化/节点作者三块面板共用一份）。
 * 为什么不用 runError.errorText：那一支只读 Error.message，够用是因为 api.ts 的 j()
 * 已经替它拆过结构化 detail；而流式路径把整帧 error 原样塞进 `.body`（见 streamNdjson
 * 的注释——正是为了不丢 error 码与 hint），得在这里再拆一次。少拆这一次，
 * offline_replay_miss 那句"切到 Live 模式，或录下这条 prompt"的指路就没了。
 */
export function copilotErrorText(e: unknown): string {
  const body = e && typeof e === "object" ? (e as { body?: string }).body : undefined;
  if (body) {
    try {
      const parsed = JSON.parse(body);
      const detail = parsed.detail ?? parsed;
      if (typeof detail === "string") return detail;
      // 审计 W3（contract-mismatch）：pydantic 字段校验的 422 detail 是**数组**
      //（[{loc,msg,type},…]）——此前只拆了 string/object 两种形状，数组落进下面的
      // JSON.stringify 兜底，面板渲染原始校验 blob。api.ts 的 j() 早修过这一例，
      // 这里复用同一份实现（pydanticArrayDetailText），不再各自 fork。
      const arrayDetail = pydanticArrayDetailText(detail);
      if (arrayDetail) return arrayDetail;
      const parts: string[] = [];
      if (detail.error) parts.push(`[${detail.error}]`);
      if (detail.message) parts.push(String(detail.message));
      if (detail.hint) parts.push(`Hint: ${detail.hint}`);
      return parts.length ? parts.join(" ") : JSON.stringify(detail);
    } catch { return body; }
  }
  return e instanceof Error ? e.message : String(e);
}

// —— 前端侧 diff 计算（对比 before/after 两个 loom）——
// 后端 optimize 已返回 diff；blueprint 生成走的是"空画布→新图"，前端复用同一算法
// 对比"当前画布 loom"与"新生成 loom"，让用户看到将新增/删除/改动什么再决定应用。
// 语义与后端 diff_blueprints 对齐（节点 by id，改动 = type 或 params 不同；边 by from/to/feedback）。
type DiffKind = "added" | "removed" | "changed";

function edgeKey(e: LoomEdge): string {
  return `${e.from}|${e.to}|${e.feedback ? 1 : 0}`;
}

export interface ComputedDiff {
  /** node id -> diff 类别（供画布高亮：added 绿 / removed 红 / changed 黄）。 */
  nodeKind: Record<string, DiffKind>;
  addedEdges: Set<string>;   // edgeKey 集合
  removedEdges: Set<string>;
  counts: { added: number; removed: number; changed: number;
            addedEdges: number; removedEdges: number };
}

export function computeDiff(before: Loom, after: Loom): ComputedDiff {
  const beforeNodes = new Map(before.nodes.map((n) => [n.id, n]));
  const afterNodes = new Map(after.nodes.map((n) => [n.id, n]));
  const nodeKind: Record<string, DiffKind> = {};

  for (const id of afterNodes.keys())
    if (!beforeNodes.has(id)) nodeKind[id] = "added";
  for (const id of beforeNodes.keys())
    if (!afterNodes.has(id)) nodeKind[id] = "removed";
  for (const id of afterNodes.keys()) {
    const b = beforeNodes.get(id);
    const a = afterNodes.get(id);
    if (!b || !a) continue;
    if (b.type !== a.type || JSON.stringify(b.params) !== JSON.stringify(a.params))
      nodeKind[id] = "changed";
  }

  const beforeEdges = new Set(before.edges.map(edgeKey));
  const afterEdges = new Set(after.edges.map(edgeKey));
  const addedEdges = new Set([...afterEdges].filter((k) => !beforeEdges.has(k)));
  const removedEdges = new Set([...beforeEdges].filter((k) => !afterEdges.has(k)));

  const kinds = Object.values(nodeKind);
  return {
    nodeKind, addedEdges, removedEdges,
    counts: {
      added: kinds.filter((k) => k === "added").length,
      removed: kinds.filter((k) => k === "removed").length,
      changed: kinds.filter((k) => k === "changed").length,
      addedEdges: addedEdges.size,
      removedEdges: removedEdges.size,
    },
  };
}
