// frontend/src/components/CopilotPanel.tsx —— Copilot 侧栏（D3 Task 9）
// 聊天输入 → POST /api/copilot/blueprint → 画布 diff 预览（新增绿/删除红/改动黄）→
// 应用落地 + 一键回测。explain/optimize 按钮。选中节点时展示 signal 富字段
// （rationale/confidence/citations/committee_trace）——从 run 的 trace 读。
// Copilot 升级：generate/optimize 的完整 notes 摊成"修复轨迹"（LLM 读编译错误改自己
// 的图这一幕此前只显示最后一行）；标题旁挂 copilot_model 出处徽章（读 App 的运行模式
// context，不自拉 /api/status）；explain 按界面语言出；无报告时如实提示 optimize 读
// 不到报告。
// 直播进度（本轮）：generate/optimize 改走 NDJSON 流式路由，边跑边把 attempt/编译
// 事件画成实时轨迹 + 忙按钮上挂秒表。最要紧的是失败路径——此前一次彻底失败只剩一行
// 报错，模型试了几次、卡在哪一步全部蒸发；现在已积累的直播轨迹钉在错误消息上方留存。
import { useEffect, useRef, useState } from "react";
import { getTrace } from "../lib/api";
import { envelopeOfSignal, rolesOfEnvelope } from "../lib/nodeTrace";
import {
  computeDiff, copilotErrorText as errText, postExplain, streamCopilotBlueprint, streamOptimize,
  type ComputedDiff, type CopilotProgress,
} from "../lib/copilot";
import type { Loom } from "../lib/loom";
import { useLang } from "../lib/i18n";
import { useRuntimeMode } from "../lib/runtimeModeContext";
// 轨迹三件（修复轨迹 / 直播轨迹 / 出处徽章）已搬进共享件——「文字→节点」作者面板
// 播的是同一套事件词汇，两处必须是同一份实现，不是同一份的复印件。
import {
  LiveTrail, ProvenanceChip, RepairTrail, liveLineOf, modelLabelOf, type LiveLine,
} from "./CopilotTrail";
// T6：引用 chip 三处渲染点共用的那一件（点开 → 取回 doc_id 对应的语料原文）。
import CitationChips from "./CitationChips";

// 一次预览：新生成/优化的 loom + 相对当前画布的 diff。
export interface Preview {
  loom: Loom;
  diff: ComputedDiff;
  source: "blueprint" | "optimize";
}

/**
 * notes = 后端每次尝试留下的一行自修复轨迹（generate/optimize 才有，权威记录）。
 * live  = 这次调用失败前已经播出去的直播轨迹（只在错误消息上出现）——见 LiveTrail。
 */
interface ChatMsg {
  role: "user" | "agent";
  text: string;
  notes?: string[];
  live?: LiveLine[];
}

/** 哪一个动作正在思考（三个按钮共用一把忙锁，但要说清是谁在忙）。 */
type CopilotAction = "generate" | "explain" | "optimize";

export interface CopilotPanelProps {
  /** 取当前画布的 loom（Studio 的 currentLoom()）。 */
  getCurrentLoom: () => Loom;
  /** 生成/优化出新图后回调，Studio 存为预览并在画布高亮。 */
  onPreview: (p: Preview) => void;
  /** 应用预览：Studio 一次性 setNodes/setEdges 落地。 */
  onApply: () => void;
  /** 应用并立即回测。 */
  onApplyRun: () => void;
  /** 放弃预览。 */
  onDiscard: () => void;
  /** 当前预览（null=无预览）。 */
  preview: Preview | null;
  /** 选中节点 id（用于信号轨迹展示）。 */
  selectedNodeId: string | null;
  /** 最近一次 run 的 id（有则可读 trace）。 */
  runId?: string;
  /** 最近一次 run 的报告（optimize 读它提建议；可空）。 */
  report?: Record<string, unknown> | null;
}

