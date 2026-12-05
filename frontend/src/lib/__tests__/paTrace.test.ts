import { describe, expect, it } from "vitest";
import { cyclePositionLabel, parsePaTrace } from "../paTrace";
import type { TraceRow } from "../insights";

function paRow(eventIdx: number, overrides: Record<string, unknown> = {}): TraceRow {
  return {
    event_idx: eventIdx,
    ts: eventIdx * 1000,
    node_id: "pa",
    outputs: {
      signal: {
        side: "long", qty: 0, stop: 1995,
        pa_trace: {
          diagnosis: {
            cycle_position: "normal_channel", direction: "bullish",
            diagnosis_confidence: 75, key_signals: ["higher high"],
            detected_patterns: [], htf_context: "up channel", gate_result: "proceed",
          },
          decision: {
            order_type: "突破单", order_direction: "做多", entry_price: 2010.5,
            stop_loss_price: 1995, take_profit_price: 2050, reasoning: "trend pullback",
            trade_confidence: 70, estimated_win_rate: 55,
          },
          next_bar_prediction: {
            direction: "bullish", probabilities: { bullish: 55, bearish: 30, neutral: 15 },
            unpredictable: false,
          },
          next_cycle_prediction: {
            cycle: "normal_channel", direction: "bullish",
            probabilities: { normal_channel: 40, broad_channel: 20, trending_tr: 12 },
            unpredictable: false,
          },
          ...(overrides.pa_trace as object ?? {}),
        },
      },
    },
    ...overrides,
  };
}

describe("parsePaTrace", () => {
  it("returns null when no pa_agent output is present", () => {
    const rows: TraceRow[] = [{ event_idx: 0, ts: 0, node_id: "ema", outputs: { value: 20 } }];
    expect(parsePaTrace(rows)).toBeNull();
  });

  it("extracts diagnosis, decision, and future predictions from the pa_trace", () => {
    const pa = parsePaTrace([paRow(0)]);
    expect(pa).not.toBeNull();
    expect(pa!.diagnosis.cycle_position).toBe("normal_channel");
    expect(pa!.diagnosis.direction).toBe("bullish");
    expect(pa!.diagnosis.diagnosis_confidence).toBe(75);
    expect(pa!.decision.order_type).toBe("突破单");
    expect(pa!.decision.order_direction).toBe("做多");
    expect(pa!.decision.stop_loss_price).toBe(1995);
    expect(pa!.futureBar?.direction).toBe("bullish");
    expect(pa!.futureBar?.probabilities?.bullish).toBe(55);
    expect(pa!.futureCycle?.cycle).toBe("normal_channel");
  });

  it("picks the latest pa_agent row by event_idx", () => {
    const older = paRow(0);
    const newer = paRow(3, { pa_trace: { decision: { order_type: "不下单", order_direction: null } } });
    const pa = parsePaTrace([older, newer]);
    expect(pa!.eventIdx).toBe(3);
    expect(pa!.decision.order_type).toBe("不下单");
  });

  it("extracts the validation meta when present", () => {
    // 后端 pa_validation 挂上来的校验元数据：类别 + 修复/别名/纠偏/违规记录
    const row = paRow(0, {
      pa_trace: {
        validation: {
          category: "c",
          repairs: ["stage2:truncation_balanced"],
          aliases: ["order_type"],
          coercions: ["trade_order_missing_fields→不下单"],
          violations: ["stop_loss_price"],
        },
      },
    });
    const pa = parsePaTrace([row]);
    expect(pa!.validation?.category).toBe("c");
    expect(pa!.validation?.violations).toContain("stop_loss_price");
    expect(pa!.validation?.coercions).toContain("trade_order_missing_fields→不下单");
    expect(pa!.validation?.repairs).toContain("stage2:truncation_balanced");
  });

  it("returns null validation when the trace carries none", () => {
    expect(parsePaTrace([paRow(0)])!.validation).toBeNull();
  });

  it("unwraps a Stamped-wrapped signal ({as_of, value})", () => {
    const inner = paRow(0).outputs!.signal;
    const rows: TraceRow[] = [{
      event_idx: 0, ts: 0, node_id: "pa",
      outputs: { signal: { as_of: 0, value: inner } },
    }];
    const pa = parsePaTrace(rows);
    expect(pa!.diagnosis.cycle_position).toBe("normal_channel");
  });

  it("reads the new node_trace envelope shape (② 起新 run 只写信封)", () => {
    const legacy = paRow(5).outputs!.signal as Record<string, unknown>;
    const { pa_trace, ...rest } = legacy;
    const rows: TraceRow[] = [{
      event_idx: 5, ts: 5000, node_id: "pa",
      outputs: {
        signal: {
          ...rest,
          node_trace: {
            kind: "pa_two_stage",
            validation: { category: "c", repairs: ["stage2:truncation_balanced"] },
            payload: pa_trace,   // validation 是 sibling，payload 里不再埋
          },
        },
      },
    }];
    const pa = parsePaTrace(rows);
    expect(pa!.nodeId).toBe("pa");
    expect(pa!.diagnosis.cycle_position).toBe("normal_channel");
    expect(pa!.validation?.category).toBe("c");
    expect(pa!.validation?.repairs).toContain("stage2:truncation_balanced");
  });

  it("maps cycle enum to a per-language label", () => {
    expect(cyclePositionLabel("normal_channel", "zh")).toContain("通道");
    expect(cyclePositionLabel("spike", "zh")).toContain("尖峰");
    expect(cyclePositionLabel("unknown", "zh")).toBe("未知");
    expect(cyclePositionLabel("", "zh")).toBe("—");
    expect(cyclePositionLabel("normal_channel", "en")).toBe("Normal channel");
    expect(cyclePositionLabel("spike", "en")).toBe("Spike");
    expect(cyclePositionLabel("", "en")).toBe("—");
    // 词表外枚举码原样透传，两种语言一致。
    expect(cyclePositionLabel("mystery_cycle", "zh")).toBe("mystery_cycle");
    expect(cyclePositionLabel("mystery_cycle", "en")).toBe("mystery_cycle");
  });
});

