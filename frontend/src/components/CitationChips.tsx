// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/CitationChips.tsx —— T6：引用可打开。
//
// 引用 chip 在三处出现（Terminal 的 Agent 洞察、Copilot 的信号详情、Agent Desk 的
// 分析侧栏），此前三处都只是一枚**死**徽章：它宣称"这个决定有知识库背书"，却没有
// 任何办法核对背书的原文。这个文件是那三处共用的**唯一**一件——chip 变成按钮，
// 点开即按 doc_id 取回全文，就地摊在 chip 行下面。
//
// 刻意的克制：
// - **不改 chip 的样式**。各站点把自己原来的 class 串原样传进 `chipClassName`，
//   这里只补上交互该有的东西（指针、title、aria、左对齐——button 默认居中会把
//   Terminal 那种会换行的长引用排歪）。
// - 应用里没有 modal 原语，也不为这个功能造一个：阅读面板是**行内展开**，
//   跟在 chip 行下方，跟 Backtest 的库存清单同一种开合语汇。
// - 陈旧引用（库里已无此 doc）不静默失败也不假装成网络错误：404 → 一句"未找到
//   该文档"，就地说清。引用本身是历史证据，它指向的语料被换掉是**真事**。
import { useRef, useState } from "react";
import { getKnowledgeDoc, type KnowledgeDoc } from "../lib/api";
import { citationDocId } from "../lib/memory";
import { errorText } from "../lib/runError";
import { useLang } from "../lib/i18n";

/** 阅读面板的四态：加载中 / 有全文 / 库里没有这个 id / 取回失败。 */
type DocState = "loading" | "ready" | "missing" | "error";

export interface KnowledgeDocView {
  /** 当前打开的 doc_id；null = 面板关着。 */
  openId: string | null;
  state: DocState;
  doc: KnowledgeDoc | null;
  error: string | null;
  /** 打开某个 doc（同一个 id 再点一次 = 收起，与折叠块的手感一致）。 */
  open: (id: string) => void;
  close: () => void;
}

/**
 * 知识语料阅读器的取数钩子——引用 chip 与「知识语料」浏览器共用同一套状态机，
 * 于是两处的"加载中/未找到/失败"措辞与时序天然一致。
 *
 * latest-wins 纪律（同 Terminal 的 alive 探针）：每次打开自增 seq，落地前校验
 * 自己仍是最新一发；连点两个 chip 时，先发的迟到响应绝不画在后点的那个名下。
 */
export function useKnowledgeDoc(): KnowledgeDocView {
  const { t } = useLang();
  const [openId, setOpenId] = useState<string | null>(null);
  const [state, setState] = useState<DocState>("loading");
  const [doc, setDoc] = useState<KnowledgeDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const close = () => {
    seq.current += 1;          // 关闭也占一发 seq：在途响应落地时会被判定为过期
    setOpenId(null); setDoc(null); setError(null);
  };

  const open = (id: string) => {
    if (openId === id) { close(); return; }
    const mine = ++seq.current;
    setOpenId(id); setDoc(null); setError(null); setState("loading");
    if (!id) {
      // 引用没带出可用的 doc_id（形状意外/空串）——不拿空串去请求端点，直接如实说。
      setState("missing");
      return;
    }
    getKnowledgeDoc(id)
      .then((d) => {
        if (seq.current !== mine) return;
        setDoc(d); setState("ready");
      })
      .catch((e) => {
        if (seq.current !== mine) return;
        // 404 = 这个 id 在当前语料里不存在（陈旧引用）；其余是真的取回失败。
        if ((e as { status?: number })?.status === 404) { setState("missing"); return; }
        setError(errorText(e) || t("docLoadFailed"));
        setState("error");
      });
  };

  return { openId, state, doc, error, open, close };
}

/**
 * 行内阅读面板（引用 chip 与「知识语料」浏览器共用）。
 * 全文按等宽预格式排——语料是 markdown 手稿，段落与缩进本身带信息。
 */
export function KnowledgeDocPane({ view }: { view: KnowledgeDocView }) {
  const { t } = useLang();
  if (view.openId === null) return null;
  return (
    <div data-testid="knowledge-doc-pane"
         className="rounded border border-loom-violet/35 bg-bg/40 p-2 space-y-1">
      <div className="flex items-center gap-2">
        <span className="hud-label text-eyebrow text-loom-violet">{t("knowledgeDoc")}</span>
        <span className="font-mono text-eyebrow text-slate-400">{view.openId}</span>
        <button type="button" onClick={view.close}
                className="ml-auto rounded border border-edge bg-bg/40 px-1.5 py-0.5
                           font-mono text-eyebrow text-slate-400 hover:text-slate-100">
          {t("closeDoc")}
        </button>
      </div>
      {view.state === "loading" && (
        <div className="text-eyebrow text-slate-500">{t("loading")}</div>)}
      {view.state === "missing" && (
        <div className="text-eyebrow text-loom-amber">{t("docNotFound")}</div>)}
      {view.state === "error" && (
        <div className="font-mono text-eyebrow text-loom-red">
          {t("docLoadFailed")}: {view.error}
        </div>)}
      {view.state === "ready" && view.doc && (
        <>
          <div className="text-xs font-semibold text-slate-100">{view.doc.title}</div>
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words
                          font-mono text-eyebrow leading-snug text-slate-300">
            {view.doc.text}
          </pre>
        </>)}
    </div>
  );
}

export interface CitationChipsProps {
  citations: readonly string[];
  /** 站点自己原来的 chip class 串——原样透传，这里不改配色不改字号。 */
  chipClassName: string;
  /** chip 行的容器 class（默认与三处原有写法一致）。 */
  wrapClassName?: string;
}

/**
 * 可打开的引用 chip 行 + 行内阅读面板。三个站点共用这一件，于是"点开引用"
 * 在全应用只有一种手感、一套文案、一条时序纪律。
 */
export default function CitationChips(
  { citations, chipClassName, wrapClassName = "flex flex-wrap gap-1" }: CitationChipsProps,
) {
  const { t } = useLang();
  const view = useKnowledgeDoc();
  return (
    <div className="space-y-1">
      <div className={wrapClassName}>
        {citations.map((c, i) => {
          const id = citationDocId(c);
          return (
            <button key={`${id}:${i}`} type="button"
                    data-testid="citation-chip"
                    data-doc-id={id}
                    // title 给全文引用（chip 里可能被后端截到 160 字），
                    // aria-label 说清"点了会发生什么"——两者各司其职。
                    title={c}
                    aria-label={`${t("openCitedDoc")} ${id}`}
                    aria-expanded={view.openId === id}
                    onClick={() => view.open(id)}
                    className={`${chipClassName} cursor-pointer text-left`}>
              {c}
            </button>
          );
        })}
      </div>
      <KnowledgeDocPane view={view} />
    </div>
  );
}
