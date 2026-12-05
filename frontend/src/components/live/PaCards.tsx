// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { cyclePositionLabel, type PaDataGate, type PaPrediction, type PaTrace, type PaValidation } from "../../lib/paTrace";

const T = {
  zh: {
    diagnosis: "阶段一 · 市场诊断", decision: "阶段二 · 交易决策", future: "未来走势预期",
    cycle: "周期位置", direction: "方向", confidence: "诊断置信", gate: "闸门",
    signals: "关键信号", patterns: "特殊形态", orderType: "下单方式", entry: "入场",
    stop: "止损", target: "止盈", tradeConf: "交易置信", winRate: "预估胜率", rr: "盈亏比",
    nextBar: "下一根 K 线", nextCycle: "下一个周期", unpredictable: "不可预测", none: "-",
    bull: "看涨", bear: "看跌", neutral: "中性",
    vReject: "程序拒单", vParseFail: "模型输出无法解析", vRepaired: "程序修复", vCoerced: "程序纠偏",
    vNoJson: "模型回了纯文本（类别 d）", vBadJson: "JSON 语法无法修复（类别 a）",
    gateCard: "数据闸门", gateWarmup: "预热播种中", gatePreflight: "数据不足",
    gateWarmupDone: "预热完成",
    gateProgress: (seen: number, need: number) => `已收盘 K 线 ${seen}/${need} 根`,
    gateSeeded: (seen: number) => `已播种 ${seen} 根历史 K 线 · 等待首根实时收盘`,
    gateZeroLlm: "此阶段未调用模型（零 token），程序合成观望；数据达标后自动开始两阶段分析。",
    gateZeroLlmDone: "预热段零模型调用（零 token）；下一根实时 K 线收盘即发起两阶段分析。",
    gateZeroLlmEnded: "此阶段未调用模型（零 token），程序合成观望；会话已在数据闸门处结束。",
  },
  en: {
    diagnosis: "Stage 1 · Diagnosis", decision: "Stage 2 · Decision", future: "Future expectation",
    cycle: "Cycle", direction: "Direction", confidence: "Confidence", gate: "Gate",
    signals: "Key signals", patterns: "Patterns", orderType: "Order type", entry: "Entry",
    stop: "Stop", target: "Target", tradeConf: "Trade conf.", winRate: "Est. win rate", rr: "R:R",
    nextBar: "Next candle", nextCycle: "Next cycle", unpredictable: "unpredictable", none: "-",
    bull: "bullish", bear: "bearish", neutral: "neutral",
    vReject: "Program rejected", vParseFail: "Unparseable output", vRepaired: "Program repaired", vCoerced: "Program coerced",
    vNoJson: "model returned prose (category d)", vBadJson: "unrepairable JSON (category a)",
    gateCard: "Data gate", gateWarmup: "Warmup seeding", gatePreflight: "Not enough data",
    gateWarmupDone: "Warmup complete",
    gateProgress: (seen: number, need: number) => `closed candles ${seen}/${need}`,
    gateSeeded: (seen: number) => `${seen} historical candles seeded · waiting for the first live close`,
    gateZeroLlm: "No model call was made (zero tokens); the program holds. Two-stage analysis starts automatically once the data gate clears.",
    gateZeroLlmDone: "Zero model calls during warmup (zero tokens); two-stage analysis fires on the next live candle close.",
    gateZeroLlmEnded: "No model call was made (zero tokens); the program held. The session ended at the data gate.",
  },
} as const;

type Lang = keyof typeof T;

function dirTone(direction?: string | null): string {
  const d = String(direction ?? "").toLowerCase();
  if (d === "bullish" || d === "做多" || d === "long") return "text-loom-green";
  if (d === "bearish" || d === "做空" || d === "short") return "text-loom-red";
  return "text-slate-300";
}

