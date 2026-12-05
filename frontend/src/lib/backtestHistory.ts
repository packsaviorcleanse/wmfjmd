// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/backtestHistory.ts —— D-Task 4 纯前端辅助：本蓝图运行历史 /
// 对比勾选 / 手动窗口校验。摘要指标复用 backtestCompare.ts 的 extractMetrics/
// diffMetrics/fmtMetric——这里只管"选哪些行、怎么排、怎么标色"。
export type RunListRow = {
  run_id: string;
  blueprint_id?: string | null;
  status?: string | null;
  created_ms?: number | null;
  label?: string | null;
  error?: string | null;
  /**
   * /api/runs 的列表行原样带着**未解析的** params_json 串（runs_store.list 的
   * SELECT——详情端点才给解析好的对象）。历史轨此前从不读它，于是实盘会话（live.py
   * 把 session 写进同一张 runs 表、同一个 blueprint_id）与回测在轨上完全无从分辨。
   */
  params_json?: string | null;
};

/**
 * 这一行是不是一场**实盘会话**（而不是回测）。
 *
 * 判据与后端 `_is_live_session`（backend/alphaloom/api/app.py:166）一字不差：
 * 落库 params 的 `mode === "live"`。串坏掉/缺席一律回 false——半个判据不构成结论，
 * 宁可当回测（既有行为）也不给一行贴上错的类别。
 */
export function isLiveSessionRow(row: RunListRow): boolean {
  const raw = row.params_json;
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const j = JSON.parse(raw);
    return !!j && typeof j === "object" && !Array.isArray(j)
      && (j as Record<string, unknown>).mode === "live";
  } catch {
    return false;
  }
}

/**
 * 制度性结算腿的 tag —— 与 backend/alphaloom/brokers/base.py 的 `SETTLEMENT_TAGS`
 * 一字不差（frozenset({"eod_close", "halt_close"})）。
 *
 * 这些成交**不是任何一根 bar 的策略意图**，而是引擎/裁决强制的平仓：
 *  · `eod_close`  —— 数据耗尽后的收盘强平（backtest/runner.py）；
 *  · `halt_close` —— 熔断棒上的清算（brokers/paper.py::halt()，owner 裁决 B③）。
 * 后端自己的下游已经按这个集合排除它们（nodes/reflection.py 不为它们写教训、
 * eval/fidelity.py 把它们定位成结算腿）。前端凡是**拿一笔成交去下关于策略的判决**
 * 的地方也必须先排除——见 Backtest.tsx 的盖章语义（首成交 → ⟦已盖章⟧）。
 */
export const SETTLEMENT_TAGS: ReadonlySet<string> = new Set(["eod_close", "halt_close"]);

/**
 * 这一笔成交是策略自己下的单吗（而不是引擎强制的结算腿）。
 *
 * 用途上的分界线：**计数**可以照实数所有成交（结算腿确实是一笔成交，数它不算撒谎），
 * 但凡是"这条策略做过什么"的**判决**——盖章、首次下单时间——只能看策略成交，否则
 * 一条一次都没主动下单、只被熔断平了一次仓的 run 会顶着 ⟦已盖章⟧ 的戳。
 */
export function isStrategyFill(fill: { tag?: string | null }): boolean {
  return !SETTLEMENT_TAGS.has(fill.tag ?? "");
}

/** 历史轨：/api/runs 里属于这张蓝图的行，服务端已按 created_ms DESC 排好，只截取前 N。 */
export function filterRunsForBlueprint(
  rows: RunListRow[],
  blueprintId: string,
  limit = 10,
): RunListRow[] {
  if (!blueprintId) return [];
  return rows.filter((r) => r.blueprint_id === blueprintId).slice(0, limit);
}

/** 手动改开始/结束时间：start>end 时页面要显示内联提示，而不是静默夹紧。 */
export function isValidWindow(startMs?: number, endMs?: number): boolean {
  if (startMs === undefined || endMs === undefined) return true;
  return startMs <= endMs;
}

// 扫参（param sweep）最多 4 个取值——上限从 3 提到 4，让一轮满配扫参能整批进对比。
// 导出：轨上的勾选框要据它把"已满、这一下点了也不会生效"的复选框如实禁用
// （审计 B：满额后的静默 no-op 是死控件）。
export const MAX_COMPARE = 4;

/** 对比勾选：再点一次取消；已达上限时新选择被忽略（不逐出既有选择）。 */
export function toggleCompareSelection(
  selected: string[],
  runId: string,
  max = MAX_COMPARE,
): string[] {
  if (selected.includes(runId)) return selected.filter((id) => id !== runId);
  if (selected.length >= max) return selected;
  return [...selected, runId];
}

/** label-or-shortid：无重命名时给个可辨认的短 id 而非裸 uuid。 */
export function shortRunId(runId: string): string {
  return runId.length <= 8 ? runId : `…${runId.slice(-6)}`;
}

/**
 * 导出文件名里的短 id——与 shortRunId 同一截法，但**不带省略号**：`…` 是给屏幕看的
 * 排版记号，落进 alphaloom_….csv 只会在某些文件系统/下载器上被改写成别的东西。
 */
export function runFileTag(runId: string): string {
  return runId.length <= 8 ? runId : runId.slice(-6);
}

// —— CSV 导出（missing-UI W2）——页面上的证据要能带走：成交明细与对比表都用
// 这两个纯函数落成文本，浏览器侧 Blob 下载，不经后端（后端没有导出端点，也不该
// 为了导出再造一条能失败的网络路径）。
/**
 * 一个 CSV 单元格：含逗号/引号/换行（RFC4180 的三种触发条件）时加引号并把 `"`
 * 加倍。null/undefined 落空串——不写 "null"、"undefined" 这种会被下游读成字面值的词。
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** 行数组 → CSV 文本（含表头行；调用方自己把表头放进第一行）。 */
export function toCsv(rows: readonly (readonly unknown[])[]): string {
  return rows.map((row) => row.map(csvCell).join(",")).join("\n");
}

// runs_store 里落地的 status 词表：running（进行中）｜completed（正常完成）｜
// halted（熔断——正常完成的子态，非崩溃）｜failed（异常崩溃）｜stopped（操作员
// 主动停止）｜interrupted（进程被杀，启动时回收）。与 RunPicker.tsx 的
// STATUS_CLASS 同色系，历史轨与单选器视觉一致。
const STATUS_CLASS: Record<string, string> = {
  completed: "border-loom-green/40 bg-loom-green/12 text-loom-green",
  failed: "border-loom-red/40 bg-loom-red/12 text-loom-red",
  halted: "border-loom-amber/40 bg-loom-amber/12 text-loom-amber",
  running: "border-loom-blue/40 bg-loom-blue/12 text-loom-blue",
  paused: "border-loom-blue/40 bg-loom-blue/12 text-loom-blue",
  // stopped 是操作员的主动决定（liveDesk.ts 的 statusCopy 同样给 slate 调），
  // 不是 unknown——别落到灰色兜底；slate 词汇沿用 PaCards 的 tone 表。
  stopped: "border-slate-500/40 bg-slate-500/10 text-slate-300",
  interrupted: "border-edge bg-bg/40 text-slate-400",
};

export function statusChipClass(status?: string | null): string {
  return STATUS_CLASS[status ?? ""] ?? "border-edge bg-bg/40 text-slate-400";
}
