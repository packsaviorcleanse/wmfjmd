// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/AblationTable.tsx —— 委员会消融三臂对比 + 护栏价值
// 后端 AblationReport.to_dict：{arms:[{arm,run_id,bars,summary{},num_vetoes,num_trades,
// verdict_counts{}}], guardrail_value: {net_pnl_delta, guardrail_helped, ...} | null}。
// 诚实：guardrail_helped 正负如实（负=护栏帮倒忙，红色 delta 原样展示，别藏）。
import { Fragment } from "react";
import type { AblationReport, AblationScope, ArmResult } from "../lib/eval";
import { VERDICT_META } from "../lib/insights";
import { shortRunId } from "../lib/backtestHistory";
import { downloadText } from "../lib/download";
import { useLang, type LangKey } from "../lib/i18n";
import { formatDateTime } from "../lib/formatLocale";

const num = (v: unknown, d = 2) =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(d) : "—";

/**
 * 护栏行的两个 Δ 都是**百分点**差值，必须标出来（回撤单位扫尾的漏网处）。
 *
 *  · `return_pct_delta` —— return_pct 后端已经 ×100（paper.py `(…-1)*100`），差值直接是 pp；
 *  · `max_drawdown_delta` —— max_drawdown 是 **0–1 小数**（paper.py `round(max_dd, 6)`），
 *    而同一张表上方那一列是 `(max_drawdown * 100).toFixed(1)%`。此前这一行裸写
 *    `toFixed(4)`，于是「13.2% → 5.1%」的改善在两行之下读成 `0.0810`：同屏同一个量、
 *    两个相差 100 倍的刻度，且都不带单位。这里换算到与那一列同一个刻度并标 `pp`。
 *
 * 非数字（旧后端 / 缺键）一律 "—"，不给 "—" 挂单位。
 */
const pp = (v: unknown, scale = 1, d = 2) =>
  typeof v === "number" && Number.isFinite(v) ? `${(v * scale).toFixed(d)}pp` : "—";

// 臂标签走词典（审计 W2）；词表外的臂名原样展示，不臆造翻译。
const ARM_LABEL_KEYS: Record<string, LangKey> = {
  full: "armFull", no_risk_officer: "armNoRiskOfficer", no_rag: "armNoRag",
};

// W3：verdict_counts = 反思四象限（过程好坏 × 结局好坏，见 reflection.py::_classify）
// 按臂计数——此前被前端整段丢弃。非空才渲染一行紧凑徽章（空则整行不出，不留空列）。
// 复用 Terminal 洞察面板的同一套 VERDICT_META（同色同标签，招牌 reasonable_but_wrong
// 带琥珀高亮环）；词表外的 token 原样吐出，不臆造标签。
// 审计复审：pred_hit/pred_miss 现在**在**词表里了（VERDICT_META 补了这两项，理由见
// insights.ts）——所以它们在这里也走标签+颜色，与 Terminal 判定卡、MemoryWorkspace
// 教训列表三处同义。仍在词表外的 token 照旧原样吐出。
const VERDICT_ORDER = [
  "reasonable_and_right", "reasonable_but_wrong", "lucky", "bad_process",
] as const;

function orderedVerdicts(counts: Record<string, number> | undefined): [string, number][] {
  const vc = counts ?? {};
  const known = VERDICT_ORDER
    .filter((k) => typeof vc[k] === "number" && vc[k] > 0)
    .map((k) => [k, vc[k]] as [string, number]);
  // 词表外的 verdict（非四象限）也如实展示——排在已知四象限之后，键序稳定。
  const extra = Object.keys(vc)
    .filter((k) => !(VERDICT_ORDER as readonly string[]).includes(k)
      && typeof vc[k] === "number" && vc[k] > 0)
    .sort()
    .map((k) => [k, vc[k]] as [string, number]);
  return [...known, ...extra];
}

/**
 * `shortId`（missing-UI W3 · E7）：导出文件名里的那截身份——由调用方给（Eval 传
 * 当前聚焦 run 的短 id）。缺省 "unknown"：宁可文件名说"不知道是哪一发"，也不编
 * 一个看起来像 run id 的东西。
 */
