// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/ScorecardPanel.tsx —— 蓝图记分卡：综合分大字 + 四维分项 +
// 证据覆盖（缺证据如实标注）+ 权重可见（点开看批判 notes）。
// 后端 Scorecard.to_dict：{composite, components{4}, weights{4}, evidence_coverage{..+ratio},
// generalization_gap, in_sample_only, ..., notes[]}。诚实：缺证据/低分不美化。
import { useState } from "react";
import type { AblationScope, Scorecard } from "../lib/eval";
import { downloadText } from "../lib/download";
import { useLang, type LangKey } from "../lib/i18n";

// 分项/证据标签走词典（审计 W2）；词表外的后端键原样展示，不臆造翻译。
const COMP_LABEL_KEYS: Record<string, LangKey> = {
  valid_performance: "compValidPerf", generalization: "compGeneralization",
  fidelity: "compFidelity", determinism: "compDeterminism",
};
// evidence_coverage 里除 "ratio" 外的布尔证据维度。
const EVIDENCE_LABEL_KEYS: Record<string, LangKey> = {
  valid_window: "evValidWindow", fidelity_ladder: "evFidelityLadder",
  cost_certificate: "evCostCert", ablation: "evAblation", trading_activity: "evTrading",
};

function scoreColor(v: number): string {
  if (v >= 66) return "text-loom-green";
  if (v >= 40) return "text-loom-amber";
  return "text-loom-red";
}

/**
 * `onEvidenceFocus`（missing-UI W3 · E6）：点一枚证据 chip → 跳到**产出这条证据的
 * 区块**。给了才把 chip 渲染成按钮（没有落点的按钮是一次静默 no-op，比不可点更坏）。
 * `shortId`（E7）：导出文件名里的那截身份，缺省 "unknown"（不编一个假 id）。
 */
