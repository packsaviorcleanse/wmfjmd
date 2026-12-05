// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/studioHandoff.test.ts —— Eval → Studio 交接通道（W2）
// 暂存/消费的往返 + 一次性纪律（读到即删） + 对坏输入的防御（畸形/超限/形状不对 → null）。
import { afterEach, describe, expect, it } from "vitest";
import { clearDetachedStudioRun, clearSetAsideStudioDraft, clearStudioDraft,
         consumePendingStudioLoom, loadSetAsideStudioDraft, loadStudioDraft,
         peekDetachedStudioRun, saveStudioDraftJson, stashDetachedStudioRun,
         stashPendingStudioLoom, stashSetAsideStudioDraft,
         PENDING_STUDIO_LOOM_KEY, STUDIO_DETACHED_RUN_KEY,
         STUDIO_DRAFT_KEY, STUDIO_SETASIDE_DRAFT_KEY } from "../studioHandoff";
import type { Loom } from "../loom";

const LOOM: Loom = {
  id: "seed_bp_evolved_g1_c0", name: "Winner",
  nodes: [{ id: "feed", type: "candle_feed", params: {} },
          { id: "ema", type: "ema", params: { period: 34 } }],
  edges: [{ from: "feed.out", to: "ema.candle" }],
  meta: {},
};

afterEach(() => { sessionStorage.clear(); });

describe("studioHandoff", () => {
  it("round-trips a loom through sessionStorage", () => {
    expect(stashPendingStudioLoom(LOOM)).toBe(true);
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeTruthy();
    expect(consumePendingStudioLoom()).toEqual(LOOM);
  });

  it("consume is one-shot: the key is removed so a second read (a refresh) yields null", () => {
    stashPendingStudioLoom(LOOM);
    expect(consumePendingStudioLoom()).toEqual(LOOM);
    // 读一次即删——刷新（再挂载一次 Studio）不会把胜者重新载上画布。
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeNull();
    expect(consumePendingStudioLoom()).toBeNull();
  });

  it("returns null when nothing was stashed", () => {
    expect(consumePendingStudioLoom()).toBeNull();
  });

  it("malformed JSON → null, and the key is still consumed (no poison that re-throws every mount)", () => {
    sessionStorage.setItem(PENDING_STUDIO_LOOM_KEY, "{ not json");
    expect(consumePendingStudioLoom()).toBeNull();
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeNull();
  });

  it("valid JSON but wrong shape (nodes/edges not arrays) → null", () => {
    sessionStorage.setItem(PENDING_STUDIO_LOOM_KEY, JSON.stringify({ nodes: "x", edges: [] }));
    expect(consumePendingStudioLoom()).toBeNull();
  });

  it("refuses to stash a non-loom shape", () => {
    expect(stashPendingStudioLoom({ nodes: 1 })).toBe(false);
    expect(stashPendingStudioLoom(null)).toBe(false);
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeNull();
  });

  it("refuses to stash / drops an oversized loom", () => {
    const huge: Loom = { ...LOOM, meta: { blob: "z".repeat(1_000_001) } };
    expect(stashPendingStudioLoom(huge)).toBe(false);
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeNull();
  });
});

// ── D（owner ruling id66）：未保存画布草稿 ────────────────────────────────────
// 与交接通道刻意**不同**的一条纪律：草稿是长期的（读不删键），因为它要撑过多次
// 来回，而不是只救第一次返回。
describe("studioHandoff — studio draft", () => {
  it("round-trips a draft, and reading it does NOT consume the key", () => {
    expect(saveStudioDraftJson(JSON.stringify(LOOM))).toBe(true);
    expect(loadStudioDraft()).toEqual(LOOM);
    // 与 consumePendingStudioLoom 相反：键还在，第二次返回照样能恢复。
    expect(sessionStorage.getItem(STUDIO_DRAFT_KEY)).toBeTruthy();
    expect(loadStudioDraft()).toEqual(LOOM);
  });

  it("returns null when nothing was drafted", () => {
    expect(loadStudioDraft()).toBeNull();
  });

  it("malformed JSON → null (the caller falls back to the default preset)", () => {
    sessionStorage.setItem(STUDIO_DRAFT_KEY, "{ not json");
    expect(loadStudioDraft()).toBeNull();
  });

  it("valid JSON but wrong shape (nodes not an array) → null", () => {
    sessionStorage.setItem(STUDIO_DRAFT_KEY, JSON.stringify({ nodes: "x", edges: [] }));
    expect(loadStudioDraft()).toBeNull();
  });

  it("refuses to store an oversized draft (the documented size cap)", () => {
    const huge = JSON.stringify({ ...LOOM, meta: { blob: "z".repeat(1_000_001) } });
    expect(saveStudioDraftJson(huge)).toBe(false);
    expect(sessionStorage.getItem(STUDIO_DRAFT_KEY)).toBeNull();
  });

  it("drops an already-oversized key on read (never hands a caller a huge blob)", () => {
    sessionStorage.setItem(STUDIO_DRAFT_KEY, "z".repeat(1_000_001));
    expect(loadStudioDraft()).toBeNull();
  });

  it("clear removes the key (the discard control / an explicit replacement)", () => {
    saveStudioDraftJson(JSON.stringify(LOOM));
    clearStudioDraft();
    expect(sessionStorage.getItem(STUDIO_DRAFT_KEY)).toBeNull();
    expect(loadStudioDraft()).toBeNull();
  });

  it("draft and handoff are independent keys — one does not disturb the other", () => {
    stashPendingStudioLoom(LOOM);
    saveStudioDraftJson(JSON.stringify(LOOM));
    // 交接被消费（读到即删）之后，草稿必须毫发无损——挂载优先级的整个前提就是
    // "交接赢，但草稿没被销毁"。
    expect(consumePendingStudioLoom()).toEqual(LOOM);
    expect(sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY)).toBeNull();
    expect(loadStudioDraft()).toEqual(LOOM);
  });
});

