// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/CopilotTrail.tsx —— Copilot 轨迹与出处徽章（共享件）
// 这几件原本长在 CopilotPanel 里。T4 的「文字→节点」作者面板播的是**同一条流**
// （同一套事件词汇 attempt / compiling / compile_failed / bad_json|bad_source /
// compiled），于是把「一行轨迹」的视觉语言、事件→行的翻译、以及模型出处徽章一并
// 搬来共用——复制一份的代价是两处轨迹迟早各自漂移：色调按事件类型给（不嗅探译文）、
// 长行截断但 title 挂原文、失败默认展开，这三条每一条都是既有测试防过的 bug。
import { useState } from "react";
import type { RuntimeMode } from "../lib/api";
import type { CopilotProgress } from "../lib/copilot";
import { useLang, type LangKey } from "../lib/i18n";

// —— 自修复轨迹 ——
// 后端每尝试一次留一行 notes：编译没过的那次带编译器原文 + FIX，最后一行是
// "attempt N: compiled OK (…)"。只把最后一行当消息显示，就等于"LLM 读编译错误改
// 自己的图/代码"这一幕在 UI 上完全不存在。这里把整串摊开：失败行红、成功行绿。
export type NoteTone = "fail" | "ok" | "plain";

const NOTE_CLS: Record<NoteTone, string> = {
  fail: "text-loom-red",
  ok: "text-loom-green",
  plain: "text-slate-400",
};

export function noteTone(note: string): NoteTone {
  // 失败先判。四类失败措辞都要覆盖：
  //   compile failed / …error…                     → fail|error
  //   [TYPE_MISMATCH] 等编译器错误码               → 大小写敏感的 [CODE]（否则任何
  //                                                  [xxx] 括注都会被当成失败）
  //   "reply was not valid JSON"（LLM 输出解析失败）→ not valid|invalid
  //   "sandbox rejected -> …"（节点作者流的判词）   → reject
  // 前两条之外的每一条都是补漏来的：漏一条，那类失败尝试就渲染成中性灰，看着像
  // 正常的一步。
  if (/fail|error|not valid|invalid|reject/i.test(note) || /\[[A-Z][A-Z_]{2,}\]/.test(note))
    return "fail";
  // 绿只给两种成功措辞：蓝图流的 "compiled OK"（词边界 OK，别把 "broke" 里的
  // ok 也染绿）与节点流的 "sandbox accepted node …"。
  if (/\bok\b|accepted/i.test(note)) return "ok";
  return "plain";
}

/** 一行轨迹的渲染（修复轨迹与直播轨迹共用同一套视觉语言：等宽、截断、title 挂原文）。 */
export function TrailLine({ text, tone }: LiveLine) {
  return (
    <div title={text}
         className={`truncate font-mono text-xs leading-tight ${NOTE_CLS[tone]}`}>
      {text}
    </div>
  );
}

export function RepairTrail({ notes }: { notes: string[] }) {
  const { t } = useLang();
  const tones = notes.map(noteTone);
  const hadFailure = tones.some((x) => x === "fail");
  const collapsible = notes.length > 1;
  // 有失败过 → 默认展开（那才是值得看的一幕）；一次过 → 只有一行，无需折叠开关。
  const [open, setOpen] = useState(hadFailure || !collapsible);

  return (
    <div className="mt-1 border-l-2 border-edge pl-1.5 min-w-0" data-testid="repair-trail">
      {collapsible ? (
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open}
                className="hud-label text-xs text-slate-500 hover:text-slate-300">
          {open ? "▾" : "▸"} {t("repairTrail")} · {notes.length}
        </button>
      ) : (
        <div className="hud-label text-xs text-slate-500">{t("repairTrail")}</div>
      )}
      {open && (
        <div className="space-y-0.5">
          {notes.map((n, i) => <TrailLine key={i} text={n} tone={tones[i]} />)}
        </div>)}
    </div>
  );
}

// —— 直播轨迹（流式进度）——
// 一次生成可能跑 30~60 秒还带重试。这段时间 UI 只有"思考中…"的话，成功了才一次性
// 看到整串 notes，失败了则什么都看不到。这里把流上的事件即时画成同样形状的轨迹行；
// 成功后让位给权威 notes（RepairTrail），失败则原样留在错误消息上方。
export interface LiveLine { text: string; tone: NoteTone; }

