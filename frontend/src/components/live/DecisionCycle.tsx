import { useEffect, useState } from "react";
import type { ThinkingState } from "../../lib/liveSession";
import type { SealState } from "./ProofHeader";

/**
 * What is the agent doing *right now*?
 *
 * A PA decision costs ~28k prompt tokens and ~14s per stage, twice per bar, and the
 * engine emits nothing while it blocks. Between bars there is nothing to watch for
 * five minutes. So the desk's real job is to make waiting legible: which stage is
 * running, how long it has been running, and when the next bar closes.
 *
 * The five steps are a genuine sequence — bar close, diagnose, decide, stamp, execute —
 * which is the only thing that licenses numbering them.
 *
 * 审计 A（作用域诚实）：那五步是 **pa_agent 专有**的。`thinking` 只可能来自
 * `ctx.progress`，而后端全库唯一的调用者是 PaAgent._announce；八张随包预设里有五张
 * 根本没有 pa_agent 节点。在那些蓝图上「诊断」「决策」两步永远停在 todo，面板就变成
 * 一个宣称了自己并不具备的作用域的东西。所以没有 PA 节点时改画三步：收线 → 节点
 * 执行 → 执行，每一步都由**任何**蓝图都会产生的数据驱动。
 */

const T = {
  zh: {
    cycle: "决策周期", waiting: "等待收线", thinking: "思考中", idle: "未启动",
    barClose: "K线收线", diagnose: "市场诊断", decide: "二元决策",
    riskgate: "风控盖章", execute: "执行",
    nextBar: "下一根", elapsed: "已用时", activePath: "活跃路径", noPath: "—",
    llmCadence: "LLM 节奏",
    // L5：stage2 走了程序合成的门控短路（没调 LLM）——不能再写"思考中"。
    shortCircuit: "程序合成（门控短路）",
    // 审计 A：非 PA 蓝图的三步词表 + 不暗示"有个 LLM 阶段待完成"的通用抬头。
    nodesRan: "节点执行", runningGeneric: "每根收盘 bar 运行蓝图",
  },
  en: {
    cycle: "Decision cycle", waiting: "waiting for close", thinking: "thinking", idle: "idle",
    barClose: "bar close", diagnose: "diagnose", decide: "decide",
    riskgate: "RiskGate", execute: "execute",
    nextBar: "next bar", elapsed: "elapsed", activePath: "Active path", noPath: "—",
    llmCadence: "llm cadence",
    shortCircuit: "synthesized (gate short-circuit)",
    nodesRan: "nodes ran", runningGeneric: "running the blueprint on each closed bar",
  },
} as const;

type Lang = keyof typeof T;
type StepState = "done" | "active" | "todo";

function fmtClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "--:--";
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function Step({ n, label, state, hint }: { n: number; label: string; state: StepState; hint?: string }) {
  const tone = state === "active"
    ? "border-verdigris/70 bg-verdigris/10 text-bone"
    : state === "done"
      ? "border-edge bg-ledger text-muted"
      : "border-edge/60 bg-ledger/40 text-muted";
  return (
    <li className={`flex min-w-0 flex-1 items-center gap-2 rounded border px-2 py-1.5 ${tone}`}>
      <span className={`font-mono text-eyebrow ${state === "active" ? "text-verdigris" : "text-muted"}`}>
        {String(n).padStart(2, "0")}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-display text-ascription font-semibold uppercase tracking-wide">
          {label}
        </span>
        {hint && <span className="block truncate font-mono text-eyebrow text-muted">{hint}</span>}
      </span>
      {state === "active" && <span className="live-dot shrink-0" />}
    </li>
  );
}

