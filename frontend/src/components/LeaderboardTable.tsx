// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/LeaderboardTable.tsx —— 基线排行榜表格
// 后端 Board.to_dict：{rows:[{name,kind,net_pnl,return_pct,max_dd,win_rate,num_trades,
// generalization_gap,in_sample_only}], sort_key, ranking_window}——rows 已按排序窗
// return_pct 降序。诚实：蓝图打不过基线如实排在下面；in_sample_only 行视觉降权 +
// 角标（T4 审查建议：防观众忽略未验证行）；运气基线（baseline_random）标 luck 角标。
import { Fragment, useState } from "react";
import EquityChart from "./EquityChart";
import { shortRunId } from "../lib/backtestHistory";
import type { Board, BoardRow } from "../lib/eval";
import { useLang } from "../lib/i18n";
import { formatDateTime } from "../lib/formatLocale";

const num = (v: number, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : "—");

/**
 * `requested`（审计 B · evidence honesty）：这一榜**实际请求的**坐标。选中 run 没有窗口
 * 时（实盘会话不带 start_ms/end_ms，而它常常正是默认选择）前端送出的是 None/None，
 * 后端 `iter_candles(inst, bar, None, None)` 于是拿该标的在库里的**全部** K 线去跑基线
 * ——而周围的文案与 in-code 注释都写着「同窗对比 / 数据窗口沿用选中 run」。数字一个不
 * 改、按钮照旧可点，但这件事必须写在榜的头上。
 *
 * `stale`：这一榜建好之后它的输入（蓝图选择）变了——数字留在屏上（本页从不删证据），
 * 只是不再声称当前。
 */