/**
 * 事件 → 一行文字 + 色调。
 * 色调按事件类型直给，不去正则嗅探行文本：noteTone 的规则是针对后端英文 notes 写的，
 * 拿去嗅探翻译过的中文行必然把"编译失败"判成中性灰（正是既有测试防的那类 bug）。
 * 措辞则刻意对齐 notes（"attempt 1: compile failed -> …"），于是英文下两者色调一致，
 * 直播行被 notes 顶掉时也不跳戏。
 * 认不出的事件返回 null（后端将来加新事件时，宁可少画一行，也不要画一条空行）。
 *
 * compiled 一拍两种载荷：蓝图流报 nodes（"(6 nodes)"），节点流报 type
 * （"(custom_zscore)"）——同一个词汇表，编译通过的是不同的东西，如实各报各的。
 */
export function liveLineOf(ev: CopilotProgress, t: (k: LangKey) => string,
                           model: string | null): LiveLine | null {
  const head = `${t("copilotAttempt")} ${ev.attempt}: `;
  switch (ev.event) {
    case "attempt":
      // 谁在被调用是后端说了算（出处徽章同源）；不知道就说"调用模型"，绝不写死某个牌子。
      return { text: `${head}${t("copilotCalling")}${model ? ` ${model}` : ""}…`, tone: "plain" };
    case "compiling":
      return { text: `${head}${t("copilotCompiling")}…`, tone: "plain" };
    case "compile_failed":
      return { text: `${head}${t("copilotCompileFailed")} -> ${ev.detail}`, tone: "fail" };
    case "bad_json":
      return { text: `${head}${t("copilotBadJson")}`, tone: "fail" };
    case "bad_source":
      return { text: `${head}${t("copilotBadSource")}`, tone: "fail" };
    case "compiled": {
      const what = typeof ev.nodes === "number" ? `${ev.nodes} ${t("nodes")}` : ev.type;
      return { text: `${head}${t("copilotCompiled")}${what ? ` (${what})` : ""}`, tone: "ok" };
    }
    default:
      return null;
  }
}

export function LiveTrail({ lines }: { lines: LiveLine[] }) {
  const { t } = useLang();
  return (
    <div className="my-1 border-l-2 border-edge pl-1.5 min-w-0" data-testid="live-trail">
      <div className="hud-label text-xs text-slate-500">{t("copilotLiveTrail")}</div>
      <div className="space-y-0.5">
        {lines.map((l, i) => <TrailLine key={i} {...l} />)}
      </div>
    </div>
  );
}

// —— 模型出处徽章 ——
// 谁在服务 Copilot 是后端说的（copilot_model），不是前端猜的；而"后端怎么说"由 App
// 经运行模式 context 下发（/api/status 与 POST /api/runtime-mode 都带这个字段），面板
// 不自拉——自拉就会在 live→offline 切换后留一个陈旧徽章窗口，并且 mount 时多打一枪。
// 已知 id 给人类可读名，未知 id 如实显示原 id。
export const MODEL_LABEL: Record<string, string> = { xopglm52: "GLM-5.2" };

/** context 里的 copilot_model id → 徽章上/直播行里那个名字（两处必须同源）。 */
export const modelLabelOf = (copilotModel?: string | null): string | null =>
  copilotModel ? (MODEL_LABEL[copilotModel] ?? copilotModel) : null;

export function ProvenanceChip({ llmMode, copilotModel }:
                               { llmMode: RuntimeMode | null; copilotModel?: string | null }) {
  const { t } = useLang();
  // undefined = 不知道（App 还没取到 / 后端不可达 / 旧后端没这个字段）：一律不挂牌
  // ——否则 live 模式对着旧后端会挂出"离线回放"的假牌。null 才是后端说"没有模型"。
  if (copilotModel === undefined) return null;
  const model = copilotModel;
  const cls = "px-1.5 py-0.5 rounded font-mono text-xs";
  if (model)
    return (
      <span title={model} data-testid="copilot-model-chip"
            className={`${cls} bg-loom-amber/15 text-loom-amber`}>
        {MODEL_LABEL[model] ?? model}
      </span>);
  // 无模型：offline 是确定性回放，none 是根本没接——两件不同的事，别都说成"离线回放"。
  const none = llmMode === "none";
  return (
    <span data-testid="copilot-mode-chip"
          className={`${cls} ${none ? "bg-edge/60 text-slate-400"
                                    : "bg-loom-green/15 text-loom-green"}`}>
      {none ? t("copilotNoLlm") : t("copilotOffline")}
    </span>);
}
