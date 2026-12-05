// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/api.ts
import { pydanticArrayDetailText } from "./httpDetail";
import type { Loom, NodeDef } from "./loom";
import type { MarketWindow } from "./backtestConfig";
import type { CandleRow } from "./marketData";

export type RuntimeMode = "offline" | "live" | "none";
export type LlmReachabilityState = "not_configured" | "offline" | "unchecked" | "checking" | "reachable" | "degraded";
export type LlmReachability = {
  state: LlmReachabilityState;
  checked_at: string | null;
  error_type: string | null;
};
export type RuntimeStatus = {
  llm_mode: RuntimeMode;
  model: string | null;
  /**
   * 当前实际在服务 Copilot 元 Agent 的模型 id（live 模式下如 "xopglm52"；
   * offline 回放 / none 未接入时为 null）。可选：后端为增量字段，旧后端/旧
   * mock 没有这个键——消费方（CopilotPanel 出处徽章）按 undefined=未知处理，
   * 不猜、不挂牌。
   */
  copilot_model?: string | null;
  /**
   * Last real provider attempt. Optional for compatibility with an older
   * backend; missing in live mode must be rendered as "not verified", never
   * inferred as reachable.
   */
  llm_reachability?: LlmReachability;
};
export type LiveStartBody = {
  blueprint: Loom;
  inst: string;
  bar: string;
  cash?: number;
  fee_rate?: number;
  poll_ms?: number;
  analysis?: boolean;
  analysis_every?: number;
  context_bars?: number;
  max_bars?: number | null;
  fetch_limit?: number;
  closed_only?: boolean;
  ws_wait_ms?: number;
};

/** 对象形 detail（{error, message?}）→ 人读一行：message 优先，退回稳定 error 码。 */
function objectDetailText(detail: unknown): string | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const d = detail as Record<string, unknown>;
  if (typeof d.message === "string" && d.message.trim()) return d.message;
  if (typeof d.error === "string" && d.error.trim()) return d.error;
  return null;
}

/**
 * 传输层失败（审计 C · error honesty）：后端没起来、DNS/socket 挂了、代理掐断，
 * `fetch` 自己就 reject，此前那个 rejection 原样穿过 j() 传到界面上——于是屏幕上
 * 出现的是**浏览器的**原文（Chrome "Failed to fetch"、Firefox "NetworkError when
 * attempting to fetch resource"）：不同浏览器不同措辞、两种语言下都是英文、且一个字
 * 都没说清发生了什么。这里把它归成一个**有形状**的错误，界面据此说本地化的
 * "连不上后端"，而不是转发一句浏览器方言。
 */
export function isNetworkError(e: unknown): boolean {
  return (e as { kind?: string } | null)?.kind === "network";
}

