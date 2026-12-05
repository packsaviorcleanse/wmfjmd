// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/eval.ts —— Eval/Evolve 端点响应的 TS 类型 + 纯解析辅助（D4-T7）
//
// 每个类型逐字段镜像后端 to_dict()（backend/alphaloom/eval/*.py + evolve/lab.py）——
// 字段名对不上就是纸面功能（D3-T10 教训）。诚实要求：负值/缺证据/垫底原样承载，
// 不在类型层美化。纯解析函数无副作用，可单测。

// ── 保真度阶梯 fidelity.py::LadderReport.to_dict ──────────────────────────
// { levels: [{level, net_pnl, max_dd, num_trades, profit_factor(inf→null)}],
//   optimism_gap: L0_pnl - L3_pnl }
export interface LadderLevel {
  level: string;               // "L0" | "L1" | "L2" | "L3"
  net_pnl: number;
  max_dd: number;
  num_trades: number;
  profit_factor: number | null;  // inf → null（to_dict 已转）
}
export interface LadderReport {
  levels: LadderLevel[];
  optimism_gap: number;        // ≥0；越大回测越乐观
}

// ── 基线排行榜 leaderboard.py::Board.to_dict ─────────────────────────────
// { rows: [{name, kind, net_pnl, return_pct, max_dd, win_rate, num_trades,
//           generalization_gap(null), in_sample_only}], sort_key, ranking_window }
export interface BoardRow {
  name: string;
  kind: string;                // "blueprint" | "baseline"
  net_pnl: number;
  return_pct: number;
  max_dd: number;
  win_rate: number;
  num_trades: number;
  generalization_gap: number | null;  // train - valid（无 valid = null）
  in_sample_only: boolean;
  // —— 行证据（missing-UI B，后端 aab0eb3）——
  // 排序窗**那一份报告自己的**权益曲线与成交笔数：此前逐行报告在后端就被整个丢弃，
  // 一行只剩六个标量、点开也无物可看。可选键：旧后端不发时缺席，UI 走诚实的
  // "此行未携带曲线"分支，而不是画一张空图冒充证据。
  //
  // 审计（eval / honesty）：这里原先写的是"（完整）"——后端 leaderboard.py 明明把行
  // 曲线上限在 500 点，超限等距抽样，并随行发下面两个披露字段（"UI 据此说实话，绝不
  // 静默截断"）。前端此前既没有这两个字段、也没读，1440 根的一天 1m 窗每一行都被抽掉
  // 三分之二却当作完整曲线画。两个键都留成可选：旧后端不发时保持沉默，而不是反过来
  // 声称"完整"。
  equity_curve?: [number, number][];
  equity_curve_points?: number;        // 抽样前的真实点数
  equity_curve_downsampled?: boolean;  // 为真时 UI 必须声明"已抽样"
  fills_count?: number;
  /**
   * 裁定 E·id42：这一行的出处——后端契约（app.py::_stored_run_entry + leaderboard.py），
   * **每一行都带**这两个键。
   *
   *  · `from_stored_run`       —— 撑起 train 槽的那条已落库 run 的 id；
   *                               `null` = 这一行是本次请求现算出来的。
   *  · `from_stored_valid_run` —— 撑起 valid 槽的那条（分割配对的兄弟）。
   *
   * 判据是 `from_stored_run !== null`，不是"某个字段存在"。
   *
   * 为什么这个标注消不掉：窗口/经济学不符这类**可精确检出**的不可比，后端在入口就
   * 422 拒了（见 storedRunRejectionOf）；剩下这一类检不出来——这一行不是当下重算的，
   * 若引擎/数据/成交模型自那次 run 起变过，它与对手是两套代码量出来的。只能如实标注。
   */
  from_stored_run?: string | null;
  from_stored_valid_run?: string | null;
}

