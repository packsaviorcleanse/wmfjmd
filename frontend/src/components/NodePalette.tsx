// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/NodePalette.tsx
import { useMemo, useState } from "react";
import { localize, CATEGORY_TEXT_COLORS, type NodeDef } from "../lib/loom";
import { useLang } from "../lib/i18n";

// 类目标题按语言出（审计 W2）：注册表类目是机器词（data/indicator/...），en 保持
// 原词，zh 出中文；词表外类目（如热注册节点自带的新类目）原样展示。
const CATEGORY_LABELS: Record<string, { zh: string; en: string }> = {
  data: { zh: "数据", en: "data" }, indicator: { zh: "指标", en: "indicator" },
  decision: { zh: "决策", en: "decision" }, risk: { zh: "风控", en: "risk" },
  execution: { zh: "执行", en: "execution" }, reflection: { zh: "反思", en: "reflection" },
  rag: { zh: "RAG", en: "rag" },
};

// S8：成本芯片——/api/nodes 序列化的 cost（llm_calls_per_bar / latency_class /
// deterministic）压成一枚小徽记。三态诚实：确定性亮"确定性"；LLM 节点亮
// "LLM ×N/bar · <latency>"；cost 里两样都说不清（如 unknownNodeDef 的 {unknown:true}）
// 就一个都不挂——不替没证据的节点打包票。
//
// review NOTE：`deterministic` 与 `llm_calls_per_bar` 是**两个独立的声明**，后端把
// 注解原样序列化下来。此前 `calls === 0` 会盖过一个明写 `deterministic: false` 的
// 节点（0 次 LLM 调用 ≠ 确定性——读时钟、掷随机数、碰外部状态的节点都可能如此），
// 等于替作者改口。现在：声明在场就服从声明，只有缺省时才由调用数推断。
function costChipText(cost: Record<string, unknown>, det: string): string | null {
  const calls = typeof cost.llm_calls_per_bar === "number" ? cost.llm_calls_per_bar : null;
  const declared = typeof cost.deterministic === "boolean" ? cost.deterministic : null;
  if (declared === true) return det;
  if (calls !== null && calls > 0) {
    const latency = typeof cost.latency_class === "string" && cost.latency_class
      ? ` · ${cost.latency_class}` : "";
    return `LLM ×${calls}/bar${latency}`;
  }
  // 明写 deterministic:false 且 0 次调用：既不是"确定性"也不是 LLM 节点——不挂芯片。
  if (declared === false) return null;
  return calls === 0 ? det : null;
}

export default function NodePalette({ defs, onAdd, sandboxedTypes, onRemove }: {
  defs: Record<string, NodeDef>;
  onAdd: (type: string) => void;
  /**
   * 本会话经 /api/nodes/custom 注册成功的 type（Studio 记账）。
   * 为什么仍需要它：GET /api/nodes 现在**已带** `sandboxed` 字段（commit 31ce2bc），
   * 内置 false、自定义 true——那是权威真源。本集合只是 belt-and-suspenders：覆盖
   * 「刚注册成功、但还没重新拉取 /api/nodes」那个同会话窗口，让徽标早一步亮。所以
   * 「沙箱」徽标取两者的并：def.sandboxed（权威）∪ 本会话注册过的 type（临时兜底）。
   * 宁可早一步点亮，绝不给内置节点乱扣帽子。
   */
  sandboxedTypes?: ReadonlySet<string>;
  /**
   * S4：移除热注册的自定义节点（DELETE /api/nodes/custom/{type}——确认与请求由
   * Studio 持有）。只有沙箱徽标在场的行才长出 × 控件；内置节点没有。
   */
  onRemove?: (type: string) => void;
}) {
  const { lang, t } = useLang();
  const [q, setQ] = useState("");
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const match = (d: NodeDef) =>
      !needle ||
      d.type.toLowerCase().includes(needle) ||
      localize(d.title, lang, "").toLowerCase().includes(needle) ||
      localize(d.description, lang, "").toLowerCase().includes(needle);
    const g: Record<string, NodeDef[]> = {};
    Object.values(defs).filter(match).forEach((d) => (g[d.category] ??= []).push(d));
    return Object.entries(g).sort(([a], [b]) => a.localeCompare(b));
  }, [defs, q, lang]);

  const isSandboxed = (d: NodeDef) => d.sandboxed === true || !!sandboxedTypes?.has(d.type);

  return (
    <div className="flex h-full flex-col">
      <label htmlFor="studio-node-search" className="sr-only">
        {lang === "zh" ? "搜索蓝图节点" : "Search blueprint nodes"}
      </label>
      <input id="studio-node-search" type="search" value={q} onChange={(e) => setQ(e.target.value)}
             placeholder={lang === "zh" ? "搜索节点" : "search nodes"}
             className="mb-2 w-full rounded border border-edge bg-bg/30 px-2 py-1 text-xs" />
      <div className="min-h-0 flex-1 overflow-auto pr-1">
        {groups.map(([cat, list]) => (
          <div key={cat} className="mb-3">
            <div className="mb-1 font-display text-xs font-semibold uppercase"
                 style={{ color: CATEGORY_TEXT_COLORS[cat] ?? "#475569" }}>{CATEGORY_LABELS[cat]?.[lang] ?? cat}</div>
            {list.map((d) => {
              const costChip = costChipText(d.cost ?? {}, t("deterministicChip"));
              return (
              <div key={d.type} className="mb-1 flex items-stretch gap-1">
                <button onClick={() => onAdd(d.type)}
                        className="flex min-w-0 flex-1 items-start gap-2 rounded border border-edge/50 bg-bg/20 px-2 py-1.5 text-left hover:border-loom-blue/35">
                  <span aria-hidden>{d.icon || "▪"}</span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1">
                      <span className="min-w-0 truncate text-xs font-semibold text-slate-200">{localize(d.title, lang, d.type)}</span>
                      {isSandboxed(d) && (
                        <span data-testid={`sandbox-chip-${d.type}`} title={d.type}
                              className="shrink-0 rounded bg-loom-amber/20 px-1 py-0.5 text-xs text-loom-amber">
                          {t("sandboxChip")}
                        </span>)}
                      {costChip !== null && (
                        <span data-testid={`cost-chip-${d.type}`}
                              className={`shrink-0 rounded px-1 py-0.5 font-mono text-xs ${
                                costChip.startsWith("LLM")
                                  ? "bg-loom-violet/20 text-loom-violet"
                                  : "bg-loom-green/15 text-loom-green"}`}>
                          {costChip}
                        </span>)}
                    </span>
                    <span className="block truncate text-xs text-slate-500">{localize(d.description, lang, d.type)}</span>
                  </span>
                </button>
                {isSandboxed(d) && onRemove && (
                  <button type="button" data-testid={`remove-node-${d.type}`}
                          title={t("removeCustomNode")} aria-label={t("removeCustomNode")}
                          onClick={() => onRemove(d.type)}
                          className="shrink-0 rounded border border-edge/50 px-1.5 text-xs text-slate-500 hover:border-loom-red/50 hover:text-loom-red">
                    ×
                  </button>)}
              </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
