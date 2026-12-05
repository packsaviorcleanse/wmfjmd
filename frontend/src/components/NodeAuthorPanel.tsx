// frontend/src/components/NodeAuthorPanel.tsx —— 文字 → 节点（T4 前端）
//
// 一句话 → LLM 起草节点源码（流式，边跑边画修复轨迹）→ **作者改**（编辑器里那一份
// 才算数）→ 注册进节点库（沙箱把关）。三件事在这块面板里刻意分得很开：
//
//   ① 起草不等于注册。/api/copilot/node[/stream] 只是编出一段源码并报它自称的
//      type/category；节点库多不多一个节点，取决于随后那一发 /api/nodes/custom。
//   ② 被沙箱拒绝不是"出错了"，是守门层正常工作。所以拒绝块按"判词"排版：机器可读
//      的 reason 码 + 人读 message + 行号，全部摆在明面上（琥珀而非血红——它是一条
//      可执行的修改指令，不是一次崩溃），作者照着改一处再来。
//   ③ 注册是**进程内**的。重启即失效，源码不落任何盘。这句话常驻面板，不藏进
//      成功提示里——只在成功后才说，等于骗那些还没注册就关掉页面的人。
import { useEffect, useRef, useState } from "react";
import { registerCustomNode, sandboxRejectionOf, type SandboxRejection } from "../lib/api";
import {
  copilotErrorText as errText, streamCopilotNode, type CopilotProgress,
} from "../lib/copilot";
import { useLang } from "../lib/i18n";
import { useRuntimeMode } from "../lib/runtimeModeContext";
import {
  LiveTrail, ProvenanceChip, RepairTrail, liveLineOf, modelLabelOf, type LiveLine,
} from "./CopilotTrail";

export interface NodeAuthorPanelProps {
  /**
   * 注册成功回调：Studio 据此重拉 /api/nodes（调色板立刻长出这个节点）并把该 type
   * 记为沙箱来源。返回 Promise 时面板会等它——刷新没落地就说"已注册"是在抢跑。
   */
  onRegistered?: (type: string, category: string) => void | Promise<unknown>;
  /**
   * S4：从注册表移除该自定义节点（确认对话框 + DELETE + 调色板重拉由 Studio 持有）。
   * 解析为 false = 用户取消或删除失败——成功卡原样保留；否则撤下成功卡，让
   * fix-and-replace 之路（改源码 → 同 type 重新注册）从这里接着走。
   */
  onRemove?: (type: string) => boolean | Promise<boolean> | void;
}

/** 起草的产物：源码 + 它自称的 type/category（注册响应才是权威）。 */
interface Draft { source: string; type: string; category: string; }

// 审计 W3 + review SHOULD-FIX 6：**完整**镜像后端 CopilotNodeIn（schemas.py）——
// min_length=3 数的是**原始串**（pydantic 不 strip）、全空白由 _reject_blank 拒、
// max_length=4000 由 textarea 的 maxLength 镜像。发送的也是原始串：后端校验器
// 刻意原样返回（离线回放 key 嵌整份 request，任何规范化都会让已录制的种子行
// miss）——前端 trim 后再发同样会踩这条坑。于是客户端拦的恰是后端会拒的：
// 原始长度 < 3，或全空白。
const NL_MIN_CHARS = 3;
const NL_MAX_CHARS = 4000;