function DiffSummary({ diff }: { diff: ComputedDiff }) {
  const { t } = useLang();
  const c = diff.counts;
  const chip = (n: number, label: string, cls: string) =>
    n > 0 ? <span className={`px-1.5 py-0.5 rounded ${cls}`}>{n} {label}</span> : null;
  const empty = c.added + c.removed + c.changed + c.addedEdges + c.removedEdges === 0;
  return (
    <div className="flex flex-wrap gap-1 text-xs">
      {chip(c.added, t("added"), "bg-loom-green/20 text-loom-green")}
      {chip(c.changed, t("changed"), "bg-loom-amber/20 text-loom-amber")}
      {chip(c.removed, t("removed"), "bg-loom-red/20 text-loom-red")}
      {chip(c.addedEdges, `+${t("edges")}`, "bg-loom-green/10 text-loom-green")}
      {chip(c.removedEdges, `-${t("edges")}`, "bg-loom-red/10 text-loom-red")}
      {empty && <span className="text-slate-500">{t("noStructuralChange")}</span>}
    </div>
  );
}

// —— signal 富字段可视化：读选中节点在 run trace 里的 signal 输出 ——
interface SignalFields {
  side?: string; rationale?: string; confidence?: number;
  citations?: string[]; roles?: Record<string, unknown>[];
}

function pickSignal(outputs: Record<string, unknown>): SignalFields | null {
  // 节点输出里找 signal（LLMAnalyst/Committee/RiskGate 透传）——值形如 {as_of, value}
  // （trace 序列化）或直接 dict。取第一个含 rationale/node_trace/side 的输出。
  // 委员会角色走信封双读（②）：新 node_trace.payload.roles / 旧 committee_trace。
  for (const raw of Object.values(outputs)) {
    const v = (raw && typeof raw === "object" && "value" in (raw as object)
      ? (raw as { value: unknown }).value : raw) as Record<string, unknown> | null;
    if (v && typeof v === "object" &&
        ("rationale" in v || "node_trace" in v || "committee_trace" in v
         || "side" in v || "citations" in v)) {
      const roles = rolesOfEnvelope(envelopeOfSignal(v));
      return { ...(v as SignalFields), roles: roles.length > 0 ? roles : undefined };
    }
  }
  return null;
}

function SignalInspector({ nodeId, runId }: { nodeId: string | null; runId?: string }) {
  const { t } = useLang();
  const [sig, setSig] = useState<SignalFields | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    setSig(null);
    if (!nodeId || !runId) return;
    setLoading(true);
    // 取该节点最后一条 trace 事件的输出（limit=1 但需最新——拿一批取末条）。
    getTrace(runId, nodeId, undefined, 200)
      .then((rows) => {
        if (!alive) return;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          const s = pickSignal((rows[i].outputs ?? {}) as Record<string, unknown>);
          if (s) { setSig(s); return; }
        }
        setSig(null);
      })
      .catch(() => { if (alive) setSig(null); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [nodeId, runId]);

  if (!nodeId) return <div className="text-xs text-slate-500">{t("selectNodeHint")}</div>;
  if (loading) return <div className="text-xs text-slate-500">{t("thinking")}</div>;
  if (!sig) return <div className="text-xs text-slate-500">{t("noTrace")}</div>;

  return (
    <div className="space-y-1.5 text-xs">
      <div className="hud-label text-loom-blue">{t("signalInspect")} · {nodeId}</div>
      {sig.side && (
        <div><span className="text-slate-500">{t("colSide")} </span>
          <span className="font-mono text-slate-200">{sig.side}</span>
          {typeof sig.confidence === "number" && (
            <span className="ml-2 text-slate-500">{t("confidence")} </span>)}
          {typeof sig.confidence === "number" && (
            <span className="font-mono text-loom-green">{sig.confidence.toFixed(2)}</span>)}
        </div>)}
      {sig.rationale && (
        <div><div className="text-slate-500">{t("rationale")}</div>
          <div className="text-slate-300">{sig.rationale}</div></div>)}
      {/* T6：引用可点开——chip 样式原样，只是接上了通往语料原文的路 */}
      {sig.citations && sig.citations.length > 0 && (
        <div><div className="text-slate-500">{t("citations")}</div>
          <CitationChips
            citations={sig.citations}
            chipClassName="px-1 py-0.5 rounded bg-loom-violet/20 text-loom-violet text-xs" />
        </div>)}
      {sig.roles && sig.roles.length > 0 && (
        <div><div className="text-slate-500">{t("committee")}</div>
          <div className="space-y-1">
            {sig.roles.map((role, i) => (
              <pre key={i} className="text-xs font-mono text-slate-400 whitespace-pre-wrap
                                      border-l-2 border-loom-amber/50 pl-1.5 max-h-24 overflow-auto">
                {JSON.stringify(role)}
              </pre>))}
          </div></div>)}
    </div>
  );
}

