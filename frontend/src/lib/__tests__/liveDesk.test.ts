import { describe, expect, it } from "vitest";
import {
  buildCadenceLabels,
  buildLiveBarTape,
  buildLiveStageSnapshots,
  currentLiveCandle,
  summarizeLivePreflight,
  summarizeLiveRunStatus,
  summarizeLiveAnalysisEvidence,
} from "../liveDesk";
import type { Candle } from "../../components/CandleChart";
import type { Loom } from "../loom";

const loom: Loom = {
  id: "agent_committee_v1",
  name: "Agent Committee",
  nodes: [
    { id: "feed", type: "candle_feed", params: {} },
    { id: "committee", type: "committee", params: {} },
    { id: "risk", type: "risk_gate", params: {} },
    { id: "exec", type: "execute_order", params: {} },
  ],
  edges: [],
  meta: {
    gateProtocol: {
      steps: [
        {
          id: "market",
          title: { en: "Market Snapshot", zh: "市场快照" },
          body: { en: "fresh candles", zh: "实时 K 线" },
          nodes: ["feed"],
        },
        {
          id: "diagnosis",
          title: { en: "Diagnosis", zh: "诊断" },
          body: { en: "committee decides", zh: "委员会判断" },
          nodes: ["committee", "missing_node"],
        },
        {
          id: "risk",
          title: { en: "RiskGate", zh: "风控门" },
          body: { en: "stamp order", zh: "订单盖章" },
          nodes: ["risk", "exec"],
        },
      ],
    },
  },
};

