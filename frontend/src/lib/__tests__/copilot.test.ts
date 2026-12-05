// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/copilot.test.ts —— computeDiff 纯函数（D3 Task 9）
import { describe, expect, it } from "vitest";
import { computeDiff, postExplain } from "../copilot";
import type { Loom } from "../loom";

const mk = (nodes: Loom["nodes"], edges: Loom["edges"]): Loom =>
  ({ id: "t", name: "t", nodes, edges, meta: {} });

describe("computeDiff", () => {
  it("classifies added / removed / changed nodes and edges", () => {
    const before = mk(
      [{ id: "a", type: "ema", params: { period: 12 } },
       { id: "b", type: "atr", params: {} }],
      [{ from: "a.value", to: "b.candle" }],
    );
    const after = mk(
      [{ id: "a", type: "ema", params: { period: 20 } },  // changed (param)
       { id: "c", type: "risk_gate", params: {} }],       // added; b removed
      [{ from: "a.value", to: "c.signal", feedback: true }], // added edge; old removed
    );
    const d = computeDiff(before, after);
    expect(d.nodeKind).toEqual({ a: "changed", c: "added", b: "removed" });
    expect(d.counts).toEqual({ added: 1, removed: 1, changed: 1,
                               addedEdges: 1, removedEdges: 1 });
    expect(d.addedEdges.has("a.value|c.signal|1")).toBe(true);
    expect(d.removedEdges.has("a.value|b.candle|0")).toBe(true);
  });

  it("reports no structural change for identical looms", () => {
    const l = mk([{ id: "a", type: "ema", params: { period: 12 } }],
                 [{ from: "a.value", to: "b.candle" }]);
    const d = computeDiff(l, l);
    expect(d.nodeKind).toEqual({});
    expect(d.counts).toEqual({ added: 0, removed: 0, changed: 0,
                               addedEdges: 0, removedEdges: 0 });
  });

  it("treats a same-id node with a different type as changed", () => {
    const before = mk([{ id: "x", type: "ema", params: {} }], []);
    const after = mk([{ id: "x", type: "sma", params: {} }], []);
    expect(computeDiff(before, after).nodeKind).toEqual({ x: "changed" });
  });
});

// ── 审计 W3：copilotErrorText 的 pydantic 数组形 422 detail ──
// 该形状（[{loc,msg,type},…]）此前落进 JSON.stringify 兜底，面板渲染原始校验
// blob；现在与 api.ts 的 j() 共用同一份数组拆解（lib/httpDetail）。
import { copilotErrorText } from "../copilot";

describe("copilotErrorText — pydantic array detail (审计 W3)", () => {
  const err = (detail: unknown) =>
    Object.assign(new Error("HTTP 422"), { status: 422, body: JSON.stringify({ detail }) });

  it("renders each validation msg, not the raw JSON array", () => {
    expect(copilotErrorText(err([
      { type: "string_too_short", loc: ["body", "nl"],
        msg: "String should have at least 3 characters", input: "ab" },
    ]))).toBe("String should have at least 3 characters");
  });

  it("joins multiple validation errors with '; '", () => {
    expect(copilotErrorText(err([
      { loc: ["body", "nl"], msg: "String should have at least 3 characters" },
      { loc: ["body", "nl"], msg: "extra check failed" },
    ]))).toBe("String should have at least 3 characters; extra check failed");
  });

  it("keeps the string / structured-object paths byte-identical (regression lock)", () => {
    expect(copilotErrorText(err("plain detail"))).toBe("plain detail");
    expect(copilotErrorText(Object.assign(new Error("HTTP 409"), {
      status: 409,
      body: JSON.stringify({ detail: { error: "offline_replay_miss",
        message: "no recording", hint: "switch to Live mode" } }),
    }))).toBe("[offline_replay_miss] no recording Hint: switch to Live mode");
  });
});

// ── 裁定 F·id17（option A）：signal 必须真的到达 fetch ──────────────────────────────
// 为什么这一组必须在**这一层**：CopilotPanel 的用例把 postExplain 整个 mock 掉了，所以它
// 们只能证明面板**传了**一个 signal，证明不了这个 signal 走到了 fetch。少了这一层，把
// copilot.ts 里的转发删掉（post 不再收 signal）仍然一片绿——中断能力静默消失，而
// Explain 又回到那条没有超时、没有出路的路上。
describe("postExplain — AbortSignal 直达 fetch（裁定 F·id17）", () => {
  const LOOM: Loom = { id: "t", name: "t", nodes: [], edges: [], meta: {} };

  function stubFetch() {
    const calls: { url: string; init: RequestInit }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response(JSON.stringify({ explanation: "ok" }),
        { status: 200, headers: { "Content-Type": "application/json" } }));
    }) as typeof globalThis.fetch;
    return { calls, restore: () => { globalThis.fetch = original; } };
  }

  it("把调用方给的 signal 原样交给 fetch", async () => {
    const f = stubFetch();
    try {
      const ctrl = new AbortController();
      await postExplain(LOOM, "zh", ctrl.signal);
      expect(f.calls.length).toBe(1);
      expect(f.calls[0].url).toBe("/api/copilot/explain");
      // 同一个对象——不是"某个 signal"，是调用方那一个
      expect(f.calls[0].init.signal).toBe(ctrl.signal);
    } finally { f.restore(); }
  });

  it("不给 signal 时行为一字不变（旧调用方不受影响）", async () => {
    const f = stubFetch();
    try {
      await postExplain(LOOM);
      expect(f.calls[0].init.signal).toBeUndefined();
      // lang 缺省时请求体里不带这个键（既有契约）
      expect(JSON.parse(String(f.calls[0].init.body))).toEqual({ blueprint: LOOM });
    } finally { f.restore(); }
  });

  it("signal 已 abort 时 fetch 抛 AbortError，postExplain 如实往上抛", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = ((_url: string, init: RequestInit) => (
      init.signal?.aborted
        ? Promise.reject(Object.assign(new Error("The operation was aborted."),
                                       { name: "AbortError" }))
        : Promise.resolve(new Response("{}", { status: 200 }))
    )) as typeof globalThis.fetch;
    try {
      const ctrl = new AbortController();
      ctrl.abort();
      await expect(postExplain(LOOM, "en", ctrl.signal)).rejects.toThrow(/aborted/i);
    } finally { globalThis.fetch = original; }
  });
});
