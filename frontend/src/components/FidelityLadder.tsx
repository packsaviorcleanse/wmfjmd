// frontend/src/components/FidelityLadder.tsx —— 保真度阶梯 L0–L3 净利柱图 + 乐观差距高亮
// 后端 LadderReport.to_dict：{ levels:[{level,net_pnl,max_dd,num_trades,profit_factor}],
// optimism_gap: L0_pnl - L3_pnl }。诚实：负净利如实向下画，不美化。
import type { LadderReport } from "../lib/eval";
import { useLang, type LangKey } from "../lib/i18n";

// 档位说明走词典（审计 W2）——词表外档位不出说明（与旧 ?? "" 行为一致）。
const LEVEL_DESC_KEYS: Record<string, LangKey> = {
  L0: "levelDescL0", L1: "levelDescL1", L2: "levelDescL2", L3: "levelDescL3",
};

/**
 * `slippageBps`（missing-UI W3 · E8）：**这一份阶梯实际用的**压力滑点——L3 档的
 * 假设从此自述，而不是让人对着一根柱子猜后端默认值。调用方只在自己真的发过这个
 * 数时才传（未传 = 不显示，不替后端宣称一个默认）。
 */
export default function FidelityLadder({ report, slippageBps }: {
  report: LadderReport; slippageBps?: number;
}) {
  const { t } = useLang();
  const levels = report.levels ?? [];
  if (!levels.length) return <div className="text-xs text-slate-500">{t("noData")}</div>;

  // 审计 B（evidence honesty）：零回合的阶梯。fills=[] 时 replay_intents 一条都不产出，
  // 四档全部回 net_pnl 0 / max_dd 0 / num_trades 0，而 _profit_factor([]) 回的是 0.0
  // （不是 inf→null），于是屏上得到四根 2px 的**绿**柱、四个绿色的 "0"、"乐观差距
  // 0.00" 与 "pf 0"——在一块专门用来暴露乐观的面板上，把"没有证据"画成了"完美无瑕"。
  // 记分卡对同样的输入是把这几维强制打成 MISSING_EVIDENCE_SCORE，两处必须说同一句话。
  //
  // 合取（num_trades===0 && net_pnl===0）是刻意的：开了仓但从未平仓的 run 回合数为 0
  // 而净利非零，那是**真实**的阶梯证据，必须照常渲染。
  const noRoundTrips = levels.every((l) => l.num_trades === 0 && l.net_pnl === 0);
  const vals = levels.map((l) => l.net_pnl);
  const max = Math.max(0, ...vals);
  const min = Math.min(0, ...vals);
  const span = max - min || 1;
  // 柱区高度 120px，零线按 span 定位。
  const H = 120;
  const zeroY = (max / span) * H;
  const barH = (v: number) => Math.abs(v) / span * H;
  const barTop = (v: number) => (v >= 0 ? zeroY - barH(v) : zeroY);
  const fmt = (n: number) => (Number.isFinite(n) ? +n.toFixed(2) : "—");

  return (
    <div className="panel hud-frame p-3 space-y-2">
      <div className="flex items-baseline gap-3 flex-wrap">
        <div className="hud-label text-loom-blue">{t("fidelityTitle")}</div>
        <span className="text-xs text-slate-500">{t("fidelityHint")}</span>
        {typeof slippageBps === "number" && Number.isFinite(slippageBps) && (
          <span data-testid="ladder-bps" title={t("stressSlippageHint")}
                className="font-mono text-xs text-loom-amber">
            L3 {t("stressSlippage")} {slippageBps} bps
          </span>)}
      </div>

      {/* 零回合：把"没有可测量的乐观度"说出来（琥珀=真但有限定），而不是让一行
          "乐观差距 0.00" 冒充一个体检结论。 */}
      {noRoundTrips && (
        <div data-testid="ladder-no-round-trips"
             className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs text-loom-amber">
          {t("ladderNoRoundTrips")}
        </div>)}

      {/* 乐观差距条：L0 − L3，越大回测越乐观。零回合时整行撤下（0.00 不是"不乐观"）。 */}
      {!noRoundTrips && (
        <div className="flex items-center gap-2">
          <span className="hud-label text-xs">{t("optimismGap")}</span>
          <span className="font-mono text-sm text-loom-amber">{fmt(report.optimism_gap)}</span>
          <span className="text-xs text-slate-600">{t("optimismGapHint")}</span>
        </div>)}

      {/* 柱图（纯 div，无依赖）——净利正绿负红，L0 高亮金框（最乐观的谎言起点） */}
      <div className="grid grid-cols-4 gap-3 pt-1">
        {levels.map((l) => {
          // 恰好 0 不着色：绿=更好、红=更差是这块面板的颜色约定，而 0 既不是好也不是
          // 坏（零回合时它甚至根本不是一个结果）。中性 slate 一路用到柱子与数字。
          const pos = l.net_pnl > 0;
          const zero = l.net_pnl === 0;
          const barTone = zero ? "bg-slate-500/50" : pos ? "bg-loom-green/70" : "bg-loom-red/70";
          const textTone = zero ? "text-slate-400" : pos ? "text-loom-green" : "text-loom-red";
          return (
            <div key={l.level} className="flex flex-col items-center gap-1">
              <div className="relative w-full" style={{ height: H }}>
                {/* 零线 */}
                <div className="absolute left-0 right-0 border-t border-edge"
                     style={{ top: zeroY }} />
                <div
                  className={`absolute left-1/4 right-1/4 rounded-sm ${l.level === "L0"
                    ? "ring-1 ring-loom-gold " : ""}${barTone}`}
                  style={{ top: barTop(l.net_pnl), height: Math.max(2, barH(l.net_pnl)) }}
                  title={`${l.level} net_pnl ${fmt(l.net_pnl)}`}
                />
              </div>
              <div className={`font-mono text-xs ${textTone}`}>
                {fmt(l.net_pnl)}
              </div>
              <div className="hud-label text-xs text-loom-blue">{l.level}</div>
              <div className="text-xs text-slate-600 text-center leading-tight">
                {LEVEL_DESC_KEYS[l.level] ? t(LEVEL_DESC_KEYS[l.level]) : ""}
              </div>
              {/* 审计 B（metric naming）：`dd` 此前与 run 报告/排行榜的 max_drawdown
                  同名同单位，就摆在同一块屏上——而它的采样基数完全不同（每笔成交一个
                  点 vs 每根 bar 一个点，见 ladderDdHint 与 fidelity.py 的模块契约）。
                  改成 dd@fills 并把基数写进 tooltip，让同名不同物这件事看得见。
                  `pf`：回合数为 0 时不渲染——空回合列表上的盈亏比是个编出来的统计量，
                  无论后端发的是 0.0 还是别的什么。 */}
              <div className="text-xs text-slate-500 font-mono"
                   data-testid={`ladder-metrics-${l.level}`} title={t("ladderDdHint")}>
                {t("ladderDd")} {(l.max_dd * 100).toFixed(1)}% · {l.num_trades}t
                {l.num_trades > 0 && l.profit_factor != null && ` · pf ${l.profit_factor}`}
              </div>
            </div>);
        })}
      </div>
    </div>
  );
}
