// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// —— 单个委员会角色卡：展示解析后的角色 JSON 对象（dict）字段 ——
// 后端 committee_trace 是 list[dict]：策略师 {side,rationale,confidence} /
// 风控官 {veto,concern,confidence} / 主席 {side,rationale,confidence}。
// 角色标签**按元素形状推断**（inferCommitteeRole）——不按下标：消融 no_risk_officer
// 臂 trace 只有 [策略师,主席]，按下标会把主席误标成 risk officer（T4 审查遗留必修）。
// 已知字段结构化展示，其余字段回退 JSON。
import type { CommitteeRole } from "../lib/insights";
import { inferCommitteeRole } from "../lib/eval";
import { useLang } from "../lib/i18n";

export function CommitteeRoleCard(
  { role, idx, trace }: { role: CommitteeRole; idx: number; trace: CommitteeRole[] },
) {
  const { t } = useLang();
  // 审计 W2：三个已知角色标签走词典；后端透传的词表外角色串原样展示，不臆造翻译。
  const inferred = inferCommitteeRole(trace, idx);
  const label = inferred === "strategist" ? t("roleStrategist")
    : inferred === "risk officer" ? t("roleRiskOfficer")
      : inferred === "chair" ? t("roleChair") : inferred;
  const side = typeof role.side === "string" ? role.side : undefined;
  const rationale = typeof role.rationale === "string" ? role.rationale : undefined;
  const concern = typeof role.concern === "string" ? role.concern : undefined;
  const confidence = typeof role.confidence === "number" ? role.confidence : undefined;
  const veto = typeof role.veto === "boolean" ? role.veto : undefined;
  // "role" 已作卡头标签展示（inferCommitteeRole 标签优先）——不再进 extras 兜底块
  const known = new Set(["side", "rationale", "concern", "confidence", "veto", "role"]);
  const extras = Object.keys(role).filter((k) => !known.has(k));
  const structured = side !== undefined || rationale !== undefined
    || concern !== undefined || confidence !== undefined || veto !== undefined;

  return (
    <div className="text-xs border-l-2 border-loom-amber/50 pl-1.5 space-y-0.5">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="hud-label text-xs text-loom-amber">{label}</span>
        {side && <span className="font-mono text-slate-200">{side}</span>}
        {veto !== undefined && (
          <span className={`px-1 py-0.5 rounded text-xs ${veto
            ? "bg-loom-red/20 text-loom-red" : "bg-loom-green/20 text-loom-green"}`}>
            {veto ? t("vetoBadge") : t("noVetoBadge")}
          </span>)}
        {confidence !== undefined && (
          <span className="font-mono text-loom-green">{confidence.toFixed(2)}</span>)}
      </div>
      {rationale && <div className="text-slate-400">{rationale}</div>}
      {concern && <div className="text-slate-400">{concern}</div>}
      {(!structured || extras.length > 0) && (
        <pre className="text-xs font-mono text-slate-500 whitespace-pre-wrap max-h-24 overflow-auto">
          {JSON.stringify(structured ? Object.fromEntries(extras.map((k) => [k, role[k]])) : role, null, 2)}
        </pre>)}
    </div>
  );
}