describe("live desk model", () => {
  it("maps a blueprint gate protocol into active and seen live stages", () => {
    const stages = buildLiveStageSnapshots({
      loom,
      activeNodeIds: ["committee"],
      traceRows: [
        { event_idx: 1, ts: 1000, node_id: "feed", outputs: {} },
        { event_idx: 2, ts: 2000, node_id: "committee", outputs: {} },
      ],
    });

    expect(stages.map((stage) => stage.id)).toEqual(["market", "diagnosis", "risk"]);
    expect(stages[0]).toMatchObject({ state: "seen", nodeIds: ["feed"] });
    expect(stages[1]).toMatchObject({ state: "active", nodeIds: ["committee"] });
    expect(stages[2]).toMatchObject({ state: "waiting", nodeIds: ["risk", "exec"] });
  });

  it("returns only the currently revealed candle while a run is streaming", () => {
    const candles: Candle[] = [
      { ts: 0, open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
      { ts: 60_000, open: 10.5, high: 12, low: 10, close: 11.5, volume: 2 },
    ];

    expect(currentLiveCandle(candles, -1)).toBeNull();
    expect(currentLiveCandle(candles, 0)?.close).toBe(10.5);
    expect(currentLiveCandle(candles, 99)?.close).toBe(11.5);
  });

  it("builds a deduped recent bar tape and marks the current bar", () => {
    const candles: Candle[] = [
      { ts: 0, open: 10, high: 11, low: 9, close: 10.5, volume: 1 },
      { ts: 60_000, open: 10.5, high: 12, low: 10, close: 11.5, volume: 2 },
      { ts: 60_000, open: 10.5, high: 12.5, low: 10, close: 12, volume: 3 },
      { ts: 120_000, open: 12, high: 13, low: 11.8, close: 12.7, volume: 4 },
    ];

    const tape = buildLiveBarTape(candles, 60_000, 2);

    expect(tape).toEqual([
      expect.objectContaining({ ts: 60_000, close: 12, direction: "up", isCurrent: true }),
      expect.objectContaining({ ts: 120_000, close: 12.7, direction: "up", isCurrent: false }),
    ]);
  });

  it("summarizes live LLM analysis provenance for a sidecar card", () => {
    const summary = summarizeLiveAnalysisEvidence({
      event_idx: 7,
      bar_ts: 120_000,
      prompt_hash: "abcdef1234567890",
      model: "test-live-model",
      input_summary: {
        recent_candles: [{}, {}, {}],
        risk_outputs: { risk: { stamped: true } },
        reflection_memory: { xp: { lesson: "tighten stop" } },
        drawdown: 0.034,
      },
      output: { confidence: 0.72 },
    });

    expect(summary).toEqual({
      eventIdx: 7,
      prompt: "abcdef123456",
      model: "test-live-model",
      contextBars: 3,
      riskNodes: ["risk"],
      reflectionNodes: ["xp"],
      confidence: "72%",
      drawdown: "3.40%",
      barTime: "1970-01-01 00:02",
    });
  });

  it("summarizes retrying live stream status with bar and path context", () => {
    const status = summarizeLiveRunStatus({
      status: "retrying",
      message: "temporary OKX timeout",
      attempt: 2,
      barsSeen: 3,
      lastBarTs: 180_000,
      activePath: ["feed", "risk"],
      latestAnalysisPrompt: "abcdef1234567890",
    });

    expect(status).toEqual({
      label: "Retrying OKX stream",
      detail: "temporary OKX timeout",
      tone: "amber",
      badges: [
        "bars 3",
        "attempt 2",
        "last bar 1970-01-01 00:03",
        "path feed -> risk",
        "prompt abcdef123456",
      ],
    });
  });

  // Round 2 审计 minor：状态横杆是全页风险最高的文案（错误/重试/断连/预热），
  // 却是这块全中文驾驶舱里唯一的硬编码英文。lib 侧直接吃 lang，两语一个源头。
  it("localizes the status rail summary when lang is zh", () => {
    const status = summarizeLiveRunStatus({
      status: "retrying",
      message: "OKX 超时",
      attempt: 2,
      barsSeen: 3,
      lastBarTs: 180_000,
      candleStatus: "forming",
      activePath: ["feed"],
    }, "zh");

    expect(status).toEqual({
      label: "重试 OKX 行情",
      detail: "OKX 超时",
      tone: "amber",
      badges: [
        "已处理 3 根",
        "重试第 2 次",
        "上一根 1970-01-01 00:03",
        "形成中",
        "路径 feed",
      ],
    });
  });

  // ── L4（missing-UI W1）：warmup 计数与截断变体 ──
  it("labels the warmup rail with the target bar count (uncapped stays blue)", () => {
    const en = summarizeLiveRunStatus({
      status: "warmup", barsSeen: 0, activePath: [], warmupTargetBars: 30 });
    expect(en.label).toBe("Seeding warmup history (30 bars)");
    expect(en.tone).toBe("blue");
    expect(en.detail).toContain("No LLM calls, no orders");

    const zh = summarizeLiveRunStatus({
      status: "warmup", barsSeen: 0, activePath: [], warmupTargetBars: 30 }, "zh");
    expect(zh.label).toBe("预热历史播种中（30 根）");
    expect(zh.tone).toBe("blue");
  });

  it("turns the warmup rail amber with the under-warmed honesty when capped_from is present", () => {
    const en = summarizeLiveRunStatus({
      status: "warmup", barsSeen: 0, activePath: [],
      warmupTargetBars: 100, warmupCappedFrom: 500 });
    expect(en.tone).toBe("amber");
    expect(en.label).toBe("Seeding warmup history (100 bars)");
    expect(en.detail).toBe(
      "warmup capped: seeding 100 bars (target 500) — early decisions may be under-warmed");

    const zh = summarizeLiveRunStatus({
      status: "warmup", barsSeen: 0, activePath: [],
      warmupTargetBars: 100, warmupCappedFrom: 500 }, "zh");
    expect(zh.tone).toBe("amber");
    expect(zh.detail).toBe("预热被上限截断：先播 100 根（目标 500）——初期决策可能欠热");
  });

  // ── L2（missing-UI W1）：halted 终态有自己的红色轨道文案，不冒充 stopped ──
  it("gives halted its own red rail copy in both languages", () => {
    const en = summarizeLiveRunStatus({ status: "halted", barsSeen: 2, activePath: [] });
    expect(en.label).toBe("Kill switch halted the session");
    expect(en.tone).toBe("red");

    const zh = summarizeLiveRunStatus({ status: "halted", barsSeen: 2, activePath: [] }, "zh");
    expect(zh.label).toBe("熔断已触发，会话终止");
    expect(zh.tone).toBe("red");
  });

  it("localizes terminal and fallback status copy in zh", () => {
    expect(summarizeLiveRunStatus({ status: "stopped", barsSeen: 0, activePath: [] }, "zh").label)
      .toBe("实时会话已停止");
    const disconnected = summarizeLiveRunStatus({ status: "disconnected", barsSeen: 0, activePath: [] }, "zh");
    expect(disconnected.label).toBe("WebSocket 已断开");
    expect(disconnected.detail).toContain("重连或停止");
    const error = summarizeLiveRunStatus({ status: "error: boom", barsSeen: 0, activePath: [] }, "zh");
    expect(error.label).toBe("实时会话错误");
    expect(error.detail).toBe("boom");   // 后端原话是数据，不翻译
  });

  it("summarizes startup readiness without implying quota has been spent", () => {
    const items = summarizeLivePreflight({
      llmMode: "live",
      hasBlueprint: true,
      compileErrors: [],
      inst: "SOL-USDT-SWAP",
      bar: "5m",
      marketPreviewStatus: "ready",
      cash: 10_000,
      feeRate: 0.0005,
    });

    expect(items).toEqual([
      {
        id: "llm",
        label: "LLM Online / idle",
        detail: "Quota stays idle until Start Agent opens the live sidecar.",
        state: "ready",
      },
      {
        id: "compile",
        label: "Blueprint compiled",
        detail: "Typed graph can run; RiskGate remains mandatory before execution.",
        state: "ready",
      },
      {
        id: "market",
        label: "OKX candles verified",
        detail: "SOL-USDT-SWAP · 5m",
        state: "ready",
      },
      {
        id: "broker",
        label: "Paper broker armed",
        detail: "cash 10000.00 · fee 0.0500%",
        state: "ready",
      },
    ]);
  });

  it("distinguishes an unverified market from a failed OKX connection", () => {
    const base = {
      llmMode: "live" as const,
      blueprintNeedsLlm: true,
      hasBlueprint: true,
      compileErrors: [],
      inst: "BTC-USDT-SWAP",
      bar: "1m",
      cash: 10_000,
      feeRate: 0.0005,
    };
    const unverified = summarizeLivePreflight({ ...base, marketPreviewStatus: "idle" })[2];
    const failed = summarizeLivePreflight({ ...base, marketPreviewStatus: "error" })[2];

    expect(unverified).toMatchObject({ state: "warning", label: "OKX connection not verified" });
    expect(failed).toMatchObject({ state: "blocked", label: "OKX market unavailable" });
  });

  // 审计 W3（misleading-copy）：无LLM 模式的三态。"确定性（0 次/bar）"只许在证书
  // 在手且说 0 时断言；证书缺席（编译中/编译失败 → null/缺省）走保守的未验证拦截，
  // 文案只说"还没证书"，不替证书打包票。
  describe("llm preflight in none mode (三态)", () => {
    const base = {
      llmMode: "none" as const, hasBlueprint: true, compileErrors: [],
      inst: "SOL-USDT-SWAP", bar: "5m", cash: 10_000, feeRate: 0.0005,
    };

    it("asserts determinism only when a certificate proved 0 calls/bar", () => {
      const [llm] = summarizeLivePreflight({ ...base, blueprintNeedsLlm: false });
      expect(llm.state).toBe("ready");
      expect(llm.label).toBe("LLM not required");
      expect(llm.detail).toContain("deterministic (0 LLM calls/bar)");
    });

    it("blocks with honest 'unverified' copy while no certificate exists (null)", () => {
      const [llm] = summarizeLivePreflight({ ...base, blueprintNeedsLlm: null });
      expect(llm.state).toBe("blocked");
      expect(llm.label).toBe("LLM need unverified");
      expect(llm.detail).not.toContain("deterministic");
    });

    it("treats an omitted flag as unverified too (conservative default)", () => {
      const [llm] = summarizeLivePreflight({ ...base });
      expect(llm.state).toBe("blocked");
      expect(llm.label).toBe("LLM need unverified");
    });

    it("still hard-blocks a certificate-proven LLM blueprint", () => {
      const [llm] = summarizeLivePreflight({ ...base, blueprintNeedsLlm: true });
      expect(llm.state).toBe("blocked");
      expect(llm.label).toBe("LLM not connected");
    });
  });

  // 审计 W3（unreachable-ui）：/ws/live 的事件词表没有 paused——状态轨的 paused
  // 文案是死分支，已删除；一个漂进来的同名状态按未知词回退 idle 文案，而不是
  // 渲染一句后端从不背书的"实时流已暂停"。
  it("has no 'paused' rail copy — an unknown status falls back to idle", () => {
    const status = summarizeLiveRunStatus({ status: "paused", barsSeen: 0, activePath: [] }, "zh");
    expect(status.label).toBe("就绪");
    expect(status.detail).not.toContain("暂停");
  });
});

// ── 审计 A：LLM 节奏预报只在侧栏解说真的开着时才说得出口 ──
// LiveDesk 对任何含 pa_agent 的蓝图都发 analysis:false（后端因此整条不跑），可这段
// 算术描述的正是侧栏的排期——旗舰蓝图上它在预报一个永远不会发生的事件。
describe("buildCadenceLabels", () => {
  const copy = {
    nextAnalysis: "Next LLM",
    lastAnalysis: "Last analysis",
    firstProcessedBar: "first processed bar",
    sidecarOff: "Sidecar off — this blueprint narrates its own decisions",
  };
  const base = { streaming: true, hasRun: true, barsSeen: 4, analysisEvery: 3, copy };

  it("says not-applicable (and no bar number at all) when the sidecar is off", () => {
    const out = buildCadenceLabels({ ...base, sidecarOn: false });
    expect(out.next).toBe(copy.sidecarOff);
    expect(out.next).not.toContain("bar #");
    // "上次分析: -" 也不许出现：那条读的是只有侧栏会填的 liveAnalyses。
    expect(out.last).toBeNull();
  });

  it("keeps the sidecar-off copy even mid-gate (a gate label would still imply a schedule)", () => {
    const out = buildCadenceLabels({ ...base, sidecarOn: false, gateLabel: "data 3/20 bars" });
    expect(out.next).toBe(copy.sidecarOff);
  });

  it("still says 'first processed bar' before a session exists", () => {
    const out = buildCadenceLabels({
      ...base, sidecarOn: true, streaming: false, hasRun: false, barsSeen: 0 });
    expect(out.next).toBe("Next LLM: first processed bar");
  });

  it("keeps the existing cadence arithmetic when the sidecar IS on", () => {
    expect(buildCadenceLabels({ ...base, sidecarOn: true }).next).toBe("Next LLM: bar #7");
    expect(buildCadenceLabels({ ...base, sidecarOn: true, barsSeen: 0 }).next)
      .toBe("Next LLM: bar #1");
  });

  it("the data gate still wins over the arithmetic while streaming", () => {
    const out = buildCadenceLabels({
      ...base, sidecarOn: true, gateLabel: "data 3/20 bars · analyzes when met" });
    expect(out.next).toBe("Next LLM: data 3/20 bars · analyzes when met");
  });

  it("renders the last-analysis timestamp when the sidecar produced one", () => {
    const out = buildCadenceLabels({ ...base, sidecarOn: true, latestAnalysisTs: 1_700_000_000_000 });
    expect(out.last).toContain("Last analysis: ");
    expect(out.last).not.toContain(": -");
  });
});

// ── 审计复审：状态轨**没有**也不该有 gap 条目 ────────────────────────────────────
// 此前这里有一条 "gap 状态在两种语言下都点名被跳过的 bar" 的用例，而它自己造了输入
// （`summarizeLiveRunStatus({status:"gap"})`）：既没有生产方（live.py 的状态词表是
// starting/warmup/warmup_fetch_failed/running/retrying/waiting_closed_candle/halted/done，
// 没有 gap），而且**结构上**也到不了屏幕——liveSessionReducer 的 bar 分支无条件把
// status 写成 "running"，任何 gap 状态都会被紧随其后的那根恢复棒当场覆盖。
// 缺口披露走的是常驻那条（bar 载荷的 gap_before → state.gaps → live-gap-chip）。
// 保留的这一条钉住"删干净了"：词表外的状态词照旧安全回落 idle，而不是长出一条新文案。
describe("summarizeLiveRunStatus — 词表里没有 gap（死文案已删）", () => {
  it("falls back to idle for an unknown status word, in both locales", () => {
    const en = summarizeLiveRunStatus({ status: "gap", barsSeen: 12, activePath: [] }, "en");
    expect(en.label).not.toContain("skipped");
    expect(en.tone).not.toBe("amber");
    // 与真正的 idle 逐字相同——这正是"这个词不在词表里"的表现。
    const idle = summarizeLiveRunStatus({ status: undefined, barsSeen: 0, activePath: [] }, "en");
    expect(en.label).toBe(idle.label);
    const zh = summarizeLiveRunStatus({ status: "gap", barsSeen: 12, activePath: [] }, "zh");
    expect(zh.label).not.toContain("缺口");
  });
});
