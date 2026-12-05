// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/GenealogyTree.tsx —— 进化谱系树（React Flow）
// 后端 Genealogy.to_dict：{nodes:[{id,gen,parent_id,mutation_summary,fitness,
// compile_status,blueprint_json,survived,error}], winner{id,train_fitness,valid_fitness,
// generalization_gap,train_summary,valid_summary}, param_only, population, generations}。
//
// 布局：gen 分层（x 按 gen、y 按代内序）；parent_id 连边。compile_status 上色
// （ok/repaired/stillborn/runtime_error 各异）；winner 金色高亮；survived 加实边框。
// 诚实：winner 的 valid num_trades 摆在 valid_fitness 旁（T5 审查：区分"没交易"
// vs"交易亏光"——0 交易 = 0 分是零证据，不是真亏）。
import { useMemo, useState } from "react";
import { ReactFlow, Background, Controls, Handle, Position, type Edge, type Node } from "@xyflow/react";
import { suggestedWinnerBlueprintId, winnerBlueprint,
         type Genealogy, type GenealogyNode, type CompileStatus } from "../lib/eval";
import { saveBlueprint } from "../lib/api";
import type { Loom } from "../lib/loom";
import { stashPendingStudioLoom } from "../lib/studioHandoff";
import { useLang, type LangKey } from "../lib/i18n";

// compile_status → 颜色（诚实：失败态醒目，不藏）
const STATUS_COLOR: Record<CompileStatus, { border: string; badge: string }> = {
  ok: { border: "#34d399", badge: "bg-loom-green/20 text-loom-green" },
  repaired: { border: "#38bdf8", badge: "bg-loom-blue/20 text-loom-blue" },
  stillborn: { border: "#64748b", badge: "bg-slate-600/30 text-slate-400" },
  runtime_error: { border: "#ef4444", badge: "bg-loom-red/20 text-loom-red" },
};

// compile_status → 本地化标签（i18n 字典早备好这些 key，此前徽章一直裸吐后端
// token：zh 用户读到 'stillborn'/'runtime_error'）。未知 token 原样展示，不臆造。
const STATUS_LABEL_KEY: Record<CompileStatus, LangKey> = {
  ok: "statusOk",
  repaired: "statusRepaired",
  stillborn: "statusStillborn",
  runtime_error: "statusRuntimeError",
};

const GEN_X = 240, ROW_Y = 110;

// 谱系 → React Flow nodes/edges（纯函数，可单测）。
export function genealogyToFlow(g: Genealogy, winnerId: string | null):
    { nodes: Node[]; edges: Edge[] } {
  const byGen = new Map<number, GenealogyNode[]>();
  for (const n of g.nodes ?? []) {
    const arr = byGen.get(n.gen) ?? [];
    arr.push(n);
    byGen.set(n.gen, arr);
  }
  const rowIndex = new Map<string, number>();
  for (const [, arr] of byGen) arr.forEach((n, i) => rowIndex.set(n.id, i));

  const nodes: Node[] = (g.nodes ?? []).map((n) => ({
    id: n.id,
    position: { x: n.gen * GEN_X + 20, y: (rowIndex.get(n.id) ?? 0) * ROW_Y + 20 },
    data: { gnode: n, isWinner: n.id === winnerId },
    type: "genealogyNode",
    draggable: false,
  }));
  const nodeIds = new Set((g.nodes ?? []).map((n) => n.id));
  const edges: Edge[] = (g.nodes ?? [])
    .filter((n) => n.parent_id != null && nodeIds.has(n.parent_id))
    .map((n) => ({
      id: `${n.parent_id}->${n.id}`, source: n.parent_id as string, target: n.id,
      animated: n.survived, style: { stroke: "#334155" },
    }));
  return { nodes, edges };
}