/**
 * 后端拒收一行"已落库 run"的理由（app.py 的 422/409/404 载荷）。
 *
 * 为什么是**拒收**而不是"收下并打标"：排行榜的行指标是一个可排序的 return_pct，
 * 一行用别的窗口/资金/费率量出来的收益率放进同一次 `rows.sort()` 里，不是"带警告的
 * 对照"，而是一个看起来可比的**假排名**。所以这件事没有前端版本的判定——前端此前那份
 * 本地 mismatch 计算（连同它本地拼装的整行）已删除：同一个映射不留两份实现，而后端那
 * 一份背后有 14 个测试。前端只负责把拒收的理由如实说清，并给出能真的走通的下一步。
 *
 * `mismatches[].field` ∈ inst|bar|start_ms|end_ms|cash|fee_rate|slippage_bps|mode|status，
 * `slot` ∈ train|valid，且 **stored 与 requested 两个值都带回来**——这正是"把窗口调回
 * 该 run 自己的"那个动作能够成立的原因（见 RESETTABLE_MISMATCH_FIELDS）。
 */
export type StoredRunMismatch = {
  field: string;
  slot: string;                  // "train" | "valid"
  stored: unknown;
  requested: unknown;
};

export type StoredRunRejection =
  | { kind: "mismatch"; message: string; mismatches: StoredRunMismatch[]; storedRunId: string | null }
  | { kind: "needs_valid_sibling"; message: string; storedRunId: string | null }
  | { kind: "valid_without_window"; message: string; storedRunId: string | null }
  | { kind: "not_found"; message: string }
  | { kind: "no_report"; message: string };

/**
 * 哪些不符是**可以靠改请求消除的**——即它们本身就是 EvalLeaderboardIn 的字段，
 * 后端又把该 run 自己的值（`stored`）交回来了，所以能照它重发一次。
 *
 * 不在此列的三个刻意排除，因为"重置"对它们是假承诺：
 *  · `slippage_bps` —— 本端点根本没有这个请求字段（基线一律零滑点），改不了；
 *  · `mode`         —— 实盘会话没有窗口，它永远不能当排行榜的一行；
 *  · `status`       —— halted/stopped 的报告是窗口前缀，不是跑满全窗的量。
 * 命中这三个时只能给"不带这一行重跑"，并说清为什么没有第二条路。
 */
export const RESETTABLE_MISMATCH_FIELDS: ReadonlySet<string> =
  new Set(["inst", "bar", "start_ms", "end_ms", "cash", "fee_rate"]);

/** 这些不符全都可以靠"照该 run 的坐标重发"消除吗？（空表 → false，不给空承诺） */
export function storedMismatchResettable(ms: readonly StoredRunMismatch[]): boolean {
  return ms.length > 0 && ms.every((m) => RESETTABLE_MISMATCH_FIELDS.has(m.field));
}

/**
 * 从 api.ts 抛出的 Error 上把上面那份结构化拒收理由拆出来（纯解析器，不发请求）。
 * 与 `liveAuthRequiredOf` 同一姿态：原始 body 一直钉在 `Error.body` 上，这里只读它。
 * 认不出的失败一律回 null —— 交给调用方按普通错误显示，绝不猜一个理由。
 */
export function storedRunRejectionOf(e: unknown): StoredRunRejection | null {
  const err = e as { status?: number; body?: unknown; message?: unknown } | null;
  const status = err?.status;
  if (status !== 404 && status !== 409 && status !== 422) return null;

  let detail: unknown;
  if (typeof err?.body === "string" && err.body.trim()) {
    try {
      detail = (JSON.parse(err.body) as { detail?: unknown }).detail;
    } catch {
      detail = undefined;               // 非 JSON body（纯文本 404/409 走下面的兜底）
    }
  }

  // 404 / 409 是**纯字符串** detail（后端 raise HTTPException(404, "…")）。
  if (status === 404 || status === 409) {
    const text = typeof detail === "string" && detail.trim()
      ? detail
      : String(err?.message ?? "");
    // 只在这条失败真的是在说"那条已落库 run"时才认领它——否则同码的别的失败会被冒领。
    if (!/stored run/i.test(text)) return null;
    return { kind: status === 404 ? "not_found" : "no_report", message: text };
  }

  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const d = detail as Record<string, unknown>;
  const message = typeof d.message === "string" ? d.message : "";
  const storedRunId = typeof d.stored_run_id === "string" ? d.stored_run_id : null;
  switch (d.error) {
    case "stored_run_mismatch": {
      const raw = Array.isArray(d.mismatches) ? d.mismatches : [];
      const mismatches = raw
        .filter((m): m is Record<string, unknown> =>
          !!m && typeof m === "object" && !Array.isArray(m) && typeof (m as { field?: unknown }).field === "string")
        .map((m) => ({
          field: String(m.field),
          slot: typeof m.slot === "string" ? m.slot : "",
          stored: m.stored,
          requested: m.requested,
        }));
      return { kind: "mismatch", message, mismatches, storedRunId };
    }
    case "stored_run_needs_valid_sibling":
      return { kind: "needs_valid_sibling", message, storedRunId };
    case "stored_valid_run_without_window":
      return { kind: "valid_without_window", message, storedRunId };
    default:
      return null;                       // replay_miss 等别的 422 走既有通道
  }
}