// ── A③（owner rulings ids 21/62）：被 detach 保下来的那条 Studio run ────────────
describe("studioHandoff — detached studio run", () => {
  // 审计复审：便签现在带**蓝图身份**，而且 peek 不再删键——判据（这条 run 是哪张蓝图的）
  // 与销毁分开，销毁交给 clearDetachedStudioRun。
  it("round-trips the run id together with its blueprint id", () => {
    stashDetachedStudioRun("run-42", "bp_a_v1");
    expect(peekDetachedStudioRun()).toEqual({ runId: "run-42", blueprintId: "bp_a_v1" });
    // peek 不删：不匹配的挂载读到它之后必须能原样留着（否则那条 run 彻底失联）。
    expect(peekDetachedStudioRun()).toEqual({ runId: "run-42", blueprintId: "bp_a_v1" });
    clearDetachedStudioRun();
    expect(peekDetachedStudioRun()).toBeNull();
  });

  it("keeps working on the legacy bare-run-id note (blueprint identity unknown)", () => {
    // 上一次会话留下的旧格式：裸 run id 字符串。身份未知 → null，由调用方决定。
    sessionStorage.setItem(STUDIO_DETACHED_RUN_KEY, "run-old");
    expect(peekDetachedStudioRun()).toEqual({ runId: "run-old", blueprintId: null });
  });

  it("a stash with no blueprint id records the identity as unknown, not as a match", () => {
    stashDetachedStudioRun("run-7");
    expect(peekDetachedStudioRun()).toEqual({ runId: "run-7", blueprintId: null });
  });

  it("stashing nothing clears any stale note (don't re-attach a finished run)", () => {
    stashDetachedStudioRun("run-1", "bp_a_v1");
    stashDetachedStudioRun(undefined);
    expect(peekDetachedStudioRun()).toBeNull();
  });

  it("a blank / malformed stored note reads as nothing", () => {
    sessionStorage.setItem(STUDIO_DETACHED_RUN_KEY, "   ");
    expect(peekDetachedStudioRun()).toBeNull();
    sessionStorage.setItem(STUDIO_DETACHED_RUN_KEY, JSON.stringify({ blueprintId: "bp" }));
    expect(peekDetachedStudioRun()).toBeNull();
    sessionStorage.setItem(STUDIO_DETACHED_RUN_KEY, JSON.stringify([1, 2]));
    expect(peekDetachedStudioRun()).toBeNull();
  });

  it("clear removes the note", () => {
    stashDetachedStudioRun("run-9", "bp_a_v1");
    clearDetachedStudioRun();
    expect(peekDetachedStudioRun()).toBeNull();
  });
});

// ── 审计复审：被交接顶到一边的那份草稿有**自己的键** ────────────────────────────
// 此前它只活在一个内存 ref 里，而主草稿键立刻被交接图的自动存盘覆盖——横幅承诺
// "没有丢"的工作撑不过一次 F5。
describe("studioHandoff — set-aside draft key", () => {
  it("is a separate key: writing the main draft cannot touch it", () => {
    stashSetAsideStudioDraft(JSON.stringify(LOOM));
    saveStudioDraftJson(JSON.stringify({ ...LOOM, id: "handoff_winner", nodes: [], edges: [] }));
    expect(sessionStorage.getItem(STUDIO_SETASIDE_DRAFT_KEY)).not.toBeNull();
    expect(loadSetAsideStudioDraft()).toEqual(LOOM);
    expect(loadStudioDraft()!.id).toBe("handoff_winner");
  });

  it("does not delete on read (it must survive F5 and repeated visits)", () => {
    stashSetAsideStudioDraft(JSON.stringify(LOOM));
    expect(loadSetAsideStudioDraft()).toEqual(LOOM);
    expect(loadSetAsideStudioDraft()).toEqual(LOOM);
  });

  it("rejects bad data and clears on request", () => {
    sessionStorage.setItem(STUDIO_SETASIDE_DRAFT_KEY, "{not json");
    expect(loadSetAsideStudioDraft()).toBeNull();
    sessionStorage.setItem(STUDIO_SETASIDE_DRAFT_KEY, JSON.stringify({ nodes: "x" }));
    expect(loadSetAsideStudioDraft()).toBeNull();
    stashSetAsideStudioDraft(JSON.stringify(LOOM));
    clearSetAsideStudioDraft();
    expect(loadSetAsideStudioDraft()).toBeNull();
  });
});