export default function AblationTable({ report, shortId, scope, burned }: {
  report: AblationReport; shortId?: string;
  /**
   * `burned`（裁定 D·id67）：这份报告是不是一次**已授权的实时燃烧**算出来的。
   *
   * 为真时把既有的「导出 JSON」从一个安静的角落按钮升格成一句明确的提示——因为此时
   * 这份表是用户真金白银换来的，而它只活在本页的组件 state 里：离开本页（包括点开上面
   * 那个臂 run 链接）就得再烧一次配额才能拿回来。此前一个字都不说，用户是在不知情的
   * 情况下点掉它的。
   *
   * 只做提示，不做挽留：不拦导航、不弹确认、不往 sessionStorage 里存（那是被否掉的
   * option B——一份"从上次会话恢复"的付费报告贴在一条可能早已变过的 run 旁边，是另一
   * 个更难收拾的诚实问题）。缺席/false → 逐字保持原样（离线 demo 与未授权路径没有这
   * 个成本，不该被同一句话恐吓）。
   */
  burned?: boolean;
  /**
   * `scope`（审计 B · evidence provenance）：这份报告的产地——哪张蓝图、哪个标的/周期、
   * 哪段窗口，以及它是不是那个固定坐标的离线 demo 预设。报告载荷本身一个坐标都不带
   * （AblationReport.to_dict 只有 arms + guardrail_value），所以由发出请求的一方记录并
   * 传进来。缺席（旧调用方）时整行不渲染——不猜一个产地。
   */
  scope?: AblationScope | null;
}) {
  const { t, lang } = useLang();
  const arms = report.arms ?? [];
  if (!arms.length) return <div className="text-xs text-slate-500">{t("noData")}</div>;
  const gv = report.guardrail_value;
  const fmtMs = (ms: number | null) => (ms === null ? null : formatDateTime(ms, lang));
  const scopeWindow = scope
    ? (scope.start_ms === null && scope.end_ms === null
        ? t("ablationScopeFullHistory")
        : `${fmtMs(scope.start_ms) ?? "…"} ~ ${fmtMs(scope.end_ms) ?? "…"}`)
    : null;

  // 导出的是**后端返回的那一份**（不裁剪、不重排键）——导出的东西要能被外部工具
  // 当作与屏上同一份读。
  const exportJson = () => {
    downloadText(`alphaloom_ablation_${shortId || "unknown"}.json`,
                 "application/json", JSON.stringify(report, null, 2));
  };

  return (
    <div className="panel hud-frame p-3 space-y-3">
      <div className="flex items-baseline gap-3 flex-wrap">
        <div className="hud-label text-loom-red">{t("ablationTitle")}</div>
        <span className="text-xs text-slate-500">{t("ablationHint")}</span>
        {/* burned 时导出键换成琥珀强调：它此刻是这份付费产物唯一的出路。 */}
        <button type="button" onClick={exportJson} data-testid="ablation-export"
                title={t("exportAblationHint")}
                className={`ml-auto rounded border px-2 py-0.5 text-xs font-semibold ${
                  burned
                    ? "border-loom-amber/60 bg-loom-amber/15 text-loom-amber hover:text-loom-gold"
                    : "border-edge bg-bg/40 text-slate-300 hover:text-slate-100"}`}>
          {t("exportJson")}
        </button>
      </div>

      {/* 裁定 D·id67：把代价说在点击**之前**。 */}
      {burned && (
        <div data-testid="ablation-export-prompt"
             className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1
                        text-xs leading-snug text-loom-amber">
          {t("ablationExportPrompt")}
        </div>)}

      {/* 产地行（审计 B）：一个护栏数字必须说得出它是哪张蓝图、哪段窗口算出来的——
          尤其因为「跑离线 Demo」写的是同一个结果槽，而它用的是服务端固定坐标，与屏上
          选中的 run 毫无关系；换了 bpSel 之后这张表也照旧留在屏上（有意保留：清空
          用户的证据是另一件事），那时它更需要自己报出身。 */}
      {scope && (
        <div data-testid="ablation-scope"
             className={`text-xs leading-snug ${scope.demo ? "text-loom-amber" : "text-slate-500"}`}>
          <span className="hud-label text-xs mr-1">{t("ablationScope")}</span>
          {scope.demo ? (
            <span data-testid="ablation-scope-demo">{t("ablationScopeDemo")}</span>
          ) : null}
          {scope.blueprint_id && (
            <span className="font-mono" title={arms[0]?.blueprint_id ?? undefined}>
              {" "}{scope.blueprint_id}
            </span>)}
          {scope.inst && <span className="font-mono">{" · "}{scope.inst} · {scope.bar}</span>}
          {scopeWindow && <span className="font-mono">{" · "}{scopeWindow}</span>}
          <span className="font-mono">{" · "}{arms[0]?.bars ?? "—"} bars</span>
        </div>)}

      <div className="overflow-x-auto">
        <table className="w-full text-xs font-mono">
          <thead>
            <tr className="text-slate-500 text-xs uppercase tracking-wider">
              <th className="text-left py-1 pr-2">{t("arm")}</th>
              <th className="text-right py-1 px-2">{t("thNetPnl")}</th>
              <th className="text-right py-1 px-2">{t("thReturnPct")}</th>
              <th className="text-right py-1 px-2">{t("thMaxDd")}</th>
              <th className="text-right py-1 px-2">{t("thTrades")}</th>
              <th className="text-right py-1 pl-2">{t("vetoes")}</th>
            </tr>
          </thead>
          <tbody>
            {arms.map((a: ArmResult) => {
              const s = a.summary ?? {};
              const pnl = s.net_pnl as number | undefined;
              const isFull = a.arm === "full";
              const verdicts = orderedVerdicts(a.verdict_counts);
              return (
                <Fragment key={a.arm}>
                <tr className={`border-t border-edge/60 ${isFull ? "bg-loom-green/5" : ""}`}>
                  <td className="py-1 pr-2 text-slate-300">
                    {ARM_LABEL_KEYS[a.arm] ? t(ARM_LABEL_KEYS[a.arm]) : a.arm}
                    {/* W3（E1）：臂 run 现在真落库了（后端 aab0eb3：GET /api/runs/{id}
                        给全份报告，label "ablation:<arm>"）——此前这个 run_id 只在
                        payload 里躺着，屏幕上一个字都没有、也无处可去。短 id 上屏，
                        全 id 挂 title，链接直达测谎仪同款深链。 */}
                    {/* 裁定 D·id67：**只有这一个链接**加 target="_blank"。
                        理由是这个链接特别：它离开的这一页正握着一份付费买来、且哪儿都
                        没存的报告（ablation/card/board/genealogy 全在组件 state 里，
                        App 的路由 ternary 会把 Eval 整个卸载，回来只能再花一次配额重
                        算）。同标签页跳转因此是一个"点一下就烧掉你最贵的那份产物"的
                        控件——而它的 title 上还写着"已落库"。
                        全站其余深链（LiveDesk / Studio / Backtest / 本页别处）**一律
                        不动**：它们离开的页面没有不可重建的状态，为一致性把它们统统改
                        成新标签页反而会在这个哈希路由 SPA 里冷启动一整个第二实例。
                        rel="noopener" 与 target 同生：新窗口不该拿到 window.opener。 */}
                    {a.run_id && (
                      <a href={`#/terminal?run=${a.run_id}`} data-testid="arm-run-link"
                         target="_blank" rel="noopener"
                         title={`${t("armRunHint")}: ${a.run_id}`}
                         className="ml-2 font-mono text-xs text-loom-blue hover:underline">
                        {shortRunId(a.run_id)}
                      </a>)}
                  </td>
                  <td className={`py-1 px-2 text-right ${typeof pnl === "number"
                    ? (pnl >= 0 ? "text-loom-green" : "text-loom-red") : "text-slate-500"}`}>
                    {num(pnl)}
                  </td>
                  <td className="py-1 px-2 text-right text-slate-400">{num(s.return_pct)}</td>
                  <td className="py-1 px-2 text-right text-slate-400">
                    {typeof s.max_drawdown === "number" ? `${(s.max_drawdown * 100).toFixed(1)}%` : "—"}
                  </td>
                  <td className="py-1 px-2 text-right text-slate-400">{a.num_trades}</td>
                  <td className="py-1 pl-2 text-right text-loom-amber">{a.num_vetoes}</td>
                </tr>
                {/* W3：反思四象限计数——非空才出一行紧凑徽章（空则整行不渲染，不留空列）。
                    现有六列的臂行**逐字不变**（回归锁）；徽章跨列摆在其下方一行。 */}
                {verdicts.length > 0 && (
                  <tr data-testid={`verdicts-${a.arm}`} className={isFull ? "bg-loom-green/5" : ""}>
                    <td colSpan={6} className="pb-1.5 pl-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="hud-label text-xs text-slate-500">{t("verdicts")}</span>
                        {verdicts.map(([k, n]) => {
                          const meta = VERDICT_META[k];
                          const cls = meta?.cls ?? "bg-edge/60 text-slate-400";
                          const label = meta ? t(meta.labelKey) : k;
                          return (
                            <span key={k} title={label}
                                  className={`px-1.5 py-0.5 rounded text-xs ${cls}${
                                    meta?.signature ? " ring-1 ring-loom-amber/60" : ""}`}>
                              {label} <span className="font-mono">{n}</span>
                            </span>);
                        })}
                      </div>
                    </td>
                  </tr>)}
                </Fragment>);
            })}
          </tbody>
        </table>
      </div>

      {/* 护栏价值：full − no_risk_officer 的净利差。正负如实（负 = 护栏帮倒忙）。 */}
      {gv ? (
        <div className="panel p-2 bg-void/40 space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="hud-label text-xs">{t("guardrailValue")}</span>
            <span className={`font-mono text-sm ${gv.net_pnl_delta >= 0
              ? "text-loom-green" : "text-loom-red"}`}>
              {num(gv.net_pnl_delta)}
            </span>
            <span className={`px-1.5 py-0.5 rounded text-xs ${gv.guardrail_helped
              ? "bg-loom-green/20 text-loom-green" : "bg-loom-red/20 text-loom-red"}`}>
              {gv.guardrail_helped ? t("guardrailHelped") : t("guardrailHurt")}
            </span>
          </div>
          <div className="text-xs text-slate-500 font-mono" data-testid="guardrail-deltas">
            full {num(gv.net_pnl_full)} vs −risk {num(gv.net_pnl_no_risk_officer)}
            {" · "}return Δ {pp(gv.return_pct_delta)} · dd Δ {pp(gv.max_drawdown_delta, 100, 1)}
            {" · "}vetoes {gv.num_vetoes_full}
          </div>
          <div className="text-xs text-slate-600 leading-tight">{gv.note}</div>
        </div>
      ) : (
        <div className="text-xs text-slate-500">
          {t("guardrailValue")}: {t("noData")} {t("guardrailMissingArms")}
        </div>)}
    </div>
  );
}