export interface Board {
  rows: BoardRow[];            // 已按排序窗 return_pct 降序
  sort_key: string;
  ranking_window: string;      // "valid_first"
}

// ── 委员会消融 ablation.py::AblationReport.to_dict ───────────────────────
export interface ArmResult {
  arm: string;                 // "full" | "no_risk_officer" | "no_rag"
  run_id: string;
  blueprint_id: string;
  bars: number;
  summary: Record<string, unknown>;   // net_pnl/return_pct/max_drawdown/... (BacktestReport summary)
  num_vetoes: number;
  num_trades: number;
  verdict_counts: Record<string, number>;
}
export interface GuardrailValue {
  arms_compared: string[];
  net_pnl_full: number;
  net_pnl_no_risk_officer: number;
  net_pnl_delta: number;       // full - no_risk_officer（正=护栏帮忙、负=帮倒忙，原样）
  return_pct_delta: number;
  max_drawdown_delta: number;
  num_vetoes_full: number;
  num_trades_full: number;
  num_trades_no_risk_officer: number;
  guardrail_helped: boolean;   // delta>0（负也如实展示）
  note: string;
}
export interface AblationReport {
  arms: ArmResult[];
  guardrail_value: GuardrailValue | null;   // 缺对照臂 = null
}

// ── 消融证据的产地（审计 B）─────────────────────────────────────────────────
// `AblationReport` 本身**不带**任何坐标：to_dict 只有 arms + guardrail_value，也没有
// demo 标记。而这份报告有两个互不相干的来源——(a) 用户从蓝图库选的 bpSel × 选中 run 的
// 窗口，(b) 「跑离线 Demo」按钮，服务端硬用固定 demo 坐标（app.py 的 demo 分支：招牌
// committee 蓝图 + 固定 50-bar 窗，与选中 run 毫无关系）。两者写进同一个结果槽、渲染成
// 同一张表，而记分卡会把这份报告整份嵌进卡里并把 evidence_coverage 的 ablation 勾翻 ✓。
// 一个无法归属到蓝图与窗口的护栏数字，在一块以诚实证据立身的面板上就是无标签证据。
//
// 坐标由**发出请求的那一方**记录（前端知道自己送了什么；demo 那一支只知道"这是 demo"
// 与报告自报的 blueprint_id），故它是一份前端侧的伴随事实，不是后端载荷的一部分。
export type AblationScope = {
  /** 臂后缀（`__full`/`__no_risk_officer`/`__no_rag`）已剥掉的蓝图基名。 */
  blueprint_id: string | null;
  inst: string | null;
  bar: string | null;
  start_ms: number | null;
  end_ms: number | null;
  /** 服务端硬编码坐标的离线 demo 回放（与选中 run 无关）。 */
  demo: boolean;
};

/** 臂 id → 蓝图基名：`agent_committee__no_rag` → `agent_committee`。 */
export function stripArmSuffix(blueprintId: string | null | undefined): string | null {
  if (typeof blueprintId !== "string" || !blueprintId) return null;
  const cut = blueprintId.indexOf("__");
  return cut > 0 ? blueprintId.slice(0, cut) : blueprintId;
}

/** demo 报告自报的蓝图基名（arms[0].blueprint_id 去掉臂后缀）。 */
export function ablationBlueprintOf(report: AblationReport | null | undefined): string | null {
  return stripArmSuffix(report?.arms?.[0]?.blueprint_id);
}

