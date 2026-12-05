// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/backtestCompare.ts —— 回测运行对比的纯前端辅助（D-Task 3）
//
// 摘要字段名镜像 backend/alphaloom/brokers/paper.py::PaperBroker.summary()
// （经 backend/alphaloom/api/serialize.py::sanitize 后 inf/nan → null）：
// { net_pnl, return_pct, max_drawdown, num_trades, win_rate, profit_factor,
//   halted, halt_reason }。frontend/src/components/SummaryCards.tsx 展示的
// 也是这组原始字段名。RunMetrics 在展示侧重命名 max_drawdown→max_dd、
// num_trades→trades；slippage_bps 是规划中的新增 summary 字段（本任务不改
// 后端), 缺失时原样 undefined，不臆造 0。
export interface RunMetrics {
  net_pnl?: number;
  return_pct?: number;
  max_dd?: number;
  trades?: number;
  win_rate?: number;
  profit_factor?: number;
  slippage_bps?: number;
}

// RunMetrics 字段 → report.summary 里的真实键名。
const SUMMARY_KEY_BY_METRIC: Record<keyof RunMetrics, string> = {
  net_pnl: "net_pnl",
  return_pct: "return_pct",
  max_dd: "max_drawdown",
  trades: "num_trades",
  win_rate: "win_rate",
  profit_factor: "profit_factor",
  slippage_bps: "slippage_bps",
};

const METRIC_KEYS = Object.keys(SUMMARY_KEY_BY_METRIC) as (keyof RunMetrics)[];

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function extractMetrics(report: Record<string, unknown> | null): RunMetrics {
  const summary = (report?.summary ?? {}) as Record<string, unknown>;
  const out = {} as RunMetrics;
  for (const metric of METRIC_KEYS) {
    out[metric] = asFiniteNumber(summary[SUMMARY_KEY_BY_METRIC[metric]]);
  }
  return out;
}

export function diffMetrics(
  base: RunMetrics,
  other: RunMetrics,
): Record<keyof RunMetrics, { base?: number; other?: number; delta?: number }> {
  const out = {} as Record<keyof RunMetrics, { base?: number; other?: number; delta?: number }>;
  for (const key of METRIC_KEYS) {
    const b = base[key];
    const o = other[key];
    out[key] = {
      base: b,
      other: o,
      delta: b !== undefined && o !== undefined ? o - b : undefined,
    };
  }
  return out;
}

const DAY_MS = 86_400_000;

export function windowPreset(
  kind: "week" | "month" | "all",
  catalog: { start_ms: number; end_ms: number },
): { start_ms: number; end_ms: number } {
  if (kind === "all") return { start_ms: catalog.start_ms, end_ms: catalog.end_ms };
  const spanMs = (kind === "week" ? 7 : 30) * DAY_MS;
  const start = Math.max(catalog.start_ms, catalog.end_ms - spanMs);
  return { start_ms: start, end_ms: catalog.end_ms };
}

export function fmtMetric(v: number | undefined): string {
  if (v === undefined) return "—";
  return String(Number(v.toFixed(4)));
}

// Fix E2：win_rate 在 summary 里是 0–1 的小数（PaperBroker 口径）——展示侧一律
// 转百分比（0.5 → "50.0%"），差值（delta）同样以百分点示人；其余指标沿用
// fmtMetric 的裸数字格式，不受影响。
//
// 审计 B（metric honesty）：max_drawdown 同样是 0–1 的小数（paper.py:125-134
// `max_dd = max(max_dd, (peak - v) / peak)`），而它的邻居 return_pct 早已 ×100
// 落库——于是"最大回撤 0.081"与"收益率 % 4.12"并排，同一份 summary 的两个比率
// 差着 100 倍量纲。Eval 的三张表（AblationTable/LeaderboardTable/FidelityLadder）
// 全都按百分比渲染同一个字段；这里补齐最后一处，让 Backtest 的对比表/摘要条、
// 对比 CSV 与 Terminal 的 SummaryCards 一起对上（本文件是它们唯一的格式口径）。
export function fmtMetricValue(key: keyof RunMetrics, v: number | undefined): string {
  if (v === undefined) return "—";
  if (key === "win_rate") return `${(v * 100).toFixed(1)}%`;
  if (key === "max_dd") return `${(v * 100).toFixed(1)}%`;
  return fmtMetric(v);
}
