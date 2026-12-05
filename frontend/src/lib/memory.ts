// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/memory.ts —— T6「记忆与知识」的纯函数层。
//
// 这一层只做**不需要网络也不需要 DOM 的判断**：引用 chip 里藏着的 doc_id 怎么取、
// 一批教训行怎么排成"最新在上"、后端 aggregate() 的聚合对象怎么忠实摊平成可渲染
// 的格子、一行里后端多给的键怎么原样端出来。全部可单测，UI 只负责画。
//
// 贯穿纪律：**不发明数据**。命中率不在前端算（后端 aggregate() 说了算），未知键
// 不丢弃（后端加了字段就显示出来），缺时间戳的行不编一个时间。

import type { ExperienceLesson } from "./api";
import { toCsv } from "./backtestHistory";

/** 经验库的三个市场状态桶（experience_store.derive_regime_bucket 的值域）。 */
export const EXPERIENCE_BUCKETS = ["trend_up", "trend_down", "range"] as const;

/**
 * 引用 chip 的文本形如 ``"<doc_id>: <段落片段…>"``（rag_nodes._format_citation），
 * 分隔符是**冒号加空格**——后端的契约锁测试锁的就是这一串。取它前面那一段即溯源
 * 用的 doc_id，正是 /api/knowledge/docs/{id} 的键。
 *
 * 按 ``": "`` 而不是裸冒号切（review FOLD B）：语料片段里出现裸冒号是完全正常的
 * （"风险：…"、"ratio:1"），按裸冒号切迟早会把片段的一半当成 doc_id 去请求。
 * 今天的 doc_id 里没有冒号使两种写法结果相同，但实现的必须是被锁住的那条不变式。
 *
 * 没有 ``": "`` 时整串就是 id（后端若改成裸 id 也照样能开）；全空白 → 空串，
 * 调用方据此走"这条引用没有可溯源的 id"的诚实分支，而不是拿空串去请求。
 */
export function citationDocId(citation: string): string {
  const raw = String(citation ?? "");
  const cut = raw.indexOf(": ");
  return (cut === -1 ? raw : raw.slice(0, cut)).trim();
}

/**
 * 教训行按时间倒序（最新在上）——**稳定**排序：带 ts 的行按 ts 降序，
 * 没有 ts 的旧行（experience_store 的祖父条款：ts 列是后加的，旧行为 NULL）
 * 保持后端给的相对顺序并排在带戳行之后。绝不给它们编一个时间戳来参与比较。
 */
export function sortLessonsNewestFirst<T extends { ts?: unknown }>(rows: readonly T[]): T[] {
  return rows
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => {
      const ta = typeof a.row.ts === "number" ? a.row.ts : null;
      const tb = typeof b.row.ts === "number" ? b.row.ts : null;
      if (ta !== null && tb !== null) return tb - ta || a.idx - b.idx;
      if (ta !== null) return -1;
      if (tb !== null) return 1;
      return a.idx - b.idx;      // 都没有戳：原样保留后端顺序（rowid DESC 已是最新在前）
    })
    .map((x) => x.row);
}

/**
 * 默认库选择：**列表第一项**。/api/experience/dbs 的契约是"默认库排在最前"——
 * 顺序本身就是那个声明，没有 `default` 标志位，默认库的 id 也不叫 "default"
 * （它叫 "experience"）。此前这里还留着"标志位优先 / id==='default' 次之"两级
 * 兜底，那是两条后端永不会走到的死分支，读起来却像后端真会这么发（review FOLD C）。
 *
 * 空列表 → null：一个库都没有时不猜一个出来。
 */
export function pickDefaultExperienceDb(dbs: readonly { id: string }[]): string | null {
  return dbs.length ? dbs[0].id : null;
}

/**
 * 这一行/这一条判定是**预测反思**吗（审计 C · unit honesty）。
 *
 * 预测反思节点借用了 `pnl` 这一列存**下一根棒的带符号位移**，单位是 ATR 而不是钱
 * （reflection.py 的 `"pnl": move_atr`，注释写着「复用 pnl 字段存幅度」；rag_nodes.py
 * 把它原样写进与真实货币盈亏同一个列）。所以量值该挂什么标签、该不该按钱的正负
 * 着色，必须按**行的身份**判断，而不是按值本身。
 *
 * 判据只认 outcome/verdict 这一个词元（`pred_hit` / `pred_miss`），故意不看 `pred_dir`：
 * insights.ts 的 `Verdict` 不携带那个字段，Terminal 侧根本拿不到它，用它当判据会让
 * 两个调用点各写一套、迟早漂移。两处共用这一个函数正是为了让它们不可能不一致。
 *
 * 值域是**开放集**：不认识的词元一律返回 false（当成普通货币行），不替后端断言。
 */
export function isPredictionOutcome(token: unknown): boolean {
  return token === "pred_hit" || token === "pred_miss";
}