async function j<T>(r: Promise<Response>): Promise<T> {
  let res: Response;
  try {
    res = await r;
  } catch {
    // 原文刻意不保留：它是浏览器方言（且随浏览器变），调用方要的是"这一类失败"。
    throw Object.assign(new Error("network_unreachable"), { kind: "network" as const });
  }
  if (!res.ok) {
    const body = await res.text();
    // 非 JSON 错误体的兜底此前是 `body || HTTP ${status}`——反向代理的 502/504 会
    // 回一整页 HTML，那整页就成了错误文案。HTML 一律不当消息用（原始 body 仍钉在
    // Error.body 上给再拆器）；status + statusText 才是这种情况下唯一诚实的一行。
    const ct = res.headers.get("content-type") ?? "";
    let message = (ct.includes("html") ? "" : body.slice(0, 300))
      || `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    try {
      const parsed = JSON.parse(body) as { detail?: unknown; message?: unknown; error?: unknown };
      const detail = parsed.detail ?? parsed.message ?? parsed.error;
      if (typeof detail === "string" && detail.trim()) {
        message = detail;
      } else {
        // FastAPI/pydantic field_validator errors (e.g. bad inst, out-of-range
        // max_candles) return an ARRAY detail (list of {loc, msg, type, ...}),
        // not a string — without this, callers like the Backtest 数据 block
        // render a raw JSON blob instead of a readable message (review fix).
        // 审计 W3: implementation now shared with copilot.ts via httpDetail.ts.
        // missing-UI W1：生命周期删除的错误是 detail-wrapped 的**对象**
        // （{"detail":{"error":"preset_immutable"|"builtin_immutable"|"run_active"}}）
        // ——取 message（若有）否则 error 码；原始 body 仍钉在 Error.body 上，
        // sandboxRejectionOf / liveAuthRequiredOf 这类再拆器不受影响。
        message = pydanticArrayDetailText(detail) ?? objectDetailText(detail) ?? message;
      }
    } catch {
      // Keep the raw body only for non-JSON, non-HTML bodies (an HTML error page
      // was already dropped above — `message` then holds the status line).
    }
    throw Object.assign(new Error(message), { status: res.status, body });
  }
  return res.json();
}
export const getNodes = () => j<NodeDef[]>(fetch("/api/nodes"));

// —— 自定义节点（T4「文字→节点」的落地那一发）——
// POST /api/nodes/custom {source} → 沙箱 AST 白名单编译 + **热注册进本进程的
// REGISTRY**。成功 {type, category}；被拒 422 detail {reason, message, lineno}。
// 注册是进程级、跨请求、跨用户可见的（registry.py 的单用户假设），**重启即失效**
// ——面板必须一直挂着那句会话作用域说明，别让作者以为源码存进了什么地方。

/** 沙箱拒绝的结构化理由（SandboxError.to_dict）——机器可读码 + 人读说明 + 行号。 */
export interface SandboxRejection {
  /** 稳定机器码（forbidden_import / exec_error / …）——面板原样显示，不翻译不改写。 */
  reason: string;
  message: string;
  /** 违规 AST 行；后端拿不到时为 null（那就如实不显示行号，不要编一个 0 出来）。 */
  lineno: number | null;
}

export const registerCustomNode = (source: string) =>
  j<{ type: string; category: string }>(fetch("/api/nodes/custom", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ source }),
  }));

/**
 * 从 registerCustomNode 抛出的错误里取沙箱拒绝详情（不是沙箱拒绝就返回 null，
 * 由调用方按普通错误显示）。j() 遇到对象型 detail 时保留原始 body，这里再解一次。
 * pydantic 的字段校验错误 detail 是**数组**——那不是沙箱的判词，明确排除。
 */
export function sandboxRejectionOf(err: unknown): SandboxRejection | null {
  const e = err as { status?: number; body?: string } | null;
  if (!e || e.status !== 422 || !e.body) return null;
  let detail: unknown;
  try { detail = (JSON.parse(e.body) as { detail?: unknown }).detail; } catch { return null; }
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const d = detail as Record<string, unknown>;
  if (typeof d.message !== "string" && typeof d.reason !== "string") return null;
  return {
    reason: typeof d.reason === "string" ? d.reason : "rejected",
    message: typeof d.message === "string" ? d.message : "",
    lineno: typeof d.lineno === "number" ? d.lineno : null,
  };
}

/**
 * 从抛出的错误里取**稳定机器码**（detail.error），没有就返回 null。
 * 与 sandboxRejectionOf / liveAuthRequiredOf 同族：j() 把 detail 里的人读
 * message 提成 Error.message（那是给兜底显示用的英文散文），原始 body 原样钉在
 * 错误上，稳定码只能从这里再解一次。
 *
 * review fold 3：UI 分支必须比对**码**，绝不能比对 message——后端的对象型 detail
 * 同时带 error 与 message（{"error":"preset_immutable","message":"blueprint … is a
 * bundled preset; …"}），j() 优先取 message，于是任何 `errorText(err) === "<码>"`
 * 的比较永远为假，本地化分支变成死代码、zh 界面吐英文散文。
 * 覆盖本轮三个删除码：preset_immutable / builtin_immutable / run_active。
 */
export function errorCodeOf(err: unknown): string | null {
  const e = err as { body?: string } | null;
  if (!e?.body) return null;
  let detail: unknown;
  try { detail = (JSON.parse(e.body) as { detail?: unknown }).detail; } catch { return null; }
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const code = (detail as Record<string, unknown>).error;
  return typeof code === "string" && code ? code : null;
}

export const getStatus = () =>
  j<RuntimeStatus>(fetch("/api/status"));
export const setRuntimeMode = (mode: RuntimeMode) =>
  j<RuntimeStatus>(fetch("/api/runtime-mode", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode }) }));
export const compileLoom = (blueprint: Loom, bar = "1m") =>
  j<{ ok: boolean; errors: { code: string; message: string; node_id?: string; port?: string; fix_hint?: string }[];
      certificate: Record<string, unknown> | null; order: string[];
      // ③ 非致命一致性提示（如 WARMUP_WINDOW：窗口参数 < 节点预热期）——编译照过
      warnings?: { code: string; message: string; node_id?: string; fix_hint?: string }[] }>(
    fetch("/api/compile", { method: "POST", headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({ blueprint, bar }) }));
export const listBlueprints = () =>
  j<{ id: string; name: string; meta: Record<string, unknown>; source: string }[]>(fetch("/api/blueprints"));
export const getBlueprint = (id: string) => j<Loom>(fetch(`/api/blueprints/${id}`));
export const saveBlueprint = (blueprint: Loom) =>
  j<{ id: string }>(fetch("/api/blueprints", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ blueprint }) }));
export const startRun = (body: Record<string, unknown>) =>
  j<{ run_id: string }>(fetch("/api/runs", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
export const startLive = (body: LiveStartBody) =>
  j<{ session_id: string; run_id: string }>(fetch("/api/live", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
export const fetchLiveCandles = (inst: string, bar: string, limit = 120) => {
  const q = new URLSearchParams();
  q.set("inst", inst);
  q.set("bar", bar);
  q.set("limit", String(limit));
  return j<{ ts: number; open: number; high: number; low: number; close: number; volume: number; confirmed?: boolean }[]>(
    fetch(`/api/live/preview-candles?${q.toString()}`));
};
export const stopLive = (sessionId: string) =>
  j<{ session_id: string; status: string }>(
    fetch(`/api/live/${sessionId}/stop`, { method: "POST" }));
/**
 * GET /api/runs/{id} 的已知字段。索引签名保留（响应还带 report/summary 等自由载荷），
 * 但**冻结蓝图**必须有名有姓：Agent Desk 的续跑路径要靠它把运行中会话展示在它真正
 * 在跑的那张图上，此前只能穿过 `any` 去摸，摸错了编译器一个字都不会说。
 */
export interface RunDetail {
  run_id?: string;
  status?: string;
  blueprint_id?: string | null;
  /** start 时随 run 落库的那份图；legacy/脏行被后端降级成 null。 */
  blueprint?: Loom | null;
  params?: Record<string, any>;
  [k: string]: any;
}
export const getRun = (id: string) => j<RunDetail>(fetch(`/api/runs/${id}`));
export const listRuns = () => j<Record<string, any>[]>(fetch("/api/runs"));
// —— 生命周期删除（missing-UI W1，后端 aab0eb3 落地契约）——响应回显被删的 id
//（不是布尔）；错误全部 detail-wrapped（{"detail":{"error":"run_active"|
// "preset_immutable"|"builtin_immutable"}}），j() 的 objectDetailText 把 error 码
// 提成 Error.message，调用方按 message/status 如实分流显示。
export const deleteRun = (runId: string) =>
  j<{ deleted: string; recording_removed: boolean }>(
    fetch(`/api/runs/${runId}`, { method: "DELETE" }));
// —— 批量清理（missing-UI W2，后端 aab0eb3）——POST /api/runs/prune
// {"statuses": [...]}。白名单是后端 RunsPruneIn 的 Literal（failed | interrupted）
// ——completed/stopped/halted 是带报告的证据行，running 是活体，都只能走逐个
// DELETE /api/runs/{id} 的知情路径。类型在这里就把白名单钉死，越界的调用点编译期
// 即报错，而不是等后端 422。空数组同样被后端拒（min_length=1）。
export type PrunableRunStatus = "failed" | "interrupted";
export const pruneRuns = (statuses: PrunableRunStatus[]) =>
  j<{ deleted_count: number }>(fetch("/api/runs/prune", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ statuses }) }));
export const deleteBlueprint = (blueprintId: string) =>
  j<{ deleted: string }>(fetch(`/api/blueprints/${blueprintId}`, { method: "DELETE" }));
/** 注销热注册的自定义节点；删除后同一 type 可经既有 POST /api/nodes/custom 重新注册。 */
export const deleteCustomNode = (type: string) =>
  j<{ deleted: string }>(
    fetch(`/api/nodes/custom/${encodeURIComponent(type)}`, { method: "DELETE" }));
export const labelRun = (id: string, label: string) =>
  j<{ ok: boolean }>(fetch(`/api/runs/${id}/label`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ label }) }));
export const getMarketCatalog = () =>
  j<MarketWindow[]>(fetch("/api/market/catalog"));
// F-Task 2: 数据 block — OKX historical backfill + CSV import (backend
// contract, F-Task 1). `MarketFetchBody`/`MarketImportBody` mirror the
// backend's MarketFetchIn/MarketImportIn (schemas.py); candles use the wire
// shape's `vol` (not `volume` — the backend maps that at insert time).
export type MarketFetchBody = { inst: string; bar: string; max_candles?: number; end_ms?: number };
export type MarketFetchResult = { inserted: number; start_ms: number | null; end_ms: number | null };
export const fetchMarketData = (body: MarketFetchBody) =>
  j<MarketFetchResult>(fetch("/api/market/fetch", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
export type MarketImportBody = { inst: string; bar: string; candles: CandleRow[] };
export const importMarketData = (body: MarketImportBody) =>
  j<{ inserted: number }>(fetch("/api/market/import", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
// W3: dataset management — exact stored datasets (no derived windows) and
// per-(inst,bar) delete. 404/422 travel as string `detail`, which j() already
// surfaces as a readable Error message for the 数据 block's inline error line.
export type MarketDataset = { inst: string; bar: string; count: number; start_ms: number; end_ms: number };
export const listMarketDatasets = () =>
  j<{ datasets: MarketDataset[] }>(fetch("/api/market/datasets"));
export const deleteMarketDataset = (inst: string, bar: string) =>
  j<{ deleted: number }>(fetch("/api/market/delete", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ inst, bar }) }));
export const getCandles = (
  inst: string,
  bar: string,
  opts: number | { start?: number; end?: number; limit?: number } = 5000,
) => {
  const limit = typeof opts === "number" ? opts : opts.limit ?? 5000;
  const q = new URLSearchParams();
  q.set("inst", inst);
  q.set("bar", bar);
  q.set("limit", String(limit));
  if (typeof opts !== "number" && opts.start !== undefined) q.set("start", String(opts.start));
  if (typeof opts !== "number" && opts.end !== undefined) q.set("end", String(opts.end));
  return j<{ ts: number; open: number; high: number; low: number; close: number; volume: number; confirmed?: boolean }[]>(
    fetch(`/api/market/candles?${q.toString()}`));
};
export const getTrace = (runId: string, nodeId?: string, eventIdx?: number, limit = 200) => {
  const q = new URLSearchParams();
  if (nodeId) q.set("node_id", nodeId);
  if (eventIdx !== undefined) q.set("event_idx", String(eventIdx));
  q.set("limit", String(limit));
  return j<Record<string, any>[]>(fetch(`/api/runs/${runId}/trace?${q}`));
};
export const getLiveAnalysis = (sessionId: string, limit = 200) =>
  j<Record<string, any>[]>(fetch(`/api/live/${sessionId}/analysis?limit=${limit}`));

// —— T6：记忆与知识的可见性（经验库 / 内置 BM25 语料）——
// 这两个子系统此前只在 run trace 的侧影里出现过（"记忆: 已启用" 一枚徽章、几张
// 引用 chip）——库里到底躺着哪些教训、引用背后是哪一段原文，全靠信。这组端点把
// 它们端上台面。**契约纪律：后端给什么就渲染什么**——行里多出来的键照显示，
// 统计口径按后端 aggregate() 原样呈现（前端一律不二次推算命中率）。

/**
 * 一个经验库文件（默认库 + 蓝图里钉过路径的那些）。
 * **顺序即契约**：默认库排在最前（见 pickDefaultExperienceDb）——没有标志位字段，
 * 也不要在这里补一个后端并不发的 `default`。
 */
export interface ExperienceDb {
  /** 选择器的 value，也是 lessons/stats 的 `db` 参数。 */
  id: string;
  /** 落盘路径（如 data/experience.sqlite）——如实显示，让人知道在读哪个文件。 */
  file: string;
  /** 库内教训条数。 */
  lessons: number;
}

/**
 * 一条教训行。已知键写成契约（渲染重点），但**行是开放的**——后端加了新的预测
 * 字段，UI 走 lessonExtras 原样端出来，而不是悄悄丢掉。
 */
export type ExperienceLesson = Record<string, unknown> & {
  bucket?: string;
  trade_key?: string;
  ts?: number | null;
  outcome?: string;
  pnl?: number;
  lesson?: string;
  config_summary?: string;
  pred_dir?: string | null;
};

export const listExperienceDbs = () =>
  j<{ dbs: ExperienceDb[] }>(fetch("/api/experience/dbs"));

/** 按库 + 桶取教训。`bucket` 省略 = 全部桶（后端不加 WHERE）。 */
export const listExperienceLessons = (
  opts: { db?: string; bucket?: string; limit?: number } = {},
) => {
  const q = new URLSearchParams();
  if (opts.db) q.set("db", opts.db);
  if (opts.bucket) q.set("bucket", opts.bucket);
  if (opts.limit !== undefined) q.set("limit", String(opts.limit));
  const qs = q.toString();
  return j<{ lessons: ExperienceLesson[] }>(
    fetch(`/api/experience/lessons${qs ? `?${qs}` : ""}`));
};

/**
 * 经验库聚合统计（ExperienceStore.aggregate 的输出，形状由后端说了算）。
 * 刻意留成 `unknown`：前端只做**忠实展开**（lib/memory 的 statCells），
 * 不把它塞进一个自己发明的 typed 形状里——那等于替后端决定口径。
 */
export const getExperienceStats = (db?: string) => {
  const q = new URLSearchParams();
  if (db) q.set("db", db);
  const qs = q.toString();
  return j<unknown>(fetch(`/api/experience/stats${qs ? `?${qs}` : ""}`));
};

/** 语料清单条目：标题 + 预览 + 字符数（正文另取，避免清单一次拖回整份语料）。 */
export interface KnowledgeDocSummary {
  id: string; title: string; chars: number; preview: string;
}
/** 一份语料全文。`id` 与引用 chip 携带的 doc_id 是同一把钥匙。 */
export interface KnowledgeDoc { id: string; title: string; text: string }

export const listKnowledgeDocs = () =>
  j<{ docs: KnowledgeDocSummary[] }>(fetch("/api/knowledge/docs"));
export const getKnowledgeDoc = (id: string) =>
  j<KnowledgeDoc>(fetch(`/api/knowledge/docs/${encodeURIComponent(id)}`));

// —— Eval / Evolve 端点（D4-T6，全 POST，返回对应 to_dict JSON，无 envelope）——
import type { LadderReport, Board, AblationReport, Scorecard, Genealogy } from "./eval";

const post = <T>(url: string, body: Record<string, unknown>) =>
  j<T>(fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(body) }));

/** 保真度阶梯：从一个已完成 run 取 fills+candles 重放（零 LLM）。 */
export const evalFidelity = (runId: string, opts: Record<string, unknown> = {}) =>
  post<LadderReport>("/api/eval/fidelity", { run_id: runId, ...opts });

/**
 * 排行榜请求体。Package 3 增量：`valid_start_ms`/`valid_end_ms`——
 * EvalLeaderboardIn 早就有这两个字段，只是此前没有任何 UI 喂过它们（排行榜永远
 * ranking_window=train_only、generalization_gap=null）。交集式写法（Record 之上加
 * 具名可选键）保持既有 `Record<string, unknown>` 调用点原样可用，只把新键写成契约。
 */
export type EvalLeaderboardBody = Record<string, unknown> & {
  valid_start_ms?: number;
  valid_end_ms?: number;
};

/** 基线排行榜：三基线 + 可选指定蓝图，同窗对比（配对时附带验证窗）。 */
export const evalLeaderboard = (body: EvalLeaderboardBody) =>
  post<Board>("/api/eval/leaderboard", body);

// —— 授权实时评估（authorized live evaluation）——
// LIVE 模式下需要真配额的评估（消融三臂 / 进化变异算子）不再直接开跑，也不再一句
// "live 模式不允许"了事：后端先返回 **409 + 一张报价单**，前端如实展示成本估算，
// 用户签字（authorize_live: true）后才真烧配额。这是唯一让"离线录制"以外的路径
// 也能诚实产出实时证据的入口——把它做成 window.confirm 那种一句话弹窗，等于把一份
// 带区间的报价压成一行谎。

/** 估算区间：后端给的是下界/上界，前端**照区间显示**，不许自己取中位数冒充点估。 */
export interface LiveCostRange { floor: number; ceiling: number }

/**
 * 后端估算器对"这一发要花多少"的口径。字段名以后端 estimate 为准，前端不做任何
 * 二次推算（尤其不许拿 llm_calls × 某个自编的 token/call 去补 est_input_tokens）。
 */
export interface LiveCostEstimate {
  /** 预计 LLM 调用次数——**哪些臂走缓存不计费**由后端算进这个数并写在 basis 里。 */
  llm_calls: number;
  /** null = 成本证书不完整，后端拒绝估 token；前端必须如实说"无法估算"。 */
  est_input_tokens: LiveCostRange | null;
  /** 墙钟秒区间——分钟到小时级都可能，长跑提示行据此写。 */
  est_wall_seconds: LiveCostRange;
  /** 估算依据（后端字符串）——原样显示，不翻译、不改写、不概括。 */
  basis: string;
}

/** 409 的结构化 detail：这不是错误，是一张待签的报价单。 */
export interface LiveAuthRequired { message: string; estimate: LiveCostEstimate }

function rangeOf(v: unknown): LiveCostRange | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  return typeof r.floor === "number" && typeof r.ceiling === "number"
    ? { floor: r.floor, ceiling: r.ceiling } : null;
}

/** estimate 的宽容解析：缺 est_wall_seconds/basis 也照收（区间置 null，由 UI 如实留白）。 */
export function costEstimateOf(v: unknown): LiveCostEstimate | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const e = v as Record<string, unknown>;
  if (typeof e.llm_calls !== "number") return null;
  return {
    llm_calls: e.llm_calls,
    est_input_tokens: rangeOf(e.est_input_tokens),
    // 后端契约里 est_wall_seconds 必给；万一缺了就退成 0~0，UI 会照实显示而不是编。
    est_wall_seconds: rangeOf(e.est_wall_seconds) ?? { floor: 0, ceiling: 0 },
    basis: typeof e.basis === "string" ? e.basis : "",
  };
}

/**
 * 从抛出的错误里取"需要授权"的报价单（不是这种 409 就返回 null，由调用方按普通
 * 错误显示）。与 sandboxRejectionOf 同族：j() 遇到对象型 detail 时保留原始 body，
 * 这里再解一次。detail 是**数组**（pydantic 字段校验）时明确排除。
 */
export function liveAuthRequiredOf(err: unknown): LiveAuthRequired | null {
  const e = err as { status?: number; body?: string } | null;
  if (!e || e.status !== 409 || !e.body) return null;
  let detail: unknown;
  try { detail = (JSON.parse(e.body) as { detail?: unknown }).detail; } catch { return null; }
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const d = detail as Record<string, unknown>;
  if (d.error !== "authorization_required") return null;
  const estimate = costEstimateOf(d.estimate);
  // 没有 estimate 的 409 不算报价单：没有数字就没有知情同意，退回普通错误显示。
  if (!estimate) return null;
  return { message: typeof d.message === "string" ? d.message : "", estimate };
}

/**
 * 消融/进化请求体：`authorize_live` 是用户签字那一位（缺省=未授权，LIVE 下会 409）。
 * `quoted_llm_calls` 回显用户**看着签字的那个数**——数据在此期间变了（窗口里多了
 * 棒子、证书变了）导致重新估算时，后端据此再开一张 409 报价单，而不是照着一份已经
 * 过期的同意直接烧下去。可选：旧后端忽略这个键，行为与不带时相同。
 */
export type LiveAuthorizableBody = Record<string, unknown> & {
  authorize_live?: boolean;
  quoted_llm_calls?: number;
};

/** 委员会消融三臂：full / no_risk_officer / no_rag（LLM 蓝图须 offline 或已授权）。 */
export const evalAblation = (body: LiveAuthorizableBody) =>
  post<AblationReport>("/api/eval/ablation", body);

/**
 * 记分卡请求体。Package 3 增量：`valid_report`——EvalScorecardIn 一直接受它，
 * 但没有 UI 送过，于是每一张记分卡都被封在样本内（composite ≤ 61.25 +
 * in_sample_only）。带上它，后端才会真算 valid_performance / generalization，
 * evidence_coverage.valid_window 才会翻 ✓。
 * `train_report` 永远是**训练段**的报告——两者交换等于把泛化算反。
 */
export type EvalScorecardBody = Record<string, unknown> & {
  train_report?: unknown;
  valid_report?: unknown;
};

/** 蓝图记分卡：把已算好的证据碎片拼成权威综合分（评分实现只在后端）。 */
export const evalScorecard = (body: EvalScorecardBody) =>
  post<Scorecard>("/api/eval/scorecard", body);

/** 进化实验室：LLM 变异算子 + 编译守门 + 谱系树（规模硬锁定）。 */
export const evolve = (body: LiveAuthorizableBody) =>
  post<Genealogy>("/api/evolve", body);

// —— 录制库概览（missing-UI W3，后端 aab0eb3）——
// GET /api/recordings/summary → {total, by_model, db_path_basename}。整个"离线零
// 配额"的说法都靠这个库兜底，而它此前在 UI 上一个字都没有：库里到底躺着多少条、
// 是哪几个模型录的、读的是哪个文件，全靠信。
//
// 路径来源封闭在后端（请求不带任何路径），库缺席/不可读/无表一律诚实返回
// {total: 0, by_model: {}}——**不是错误**，是"这台机器上没有录制库"，UI 照此说。

/** 录制库概览。`db_path_basename` 只是文件名（后端刻意不回传全路径）。 */
export interface RecordingsSummary {
  total: number;
  by_model: Record<string, number>;
  db_path_basename: string;
}

export const getRecordingsSummary = () =>
  j<RecordingsSummary>(fetch("/api/recordings/summary"));