export default function LeaderboardTable({ board, requested, stale }: {
  board: Board;
  requested?: { inst?: string | null; bar?: string | null;
                start_ms?: number | null; end_ms?: number | null } | null;
  stale?: boolean;
}) {
  const { t, lang } = useLang();
  // 裁定 E·id42：落库行由**后端**发下来（`stored_run_id` 请求字段 → 行上的
  // `from_stored_run`），与其余行一同排好序。前端此前那份"本地拼一行 + 本地判不一致 +
  // 本地排名例外"已删除：同一个映射不留两份实现，而不可比的那半边归后端在入口 422 拒
  // 掉（一行用别的窗口量出来的 return_pct 混进同一次排序，是假排名不是带警告的对照）。
  // 所以这里没有排名例外可写——rows 就是后端排好的那一份。
  const rows = board.rows ?? [];
  const wholeDataset = !!requested
    && (requested.start_ms === null || requested.start_ms === undefined)
    && (requested.end_ms === null || requested.end_ms === undefined);
  const fmtMs = (ms: number | null | undefined) =>
    (typeof ms === "number" ? formatDateTime(ms, lang) : null);
  // W3（E2）：行证据下钻——一次只摊开一行（同屏两张权益图只会让人对错窗口）。
  // key 与 <tr> 的 React key 同构（name+序号）：同名行（不同 kind）也各归各。
  const [openRow, setOpenRow] = useState<string | null>(null);
  if (!rows.length) return <div className="text-xs text-slate-500">{t("noData")}</div>;

  return (
    <div className="panel hud-frame p-3 space-y-2">
      <div className="flex items-baseline gap-3 flex-wrap">
        <div className="hud-label text-loom-green">{t("leaderboardTitle")}</div>
        <span className="text-xs text-slate-500">{t("leaderboardHint")}</span>
        {/* `ranking_window` 早就在载荷里，此前一个界面都没渲染过它。 */}
        {board.ranking_window && (
          <span data-testid="board-ranking-window" className="font-mono text-xs text-slate-500">
            {t("boardRankingWindow")} {board.ranking_window}
          </span>)}
      </div>
      {/* 请求坐标自述 + 无窗口时的作用域警告（见 requested 的说明）。 */}
      {requested && (
        <div data-testid="board-window" className="font-mono text-xs text-slate-500">
          <span className="hud-label text-xs mr-1 font-sans">{t("boardWindowLabel")}</span>
          {requested.inst} · {requested.bar}
          {fmtMs(requested.start_ms) && fmtMs(requested.end_ms)
            ? ` · ${fmtMs(requested.start_ms)} ~ ${fmtMs(requested.end_ms)}` : ""}
        </div>)}
      {wholeDataset && (
        <div data-testid="leaderboard-window-whole-dataset"
             className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs leading-snug text-loom-amber">
          {t("boardWholeDataset")}
        </div>)}
      {stale && (
        <div data-testid="board-stale"
             className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs text-loom-amber">
          {t("staleInputs")}
        </div>)}
      <div className="overflow-x-auto">
        <table className="w-full text-xs font-mono">
          <thead>
            <tr className="text-slate-500 text-xs uppercase tracking-wider">
              <th className="text-left py-1 pr-2">{t("rank")}</th>
              <th className="text-left py-1 pr-2">{t("thName")}</th>
              <th className="text-right py-1 px-2">{t("thReturnPct")}</th>
              <th className="text-right py-1 px-2">{t("thNetPnl")}</th>
              <th className="text-right py-1 px-2">{t("thMaxDd")}</th>
              <th className="text-right py-1 px-2">{t("winRate")}</th>
              <th className="text-right py-1 px-2">{t("thTrades")}</th>
              <th className="text-right py-1 pl-2">{t("generalizationGap")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r: BoardRow, i) => {
              const luck = r.name === "baseline_random";
              const isBp = r.kind === "blueprint";
              // 落库行：判据就是后端契约里的那一个——`from_stored_run !== null`
              // （每一行都带这个键，现算的行是 null）。蓝色左边框把它与现算行在**视觉上**
              // 分开，不只靠一枚徽章。
              const stored = r.from_stored_run != null && r.from_stored_run !== "";
              // 徽章上的 id 必须是**撑起这一行排名数字的那一条**（审计复审 · evidence
              // provenance）。后端 eval/leaderboard.py:280 在有 valid 槽时按 valid 那份
              // 报告排名——`ranked_report = valid_report if valid else train_report`，
              // return_pct / net_pnl / max_dd / win_rate / num_trades / 权益曲线 / 成交笔数
              // 全取 ranked；train 那一份只再用来算 generalization_gap。而两个出处键里
              // `from_stored_run` 是 **train 槽**（app.py 从 stored_run_id 填）。
              //
              // 于是分割配对的行此前印的是 train 的 id，而屏上每一个数字来自 valid：
              // 顺着这个 id 点进 Terminal 会看到一份对不上的报告。`from_stored_valid_run`
              // 早就在载荷里，一个界面都没读过它。
              //
              // 两个 id 都点名（而不是把 train 换掉）：train 那一发确实也撑着这一行的
              // 一个数（泛化差额），删掉它等于把另一半出处藏起来。
              const validRunId = r.from_stored_valid_run != null && r.from_stored_valid_run !== ""
                ? r.from_stored_valid_run : null;
              const rankedRunId = validRunId ?? r.from_stored_run;
              const splitPaired = stored && validRunId !== null && validRunId !== r.from_stored_run;
              // in_sample_only 行整体降透明度（视觉降权），蓝图行金色高亮以便对比。
              const rowCls = `${r.in_sample_only ? "opacity-55 " : ""}${isBp
                ? "bg-loom-gold/5" : ""}${stored ? " border-l-2 border-l-loom-blue/70" : ""
                } border-t border-edge/60`;
              const ret = r.return_pct;
              const rowKey = `${r.name}:${i}`;
              const expanded = openRow === rowKey;
              const curve = (r.equity_curve ?? []) as [number, number][];
              return (
                <Fragment key={rowKey}>
                <tr className={`${rowCls} cursor-pointer`}
                    data-testid={stored ? "board-row-stored" : "board-row"}
                    aria-expanded={expanded} title={t("rowEvidenceHint")}
                    // 键盘也得摸得到：能点的东西不许只能用鼠标点。
                    tabIndex={0}
                    onKeyDown={(ev) => {
                      if (ev.key !== "Enter" && ev.key !== " ") return;
                      ev.preventDefault();
                      setOpenRow((prev) => (prev === rowKey ? null : rowKey));
                    }}
                    onClick={() => setOpenRow((prev) => (prev === rowKey ? null : rowKey))}>
                  <td className="py-1 pr-2 text-slate-500">{i + 1}</td>
                  <td className="py-1 pr-2">
                    <span className={isBp ? "text-loom-gold" : "text-slate-300"}>{r.name}</span>
                    {stored && (
                      <span data-testid="board-row-provenance"
                            title={splitPaired ? t("boardStoredRowSplitHint") : t("boardStoredRowHint")}
                            className="ml-1 rounded bg-loom-blue/20 px-1 text-xs text-loom-blue">
                        {splitPaired ? t("boardStoredRankedOn") : t("boardStoredRow")}{" "}
                        <span className="font-mono" data-testid="board-row-ranked-run">
                          {shortRunId(rankedRunId!)}
                        </span>
                        {splitPaired && (
                          <>
                            {" · "}{t("boardStoredTrainSlot")}{" "}
                            <span className="font-mono" data-testid="board-row-train-run">
                              {shortRunId(r.from_stored_run!)}
                            </span>
                          </>)}
                      </span>)}
                    {luck && (
                      <span className="ml-1 px-1 rounded bg-loom-blue/20 text-loom-blue text-xs">
                        {t("luckBaseline")}
                      </span>)}
                    {r.in_sample_only && (
                      <span className="ml-1 px-1 rounded bg-loom-amber/20 text-loom-amber text-xs">
                        {t("inSampleOnly")}
                      </span>)}
                  </td>
                  <td className={`py-1 px-2 text-right ${ret >= 0 ? "text-loom-green" : "text-loom-red"}`}>
                    {num(ret)}
                  </td>
                  <td className="py-1 px-2 text-right text-slate-300">{num(r.net_pnl)}</td>
                  <td className="py-1 px-2 text-right text-slate-400">{num(r.max_dd * 100, 1)}%</td>
                  <td className="py-1 px-2 text-right text-slate-400">{num(r.win_rate * 100, 0)}%</td>
                  <td className="py-1 px-2 text-right text-slate-400">{r.num_trades}</td>
                  <td className="py-1 pl-2 text-right">
                    {r.generalization_gap == null
                      ? <span className="text-slate-600">—</span>
                      : <span className={r.generalization_gap > 0 ? "text-loom-red" : "text-loom-green"}>
                          {num(r.generalization_gap)}
                        </span>}
                  </td>
                </tr>
                {/* 展开的行证据：这一行**排序窗那份报告自己的**权益曲线与成交笔数
                    （后端 aab0eb3 随行发来）。曲线缺席（旧后端 / 空报告）时如实说
                    "此行未携带权益曲线"，绝不画一张空图冒充证据。 */}
                {expanded && (
                  <tr data-testid={`board-row-evidence-${r.name}`} className={rowCls}>
                    <td colSpan={8} className="px-2 pb-2">
                      <div className="space-y-1">
                        {/* 成交笔数只在后端真发了 fills_count 时才说——num_trades 是
                            另一个口径（一笔交易可含多次成交），拿它顶替等于换算一个
                            后端没说过的数。 */}
                        {typeof r.fills_count === "number" && (
                          <div data-testid="board-row-fills"
                               className="font-mono text-xs text-slate-400">
                            {r.fills_count} {t("fillsUnit")}
                          </div>)}
                        {/* 抽样披露：后端超过 500 点就等距抽样并把真实点数与
                            downsampled 标记随行发来——那两个字段存在的唯一理由就是
                            让这里说实话。只在 === true 且真实点数确是数字时才说，
                            旧后端不发时两个方向都不作声（既不说完整也不说抽样）。 */}
                        {r.equity_curve_downsampled === true
                          && typeof r.equity_curve_points === "number" && (
                          <div data-testid="board-row-curve-sampled"
                               className="font-mono text-xs text-loom-amber">
                            {curve.length} / {r.equity_curve_points} {t("curvePointsUnit")}
                            {" · "}{t("curveSampled")}
                          </div>)}
                        {curve.length > 0
                          ? <div data-testid="board-row-curve"><EquityChart curve={curve} height={120} /></div>
                          : <div data-testid="board-row-nocurve" className="text-xs text-loom-amber">
                              {t("noEquityCurve")}
                            </div>}
                      </div>
                    </td>
                  </tr>)}
                </Fragment>);
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