function ProbBar({ label, pct, tone }: { label: string; pct: number; tone: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="w-14 shrink-0 font-mono text-eyebrow text-slate-400">{label}</span>
      <div className="h-2 flex-1 overflow-hidden rounded bg-bg/60">
        <div className={`h-full ${tone}`} style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} />
      </div>
      <span className="w-9 shrink-0 text-right font-mono text-eyebrow text-slate-300">{Math.round(pct)}%</span>
    </div>
  );
}

function NextBarBlock({ pred, t }: { pred: PaPrediction; t: (typeof T)[Lang] }) {
  const p = pred.probabilities ?? {};
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="hud-label text-eyebrow">{t.nextBar}</span>
        <span className={`font-mono text-ascription ${dirTone(pred.direction)}`}>
          {pred.unpredictable ? t.unpredictable : String(pred.direction ?? t.none)}
        </span>
      </div>
      {!pred.unpredictable && (
        <div className="space-y-1">
          <ProbBar label={t.bull} pct={Number(p.bullish ?? 0)} tone="bg-loom-green" />
          <ProbBar label={t.bear} pct={Number(p.bearish ?? 0)} tone="bg-loom-red" />
          <ProbBar label={t.neutral} pct={Number(p.neutral ?? 0)} tone="bg-slate-500" />
        </div>
      )}
    </div>
  );
}