/**
 * 这份消融的产地与被评分的 run **不是**同一个蓝图/窗口吗？
 *
 * 消融是**蓝图级**证据，跨 run 复用是有意的（in-code 立场不变，不做硬闸门）——所以这
 * 里回的是"要不要加限定说明"，不是"能不能用"。scope 缺席（旧状态）时不下结论：宁可
 * 不说，也不猜一个产地。demo 永远算不匹配（固定坐标与任何用户选择都无关）。
 */
export function ablationScopeMismatch(
  scope: AblationScope | null | undefined,
  run: { blueprint_id?: string | null; inst?: string | null; bar?: string | null;
         start_ms?: number | null; end_ms?: number | null },
): boolean {
  if (!scope) return false;
  if (scope.demo) return true;
  // undefined 与 null 都表示"没有这个坐标"——归一后再比，免得 `undefined !== null`
  // 把两个同样"无窗口"的东西判成不同。
  const nil = <T>(v: T | null | undefined): T | null => (v === undefined ? null : v);
  return scope.blueprint_id !== stripArmSuffix(nil(run.blueprint_id))
    || scope.inst !== nil(run.inst)
    || scope.bar !== nil(run.bar)
    || scope.start_ms !== nil(run.start_ms)
    || scope.end_ms !== nil(run.end_ms);
}

/**
 * 一份消融证据的**身份**——记分卡建好之后用它判断"卡里那份消融还是现在屏上这一份吗"。
 * 报告的臂 id 与产地坐标一起进串：同一张蓝图换个窗口再跑一次，身份必须变。
 * 没有消融（记分卡当时没带这一维证据）时回 null。
 */
export function ablationIdentity(
  report: AblationReport | null | undefined,
  scope: AblationScope | null | undefined,
): string | null {
  if (!report) return null;
  const arms = (report.arms ?? []).map((a) => a.blueprint_id ?? a.arm).join("|");
  const s = scope
    ? `${scope.blueprint_id ?? ""}@${scope.inst ?? ""}/${scope.bar ?? ""}` +
      `#${scope.start_ms ?? ""}-${scope.end_ms ?? ""}${scope.demo ? ":demo" : ""}`
    : "";
  return `${arms}::${s}`;
}

// ── 蓝图记分卡 scorecard.py::Scorecard.to_dict ───────────────────────────
export interface Scorecard {
  composite: number;           // 0-100 综合分
  components: Record<string, number>;   // valid_performance/generalization/fidelity/determinism
  weights: Record<string, number>;
  evidence_coverage: Record<string, boolean | number>;  // 各维度 bool + "ratio": 0-1
  generalization_gap: number | null;
  in_sample_only: boolean;
  train_summary: Record<string, unknown>;
  valid_summary: Record<string, unknown> | null;
  fidelity: LadderReport | null;
  cost: Record<string, unknown> | null;
  ablation: Record<string, unknown> | null;
  notes: string[];
}

// ── 进化谱系 lab.py::Genealogy.to_dict ───────────────────────────────────
export type CompileStatus = "ok" | "repaired" | "stillborn" | "runtime_error";
export interface GenealogyNode {
  id: string;
  gen: number;
  parent_id: string | null;
  mutation_summary: string;
  fitness: number | null;      // train 适应度；stillborn/runtime_error = null
  compile_status: CompileStatus;
  blueprint_json: Record<string, unknown> | null;   // loom dict（可直接开画布）
  survived: boolean;
  error: string | null;        // runtime_error 的错误摘要
}
export interface GenealogyWinner {
  id: string;
  train_fitness: number | null;
  valid_fitness: number | null;
  generalization_gap: number | null;
  train_summary: Record<string, unknown>;
  valid_summary: Record<string, unknown>;
}
export interface Genealogy {
  nodes: GenealogyNode[];
  winner: GenealogyWinner | Record<string, never>;   // 空 dict 兜底
  param_only: boolean;
  population: number;
  generations: number;
}