export default function NodeAuthorPanel({ onRegistered, onRemove }: NodeAuthorPanelProps) {
  const { t } = useLang();
  // 出处徽章/直播行里的模型名与 Copilot 面板同源：App 的运行模式 context，不自拉 status。
  const { llmMode, copilotModel } = useRuntimeMode();
  const [nl, setNl] = useState("");
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState<"draft" | "register" | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [live, setLive] = useState<LiveLine[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [registered, setRegistered] = useState<{ type: string; category: string } | null>(null);
  const [rejection, setRejection] = useState<SandboxRejection | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // S2：起草取消。true = 上一次起草被作者撤回等待——直播轨迹钉在屏上，旁边挂一句
  // 诚实说明（服务端线程自行跑完，结果不落编辑器）。
  const [cancelled, setCancelled] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  // 失败分支要读"到此刻为止播了什么"，而 catch 里的闭包捞到的 live 是这次调用开跑
  // 那一帧的旧值——所以直播行以 ref 为准，state 只是它的渲染影子（同 CopilotPanel）。
  const liveRef = useRef<LiveLine[]>([]);
  const resetLive = () => { liveRef.current = []; setLive([]); };

  // 秒表：起草动辄跑上一分钟，没有走字的数字就分不清"在跑"和"已经卡死"。
  useEffect(() => {
    if (!busy) return;
    setElapsed(0);
    const t0 = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(id);
  }, [busy]);

  const modelName = modelLabelOf(copilotModel);
  const onProgressFor = (ctrl: AbortController) => (p: CopilotProgress) => {
    if (ctrl.signal.aborted) return;   // 取消之后还播进度就是在骗人
    const line = liveLineOf(p, t, modelName);
    if (!line) return;    // 认不出的事件：跳过，流照跑
    liveRef.current = [...liveRef.current, line];
    setLive(liveRef.current);
  };

  // 后端契约的镜像判据（见 NL_MIN_CHARS 注释）：原始长度 <3 或全空白即拦。
  const nlBlocked = nl.length < NL_MIN_CHARS || !nl.trim();

  // S2：撤回等待。已积累的直播轨迹钉住不清，旁挂诚实说明；服务端这次生成会自行
  // 终止（HTTP 断开只停客户端的等待），结果不落编辑器。
  const cancelDraft = () => {
    const ctrl = abortRef.current;
    if (!ctrl || ctrl.signal.aborted) return;
    ctrl.abort();
    setLive(liveRef.current);
    setCancelled(true);
    setBusy(null);
  };

  const generate = async () => {
    if (nlBlocked || busy) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy("draft");
    setErr(null); setRejection(null); setRegistered(null); setNotes([]);
    setCancelled(false);
    resetLive();
    try {
      // 原样发送（不 trim）：与后端校验器同一条"不规范化"纪律——回放 key 嵌整份
      // request，客户端悄悄改字节会让已录制的种子行 miss。
      const r = await streamCopilotNode(nl, onProgressFor(ctrl), ctrl.signal);
      if (ctrl.signal.aborted) return;   // 已取消：结果不落地
      setSource(r.source);
      setDraft({ source: r.source, type: r.type, category: r.category });
      setNotes(r.notes ?? []);
      resetLive();          // 直播让位给权威记录：notes 才是后端认账的那一份
    } catch (e) {
      if (ctrl.signal.aborted) return;   // 取消的收尾在 cancelDraft 里做过了
      // 失败时把已播的过程钉住（notes 不会来了，直播轨迹就是仅有的证据）。
      setNotes([]);
      setLive(liveRef.current);
      setErr(errText(e));
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        if (!ctrl.signal.aborted) setBusy(null);
      }
    }
  };

  // S4：移除已注册的自定义节点（确认/DELETE/重拉调色板都在 Studio 的 onRemove 里）。
  // 成功后撤下成功卡——编辑器里的源码原地保留，改完可对同一 type 直接再注册。
  const removeRegistered = async () => {
    if (!registered || busy || !onRemove) return;
    const ok = await onRemove(registered.type);
    if (ok !== false) setRegistered(null);
  };

  const register = async () => {
    const src = source.trim();
    if (!src || busy) return;
    setBusy("register");
    setErr(null); setRejection(null); setRegistered(null);
    try {
      // 注册的是**编辑器里这一份**（不是起草那一份）——作者的修改必须是有效的。
      const r = await registerCustomNode(source);
      // 先等 Studio 把 /api/nodes 重拉落地再宣布"已注册"：调色板还没长出这个节点
      // 就报喜，用户下一眼看到的就是一句空头承诺。
      // 但刷新失败**不改写注册这件事本身**——节点确实已经进了注册表（拉取失败由
      // Studio 自己的 loadError 如实报），把它说成"注册失败"才是真的谎。
      try { await onRegistered?.(r.type, r.category); } catch { /* 见上 */ }
      setRegistered(r);
    } catch (e) {
      const rejected = sandboxRejectionOf(e);
      if (rejected) setRejection(rejected);      // 守门层的判词——不是崩溃
      else setErr(errText(e));
    } finally { setBusy(null); }
  };

  // 起草后又动了源码 → 后端报的那对 type/category 是对**旧源码**的判断，不再可信，
  // 就此撤下（注册响应会给出权威的那一对）。宁可不说，也不给一个过期的说法。
  const draftMeta = draft && draft.source === source ? draft : null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-testid="node-author-panel">
      <div className="flex items-center gap-2">
        <div className="hud-label text-loom-gold">{t("customNodeAuthor")}</div>
        <ProvenanceChip llmMode={llmMode} copilotModel={copilotModel} />
      </div>
      <div className="text-xs text-slate-500">{t("customNodeIntro")}</div>

      {/* 会话作用域：常驻，不藏在成功提示里 */}
      <div data-testid="node-session-scope"
           className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-1.5
                      text-xs leading-snug text-loom-amber">
        ⚠ {t("nodeSessionScope")}
      </div>

      {/* ① 自然语言 → 源码 */}
      <div className="space-y-1.5">
        <textarea value={nl} onChange={(e) => setNl(e.target.value)}
                  data-testid="node-nl" aria-label={t("customNodeAuthor")}
                  placeholder={t("nodeNlHint")} rows={2} maxLength={NL_MAX_CHARS}
                  className="w-full resize-none rounded border border-edge bg-void/60 px-2 py-1
                             text-xs text-slate-200 focus:border-loom-blue/60 focus:outline-none" />
        {/* 后端校验的镜像守卫：拦的恰是后端会 422 的（原始长度 <3 或全空白），
            不多不少——而不是发出去吃一个校验数组。全空不提示：什么都没写不算错。 */}
        {nl.length > 0 && nlBlocked && (
          <div data-testid="node-nl-too-short"
               className="text-xs leading-snug text-loom-amber">
            {t("nodeNlTooShort")}
          </div>)}
        {busy === "draft" ? (
          // S2：忙着的起草键换成可点的取消——撤回的是客户端的等待，不是服务端的线程。
          <button type="button" onClick={cancelDraft}
                  data-testid="draft-cancel" aria-busy="true"
                  className="w-full rounded bg-loom-red/15 px-2 py-1 text-xs font-semibold text-loom-red">
            ✕ {t("cancel")} {elapsed}s
          </button>
        ) : (
          <button type="button" onClick={generate}
                  disabled={busy !== null || nlBlocked}
                  data-testid="draft-node"
                  className="w-full rounded bg-loom-gold/20 px-2 py-1 text-xs text-loom-gold disabled:opacity-30">
            ✨ {t("generateNodeCode")}
          </button>
        )}
      </div>

      {/* 过程：直播轨迹（跑的时候 / 失败或取消后留存）→ 权威 notes（成功后） */}
      {live.length > 0 && <LiveTrail lines={live} />}
      {notes.length > 0 && <RepairTrail notes={notes} />}
      {cancelled && (
        <div data-testid="node-author-cancelled"
             className="border-l-2 border-loom-amber pl-2 text-xs text-loom-amber">
          {t("copilotCancelled")}
        </div>)}
      {err && (
        <div data-testid="node-author-error"
             className="border-l-2 border-loom-red pl-2 text-xs text-loom-red">{err}</div>)}

      {/* ② 源码编辑器：手写/粘贴同样走这里——起草只是可选的第一步 */}
      <div className="flex min-h-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-2">
          <div className="hud-label text-xs text-slate-500">{t("nodeSource")}</div>
          {draftMeta && (
            <span data-testid="node-draft-meta"
                  className="rounded bg-loom-blue/15 px-1.5 py-0.5 font-mono text-xs text-loom-blue">
              {t("nodeDraft")}: {draftMeta.type} [{draftMeta.category}]
            </span>)}
        </div>
        <textarea value={source} onChange={(e) => setSource(e.target.value)}
                  data-testid="node-source" aria-label={t("nodeSource")}
                  spellCheck={false} placeholder={t("nodeSourceEmpty")}
                  className="min-h-[140px] w-full flex-1 resize-none rounded border border-edge
                             bg-void/60 px-2 py-1 font-mono text-xs leading-snug text-slate-200
                             focus:border-loom-blue/60 focus:outline-none" />
        <div className="text-xs text-slate-500">{t("nodeSourceHint")}</div>
      </div>

      {/* ③ 注册（沙箱把关） */}
      <button type="button" onClick={register} disabled={busy !== null || !source.trim()}
              aria-busy={busy === "register"}
              className="w-full rounded bg-loom-green/20 px-2 py-1 text-xs font-semibold
                         text-loom-green disabled:opacity-30">
        {busy === "register" ? t("registering") : t("registerNode")}
      </button>

      {registered && (
        <div data-testid="node-registered"
             className="flex items-center gap-1.5 rounded border border-loom-green/40 bg-loom-green/10 px-2 py-1.5 text-xs text-loom-green">
          <span className="min-w-0 flex-1 truncate">
            ✓ {t("nodeRegistered")}: <span className="font-mono">{registered.type}</span>{" "}
            <span className="font-mono text-slate-400">[{registered.category}]</span>
          </span>
          {/* S4：fix-and-replace 的入口——移除后同一 type 可拿改好的源码直接再注册 */}
          {onRemove && (
            <button type="button" data-testid="unregister-node"
                    title={t("removeCustomNode")} onClick={() => void removeRegistered()}
                    className="shrink-0 rounded border border-edge/60 px-1.5 py-0.5 text-xs text-slate-400 hover:border-loom-red/50 hover:text-loom-red">
              × {t("removeCustomNode")}
            </button>)}
        </div>)}

      {/* 沙箱判词：reason 码 / message / 行号全部在明面上，照着改一处再来 */}
      {rejection && (
        <div data-testid="sandbox-rejection"
             className="rounded border border-loom-amber/50 bg-loom-amber/10 p-2 text-xs">
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            <span className="hud-label text-loom-amber">{t("nodeRejected")}</span>
            <span data-testid="sandbox-reason"
                  className="rounded bg-loom-amber/20 px-1.5 py-0.5 font-mono text-xs text-loom-amber">
              {t("nodeRejectReason")}: {rejection.reason}
            </span>
            {rejection.lineno !== null && (
              <span data-testid="sandbox-lineno"
                    className="rounded bg-edge/70 px-1.5 py-0.5 font-mono text-xs text-slate-300">
                {t("nodeRejectLine")} {rejection.lineno}
              </span>)}
          </div>
          <div className="whitespace-pre-wrap break-words text-slate-200">{rejection.message}</div>
          <div className="mt-1 text-xs text-slate-500">{t("nodeRejectHint")}</div>
        </div>)}
    </div>
  );
}