export default function ScorecardPanel({ card, shortId, onEvidenceFocus,
                                        ablationScope, ablationMismatch, stale }: {
  card: Scorecard; shortId?: string; onEvidenceFocus?: (key: string) => void;
  /**
   * `ablationScope` / `ablationMismatch`（审计 B · evidence honesty）：`ablation` 这一枚 ✓
   * 是**蓝图级**证据——它可以来自另一张蓝图、另一段窗口，甚至来自那个服务端固定坐标的
   * 离线 demo 预设，而它照样把 evidence_coverage 的勾翻成 ✓、把覆盖率抬上去，并被整份
   * 嵌进导出的 JSON。跨 run 复用是有意保留的立场，所以这里补的是**署名**而不是闸门：
   * ✓ 后面写上它的产地，产地与被评分的 run 不一致时再加一条明说这件事的琥珀标记。
   */
  ablationScope?: AblationScope | null;
  ablationMismatch?: boolean;
  /** 建卡之后它的输入（压力滑点 / 消融 / run）变了——数字留着，但不再声称当前。 */
  stale?: boolean;
}) {
  const { t } = useLang();
  const [showCritique, setShowCritique] = useState(false);
  const comp = card.composite ?? 0;
  // ✓/✗ 之外的产地后缀：只挂在 ablation 这一维上（其余四维都随这条 run 自己的报告走）。
  const ablationSuffix = ablationScope
    ? (ablationScope.demo
        ? ` (${ablationScope.blueprint_id ?? "demo"} · demo)`
        : ablationScope.blueprint_id ? ` (${ablationScope.blueprint_id})` : "")
    : "";

  // 导出的是**后端返回的那一份**（评分数学只在后端一处，导出的自然也该是它的原话）。
  const exportJson = () => {
    downloadText(`alphaloom_scorecard_${shortId || "unknown"}.json`,
                 "application/json", JSON.stringify(card, null, 2));
  };

  return (
    <div className="panel hud-frame p-3 space-y-3">
      <div className="flex items-center gap-2 flex-wrap">
        <div className="hud-label text-loom-violet">{t("scorecardTitle")}</div>
        <button type="button" onClick={exportJson} data-testid="scorecard-export"
                title={t("exportScorecardHint")}
                className="ml-auto rounded border border-edge bg-bg/40 px-2 py-0.5
                           text-xs font-semibold text-slate-300 hover:text-slate-100">
          {t("exportJson")}
        </button>
      </div>

      {/* 审计 B（derived-state staleness）：这张卡是一次**快照**——它的三个输入（压力
          滑点档下算出的阶梯、被带进来的那份消融、被评分的那条 run）此后都能各自改变，
          而卡上的综合分不会重算。数字不删（本页的立场是"绝不删用户的证据，只加标注"），
          但它必须停止声称自己描述的是现在屏上这些输入。 */}
      {stale && (
        <div data-testid="scorecard-stale"
             className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs text-loom-amber">
          {t("staleInputs")}
        </div>)}

      <div className="flex items-center gap-4 flex-wrap">
        {/* 综合分大字 */}
        <div>
          <div className="hud-label text-xs">{t("composite")}</div>
          <div className={`font-mono text-4xl leading-none ${scoreColor(comp)}`}>
            {comp.toFixed(1)}
          </div>
        </div>
        {card.in_sample_only && (
          <span className="px-1.5 py-0.5 rounded bg-loom-amber/20 text-loom-amber text-xs">
            {t("inSampleOnly")}
          </span>)}
        {typeof card.generalization_gap === "number" && (
          <div className="text-xs">
            <span className="text-slate-500">{t("generalizationGap")} </span>
            <span className={`font-mono ${card.generalization_gap > 0 ? "text-loom-red" : "text-loom-green"}`}>
              {card.generalization_gap.toFixed(2)}
            </span>
          </div>)}
      </div>

      {/* 四维分项 + 权重 */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {Object.entries(card.components ?? {}).map(([k, v]) => (
          <div key={k} className="panel p-2 bg-void/40">
            <div className="hud-label text-xs">{COMP_LABEL_KEYS[k] ? t(COMP_LABEL_KEYS[k]) : k}</div>
            <div className={`font-mono text-lg ${scoreColor(v)}`}>{v.toFixed(1)}</div>
            {typeof card.weights?.[k] === "number" && (
              <div className="text-xs text-slate-600">
                {t("weights")} {(card.weights[k] * 100).toFixed(0)}%
              </div>)}
          </div>))}
      </div>

      {/* 证据覆盖：缺证据如实显示（红叉），别假装满分 */}
      <div className="space-y-1">
        <div className="hud-label text-xs">
          {t("evidenceCoverage")}
          {typeof card.evidence_coverage?.ratio === "number" && (
            <span className="ml-2 font-mono text-slate-400">
              {(Number(card.evidence_coverage.ratio) * 100).toFixed(0)}%
            </span>)}
        </div>
        <div className="flex flex-wrap gap-1">
          {Object.entries(card.evidence_coverage ?? {})
            .filter(([k]) => k !== "ratio")
            .map(([k, present]) => {
              const cls = `px-1.5 py-0.5 rounded text-xs font-mono ${present
                ? "bg-loom-green/15 text-loom-green" : "bg-loom-red/15 text-loom-red"}`;
              const body = `${present ? "✓" : "✗"} ${
                EVIDENCE_LABEL_KEYS[k] ? t(EVIDENCE_LABEL_KEYS[k]) : k}${
                k === "ablation" && present ? ablationSuffix : ""}`;
              // 有落点才做成按钮：✗ 的 chip 尤其要能把人送到**能补上这条证据的那个
              // 按钮**面前，而不是让人对着一个红叉自己找。
              return onEvidenceFocus
                ? <button key={k} type="button" data-testid={`evidence-chip-${k}`}
                          title={t("evidenceChipHint")}
                          onClick={() => onEvidenceFocus(k)}
                          className={`${cls} hover:underline`}>{body}</button>
                : <span key={k} className={cls}>{body}</span>;
            })}
        </div>
        {/* 产地不一致：这份消融覆盖的蓝图/窗口不是被评分的这条 run 的（demo 预设永远
            算不一致——它用的是服务端固定坐标）。琥珀=真但有限定，不是错误。 */}
        {ablationMismatch && (
          <div data-testid="ablation-scope-mismatch"
               className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1 text-xs leading-snug text-loom-amber">
            {t("ablationScopeMismatch")}
          </div>)}
      </div>

      {/* 点开看批判：notes 如实列缺证据/局限 */}
      {(card.notes?.length ?? 0) > 0 && (
        <div>
          <button onClick={() => setShowCritique((s) => !s)}
                  className="text-xs text-loom-blue hover:underline">
            {showCritique ? t("hideCritique") : t("showCritique")} ({card.notes.length})
          </button>
          {showCritique && (
            <ul className="mt-1 space-y-0.5 text-xs text-slate-400 list-disc list-inside">
              {card.notes.map((n, i) => <li key={i}>{n}</li>)}
            </ul>)}
        </div>)}
    </div>
  );
}
