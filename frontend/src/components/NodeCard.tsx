// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/NodeCard.tsx
import { useMemo, useState } from "react";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import { CATEGORY_COLORS, PIN_COLORS, type NodeDef, type PinType } from "../lib/loom";
import { useLang } from "../lib/i18n";

export interface NodeCardData {
  def: NodeDef; params: Record<string, unknown>;
  active?: boolean; blocked?: boolean; breakpoint?: boolean;
  // 通用能力位：把断点圆点置灰 + 换成给定的悬停说明，供"此处布防不会生效"的场景
  // 使用。**当前没有任何挂载方设置它**——Studio 曾用它锁住零断点起跑的 run（后端
  // pause 钩子那时按开跑断点集合条件接线），该限制已随 always-armed 钩子取消，锁
  // 也一并撤除。保留这对 prop 是因为它本身不声称任何后端事实：给了才锁，不给就是
  // 普通可点圆点；将来若有别的面板需要同款诚实禁用，直接传即可。
  breakpointLocked?: boolean; breakpointLockedTip?: string;
  diff?: "added" | "removed" | "changed";   // Copilot diff 预览高亮（绿/红/黄）
  onToggleBreakpoint?: (id: string) => void;
}

const DIFF_RING: Record<NonNullable<NodeCardData["diff"]>, string> = {
  added: "inset 0 0 0 2px rgba(20,122,104,0.78)",
  removed: "inset 0 0 0 2px rgba(199,53,61,0.78)",
  changed: "inset 0 0 0 2px rgba(138,98,0,0.72)",
};

// 摘要词走词典（审计 W2）：none = 无参数占位，unit = 计数单位；参数名本身是机器词，原样。
function summarizeParams(
  params: Record<string, unknown>, none: string, unit: string,
): string {
  const keys = Object.keys(params);
  if (keys.length === 0) return none;
  const preview = keys.slice(0, 3).join(", ");
  return `${keys.length} ${unit} - ${preview}${keys.length > 3 ? ", ..." : ""}`;
}

function Pin({ side, port, pin, idx }: { side: "in" | "out"; port: string; pin: PinType; idx: number }) {
  const y = 34 + idx * 18;
  return (
    <Handle id={`${side}:${port}`} type={side === "in" ? "target" : "source"}
            position={side === "in" ? Position.Left : Position.Right}
            style={{ top: y, background: PIN_COLORS[pin], width: 9, height: 9,
                     border: pin === "risk_stamped_signal" ? "2px solid #8a6200" : "1px solid #ffffff" }}>
      <span className={`absolute text-xs text-slate-400 ${side === "in" ? "left-3" : "right-3"}`}
            style={{ top: -6, whiteSpace: "nowrap" }}>{port}</span>
    </Handle>
  );
}

export default function NodeCard({ id, data }: NodeProps) {
  const { t } = useLang();
  const d = data as unknown as NodeCardData;
  const [paramsOpen, setParamsOpen] = useState(false);
  const color = CATEGORY_COLORS[d.def.category] ?? "#5e6b82";
  const rows = Math.max(Object.keys(d.def.inputs).length, Object.keys(d.def.outputs).length);
  const hasParams = Object.keys(d.params).length > 0;
  const paramsJson = useMemo(() => JSON.stringify(d.params, null, 2), [d.params]);
  return (
    <div className={`panel w-[220px] pb-2 ${d.active ? "node-glow" : ""} ${d.blocked ? "node-blocked" : ""} ${d.diff === "removed" ? "opacity-60" : ""}`}
         style={{ minHeight: 40 + rows * 18, boxShadow: d.diff ? DIFF_RING[d.diff] : undefined }}>
      <div className="flex items-center gap-2 px-2 py-1 rounded-t-lg"
           style={{ background: `${color}22`, borderBottom: `1px solid ${color}55` }}>
        <span className="w-2 h-2 rounded-full" style={{ background: color }} />
        <span className="text-xs font-medium">{d.def.type}</span>
        <span className="text-xs text-slate-500 ml-auto">{id}</span>
        <button title={d.breakpointLocked ? (d.breakpointLockedTip ?? t("breakpointDot")) : t("breakpointDot")}
                disabled={d.breakpointLocked}
                onClick={(e) => { e.stopPropagation(); if (d.breakpointLocked) return; d.onToggleBreakpoint?.(id); }}
                className={`w-3 h-3 rounded-full border ${d.breakpoint ? "bg-loom-red border-loom-red" : "border-slate-600"} ${d.breakpointLocked ? "opacity-30 cursor-not-allowed" : ""}`} />
      </div>
      {Object.entries(d.def.inputs).map(([p, t], i) => <Pin key={p} side="in" port={p} pin={t} idx={i} />)}
      {Object.entries(d.def.outputs).map(([p, t], i) => <Pin key={p} side="out" port={p} pin={t} idx={i} />)}
      <div className="px-2 pt-1 text-xs text-slate-500 font-mono" style={{ marginTop: rows * 18 }}>
        <div className="flex min-w-0 items-center gap-1.5">
          {hasParams && (
            <button type="button"
                    aria-label={t("toggleNodeParams")}
                    aria-expanded={paramsOpen}
                    title={paramsOpen ? t("nodeParamsHideTip") : t("nodeParamsShowTip")}
                    onClick={(e) => { e.stopPropagation(); setParamsOpen((open) => !open); }}
                    className="nodrag nopan shrink-0 rounded border border-edge/70 px-1 py-0.5 text-xs text-slate-400 hover:border-loom-blue/50 hover:text-loom-blue">
              {paramsOpen ? t("nodeParamsHide") : t("nodeParams")}
            </button>
          )}
          <span className="min-w-0 truncate" title={paramsJson}>
            {summarizeParams(d.params, t("nodeNoParams"), t("nodeParamsUnit"))}
          </span>
        </div>
        {paramsOpen && (
          <pre className="nodrag nopan mt-1 max-h-28 overflow-auto rounded border border-edge/60 bg-bg/70 p-1 text-xs leading-snug text-slate-400 whitespace-pre-wrap break-all">
            {paramsJson}
          </pre>
        )}
      </div>
    </div>
  );
}
