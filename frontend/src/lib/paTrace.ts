// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/paTrace.ts —— 从 run trace 解析 pa_agent 两阶段富信息（Phase 2）
// 纯函数、无副作用，可单测。无 pa_agent 输出时返回 null（调用方展示占位）。
// ② 起走 nodeTrace 信封层（新键 node_trace 优先、旧 pa_trace 回退；nodeId 只认
// 产出者行——旧录制里 sizer/risk 拷贝携带的副本不再误归因）。
import type { TraceRow } from "./insights";
import { latestTraceOfKind } from "./nodeTrace";

export interface PaDiagnosis {
  cycle_position: string;
  alternative_cycle_position?: string | null;
  direction: string;
  diagnosis_confidence?: number;
  spike_stage?: string | null;
  market_phase?: string;
  detected_patterns: string[];
  key_signals: string[];
  htf_context?: string;
  gate_result?: string;
  risk_warning?: string;
}

export interface PaDecision {
  order_type?: string;
  order_direction?: string | null;
  entry_price?: number | null;
  stop_loss_price?: number | null;
  take_profit_price?: number | null;
  reasoning?: string;
  trade_confidence?: number;
  estimated_win_rate?: number | null;
  risk_assessment?: string;
  invalidation_condition?: string | null;
}

export interface PaPrediction {
  direction?: string | null;
  cycle?: string | null;
  probabilities?: Record<string, number> | null;
  unpredictable?: boolean;
  reasoning?: string;
}

/** 校验层元数据（后端 pa_validation）：类别 a/c/d + 修复/别名/纠偏/违规记录。
 * 有它才能区分「模型说等待」和「程序拒单 / 程序修复过 / 没看懂」。 */
export interface PaValidation {
  category: string | null;
  repairs: string[];
  aliases: string[];
  coercions: string[];
  violations: string[];
}

/** 数据闸门状态（未调模型的两条程序路径）：
 * warmup = 预热播种棒（实时会话启动灌入的历史，正常且短暂）；
 * preflight = PRE-AI 数据闸门拒棒（冷启动数据不足/坏 OHLC/指标 NaN）。
 * 有它就该渲染真实原因 + 进度，而不是把等待模板的占位话术端给用户。 */
export interface PaDataGate {
  kind: "warmup" | "preflight";
  failedCheck: string | null;
  message: string | null;
  barsSeen: number | null;
  barsRequired: number | null;
}

export interface PaTrace {
  nodeId: string;
  eventIdx: number;
  diagnosis: PaDiagnosis;
  decision: PaDecision;
  terminal?: Record<string, unknown> | null;
  validation?: PaValidation | null;
  futureBar: PaPrediction | null;
  futureCycle: PaPrediction | null;
  strategyFiles: string[];
  dataGate: PaDataGate | null;
}

// 市场周期频谱中文标签（移植 PA_Agent cycle_enums.py 的 CYCLE_POSITION_ZH）。
const CYCLE_ZH: Record<string, string> = {
  spike: "尖峰 (Spike)", micro_channel: "微型通道", tight_channel: "窄通道",
  normal_channel: "正常通道", broad_channel: "宽通道",
  trending_tr: "趋势型交易区间", trading_range: "交易区间",
  extreme_tr: "极端交易区间", unknown: "未知",
};

// 审计 W2：EN 界面对应物——此前周期值只有中文表，EN 模式混出「Cycle 微型通道」。
const CYCLE_EN: Record<string, string> = {
  spike: "Spike", micro_channel: "Micro channel", tight_channel: "Tight channel",
  normal_channel: "Normal channel", broad_channel: "Broad channel",
  trending_tr: "Trending trading range", trading_range: "Trading range",
  extreme_tr: "Extreme trading range", unknown: "unknown",
};

/** 周期位置按界面语言出标签；词表外的原始枚举码原样透传（不臆造翻译）。
 * （复审收尾：旧的 cyclePositionZh 已无生产调用方，删除——zh 走这里的 "zh" 分支。） */
export function cyclePositionLabel(raw: string, lang: "zh" | "en"): string {
  const key = (raw ?? "").trim().toLowerCase();
  if (!key) return "—";
  return (lang === "zh" ? CYCLE_ZH : CYCLE_EN)[key] ?? raw;
}

export const CYCLE_ORDER = [
  "spike", "micro_channel", "tight_channel", "normal_channel",
  "broad_channel", "trending_tr", "trading_range", "extreme_tr",
] as const;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function toStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