function NextCycleBlock({ pred, t, lang }: { pred: PaPrediction; t: (typeof T)[Lang]; lang: Lang }) {
  const probs = pred.probabilities ?? {};
  const top = Object.entries(probs)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 3);
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <span className="hud-label text-eyebrow">{t.nextCycle}</span>
        <span className={`font-mono text-ascription ${dirTone(pred.direction)}`}>
          {pred.unpredictable ? t.unpredictable : cyclePositionLabel(String(pred.cycle ?? ""), lang)}
        </span>
      </div>
      {!pred.unpredictable && top.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {top.map(([cycle, pct]) => (
            <span key={cycle} className="rounded border border-loom-blue/35 bg-loom-blue/10 px-1.5 py-0.5 font-mono text-eyebrow text-loom-blue">
              {cyclePositionLabel(cycle, lang)} {Math.round(Number(pct))}%
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

const _V_TONE = {
  red: "border-loom-red/40 bg-loom-red/10 text-loom-red",
  amber: "border-loom-amber/40 bg-loom-amber/10 text-loom-amber",
  slate: "border-slate-500/40 bg-slate-500/10 text-slate-300",
} as const;

/** 把校验元数据折成一条可读裁定：程序拒单 / 解析失败 / 程序纠偏 / 程序修复。
 * 全空 → null（干净输出不出徽章）——「模型说等待」不会被误标。 */
function validationVerdict(
  v: PaValidation | null | undefined,
  t: (typeof T)[Lang],
): { label: string; tone: keyof typeof _V_TONE; detail: string } | null {
  if (!v) return null;
  if (v.category === "c")
    return { label: t.vReject, tone: "red",
             detail: [...v.violations, ...v.coercions].join(" · ") };
  if (v.category === "d" || v.category === "a")
    return { label: t.vParseFail, tone: "red",
             detail: v.category === "d" ? t.vNoJson : t.vBadJson };
  if (v.coercions.length)
    return { label: t.vCoerced, tone: "amber", detail: v.coercions.join(" · ") };
  if (v.repairs.length)
    return { label: t.vRepaired, tone: "slate", detail: v.repairs.join(" · ") };
  return null;
}

function rr(dec: PaTrace["decision"]): string | null {
  const { entry_price: e, stop_loss_price: s, take_profit_price: tp } = dec;
  if (typeof e !== "number" || typeof s !== "number" || typeof tp !== "number") return null;
  const risk = Math.abs(e - s);
  const reward = Math.abs(tp - e);
  if (risk <= 0) return null;
  return `${(reward / risk).toFixed(2)}:1`;
}

/** 数据闸门卡：warmup（预热播种）/ preflight（数据不足）时替换全套阶段卡。
 * 占位阶段卡上"周期位置 未知"+"模型输出无法解析"是误导——这两条路径根本
 * 没调过模型（2026-07-12 用户实测反馈）。真实原因 + 进度条如实端出来。 */
function DataGateCard({ gate, t, active }: { gate: PaDataGate; t: (typeof T)[Lang]; active: boolean }) {
  // 计数进度只对"数量类"闸门有意义：warmup 播种、或 preflight 的 bar_count_lt_20。
  // 坏 OHLC / 指标全 NaN 这类 preflight 失败，bars_seen 可能已 ≥ required，
  // 再显示"25/20 达标即分析"自相矛盾——真实原因走 message，计数一律不出（评审）。
  const isCount = gate.kind === "warmup" || gate.failedCheck === "bar_count_lt_20";
  const showCount = isCount && gate.barsSeen !== null && gate.barsRequired !== null;
  const pct = showCount
    ? Math.max(0, Math.min(100, (gate.barsSeen! / gate.barsRequired!) * 100))
    : null;
  // 播种完毕但首根实时棒还没收盘（15m 下最长 15 分钟）：闸门其实已放行，
  // 再写"播种中 30/20 根"是另一种失真——切换成"预热完成，等收盘"。
  const seededDone = gate.kind === "warmup" && gate.barsSeen !== null
    && gate.barsRequired !== null && gate.barsSeen >= gate.barsRequired;
  // 会话已终止（停止/完成/断连）：不能再承诺"将自动分析"——那是永不兑现的承诺。
  const footnote = !active ? t.gateZeroLlmEnded : seededDone ? t.gateZeroLlmDone : t.gateZeroLlm;
  return (
    <div className="rounded border border-loom-amber/35 bg-loom-amber/10 p-2">
      <div className="mb-1 flex items-center gap-2">
        <span className="hud-label text-eyebrow">{t.gateCard}</span>
        <span className="ml-auto rounded border border-loom-amber/40 bg-bg/30 px-1.5 py-0.5 font-mono text-eyebrow text-loom-amber">
          {gate.kind !== "warmup" ? t.gatePreflight : seededDone ? t.gateWarmupDone : t.gateWarmup}
        </span>
      </div>
      {showCount && (
        <div className="mb-1 space-y-1">
          <div className="font-mono text-ascription text-slate-100">
            {seededDone ? t.gateSeeded(gate.barsSeen!) : t.gateProgress(gate.barsSeen!, gate.barsRequired!)}
          </div>
          {pct !== null && !seededDone && (
            <div className="h-2 overflow-hidden rounded bg-bg/60">
              <div className="h-full bg-loom-amber" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
      )}
      {gate.message && (
        <div className="text-ascription leading-snug text-slate-300">{gate.message}</div>
      )}
      <div className="mt-1 text-eyebrow leading-snug text-slate-400">{footnote}</div>
    </div>
  );
}

/** PA_Agent 两阶段富信息三卡：市场诊断 / 交易决策 / 未来走势预期。
 * gateActive：会话是否仍存活（LiveDesk 传 streaming；回测终态传 false）——
 * 数据闸门卡据此决定是否承诺"将自动分析"，终态会话不发永不兑现的承诺。 */
export function PaCards({ pa, lang, gateActive = true }: { pa: PaTrace; lang: Lang; gateActive?: boolean }) {
  const t = T[lang];
  const d = pa.diagnosis;
  const dec = pa.decision;
  const ratio = rr(dec);
  const verdict = validationVerdict(pa.validation, t);
  if (pa.dataGate) return <DataGateCard gate={pa.dataGate} t={t} active={gateActive} />;
  return (
    <div className="space-y-2">
      {/* 阶段一 诊断 */}
      <div className="rounded border border-loom-blue/35 bg-loom-blue/10 p-2">
        <div className="mb-1 flex items-center gap-2">
          <span className="hud-label text-eyebrow">{t.diagnosis}</span>
          {d.gate_result && (
            <span className="ml-auto rounded border border-current/25 bg-bg/30 px-1.5 py-0.5 font-mono text-eyebrow text-slate-400">
              {t.gate}: {d.gate_result}
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-1 font-mono text-ascription">
          <div><span className="text-slate-500">{t.cycle} </span><span className="text-slate-100">{cyclePositionLabel(d.cycle_position, lang)}</span></div>
          <div><span className="text-slate-500">{t.direction} </span><span className={dirTone(d.direction)}>{d.direction}</span></div>
          <div><span className="text-slate-500">{t.confidence} </span><span className="text-loom-gold">{d.diagnosis_confidence ?? "-"}</span></div>
        </div>
        {!!d.key_signals.length && (
          <div className="mt-1 text-eyebrow text-slate-400">{t.signals}: {d.key_signals.join("、")}</div>
        )}
        {!!d.detected_patterns.length && (
          <div className="mt-0.5 flex flex-wrap gap-1">
            {d.detected_patterns.map((p) => (
              <span key={p} className="rounded border border-loom-violet/35 bg-loom-violet/10 px-1 py-0.5 font-mono text-eyebrow text-loom-violet">{p}</span>
            ))}
          </div>
        )}
      </div>

      {/* 阶段二 决策 */}
      <div className="rounded border border-loom-green/35 bg-loom-green/10 p-2">
        <div className="mb-1 flex items-center gap-2">
          <span className="hud-label text-eyebrow">{t.decision}</span>
          <span className={`ml-auto font-mono text-xs font-semibold ${dirTone(dec.order_direction)}`}>
            {dec.order_type ?? "-"}{dec.order_direction ? ` · ${dec.order_direction}` : ""}
          </span>
        </div>
        {verdict && (
          <div className="mb-1 flex flex-wrap items-center gap-1.5">
            <span className={`rounded border px-1.5 py-0.5 font-mono text-eyebrow ${_V_TONE[verdict.tone]}`}>
              {verdict.label}
            </span>
            {verdict.detail && (
              <span className="font-mono text-eyebrow text-slate-400">{verdict.detail}</span>
            )}
          </div>
        )}
        <div className="grid grid-cols-3 gap-1 font-mono text-ascription">
          <div><span className="text-slate-500">{t.entry} </span><span className="text-slate-100">{dec.entry_price ?? "-"}</span></div>
          <div><span className="text-slate-500">{t.stop} </span><span className="text-loom-red">{dec.stop_loss_price ?? "-"}</span></div>
          <div><span className="text-slate-500">{t.target} </span><span className="text-loom-green">{dec.take_profit_price ?? "-"}</span></div>
          <div><span className="text-slate-500">{t.tradeConf} </span><span className="text-loom-gold">{dec.trade_confidence ?? "-"}</span></div>
          <div><span className="text-slate-500">{t.winRate} </span><span className="text-slate-100">{dec.estimated_win_rate ?? "-"}</span></div>
          {ratio && <div><span className="text-slate-500">{t.rr} </span><span className="text-loom-blue">{ratio}</span></div>}
        </div>
        {dec.reasoning && <div className="mt-1 text-ascription leading-snug text-slate-400">{dec.reasoning}</div>}
      </div>

      {/* 未来走势预期 */}
      {(pa.futureBar || pa.futureCycle) && (
        <div className="rounded border border-loom-amber/35 bg-loom-amber/10 p-2">
          <div className="hud-label mb-1 text-eyebrow">{t.future}</div>
          <div className="space-y-2">
            {pa.futureBar && <NextBarBlock pred={pa.futureBar} t={t} />}
            {pa.futureCycle && <NextCycleBlock pred={pa.futureCycle} t={t} lang={lang} />}
          </div>
        </div>
      )}
    </div>
  );
}