describe("parsePaTrace data gate", () => {
  // warmup（预热播种）/ preflight（数据不足）两条程序路径都没调模型；
  // payload 的 error + 结构化进度必须解析成 dataGate，UI 才能如实渲染。
  it("extracts a warmup gate with seeding progress", () => {
    const row = paRow(0, {
      pa_trace: {
        diagnosis: null,
        error: "warmup",
        warmup: { bars_seen: 12, bars_required: 20 },
      },
    });
    const pa = parsePaTrace([row])!;
    expect(pa.dataGate).toEqual({
      kind: "warmup", failedCheck: null, message: null,
      barsSeen: 12, barsRequired: 20,
    });
  });

  it("extracts a preflight gate with the real reason", () => {
    const row = paRow(1, {
      pa_trace: {
        diagnosis: null,
        error: "preflight",
        preflight: {
          failed_check: "bar_count_lt_20",
          message: "已收盘K线数量 2 根不足 20 根，数据不足以分析。",
          bars_seen: 2, bars_required: 20,
        },
      },
    });
    const pa = parsePaTrace([row])!;
    expect(pa.dataGate?.kind).toBe("preflight");
    expect(pa.dataGate?.failedCheck).toBe("bar_count_lt_20");
    expect(pa.dataGate?.message).toContain("不足 20 根");
    expect(pa.dataGate?.barsSeen).toBe(2);
    expect(pa.dataGate?.barsRequired).toBe(20);
  });

  it("keeps dataGate null on a normal analysis row", () => {
    expect(parsePaTrace([paRow(0)])!.dataGate).toBeNull();
  });
});