function toValidation(v: unknown): PaValidation | null {
  const r = asRecord(v);
  if (!r) return null;
  return {
    category: typeof r.category === "string" ? r.category : null,
    repairs: toStringArray(r.repairs),
    aliases: toStringArray(r.aliases),
    coercions: toStringArray(r.coercions),
    violations: toStringArray(r.violations),
  };
}

function toPrediction(v: unknown): PaPrediction | null {
  const r = asRecord(v);
  if (!r) return null;
  const probs = asRecord(r.probabilities);
  return {
    direction: typeof r.direction === "string" ? r.direction : null,
    cycle: typeof r.cycle === "string" ? r.cycle : null,
    probabilities: probs ? (probs as Record<string, number>) : null,
    unpredictable: r.unpredictable === true,
    reasoning: typeof r.reasoning === "string" ? r.reasoning : undefined,
  };
}

/** 从整个 run 的 trace 行集合抽取最新一条 pa_agent 两阶段富信息。无则 null。 */
export function parsePaTrace(rows: TraceRow[]): PaTrace | null {
  const produced = latestTraceOfKind(rows, "pa_two_stage");
  if (!produced) return null;
  const trace = produced.envelope.payload;

  {
    const diag = asRecord(trace.diagnosis) ?? {};
    const dec = asRecord(trace.decision) ?? {};
    const err = typeof trace.error === "string" ? trace.error : null;
    let dataGate: PaDataGate | null = null;
    if (err === "warmup" || err === "preflight") {
      const info = asRecord(err === "warmup" ? trace.warmup : trace.preflight) ?? {};
      dataGate = {
        kind: err,
        failedCheck: typeof info.failed_check === "string" ? info.failed_check : null,
        message: typeof info.message === "string" ? info.message : null,
        barsSeen: typeof info.bars_seen === "number" ? info.bars_seen : null,
        barsRequired: typeof info.bars_required === "number" ? info.bars_required : null,
      };
    }
    return {
      nodeId: produced.nodeId,
      eventIdx: produced.eventIdx,
      diagnosis: {
        cycle_position: typeof diag.cycle_position === "string" ? diag.cycle_position : "unknown",
        alternative_cycle_position: typeof diag.alternative_cycle_position === "string"
          ? diag.alternative_cycle_position : null,
        direction: typeof diag.direction === "string" ? diag.direction : "neutral",
        diagnosis_confidence: typeof diag.diagnosis_confidence === "number" ? diag.diagnosis_confidence : undefined,
        spike_stage: typeof diag.spike_stage === "string" ? diag.spike_stage : null,
        market_phase: typeof diag.market_phase === "string" ? diag.market_phase : undefined,
        detected_patterns: toStringArray(diag.detected_patterns),
        key_signals: toStringArray(diag.key_signals),
        htf_context: typeof diag.htf_context === "string" ? diag.htf_context : undefined,
        gate_result: typeof diag.gate_result === "string" ? diag.gate_result : undefined,
        risk_warning: typeof diag.risk_warning === "string" ? diag.risk_warning : undefined,
      },
      decision: {
        order_type: typeof dec.order_type === "string" ? dec.order_type : undefined,
        order_direction: typeof dec.order_direction === "string" ? dec.order_direction : null,
        entry_price: typeof dec.entry_price === "number" ? dec.entry_price : null,
        stop_loss_price: typeof dec.stop_loss_price === "number" ? dec.stop_loss_price : null,
        take_profit_price: typeof dec.take_profit_price === "number" ? dec.take_profit_price : null,
        reasoning: typeof dec.reasoning === "string" ? dec.reasoning : undefined,
        trade_confidence: typeof dec.trade_confidence === "number" ? dec.trade_confidence : undefined,
        estimated_win_rate: typeof dec.estimated_win_rate === "number" ? dec.estimated_win_rate : null,
        risk_assessment: typeof dec.risk_assessment === "string" ? dec.risk_assessment : undefined,
        invalidation_condition: typeof dec.invalidation_condition === "string" ? dec.invalidation_condition : null,
      },
      terminal: asRecord(trace.terminal),
      // 新形状 validation 是信封 sibling；旧 pa_trace 埋在 payload 里——双读
      validation: toValidation(produced.envelope.validation ?? trace.validation),
      futureBar: toPrediction(trace.next_bar_prediction),
      futureCycle: toPrediction(trace.next_cycle_prediction),
      strategyFiles: toStringArray(trace.strategy_files),
      dataGate,
    };
  }
}