export function DecisionCycle({
  lang, streaming, thinking, seal, barsSeen, lastBarTs, barMs, hasPaAgent,
  candleStateLabel, nextAnalysisLabel, lastAnalysisLabel, narrative,
}: {
  lang: Lang;
  streaming: boolean;
  thinking?: ThinkingState;
  seal: SealState;
  barsSeen: number;
  lastBarTs?: number;
  barMs: number;
  /** 蓝图里有没有 pa_agent 节点——决定这条周期条画五步还是三步（见文件头注释）。 */
  hasPaAgent: boolean;
  candleStateLabel: string;
  nextAnalysisLabel: string;
  /** null = 本次会话没有侧栏解说，这一行不该出现（不是"上次分析: -"）。 */
  lastAnalysisLabel: string | null;
  narrative: { title: string; body: string; path: string; fill: string };
}) {
  const t = T[lang];

  const stage = thinking?.stage;
  const node = thinking?.nodeId;

  // one ticker, and only while there is something counting
  const ticking = streaming && (!!thinking || typeof lastBarTs === "number");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [ticking]);

  // restart the elapsed clock whenever the node moves to a new stage
  const [stageStart, setStageStart] = useState<number | null>(null);
  useEffect(() => {
    setStageStart(stage ? Date.now() : null);
  }, [stage, node]);
  const elapsed = stageStart === null ? 0 : Math.max(0, now - stageStart);
  const nextBarAt = typeof lastBarTs === "number" ? lastBarTs + barMs : undefined;
  const countdown = nextBarAt !== undefined ? fmtClock(nextBarAt - now) : "--:--";

  // step 0-indexed（PA）：0 bar close · 1 diagnose · 2 decide · 3 riskgate · 4 execute
  // 非 PA 的三步：0 bar close · 1 nodes ran · 2 execute——只用每张蓝图都会产生的数据
  // 推进（在跑=0，盖了章=最后一步），绝不渲染诊断/决策，更不会把它们标成 done。
  //
  // 审计复审：三步版此前写成 `seal === "sealed" ? 2 : streaming ? 0 : -1`，值域是
  // {-1, 0, 2}——中间那一步（"节点执行"）**结构上永远选不到**，于是它在 `active <= 0`
  // 时恒为 todo。一条流了 200 根棒、上面两行正印着 `bar #200` 的会话，第 2 步却写着
  // "待办"：正是这段改动的文件头注释要消灭的那句话（"在那些蓝图上两步永远停在 todo"），
  // 换了个蓝图重演一遍。
  //
  // 修法用的正是那条注释自己要求的信号——**任何**蓝图都会产生的数据：barsSeen > 0
  // 即"这一根棒的节点确实跑过了"（bar 帧是引擎跑完整波之后才发的，api/live.py 的
  // idx/ts/active/fills 全是那一波的产物）。所以：还没有任何一根棒 → 停在收线（0）；
  // 有过棒但这一根还没盖章 → 中间那一步 active（1）；盖了章 → 最后一步（2）。
  const active = hasPaAgent
    ? (stage === "diagnosis" ? 1
      : stage === "decision" ? 2
        : seal === "sealed" ? 4
          : seal === "blocked" ? 3
            : streaming ? 0 : -1)
    : (seal === "sealed" ? 2
      : !streaming ? -1
        : barsSeen > 0 ? 1 : 0);

  const stateOf = (i: number): StepState =>
    active < 0 ? "todo" : i === active ? "active" : i < active ? "done" : "todo";

  const headline = !streaming ? t.idle
    : thinking ? `${thinking.shortCircuited ? t.shortCircuit : t.thinking} · ${stage}`
      // 非 PA 蓝图没有"待完成的 LLM 阶段"，"等待收线"读起来像在等一个不存在的东西。
      : hasPaAgent ? t.waiting : t.runningGeneric;

  return (
    <section className="panel space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="eyebrow">{t.cycle}</span>
        <span className="font-display text-section font-semibold text-bone">{headline}</span>
        <span className="font-mono text-ascription text-muted">bar #{barsSeen}</span>
        <span className="font-mono text-ascription text-loom-gold">{candleStateLabel}</span>
        <span className="ml-auto flex items-center gap-4 font-mono text-ascription">
          {thinking && (
            <span className="text-verdigris">
              {t.elapsed} <span className="text-bone">{fmtClock(elapsed)}</span>
            </span>
          )}
          <span className="text-muted">{t.nextBar} <span className="text-bone">{countdown}</span></span>
        </span>
      </div>

      <ol className="flex flex-wrap gap-1.5" data-testid="cycle-steps">
        {hasPaAgent ? (
          <>
            <Step n={1} label={t.barClose} state={stateOf(0)} />
            <Step n={2} label={t.diagnose} state={stateOf(1)} hint="stage 1" />
            <Step n={3} label={t.decide} state={stateOf(2)} hint="stage 2" />
            <Step n={4} label={t.riskgate} state={stateOf(3)} />
            <Step n={5} label={t.execute} state={stateOf(4)} />
          </>
        ) : (
          <>
            <Step n={1} label={t.barClose} state={stateOf(0)} />
            <Step n={2} label={t.nodesRan} state={stateOf(1)} />
            <Step n={3} label={t.execute} state={stateOf(2)} />
          </>
        )}
      </ol>

      <div className="grid gap-2 md:grid-cols-3">
        <div className="rounded border border-edge bg-ledger px-2 py-1.5">
          <div className="eyebrow mb-1">{narrative.title}</div>
          <div className="text-prose leading-snug text-muted">{narrative.body}</div>
        </div>
        <div className="rounded border border-edge bg-ledger px-2 py-1.5">
          <div className="eyebrow mb-1">{t.activePath}</div>
          <div className="break-all font-mono text-ascription text-verdigris">{narrative.path}</div>
          <div className="mt-1 font-mono text-ascription text-loom-gold">{narrative.fill}</div>
        </div>
        <div className="rounded border border-edge bg-ledger px-2 py-1.5">
          <div className="eyebrow mb-1">{t.llmCadence}</div>
          <div className="font-mono text-ascription text-iris">{nextAnalysisLabel}</div>
          {lastAnalysisLabel !== null && (
            <div className="mt-1 font-mono text-eyebrow text-muted">{lastAnalysisLabel}</div>
          )}
        </div>
      </div>
    </section>
  );
}
