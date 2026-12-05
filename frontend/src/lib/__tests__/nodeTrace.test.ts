// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// node_trace 信封双读层（tier-2 ②）：新键优先、旧键合成、产出者判定。
import { describe, expect, it } from "vitest";
import { envelopeOfSignal, latestTraceOfKind, producedTraces, rolesOfEnvelope } from "../nodeTrace";
import type { TraceRow } from "../insights";

const NEW_PA_SIG = {
  side: "hold",
  node_trace: {
    kind: "pa_two_stage",
    validation: { category: "c", repairs: [] },
    payload: { diagnosis: { cycle_position: "spike" }, decision: { order_type: "不下单" } },
  },
};

const LEGACY_PA_SIG = {
  side: "hold",
  pa_trace: {
    diagnosis: { cycle_position: "trading_range" },
    decision: { order_type: "不下单" },
    validation: { category: null, repairs: ["stage1:text_normalized"] },
  },
};

const LEGACY_COMMITTEE_SIG = {
  side: "long",
  committee_trace: [{ side: "long" }, { veto: false }, { side: "long" }],
  parse: { category: null, repairs: [] },
};

describe("envelopeOfSignal 双读", () => {
  it("新键 node_trace 原样归一", () => {
    const env = envelopeOfSignal(NEW_PA_SIG)!;
    expect(env.kind).toBe("pa_two_stage");
    expect(env.validation).toEqual({ category: "c", repairs: [] });
    expect((env.payload.diagnosis as { cycle_position: string }).cycle_position).toBe("spike");
  });

  it("旧 pa_trace 合成信封并把 validation 提为 sibling", () => {
    const env = envelopeOfSignal(LEGACY_PA_SIG)!;
    expect(env.kind).toBe("pa_two_stage");
    expect(env.validation).toEqual({ category: null, repairs: ["stage1:text_normalized"] });
  });

  it("旧 committee_trace + parse 合成 committee_roles 信封", () => {
    const env = envelopeOfSignal(LEGACY_COMMITTEE_SIG)!;
    expect(env.kind).toBe("committee_roles");
    expect(rolesOfEnvelope(env)).toHaveLength(3);
    expect(env.validation).toEqual({ category: null, repairs: [] });
  });

  it("无 trace 的 signal → null", () => {
    expect(envelopeOfSignal({ side: "hold", reason: "r" })).toBeNull();
    expect(envelopeOfSignal(null)).toBeNull();
  });
});

function row(nodeId: string, eventIdx: number,
             outputs: Record<string, unknown>,
             inputs: Record<string, unknown> = {}): TraceRow {
  return { event_idx: eventIdx, ts: eventIdx, node_id: nodeId, inputs, outputs };
}

describe("producedTraces 产出者判定", () => {
  it("旧录制：pa 是产出者，sizer/risk（inputs 也背信封）与 exec（仅 inputs）都不算", () => {
    const rows: TraceRow[] = [
      row("pa", 7, { signal: LEGACY_PA_SIG }, { candle: { ts: 7 }, ema: 1, atr: 1 }),
      row("sizer", 7, { sized: LEGACY_PA_SIG }, { signal: LEGACY_PA_SIG, candle: { ts: 7 } }),
      row("risk", 7, { stamped: LEGACY_PA_SIG }, { signal: LEGACY_PA_SIG }),
      row("exec", 7, { fills: [] }, { signal: LEGACY_PA_SIG }),
    ];
    const produced = producedTraces(rows);
    expect([...produced.keys()]).toEqual(["pa"]);   // nodeId 误归因修复锁
    expect(produced.get("pa")!.eventIdx).toBe(7);
  });

  it("latestTraceOfKind 取同 kind 最新一棒", () => {
    const older = { ...NEW_PA_SIG };
    const rows: TraceRow[] = [
      row("pa", 3, { signal: older }, { candle: {} }),
      row("pa", 9, { signal: LEGACY_PA_SIG }, { candle: {} }),
    ];
    const t = latestTraceOfKind(rows, "pa_two_stage")!;
    expect(t.eventIdx).toBe(9);
    expect(latestTraceOfKind(rows, "committee_roles")).toBeNull();
  });

  it("Stamped 包裹（{as_of, value}）解一层后照常识别", () => {
    const rows: TraceRow[] = [
      row("pa", 1, { signal: { as_of: 1, value: NEW_PA_SIG } }, { candle: {} }),
    ];
    expect(latestTraceOfKind(rows, "pa_two_stage")).not.toBeNull();
  });
});