export default function CopilotPanel(props: CopilotPanelProps) {
  const { getCurrentLoom, onPreview, onApply, onApplyRun, onDiscard,
          preview, selectedNodeId, runId, report } = props;
  const { lang, t } = useLang();
  // 模型出处与运行模式同源同拍：App 切完模式手里就是后端刚生效的 copilot_model，
  // 经 context 直达此处（无 provider 的裸渲染 → undefined → 不挂牌）。
  const { llmMode, copilotModel } = useRuntimeMode();
  const [nl, setNl] = useState("");
  const [busy, setBusy] = useState<CopilotAction | null>(null);
  const [chat, setChat] = useState<ChatMsg[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [live, setLive] = useState<LiveLine[]>([]);
  const [elapsed, setElapsed] = useState(0);
  // 失败分支要读"到此刻为止播了什么"，而 catch 里的闭包捞到的 live 是这次调用开跑
  // 那一帧的旧值——所以直播行以 ref 为准，state 只是它的渲染影子。
  const liveRef = useRef<LiveLine[]>([]);
  // S2：流式调用（generate/optimize）的取消把手。
  // 裁定 F·id17：explain 也走这一个 ref。它是一发一收（无流可断），但**等待**照样可断
  // ——postExplain 现在收 AbortSignal。三个动作因此共用同一把取消闸，任一时刻只有一个
  // 动作持有 busy 锁，所以一个 ref 就够（不需要按动作分槽）。
  const abortRef = useRef<AbortController | null>(null);

  const push = (role: ChatMsg["role"], text: string, notes?: string[]) =>
    setChat((c) => [...c, { role, text, notes }]);

  const resetLive = () => { liveRef.current = []; setLive([]); };

  // 秒表：忙的时候每秒重算一次已耗时（按 Date.now 差值，不做自增——自增会随
  // 节流漂移，把 25 秒说成 23 秒）。busy 变化/卸载都会清掉 interval。
  useEffect(() => {
    if (!busy) return;
    setElapsed(0);
    const t0 = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [busy]);

  // 徽章上那个模型名就是直播行里报的名字（同一个 context 源，不另猜）。
  const modelName = modelLabelOf(copilotModel);
  const onProgressFor = (ctrl: AbortController) => (p: CopilotProgress) => {
    if (ctrl.signal.aborted) return;   // 取消之后还播进度就是在骗人
    const line = liveLineOf(p, t, modelName);
    if (!line) return;   // 认不出的事件：跳过，流照跑
    liveRef.current = [...liveRef.current, line];
    setLive(liveRef.current);
  };

  /** 失败收尾：把已积累的直播轨迹钉进这条错误消息（否则整段过程随失败一起蒸发）。 */
  const failWith = (e: unknown) => {
    const msg = errText(e);
    setErr(msg);
    // 先把行取出来再清：setChat 的 updater 是 React 在渲染时才跑的，那时 resetLive()
    // 早已把 ref 清空——直接在 updater 里读 ref 会把这条错误消息配上一段空轨迹。
    const kept = liveRef.current;
    setChat((c) => [...c, { role: "agent", text: `${t("copilotError")}: ${msg}`, live: kept }]);
    resetLive();
  };

  /**
   * S2：撤回等待。已积累的直播轨迹钉进一条取消消息，旁边一句诚实话——HTTP 断开
   * 只停客户端的等待，服务端这次生成会自行跑完并丢弃，客户端不应用任何结果。
   */
  const cancelStream = () => {
    const ctrl = abortRef.current;
    if (!ctrl || ctrl.signal.aborted) return;
    ctrl.abort();
    const kept = liveRef.current;
    setChat((c) => [...c, { role: "agent", text: t("copilotCancelled"), live: kept }]);
    resetLive();
    setBusy(null);
  };

  /** 流式动作的公共收尾：取消赢过一切——结果不应用、报错不渲染（取消消息已发）。 */
  const settleStream = (ctrl: AbortController) => {
    if (abortRef.current === ctrl) {
      abortRef.current = null;
      if (!ctrl.signal.aborted) setBusy(null);
    }
  };

  const generate = async () => {
    const prompt = nl.trim();
    if (!prompt || busy) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy("generate"); setErr(null); resetLive();
    push("user", prompt);
    setNl("");
    try {
      const { loom, notes } = await streamCopilotBlueprint(prompt, onProgressFor(ctrl), ctrl.signal);
      if (ctrl.signal.aborted) return;   // 已取消：不预览、不应用
      const diff = computeDiff(getCurrentLoom(), loom);
      onPreview({ loom, diff, source: "blueprint" });
      resetLive();   // 直播让位给权威记录：notes 才是后端认账的那一份
      push("agent", t("blueprintReady"), notes);
    } catch (e) {
      if (!ctrl.signal.aborted) failWith(e);   // 取消的收尾在 cancelStream 里做过了
    } finally { settleStream(ctrl); }
  };

  // 裁定 F·id17（option A）：explain 拿到自己的 AbortController，走**同一个** abortRef
  // 与同一套 cancelStream / settleStream 收尾。此前它是三个动作里唯一无法中断的那个：
  // 一发打在被限流的 provider 上（llm/retry.py 的退避阶梯自陈"约 12 分钟"）就把共享
  // busy 锁连同另外两个按钮一起钉死，而它们俩早就各有一个能点的取消键。
  // 取消的语义与流式那两个逐字相同（复用 t("copilotCancelled")）：断的只是客户端的
  // 等待，服务端这一发自行跑完、结果不应用——不假装能叫停后端。
  const explain = async () => {
    if (busy) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy("explain"); setErr(null);
    try {
      // 解释用界面语言写（后端缺省 en）——中文界面看英文解释是本地化漏洞。
      const { explanation } = await postExplain(getCurrentLoom(), lang, ctrl.signal);
      if (ctrl.signal.aborted) return;   // 已取消：不上屏
      push("agent", explanation);
    } catch (e) {
      // 取消不是错误：cancelStream 已经发过那条消息，这里一个字都不补。
      if (!ctrl.signal.aborted) setErr(errText(e));
    } finally { settleStream(ctrl); }
  };

  const optimize = async () => {
    if (busy) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy("optimize"); setErr(null); resetLive();
    try {
      const { loom, diff: backendDiff, notes } =
        await streamOptimize(getCurrentLoom(), report ?? undefined, onProgressFor(ctrl), ctrl.signal);
      if (ctrl.signal.aborted) return;   // 已取消：不预览、不应用
      // 后端已返回 diff，但前端画布高亮统一走 computeDiff（对齐当前画布身份）。
      void backendDiff;
      const diff = computeDiff(getCurrentLoom(), loom);
      onPreview({ loom, diff, source: "optimize" });
      resetLive();
      push("agent", t("optimizeReady"), notes);
    } catch (e) {
      if (!ctrl.signal.aborted) failWith(e);
    } finally { settleStream(ctrl); }
  };

  // 裁定 F·id17：`busyLabel`（"思考中 Ns"）随 explain 的取消键一并退场——三个动作
  // 现在忙时都换成带秒表的取消键，再没有一个只能干等的忙标签。

  return (
    <div className="panel flex flex-col h-full p-2 gap-2 min-h-0">
      <div className="flex items-center gap-2">
        <div className="hud-label text-loom-blue">{t("copilot")}</div>
        <ProvenanceChip llmMode={llmMode} copilotModel={copilotModel} />
      </div>

      {/* 对话历史 */}
      <div className="flex-1 min-h-0 overflow-auto space-y-2 text-xs">
        {chat.length === 0 && (
          <div className="text-slate-500">{t("copilotHint")}</div>)}
        {chat.map((m, i) => (
          <div key={i} className={m.role === "user" ? "text-right" : ""}>
            <div className={`inline-block px-2 py-1 rounded max-w-[95%] min-w-0 text-left ${
              m.role === "user"
                ? "bg-loom-blue/15 text-slate-200"
                : "bg-edge/60 text-slate-300"}`}>
              {/* 失败时保住的直播轨迹排在报错文字之上：先看过程，再看结论 */}
              {m.live && m.live.length > 0 && <LiveTrail lines={m.live} />}
              {m.text}
              {m.notes && m.notes.length > 0 && <RepairTrail notes={m.notes} />}
            </div>
          </div>))}
        {/* 进行中的直播轨迹（done 后由权威 notes 顶掉，失败时转存进错误消息） */}
        {live.length > 0 && (
          <div>
            <div className="inline-block px-2 py-1 rounded max-w-[95%] min-w-0 text-left
                            bg-edge/60 text-slate-300">
              <LiveTrail lines={live} />
            </div>
          </div>)}
      </div>

      {/* 预览态：diff 摘要 + 应用/放弃 */}
      {preview && (
        <div className="border border-loom-amber/50 rounded p-2 space-y-2">
          <div className="hud-label text-loom-amber">{t("diffPreview")}</div>
          <DiffSummary diff={preview.diff} />
          <div className="flex gap-1.5">
            <button onClick={onApplyRun}
                    className="flex-1 px-2 py-1 text-xs rounded bg-loom-green/20 text-loom-green">
              ▶ {t("applyRun")}
            </button>
            <button onClick={onApply}
                    className="px-2 py-1 text-xs rounded bg-loom-blue/20 text-loom-blue">
              {t("apply")}
            </button>
            <button onClick={onDiscard}
                    className="px-2 py-1 text-xs rounded bg-loom-red/20 text-loom-red">
              {t("discard")}
            </button>
          </div>
        </div>)}

      {err && !preview && (
        <div role="alert" className="text-xs text-loom-red border-l-2 border-loom-red pl-2">{err}</div>)}

      {/* 输入区 */}
      <div className="space-y-1.5">
        <label htmlFor="studio-copilot-request" className="sr-only">
          {lang === "zh" ? "描述要生成或修改的蓝图" : "Describe the blueprint to generate or change"}
        </label>
        <textarea id="studio-copilot-request" value={nl} onChange={(e) => setNl(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); generate(); }
                  }}
                  placeholder={t("copilotHint")} rows={2}
                  className="w-full bg-void/60 border border-edge rounded px-2 py-1 text-xs
                             text-slate-200 resize-none focus:outline-none focus:border-loom-blue/60" />
        {/* 忙时三键一把锁；忙着的那一个换成可点的取消键——撤回的是客户端的等待，
            服务端线程自行跑完、结果不应用（t("copilotCancelled") 已把这件事说清）。
            裁定 F·id17：explain 从"只有一个死掉的思考中…"补齐成同一个取消键。它此前
            是三键里唯一没有出路的那个，而它等的是一条**没有任何超时**的 LLM 往返。
            忙标签/取消键都挂秒表：一次生成动辄跑上一分钟，没有走字的数字就分不清
            "在跑"和"已经卡死"。 */}
        <div className="flex gap-1.5">
          {busy === "generate" ? (
            <button onClick={cancelStream} aria-busy="true" data-testid="copilot-cancel"
                    className="flex-1 px-2 py-1 text-xs rounded bg-loom-red/15 font-semibold text-loom-red">
              ✕ {t("cancel")} {elapsed}s
            </button>
          ) : (
            <button onClick={generate} disabled={busy !== null || !nl.trim()}
                    className="flex-1 px-2 py-1 text-xs rounded bg-loom-gold/20 text-loom-gold disabled:opacity-30">
              ✨ {t("generate")}
            </button>
          )}
          {busy === "explain" ? (
            <button onClick={cancelStream} aria-busy="true" data-testid="copilot-cancel-explain"
                    className="px-2 py-1 text-xs rounded bg-loom-red/15 font-semibold text-loom-red">
              ✕ {t("cancel")} {elapsed}s
            </button>
          ) : (
            <button onClick={explain} disabled={busy !== null}
                    className="px-2 py-1 text-xs rounded bg-edge/60 text-slate-300 disabled:opacity-30">
              {t("explain")}
            </button>
          )}
          {busy === "optimize" ? (
            <button onClick={cancelStream} aria-busy="true" data-testid="copilot-cancel"
                    className="px-2 py-1 text-xs rounded bg-loom-red/15 font-semibold text-loom-red">
              ✕ {t("cancel")} {elapsed}s
            </button>
          ) : (
            <button onClick={optimize} disabled={busy !== null}
                    className="px-2 py-1 text-xs rounded bg-edge/60 text-slate-300 disabled:opacity-30">
              {t("optimize")}
            </button>
          )}
        </div>
        {/* optimize 不拦（后端接受空 report），但如实说清它此刻读不到报告。 */}
        {!report && (
          <div className="text-xs text-slate-500" data-testid="optimize-needs-report">
            {t("optimizeNeedsReport")}
          </div>)}
      </div>

      {/* signal 富字段（选中节点） */}
      <div className="border-t border-edge pt-2">
        <SignalInspector nodeId={selectedNodeId} runId={runId} />
      </div>
    </div>
  );
}