export function GenealogyNodeCard({ data }: { data: { gnode: GenealogyNode; isWinner: boolean } }) {
  const { t } = useLang();
  const { gnode: n, isWinner } = data;
  const sc = STATUS_COLOR[n.compile_status] ?? STATUS_COLOR.stillborn;
  const labelKey = STATUS_LABEL_KEY[n.compile_status];
  return (
    <div className="rounded px-2 py-1.5 text-xs w-[200px] bg-panel"
         style={{ border: `1px solid ${isWinner ? "#f59e0b" : sc.border}`,
                  boxShadow: isWinner ? "0 0 10px 1px rgba(245,158,11,0.5)" : undefined }}>
      {/* React Flow 边靠 Handle 锚定：自定义节点必须自渲染 target/source Handle，
          否则 parent→child 连线无锚点、整棵树只剩散落的框（T10 live 走查抓到）。
          布局左→右（gen 递增），故 target 在左（接父）、source 在右（连子）。 */}
      <Handle type="target" position={Position.Left} isConnectable={false}
              style={{ opacity: 0, width: 1, height: 1, border: "none", minWidth: 0, minHeight: 0 }} />
      <Handle type="source" position={Position.Right} isConnectable={false}
              style={{ opacity: 0, width: 1, height: 1, border: "none", minWidth: 0, minHeight: 0 }} />
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className="font-mono text-slate-300">{n.id}</span>
        {isWinner && <span className="px-1 rounded bg-loom-gold/25 text-loom-gold text-xs">★</span>}
        <span className={`px-1 rounded text-xs ${sc.badge}`}>
          {labelKey ? t(labelKey) : n.compile_status}
        </span>
      </div>
      <div className="text-slate-500 leading-tight mt-0.5 line-clamp-2">{n.mutation_summary}</div>
      <div className="flex items-center gap-2 mt-0.5">
        <span className="text-slate-600">{t("fit")}</span>
        <span className={`font-mono ${n.fitness == null ? "text-slate-600"
          : n.fitness > 0 ? "text-loom-green" : n.fitness < 0 ? "text-loom-red" : "text-slate-400"}`}>
          {n.fitness == null ? "—" : n.fitness.toFixed(2)}
        </span>
        {n.survived && <span className="text-loom-green text-xs">{t("survivedBadge")}</span>}
      </div>
      {n.error && <div className="text-loom-red text-xs mt-0.5 line-clamp-2">{n.error}</div>}
    </div>
  );
}

const nodeTypes = { genealogyNode: GenealogyNodeCard };

