// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/SummaryCards.tsx —— run 摘要卡（Terminal 专用）。
// 格式口径唯一来源：backtestCompare.fmtMetricValue —— win_rate 是 0–1 小数
// （PaperBroker 口径），展示一律转百分比（0.5 → "50.0%"），其余指标裸数字，
// 与 Backtest 汇总条/对比表同源，杜绝同一 run 在两页读出相差 100 倍的数。
import { fmtMetricValue, type RunMetrics } from "../lib/backtestCompare";
import { useLang, type LangKey } from "../lib/i18n";

// [summary 键名, RunMetrics 指标名（喂 fmtMetricValue）, i18n 标签 key]
const FIELDS: [string, keyof RunMetrics, LangKey][] = [
  ["net_pnl", "net_pnl", "netPnl"],
  ["return_pct", "return_pct", "returnPct"],
  ["max_drawdown", "max_dd", "maxDd"],
  ["num_trades", "trades", "numTrades"],
  ["win_rate", "win_rate", "winRate"],
  ["profit_factor", "profit_factor", "profitFactor"],
];

/**
 * `bars`（审计 B）：这一发**实际处理的棒数**——report.bars，后端随 done 帧与落库报告
 * 一同带出（api/service.py 的 payload）。`bars === 0` 是可达的正常收场，而它的 summary
 * 是一整排结构性的 0——与一次真实的"跑完了但没赚没赔"在屏上完全一样。给了这个数才说
 * 这句话；不给（旧调用方 / 旧报告）则一字不变（回归锁）。
 *
 * 审计复审（cause honesty）：这句提示的判据只有 `bars === 0`，所以它**不能**声称
 * 某一个原因。0 根棒至少有三条来路：窗口在库里确实没有数据、第一根棒之前就被按停
 * （backtest/runner.py 在 `bars += 1` 之前 break）、以及实盘会话在第一根收线之前被停
 * （api/live.py 只数确认棒，且 Terminal 与回测共用同一张 runs 表）。报告里没有"为什么
 * 是 0"这个字段，于是文案（i18n `zeroBarsNotice`）只说知道的事——全零不是一个结果——
 * 并把可能的来路列出来而不挑一个当结论。
 */
export default function SummaryCards({ summary, bars }: {
  summary: Record<string, unknown>; bars?: number;
}) {
  const { t } = useLang();
  return (
    <div className="space-y-2">
    {bars === 0 && (
      <div data-testid="summary-zero-bars"
           className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs text-loom-amber">
        {t("zeroBarsNotice")}
      </div>)}
    <div className="grid grid-cols-3 lg:grid-cols-6 gap-2">
      {FIELDS.map(([k, metric, labelKey]) => {
        const v = summary[k];
        const num = typeof v === "number" && Number.isFinite(v) ? v : null;
        const accent = k === "net_pnl" && num != null
          ? num >= 0 ? "text-loom-green" : "text-loom-red" : "text-slate-200";
        return (
          <div key={k} className="panel p-2">
            <div className="hud-label">{t(labelKey)}</div>
            <div className={`font-mono text-sm ${accent}`}>
              {num != null ? fmtMetricValue(metric, num) : v == null ? "—" : String(v)}
            </div>
          </div>);
      })}
    </div>
    </div>
  );
}