// ─────────────────────────────────────────────────────────────────────────
// F3：把进化胜者存进蓝图库
// ─────────────────────────────────────────────────────────────────────────
// winner dict 本身**不带** loom（lab.py 的 Genealogy.to_dict：winner 只有 id /
// train_fitness / valid_fitness / generalization_gap / train_summary /
// valid_summary）——loom 挂在**同 id 的谱系节点**上（GenealogyNode.blueprint_json，
// lab.py:344/441 由 dumps_loom 产出）。所以取胜者蓝图 = 按 winner.id 回查节点。
// stillborn 节点的 blueprint_json 可能是 null（lab.py:360 记最后一次尝试产物）——
// 拿不到就返回 null，让调用方诚实禁用，不伪造一张空图。

/** 胜者节点的 loom dict；winner 缺 id / 节点缺 blueprint_json / 形状不对 → null。 */
export function winnerBlueprint(g: Genealogy | null | undefined):
    Record<string, unknown> | null {
  const id = (g?.winner as { id?: unknown } | undefined)?.id;
  if (typeof id !== "string" || !id) return null;
  const node = (g?.nodes ?? []).find((n) => n.id === id);
  const bp = node?.blueprint_json;
  if (!bp || typeof bp !== "object") return null;
  // loom 的最低形状要求与 Studio 导入同款：nodes/edges 必须是数组。
  return Array.isArray((bp as { nodes?: unknown }).nodes)
    && Array.isArray((bp as { edges?: unknown }).edges) ? bp : null;
}

/** 稳定序列化：对象键排序后再 JSON——同一份图无论键序如何都得到同一个串。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/**
 * 内容判别位：FNV-1a 32 位 → 6 位十六进制。**非密码学用途**——只用来让两张不同
 * 的图拿到不同的建议 id；碰撞的代价是一次覆盖，不是安全边界。
 */
export function contentTag(value: unknown): string {
  const s = stableStringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0").slice(0, 6);
}

/**
 * 建议 id：`<种子 id>_evolved_<胜者节点 id>_<内容判别位>`，按后端 blueprint_save
 * 的规则预先 slug 化（小写、只留 [a-z0-9_-]、截 64），这样用户看到的建议 id 就是
 * 最终落盘的那个（后端不会再悄悄改名）。
 *
 * 判别位不是装饰（review FOLD 1）：谱系节点 id 是**位置**的（g1_c0/g1_c1…），同一
 * 张种子蓝图跑两次进化必然再次产出 g1_c0——没有判别位时两个内容完全不同的胜者会
 * 算出同一个 id，而 blueprint_save 对非预设 id 不会 409、蓝图库也没有删除/改名入口，
 * 于是第二次保存会**静默覆盖**用户第一次存下的 .loom。内容哈希让不同的图必得不同
 * id；内容完全相同的图仍落回同一个 id——那是特性：重复保存同一个胜者是幂等的，
 * 不该在库里堆出一串同图异名的垃圾。
 */
export function suggestedWinnerBlueprintId(
  seedId: unknown, winnerId: string, loom: unknown,
): string {
  const tail = slugifyBlueprintId(`_evolved_${winnerId}_${contentTag(loom)}`);
  const seed = slugifyBlueprintId(typeof seedId === "string" && seedId ? seedId : "evolved");
  // 判别位必须活过 64 字截断——先给尾巴留位，剩下的额度才装种子 id。
  const budget = 64 - tail.length;
  return budget <= 0 ? tail.slice(tail.length - 64) : `${seed.slice(0, budget)}${tail}`;
}

/** 后端 blueprint_save 的 slug 规则（app.py）：小写 → 去掉 [^a-z0-9_-] → 截 64。 */
export function slugifyBlueprintId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 64);
}

// ─────────────────────────────────────────────────────────────────────────
// 运行的出处证据（missing-UI W3：asset_manifest / summary.replay）
// ─────────────────────────────────────────────────────────────────────────
// 两件此前只存在于落库 JSON 里、屏幕上一个字都没有的事实：
//  · report.asset_manifest —— 编译期磁盘上那批节点资产的逐文件 sha256
//    （compiler._build_asset_manifest：`dict[包内 POSIX 路径 → sha256]`）。
//    回测报告（runner.py:168）与实盘报告（live.py:552）同形，故两条路都能读。
//  · summary.replay —— 这一发跑的 LLM 调用有多少命中录制缓存、多少是真调
//    （recording.replay_delta；**客户端没有计数器时后端整键省略**）。

