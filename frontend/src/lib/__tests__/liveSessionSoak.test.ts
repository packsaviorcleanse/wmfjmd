import { describe, expect, it } from "vitest";
import { initialLiveSessionState, liveSessionReducer, type LiveSessionState } from "../liveSession";

/**
 * Long-run soak. A PA agent on 5m bars runs 288 bars/day; on 1m bars, 1440/day. The
 * Agent Desk is meant to be left open for hours, so every accumulator in the reducer
 * must be bounded — otherwise the tab dies before the strategy does.
 */
function barEvent(i: number, opts: { fill?: boolean } = {}) {
  const ts = 1_700_000_000_000 + i * 60_000;
  return {
    type: "bar" as const,
    idx: i,
    ts,
    candle: { ts, open: 100, high: 101, low: 99, close: 100 + (i % 7), volume: 1 },
    equity: 10_000 + i,
    active: ["feed", "pa", "risk", "exec"],
    fills: opts.fill ? [{ ts, side: "buy", qty: 0.1, price: 100 }] : [],
  };
}

function soak(bars: number, opts: { fillEvery?: number; analyses?: boolean } = {}): LiveSessionState {
  let state = initialLiveSessionState({ id: "soak", equity: 10_000 });
  for (let i = 0; i < bars; i++) {
    // pa_agent announces both stages before each bar lands
    state = liveSessionReducer(state, { type: "node_progress", node_id: "pa", stage: "diagnosis", ts: i });
    state = liveSessionReducer(state, { type: "node_progress", node_id: "pa", stage: "decision", ts: i });
    state = liveSessionReducer(state, barEvent(i, { fill: !!opts.fillEvery && i % opts.fillEvery === 0 }));
    if (opts.analyses) {
      state = liveSessionReducer(state, { type: "analysis", event_idx: i, prompt_hash: `h${i}` });
    }
  }
  return state;
}

describe("live session soak — a desk left open for a day", () => {
  it("caps candles at 500 across 5,000 bars (3+ days of 1m bars)", () => {
    const state = soak(5_000);
    expect(state.candles).toHaveLength(500);
    // and they are still the newest 500, still sorted
    expect(state.candles[499].ts).toBe(1_700_000_000_000 + 4_999 * 60_000);
    const ascending = state.candles.every((c, i, a) => i === 0 || a[i - 1].ts < c.ts);
    expect(ascending).toBe(true);
  });

  it("caps LLM analyses at 20 across 5,000 bars", () => {
    const state = soak(5_000, { analyses: true });
    expect(state.analyses).toHaveLength(20);
  });

  it("never leaves a stale `thinking` flag after the bar lands", () => {
    const state = soak(1_000);
    expect(state.run.thinking).toBeUndefined();
  });

  it("keeps run state a fixed shape regardless of how long it ran", () => {
    const short = soak(10);
    const long = soak(5_000);
    expect(Object.keys(long.run).sort()).toEqual(Object.keys(short.run).sort());
  });

  // ── the two accumulators that are NOT capped ──
  it("bounds the equity curve so a multi-day run cannot grow without limit", () => {
    const state = soak(5_000);
    expect(state.equityCurve.length).toBeLessThanOrEqual(2_000);
  });

  it("bounds fills so a busy strategy cannot grow the tab without limit", () => {
    const state = soak(5_000, { fillEvery: 2 });   // 2,500 fills
    expect(state.fills.length).toBeLessThanOrEqual(1_000);
  });
});
