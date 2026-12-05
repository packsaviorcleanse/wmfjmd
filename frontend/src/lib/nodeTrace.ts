// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/nodeTrace.ts —— node_trace 信封的统一双读解析层（tier-2 ②）
//
// 后端新形状：signal.node_trace = { kind, validation, payload }（新 run 只写它）。
// 旧录制不可变、带旧键（pa_trace / committee_trace+parse）——本层负责回退合成，
// 上层解析器（paTrace/insights/eval）只面对信封一种形状。
//
// 生产者判定（修 nodeId 误归因）：signal 沿 sizer→risk→exec 浅拷贝，旧录制里同一
// 信封出现在多个节点的行上。**信封在 outputs 且不在 inputs 的行才是产出者**——
// 生产者凭空造出信封（inputs 是 candle/ema 等），拷贝者 inputs/outputs 都背着它。
// 该判据纯靠 trace 行自身，不需要额外请求 /api/nodes。
import type { TraceRow } from "./insights";

export interface NodeTraceEnvelope {
  kind: string;
  validation: Record<string, unknown> | null;
  payload: Record<string, unknown>;
}

function unwrap(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "value" in (raw as object) && "as_of" in (raw as object))
    return (raw as { value: unknown }).value;
  return raw;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 从一个 signal 值读出信封：新键优先，旧键合成（双读）。无 trace → null。 */
export function envelopeOfSignal(sig: unknown): NodeTraceEnvelope | null {
  const s = asRecord(sig);
  if (!s) return null;
  const env = asRecord(s.node_trace);
  if (env && typeof env.kind === "string") {
    return {
      kind: env.kind,
      validation: asRecord(env.validation),
      payload: asRecord(env.payload) ?? {},
    };
  }
  const pa = asRecord(s.pa_trace);
  if (pa) {
    // 旧 pa 形状把 validation 埋在 pa_trace 里——信封化时提为 sibling
    return { kind: "pa_two_stage", validation: asRecord(pa.validation), payload: pa };
  }
  if (Array.isArray(s.committee_trace)) {
    const roles = s.committee_trace.map(asRecord).filter((r): r is Record<string, unknown> => !!r);
    return { kind: "committee_roles", validation: asRecord(s.parse), payload: { roles } };
  }
  return null;
}

/** roles 快捷读取（committee 专用）：新旧形状都返回角色对象数组。 */
export function rolesOfEnvelope(env: NodeTraceEnvelope | null): Record<string, unknown>[] {
  if (!env || env.kind !== "committee_roles") return [];
  const roles = env.payload.roles;
  if (!Array.isArray(roles)) return [];
  return roles.map(asRecord).filter((r): r is Record<string, unknown> => !!r);
}

interface PortScan {
  envelope: NodeTraceEnvelope;
  signal: Record<string, unknown>;
}

function scanPorts(ports: Record<string, unknown> | undefined): PortScan | null {
  for (const raw of Object.values(ports ?? {})) {
    const v = unwrap(raw);
    const env = envelopeOfSignal(v);
    if (env) return { envelope: env, signal: v as Record<string, unknown> };
  }
  return null;
}

export interface ProducedTrace {
  nodeId: string;
  eventIdx: number;
  envelope: NodeTraceEnvelope;
  signal: Record<string, unknown>;
}

/**
 * 提取每个**产出者**节点的最新信封（按 node_id 分键，各取 event_idx 最大者）。
 * 下游拷贝行（信封同时在 inputs 里）被忽略——nodeId 永远指向真正的生产者。
 */
export function producedTraces(rows: TraceRow[]): Map<string, ProducedTrace> {
  const latest = new Map<string, ProducedTrace>();
  for (const row of rows) {
    const out = scanPorts(row.outputs);
    if (!out) continue;
    if (scanPorts(row.inputs)) continue;      // inputs 也背着信封 → 拷贝者，跳过
    const prev = latest.get(row.node_id);
    if (prev && row.event_idx <= prev.eventIdx) continue;
    latest.set(row.node_id, {
      nodeId: row.node_id, eventIdx: row.event_idx,
      envelope: out.envelope, signal: out.signal,
    });
  }
  return latest;
}

/** 指定 kind 的最新一条产出信封（跨节点取 event_idx 最大）。无 → null。 */
export function latestTraceOfKind(rows: TraceRow[], kind: string): ProducedTrace | null {
  let best: ProducedTrace | null = null;
  for (const t of producedTraces(rows).values()) {
    if (t.envelope.kind !== kind) continue;
    if (!best || t.eventIdx > best.eventIdx) best = t;
  }
  return best;
}