/** 一条资产指纹：包内路径 + 该文件编译时的 sha256（全串）。 */
export interface AssetFingerprint { path: string; sha: string }

/**
 * asset_manifest → 按路径升序的指纹列表。
 *
 * 只认后端真发的那一种形状（`dict[str, str]`）：数组、非对象、缺席一律给空列表，
 * 由调用方**整行不渲染**——一个空的"资产指纹"框比没有框更像在暗示"这张图没有
 * 资产依赖"。值不是非空字符串的条目丢弃：指纹要么是那串十六进制，要么就不该
 * 出现在指纹表里。
 */
export function assetManifestEntries(manifest: unknown): AssetFingerprint[] {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return [];
  const out: AssetFingerprint[] = [];
  for (const [path, sha] of Object.entries(manifest as Record<string, unknown>)) {
    if (typeof sha === "string" && sha) out.push({ path, sha });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** 指纹短码：前 8 位（全串仍由 title 承载）。不足 8 位原样吐出，不补位。 */
export function shortSha(sha: string): string {
  return sha.slice(0, 8);
}

/** 一发运行的录制账：命中缓存多少次、真打了多少次。 */
export interface ReplayCounts { cache_hits: number; cache_misses: number }

/**
 * report.summary → 录制账（缺席 = null，调用方什么都不渲染）。
 *
 * **省略即诚实**：后端在客户端没有计数器时整键不发（recording.replay_delta 返回
 * None）——那不是"0 命中 0 实调"，是"这一发没有可陈述的录制账"。把缺席画成两个零
 * 等于凭空发明一条证据。两个键都必须是数字才成立（半份账不是账）。
 */
export function replayCountsOf(summary: unknown): ReplayCounts | null {
  if (!summary || typeof summary !== "object") return null;
  const r = (summary as { replay?: unknown }).replay;
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const d = r as Record<string, unknown>;
  if (typeof d.cache_hits !== "number" || typeof d.cache_misses !== "number") return null;
  return { cache_hits: d.cache_hits, cache_misses: d.cache_misses };
}

// ─────────────────────────────────────────────────────────────────────────
// 委员会角色推断（T4 审查遗留必修）
// ─────────────────────────────────────────────────────────────────────────
// 后端 committee_trace 是 list[dict]，元素为原始 LLM JSON、**不带 role 键**
// （llm_nodes.py: trace = [strategist_json] + [risk_json?] + [chair_json]）。
// 原 Terminal.tsx 按下标取 ROLE_LABELS[idx]——no_risk_officer 消融臂 trace 只有
// [策略师, 主席] 两项，会把主席误标成 "risk officer"。
//
// 修法（纯前端可靠推断，无需后端加字段）：
//  - 位置 0：策略师（strategist）——恒为首元素（含 side 提案）。
//  - 末元素：主席（chair）——恒为终案（含 side）。
//  - 中间元素：风控官（risk officer）——唯一带 `veto` 键的角色，仅在未消融时存在。
// veto 键是风控官的无歧义指纹（策略师/主席从不产 veto）；即便有人重排，带 veto 者
// 即风控官。full 臂 → [strategist, risk, chair]；no_risk_officer 臂 → [strategist, chair]。
export type CommitteeRoleLabel = "strategist" | "risk officer" | "chair" | string;

export function inferCommitteeRole(
  trace: ReadonlyArray<Record<string, unknown>>, idx: number,
): CommitteeRoleLabel {
  const n = trace.length;
  const el = trace[idx];
  // ② 起新 run 的角色对象自带 role 标签（node_trace.payload.roles）——显式标签
  // 永远最强，形状/位置推断只服务旧录制。
  if (el && typeof el.role === "string") {
    return el.role === "risk" ? "risk officer" : el.role;
  }
  // 风控官指纹：带 veto 键（策略师/主席不产 veto）——最强判据，优先。
  if (el && typeof el === "object" && "veto" in el) return "risk officer";
  if (idx === 0) return "strategist";        // 首元素恒策略师
  if (idx === n - 1) return "chair";         // 末元素恒主席
  return "risk officer";                     // 中间非首非末：风控官（无 veto 键的兜底）
}