export default function GenealogyTree({ genealogy }: { genealogy: Genealogy }) {
  const { t } = useLang();
  const w = genealogy.winner as Genealogy["winner"] & { id?: string };
  const winnerId = typeof w?.id === "string" ? w.id : null;
  const { nodes, edges } = useMemo(
    () => genealogyToFlow(genealogy, winnerId), [genealogy, winnerId]);

  if (!nodes.length)
    return <div className="panel p-3 text-xs text-slate-500">{t("genealogyEmpty")}</div>;

  // winner valid 成交数：区分"0 交易=0 分零证据" vs"交易亏光"（T5 审查）。
  const validTrades = winnerId
    ? Number((w as { valid_summary?: Record<string, unknown> }).valid_summary?.num_trades ?? NaN)
    : NaN;
  // 审计 B：训练侧也需要同一个消歧位。`fitness_of` 在 num_trades==0 时返回 0.0（lab.py
  // 的既定设计，test_evolve 有钉），于是"从未开过一单"与"交易到刚好打平"在 train
  // fitness 0.00 这个数字上完全一样——而一个从未成交的个体是能靠这个 0.0 赢下选择并被
  // 加冕的。winner.train_summary 早就带着 num_trades（lab.py:491，在网上躺着没人渲染）。
  const trainTrades = winnerId
    ? Number((w as { train_summary?: Record<string, unknown> }).train_summary?.num_trades ?? NaN)
    : NaN;

  // F3：胜者落地。loom 从**同 id 的谱系节点**取（winner dict 不带 blueprint_json）；
  // 取不到就把按钮诚实禁用 + 说明为什么，绝不发一个空图去 POST。
  const loom = useMemo(() => winnerBlueprint(genealogy), [genealogy]);
  // 建议 id 带内容判别位：谱系节点 id 是位置性的（g1_c0），两次进化的不同胜者
  // 否则会算出同一个 id，静默覆盖上一次存下的用户蓝图（review FOLD 1）。
  const suggestedId = loom && winnerId
    ? suggestedWinnerBlueprintId((loom as { id?: unknown }).id, winnerId, loom) : null;
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [savedId, setSavedId] = useState<string | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const saveWinner = () => {
    if (!loom || !suggestedId || saveState === "saving") return;
    setSaveState("saving"); setSaveErr(null);
    // 存的是胜者自己的图，只改 id/name 让它在库里可辨认——节点/边/参数原样落盘。
    const name = typeof (loom as { name?: unknown }).name === "string"
      ? `${(loom as { name: string }).name} · evolved ${winnerId}` : suggestedId;
    saveBlueprint({ ...(loom as unknown as Loom), id: suggestedId, name })
      .then((r) => { setSavedId(r.id); setSaveState("saved"); })
      .catch((e) => { setSaveErr(String((e as Error).message ?? e)); setSaveState("error"); });
  };

  // W2：把胜者直接开进 Studio 画布——**不落盘**（saveWinner 是另一条路）。胜者 loom
  // 暂存进 sessionStorage，路由切到 #/studio；Studio 挂载时消费一次载上画布（见
  // studioHandoff + Studio 的 loadLoomOntoCanvas）。stash 失败（无 storage/超限）时不切页，
  // 免得跳过去一片空白还让人以为丢了图；此时按钮维持原状，用户仍可「保存为蓝图」。
  const openInStudio = () => {
    if (!loom) return;
    if (stashPendingStudioLoom(loom)) window.location.hash = "#/studio";
  };

  return (
    <div className="panel hud-frame p-3 space-y-2">
      <div className="flex items-baseline gap-3 flex-wrap">
        <div className="hud-label text-loom-violet">{t("evolutionTitle")}</div>
        <span className="text-xs text-slate-500">{t("evolutionHint")}</span>
        <span className="text-xs text-slate-500 font-mono ml-auto">
          {/* 规模行走词典（审计 W2）。复审修正：既有 gen 键是 "Gen"（Eval 词汇），
              这里的原字面量是小写 "gen"——用 genLower 恢复 en 逐字一致，不动旧键。 */}
          {t("pop")} {genealogy.population} · {t("genLower")} {genealogy.generations}
          {genealogy.param_only && <span className="ml-1 text-loom-amber">· {t("paramOnly")}</span>}
        </span>
      </div>

      {/* winner 摘要：train/valid 适应度 + valid 成交数（诚实区分零交易 vs 亏光） */}
      {winnerId && (
        <div className="panel p-2 bg-void/40 flex items-center gap-3 flex-wrap text-xs">
          <span className="px-1.5 py-0.5 rounded bg-loom-gold/20 text-loom-gold">
            ★ {t("winner")} {winnerId}
          </span>
          <span className="text-slate-500">{t("trainFitness")}
            <span className="ml-1 font-mono text-slate-300">
              {typeof w.train_fitness === "number" ? w.train_fitness.toFixed(2) : "—"}
            </span>
          </span>
          {/* 0 成交穿琥珀（同本组件 paramOnly chip 的诚实色）——"train fitness 0.00 ·
              train trades 0" 于是一眼读成"零证据"，而不是"打平"。 */}
          <span className="text-slate-500" data-testid="winner-train-trades">{t("trainTrades")}
            <span className={`ml-1 font-mono ${trainTrades === 0
              ? "text-loom-amber" : "text-slate-300"}`}>
              {Number.isFinite(trainTrades) ? trainTrades : "—"}
            </span>
          </span>
          <span className="text-slate-500">{t("validFitness")}
            <span className={`ml-1 font-mono ${typeof w.valid_fitness === "number"
              ? (w.valid_fitness >= 0 ? "text-loom-green" : "text-loom-red") : "text-slate-400"}`}>
              {typeof w.valid_fitness === "number" ? w.valid_fitness.toFixed(2) : "—"}
            </span>
          </span>
          <span className="text-slate-500">{t("validTrades")}
            <span className="ml-1 font-mono text-slate-300">
              {Number.isFinite(validTrades) ? validTrades : "—"}
            </span>
          </span>
          {typeof w.generalization_gap === "number" && (
            <span className="text-slate-500">{t("generalizationGap")}
              <span className={`ml-1 font-mono ${w.generalization_gap > 0
                ? "text-loom-red" : "text-loom-green"}`}>
                {w.generalization_gap.toFixed(2)}
              </span>
            </span>)}
          {/* 胜者两条去处并排右对齐：
              W2「在 Studio 打开」——直接载上画布、不落盘（要改就改，不进库）；
              F3「保存为蓝图」——进蓝图库后工坊/Backtest 的蓝图下拉自然选得到（同读
              /api/blueprints）。两者都拿同一份胜者 loom（winnerBlueprint），无 loom 一起灰。 */}
          <div className="ml-auto flex items-center gap-2">
            <button type="button" onClick={openInStudio} data-testid="open-winner-in-studio"
                    disabled={!loom}
                    title={loom ? t("openInStudioHint") : t("winnerNoLoom")}
                    className="px-2 py-0.5 rounded bg-loom-blue/15 text-loom-blue disabled:opacity-40">
              {t("openInStudio")}
            </button>
            <button type="button" onClick={saveWinner} data-testid="save-winner"
                    disabled={!loom || saveState === "saving"}
                    title={loom ? (suggestedId ?? undefined) : t("winnerNoLoom")}
                    className="px-2 py-0.5 rounded bg-loom-gold/15 text-loom-gold disabled:opacity-40">
              {saveState === "saving" ? t("savingWinner") : t("saveWinner")}
            </button>
          </div>
        </div>)}

      {/* 保存结果：成功报出落盘 id（后端会 slug 化，展示它返回的那个，不展示我们猜的）；
          失败原样吐出后端消息；没有 loom 可存时说明为什么按钮是灰的。 */}
      {winnerId && !loom && (
        <div className="text-xs text-slate-500" data-testid="winner-no-loom">{t("winnerNoLoom")}</div>)}
      {saveState === "saved" && savedId && (
        <div className="text-xs text-loom-green" data-testid="winner-saved">
          {t("winnerSaved")} · <span className="font-mono">{savedId}</span>
        </div>)}
      {saveState === "error" && (
        <div className="text-xs text-loom-red font-mono" data-testid="winner-save-error">
          {t("winnerSaveFailed")}: {saveErr}
        </div>)}

      <div style={{ height: 340 }} className="rounded border border-edge/60">
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes}
                   fitView proOptions={{ hideAttribution: true }}
                   nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}>
          <Background color="#dce4ee" gap={24} />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </div>
  );
}