/** 统计格子：`path` 是聚合对象里的键路径，`metrics` 是该层的数值项（原样）。 */
export interface StatCell {
  path: string[];
  metrics: { key: string; value: number }[];
}

function walkStats(node: unknown, path: string[], out: StatCell[]): void {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  const metrics: { key: string; value: number }[] = [];
  const children: [string, unknown][] = [];
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) metrics.push({ key, value });
    else if (value && typeof value === "object" && !Array.isArray(value)) children.push([key, value]);
  }
  if (metrics.length) out.push({ path, metrics });
  for (const [key, value] of children) walkStats(value, [...path, key], out);
}

/**
 * 把 aggregate() 的聚合对象摊成可渲染的格子——**形状不预设**。
 *
 * 后端今天可能给 ``{trend_up: {bullish: {n, hits, rate}, …}, …}``，明天可能只给
 * ``{bullish: {…}}``，或者在桶层再加一个 ``count``——三种都照样摊得开，键名与数值
 * 原样进 UI。前端一个百分比都不换算、一条命中率都不重算：口径归后端。
 *
 * 信封剥离（审计 W3）：GET /api/experience/stats 的真实响应是
 * ``{db: "<id>", buckets: {…}}``（app.py::experience_stats）——剥掉 ``buckets``
 * 这一层，格子标签从桶名开始（"trend_up · bullish"），而不是每格都顶着一个
 * 冗余的 "buckets" 前缀。此前这里剥的是一个后端从不发的 ``{stats: …}`` 信封
 *（死分支）。裸聚合对象（无 buckets 键）照旧原样摊开——对形状的宽容不变。
 */
export function statCells(raw: unknown): StatCell[] {
  let root = raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const inner = (raw as Record<string, unknown>).buckets;
    if (inner && typeof inner === "object" && !Array.isArray(inner)) root = inner;
  }
  const out: StatCell[] = [];
  walkStats(root, [], out);
  return out;
}

/** 数值显示：整数原样，小数太长才截到 4 位（显示格式化，不是重算）。 */
export function formatStatValue(v: number): string {
  if (Number.isInteger(v)) return String(v);
  const s = String(v);
  return s.length <= 7 ? s : v.toFixed(4);
}

/** 教训行里由表格显式渲染的键——其余的走 lessonExtras 原样端出。 */
const KNOWN_LESSON_KEYS = new Set([
  "bucket", "trade_key", "ts", "outcome", "pnl", "lesson", "config_summary",
]);

/**
 * 行里后端多给的键（预测反思的方向/命中标记、以后新加的字段…）。
 * 只端标量——嵌套结构走 JSON 一行式，宁可显示得朴素也不悄悄吞掉。
 * null/undefined 跳过（"这个字段是空的"不值得占一格）。
 */
export function lessonExtras(row: ExperienceLesson): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const [key, value] of Object.entries(row ?? {})) {
    if (KNOWN_LESSON_KEYS.has(key)) continue;
    if (value === null || value === undefined) continue;
    out.push({
      key,
      value: typeof value === "object" ? JSON.stringify(value) : String(value),
    });
  }
  return out;
}

// ── 教训导出（missing-UI W3 · T3）──────────────────────────────────────────
// 屏幕上翻得到的东西要能带走。导出的是**当前这一批已取回的行**（受一次取回上限
// 截断），不是"整库"——按钮的悬停说明与标题上的 `+` 说的是同一件事。

/** 表头顺序：显式渲染的已知列在前（固定序），后端多给的键排在其后（键名升序）。 */
export function lessonCsvColumns(rows: readonly ExperienceLesson[]): string[] {
  const known = ["ts", "bucket", "outcome", "pnl", "trade_key", "lesson", "config_summary"];
  const extras = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row ?? {})) {
      if (!KNOWN_LESSON_KEYS.has(key)) extras.add(key);
    }
  }
  return [...known, ...[...extras].sort()];
}

/**
 * 一批教训 → CSV 文本（含表头行）。
 *
 * 值原样落：数字不格式化、时间戳不换算成人读时间（那是屏幕的活；导出的是**库里
 * 那个数**，下游要能拿它回查）。嵌套结构走 JSON 一行式，null/undefined 落空串
 * （csvCell 的既有纪律：不写 "null" 这种会被读成字面值的词）。
 */
export function lessonsCsv(rows: readonly ExperienceLesson[]): string {
  const cols = lessonCsvColumns(rows);
  const body = rows.map((row) => cols.map((col) => {
    const value = (row ?? {})[col];
    if (value === null || value === undefined) return "";
    return typeof value === "object" ? JSON.stringify(value) : value;
  }));
  return toCsv([cols, ...body]);
}

/**
 * 教训时间：毫秒戳 → ``YYYY-MM-DD HH:MM``（UTC，与 Backtest 的库存行同口径）。
 * 不是有限数（含 null / 旧行的祖父条款）→ null，由调用方如实留白，不编时间。
 */
export function lessonTime(ts: unknown): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)}`;
}
