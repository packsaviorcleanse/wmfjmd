// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/CopilotPanel.test.tsx
// Copilot 升级（诚实四件）：
//   ① 自修复轨迹整串可见（失败行 + 最终 OK 行 + 折叠默认态）
//   ② 模型出处徽章（读运行模式 context 的 copilotModel，不自拉 /api/status）
//   ③ explain 按界面语言出（lang 透传后端）
//   ④ 无报告时 optimize 如实提示（不拦按钮）
//   ⑤ 忙时说清是哪个动作在思考
//   ⑥ 直播进度（本轮）：流上的事件即时成行、忙按钮走秒表、失败也保住已播的过程
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import CopilotPanel, { type CopilotPanelProps, type Preview } from "../CopilotPanel";
import { RuntimeModeContext, type RuntimeModeContextValue } from "../../lib/runtimeModeContext";
import { setLang } from "../../lib/i18n";
import { computeDiff, type CopilotProgress } from "../../lib/copilot";
import type { Loom } from "../../lib/loom";

const mocks = vi.hoisted(() => ({
  // 面板不该再自拉 /api/status（模型出处走 context）——留着这只桩就是为了断言"没被叫过"
  getStatus: vi.fn(),
  getTrace: vi.fn(async (): Promise<unknown[]> => []),
  // generate/optimize 改走 NDJSON 流式路由，桩也随之换成 stream* 两只；
  // explain 仍是一发一收的非流式调用。
  streamCopilotBlueprint: vi.fn(),
  postExplain: vi.fn(),
  streamOptimize: vi.fn(),
  getKnowledgeDoc: vi.fn(async (id: string) => ({ id, title: id, text: `${id} body` })),
}));

vi.mock("../../lib/api", () => ({
  getStatus: mocks.getStatus,
  getTrace: mocks.getTrace,
  // T6：信号详情里的引用 chip 变成了可打开的（共享 CitationChips）——点开才取，
  // 但桩必须在，否则一次点击就会打到真 fetch 上。
  getKnowledgeDoc: mocks.getKnowledgeDoc,
}));
// computeDiff（纯函数）保持真实，只替掉三个网络调用。
vi.mock("../../lib/copilot", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  return {
    ...actual,
    streamCopilotBlueprint: mocks.streamCopilotBlueprint,
    postExplain: mocks.postExplain,
    streamOptimize: mocks.streamOptimize,
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(el: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

function rerender(el: ReactElement) {
  act(() => { root!.render(el); });
}

async function waitFor(assertion: () => void) {
  const deadline = Date.now() + 1000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    try { assertion(); return; } catch (err) { lastError = err; }
  }
  throw lastError;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const CURRENT: Loom = {
  id: "cur", name: "Current",
  nodes: [{ id: "feed", type: "candle_feed", params: {} }],
  edges: [], meta: {},
};
const GENERATED: Loom = {
  id: "gen", name: "Generated",
  nodes: [{ id: "feed", type: "candle_feed", params: {} },
          { id: "ema", type: "ema", params: { period: 12 } }],
  edges: [{ from: "feed.out", to: "ema.candle" }], meta: {},
};

const FAILED_THEN_OK = [
  "attempt 1: compile failed -> [TYPE_MISMATCH] ema.candle expects candle, got series "
  + "(edge sma.value -> ema.candle) FIX: feed the raw candle stream into ema.candle instead",
  "attempt 2: compiled OK (6 nodes)",
];

const previews: Preview[] = [];

function panel(over: Partial<CopilotPanelProps> = {}): ReactElement {
  const props: CopilotPanelProps = {
    getCurrentLoom: () => CURRENT,
    onPreview: (p) => { previews.push(p); },
    onApply: () => {}, onApplyRun: () => {}, onDiscard: () => {},
    preview: null, selectedNodeId: null,
    ...over,
  };
  return createElement(CopilotPanel, props);
}

/** 包在 App 的运行模式 context 里（模型出处与运行模式都从这里来，面板不自拉）。 */
function panelInContext(value: Partial<RuntimeModeContextValue>,
                        over: Partial<CopilotPanelProps> = {}) {
  const full: RuntimeModeContextValue = { llmMode: null, refresh: () => {}, ...value };
  return createElement(RuntimeModeContext.Provider, { value: full }, panel(over));
}

const buttons = () => Array.from(container!.querySelectorAll("button"));
const btn = (text: string) => buttons().find((b) => b.textContent?.includes(text));
const click = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const typePrompt = async (text: string) => {
  const el = container!.querySelector("textarea") as HTMLTextAreaElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!
      .set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const trail = () => container!.querySelector("[data-testid='repair-trail']");
const trailLines = () =>
  Array.from(trail()?.querySelectorAll("div[title]") ?? []);
const liveTrail = () => container!.querySelector("[data-testid='live-trail']");
const liveLines = () =>
  Array.from(liveTrail()?.querySelectorAll("div[title]") ?? []);

async function generateWith(notes: string[]) {
  mocks.streamCopilotBlueprint.mockResolvedValueOnce({ loom: GENERATED, notes });
  render(panel());
  await typePrompt("ema crossover with a risk gate");
  await click(btn("Generate")!);
  await waitFor(() => expect(previews.length).toBe(1));
}

/**
 * 一次可控的流：把面板传进来的 onProgress 抓在手里，测试自己决定什么时候播下一个
 * 事件、什么时候兑现/拒绝——这才测得到"事件到达时就上屏，而不是等调用结束"。
 */
function controllableStream<T>(mock: Mock) {
  let emit!: (p: CopilotProgress) => void;
  let settle!: (v: T) => void;
  let fail!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { settle = res; fail = rej; });
  mock.mockImplementationOnce((...args: unknown[]) => {
    // onProgress 是参数表里唯一的函数（S2 之后末参可能是 AbortSignal）——按类型认。
    emit = args.find((a): a is (p: CopilotProgress) => void => typeof a === "function")!;
    return promise;
  });
  return {
    /** 播一个进度事件并等 React 落屏。 */
    progress: async (p: CopilotProgress) => {
      await act(async () => { emit(p); await Promise.resolve(); });
    },
    done: async (v: T) => { await act(async () => { settle(v); await Promise.resolve(); }); },
    error: async (e: unknown) => { await act(async () => { fail(e); await Promise.resolve(); }); },
  };
}

beforeEach(() => {
  setLang("en");
  previews.length = 0;
  mocks.getStatus.mockReset();
  mocks.getTrace.mockReset();
  mocks.getTrace.mockResolvedValue([]);
  mocks.streamCopilotBlueprint.mockReset();
  mocks.postExplain.mockReset();
  mocks.postExplain.mockResolvedValue({ explanation: "it buys breakouts" });
  mocks.getKnowledgeDoc.mockReset();
  mocks.getKnowledgeDoc.mockImplementation(async (id: string) => ({ id, title: id, text: `${id} body` }));
  mocks.streamOptimize.mockReset();
  mocks.streamOptimize.mockResolvedValue(
    { loom: GENERATED, diff: { added: [], removed: [], changed: [], added_edges: [], removed_edges: [] }, notes: [] });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); await Promise.resolve(); });
  container?.remove();
  container = null; root = null;
  setLang("zh");
});

describe("CopilotPanel · 自修复轨迹", () => {
  it("renders every attempt — the failed compile line and the final OK line", async () => {
    await generateWith(FAILED_THEN_OK);

    const lines = trailLines();
    expect(lines.length).toBe(2);
    expect(lines[0].textContent).toContain("compile failed");
    expect(lines[0].textContent).toContain("[TYPE_MISMATCH]");
    expect(lines[0].textContent).toContain("FIX:");
    expect(lines[1].textContent).toContain("compiled OK (6 nodes)");
    // 头条是本地化摘要，轨迹另起——最后一行不再冒充成整个回复
    expect(container!.textContent).toContain("Blueprint ready");
    expect(container!.textContent).toContain("Repair trail");
  });

  it("tints the failed attempt red and the compiled-OK attempt green", async () => {
    await generateWith(FAILED_THEN_OK);

    const lines = trailLines();
    expect(lines[0].className).toContain("text-loom-red");
    expect(lines[1].className).toContain("text-loom-green");
  });

  it("tints a 'reply was not valid JSON' attempt as failed, not neutral", async () => {
    // 后端另一类失败措辞（copilot/blueprint.py）：既没有 fail/error 也没有 [CODE]，
    // 早先的 tone 规则把它渲染成中性灰，看着像正常一步。
    await generateWith(["attempt 1: reply was not valid JSON",
                        "attempt 2: compiled OK (4 nodes)"]);

    const lines = trailLines();
    expect(lines[0].textContent).toContain("not valid JSON");
    expect(lines[0].className).toContain("text-loom-red");
    expect(lines[0].className).not.toContain("text-slate-400");
    expect(lines[1].className).toContain("text-loom-green");
    // 有失败过 → 默认展开
    expect(trail()!.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
  });

  it("truncates long attempt lines but keeps the full text in title", async () => {
    await generateWith(FAILED_THEN_OK);

    const lines = trailLines();
    expect(lines[0].className).toContain("truncate");
    expect(lines[0].getAttribute("title")).toBe(FAILED_THEN_OK[0]);
  });

  it("defaults to expanded when an attempt failed, and collapses on click", async () => {
    await generateWith(FAILED_THEN_OK);

    const toggle = trail()!.querySelector("button")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("2");

    await click(toggle);
    expect(trail()!.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
    expect(trailLines().length).toBe(0);
  });

  it("defaults to collapsed when it compiled first try, and expands on click", async () => {
    await generateWith(["plan: candle -> ema -> risk_gate", "attempt 1: compiled OK (3 nodes)"]);

    const toggle = trail()!.querySelector("button")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(trailLines().length).toBe(0);

    await click(toggle);
    expect(trailLines().length).toBe(2);
  });

  it("shows a single-attempt trail inline with no collapse toggle", async () => {
    await generateWith(["attempt 1: compiled OK (2 nodes)"]);

    expect(trail()!.querySelector("button")).toBeNull();
    expect(trailLines().length).toBe(1);
    expect(trailLines()[0].textContent).toContain("compiled OK");
  });

  it("renders no trail block when the backend returned no notes", async () => {
    await generateWith([]);

    expect(trail()).toBeNull();
    expect(container!.textContent).toContain("Blueprint ready");
  });

  it("renders the optimize attempt trail too", async () => {
    mocks.streamOptimize.mockResolvedValueOnce({
      loom: GENERATED,
      diff: { added: [], removed: [], changed: [], added_edges: [], removed_edges: [] },
      notes: FAILED_THEN_OK,
    });
    render(panel({ report: { net_pnl: 12 } }));
    await click(btn("Optimize")!);
    await waitFor(() => expect(previews.length).toBe(1));

    expect(container!.textContent).toContain("Optimization ready");
    expect(trailLines().length).toBe(2);
    expect(trailLines()[0].textContent).toContain("compile failed");
  });
});

describe("CopilotPanel · 模型出处徽章", () => {
  const modelChip = () => container!.querySelector("[data-testid='copilot-model-chip']");
  const modeChip = () => container!.querySelector("[data-testid='copilot-mode-chip']");

  it("maps the known copilot model id from the context to GLM-5.2", () => {
    render(panelInContext({ llmMode: "live", copilotModel: "xopglm52" }));

    expect(modelChip()?.textContent).toContain("GLM-5.2");
    expect(modelChip()?.getAttribute("title")).toBe("xopglm52");
  });

  it("never self-fetches /api/status for the chip", () => {
    render(panelInContext({ llmMode: "live", copilotModel: "xopglm52" }));

    expect(modelChip()).toBeTruthy();
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it("shows an unknown model id verbatim rather than guessing a name", () => {
    render(panelInContext({ llmMode: "live", copilotModel: "mystery-7b" }));

    expect(modelChip()?.textContent).toContain("mystery-7b");
  });

  it("shows the 离线回放 chip (no model chip) when copilotModel is null", () => {
    setLang("zh");
    render(panelInContext({ llmMode: "offline", copilotModel: null }));

    expect(modeChip()?.textContent).toContain("离线回放");
    expect(modelChip()).toBeNull();
  });

  it("says No LLM (not offline replay) when nothing is wired up", () => {
    render(panelInContext({ llmMode: "none", copilotModel: null }));

    expect(modeChip()?.textContent).toContain("No LLM");
  });

  it("hangs no chip while the model is still unknown (undefined ≠ null)", () => {
    // App 还没取到 / 后端不可达 / 旧后端没这个字段：不能对着 live 模式挂"离线回放"的假牌
    render(panelInContext({ llmMode: "live", copilotModel: undefined }));

    expect(modelChip()).toBeNull();
    expect(modeChip()).toBeNull();
  });

  it("hangs no chip when rendered with no provider at all (standalone fallback)", () => {
    render(panel());

    expect(modelChip()).toBeNull();
    expect(modeChip()).toBeNull();
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });

  it("follows a header runtime-mode switch through the context — no stale chip", () => {
    render(panelInContext({ llmMode: "live", copilotModel: "xopglm52" }));
    expect(modelChip()?.textContent).toContain("GLM-5.2");

    // 头部 live→offline：App 从切换响应里拿到新的 copilot_model=null 并下发
    rerender(panelInContext({ llmMode: "offline", copilotModel: null }));
    expect(modelChip()).toBeNull();
    expect(modeChip()?.textContent).toContain("Offline replay");
    expect(mocks.getStatus).not.toHaveBeenCalled();
  });
});

describe("CopilotPanel · explain 语言 / optimize 前提 / 忙态", () => {
  it("sends the UI language to explain (zh)", async () => {
    setLang("zh");
    render(panel());
    await click(btn("解释图")!);
    await waitFor(() => expect(container!.textContent).toContain("it buys breakouts"));
    // 裁定 F·id17：postExplain 现在还收第三个参数 AbortSignal（explain 有了自己的
    // AbortController）。语言参数的断言一字不变，signal 只断言"确实传了一个"。
    expect(mocks.postExplain).toHaveBeenCalledWith(CURRENT, "zh", expect.any(AbortSignal));
  });

  it("sends en to explain when the UI is English", async () => {
    render(panel());
    await click(btn("Explain")!);
    await waitFor(() => expect(container!.textContent).toContain("it buys breakouts"));
    // 裁定 F·id17：postExplain 现在还收第三个参数 AbortSignal（explain 有了自己的
    // AbortController）。语言参数的断言一字不变，signal 只断言"确实传了一个"。
    expect(mocks.postExplain).toHaveBeenCalledWith(CURRENT, "en", expect.any(AbortSignal));
  });

  it("hints that optimize has no report to read, without blocking the button", async () => {
    render(panel({ report: null }));
    expect(container!.querySelector("[data-testid='optimize-needs-report']")?.textContent)
      .toContain("run a backtest first");
    expect(btn("Optimize")!.hasAttribute("disabled")).toBe(false);

    await click(btn("Optimize")!);
    await waitFor(() => expect(mocks.streamOptimize).toHaveBeenCalled());
  });

  it("drops the optimize hint once a report exists", () => {
    render(panel({ report: { net_pnl: 1 } }));
    expect(container!.querySelector("[data-testid='optimize-needs-report']")).toBeNull();
  });

  // 裁定 F·id17：explain 忙时不再是一个 disabled 的"思考中…"，而是与另两个动作同款的
  // **可点取消键**。此前它是三键里唯一没有出路的那个，而它等的是一条没有任何超时的
  // LLM 往返（llm/retry.py 的退避阶梯自陈"约 12 分钟"）。
  // 保留的那一半断言：另两个按钮不认领这次调用，且忙态期间它们确实被锁住。
  it("swaps the busy explain button for an enabled Cancel and locks the other two", async () => {
    const gate = deferred<{ explanation: string }>();
    mocks.postExplain.mockReturnValueOnce(gate.promise);
    render(panel());

    await click(btn("Explain")!);
    const cancel = container!
      .querySelector("[data-testid='copilot-cancel-explain']") as HTMLButtonElement;
    expect(cancel).toBeTruthy();
    expect(cancel.getAttribute("aria-busy")).toBe("true");
    expect(cancel.hasAttribute("disabled")).toBe(false);          // 可点，不是死标签
    expect(btn("Thinking…")).toBeUndefined();                     // 旧的忙标签已退场
    expect(btn("Generate")!.textContent).toContain("Generate");   // 另两个不认领这次调用
    expect(btn("Optimize")!.textContent).toContain("Optimize");
    expect(btn("Generate")!.hasAttribute("disabled")).toBe(true);
    expect(btn("Optimize")!.hasAttribute("disabled")).toBe(true);

    await act(async () => { gate.resolve({ explanation: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(btn("Explain")).toBeTruthy());
  });

  // S2 之后：流式动作（generate/optimize）在自己忙时换成**可点的取消键**（挂秒表），
  // 不再是 disabled 的"思考中…"；explain 一发一收，无流可断，busy 语义原样。
  it("swaps the busy generate button for an enabled Cancel while a blueprint is in flight", async () => {
    const gate = deferred<{ loom: Loom; notes: string[] }>();
    mocks.streamCopilotBlueprint.mockReturnValueOnce(gate.promise);
    render(panel());
    await typePrompt("mean reversion");
    await click(btn("Generate")!);

    const cancel = container!.querySelector("[data-testid='copilot-cancel']") as HTMLButtonElement;
    expect(cancel).toBeTruthy();
    expect(cancel.textContent).toContain("Cancel");
    expect(cancel.hasAttribute("disabled")).toBe(false);       // 取消键必须真的可点
    expect(cancel.getAttribute("aria-busy")).toBe("true");
    expect(btn("Explain")!.textContent).toContain("Explain");  // 另两个不认领这次调用
    expect(btn("Explain")!.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      gate.resolve({ loom: GENERATED, notes: ["attempt 1: compiled OK (2 nodes)"] });
      await Promise.resolve();
    });
    await waitFor(() => expect(container!.textContent).toContain("compiled OK"));
    expect(container!.querySelector("[data-testid='copilot-cancel']")).toBeNull();
  });
});

describe("CopilotPanel · 直播进度", () => {
  type Gen = { loom: Loom; notes: string[] };

  async function startGenerate() {
    const stream = controllableStream<Gen>(mocks.streamCopilotBlueprint);
    render(panel());
    await typePrompt("ema crossover with a risk gate");
    await click(btn("Generate")!);
    return stream;
  }

  it("paints each stream event as a trail line as it arrives, before the call resolves", async () => {
    const s = await startGenerate();
    expect(liveTrail()).toBeNull();          // 还没有事件 → 没有轨迹块

    await s.progress({ event: "attempt", attempt: 1 });
    expect(liveLines().map((l) => l.textContent)).toEqual(["attempt 1: calling the model…"]);

    await s.progress({ event: "compiling", attempt: 1 });
    await s.progress({ event: "compile_failed", attempt: 1,
                       detail: "[TYPE_MISMATCH] ema.candle expects candle" });
    await s.progress({ event: "attempt", attempt: 2 });
    await s.progress({ event: "compiled", attempt: 2, nodes: 6 });

    // 顺序即过程：调用 → 编译 → 失败 → 重试 → 通过，全在调用兑现之前就上了屏
    expect(liveLines().map((l) => l.textContent)).toEqual([
      "attempt 1: calling the model…",
      "attempt 1: compiling…",
      "attempt 1: compile failed -> [TYPE_MISMATCH] ema.candle expects candle",
      "attempt 2: calling the model…",
      "attempt 2: compiled OK (6 nodes)",
    ]);
    expect(previews.length).toBe(0);
    expect(container!.textContent).toContain("Live progress");
  });

  it("tints live failures red and the compiled line green, like the repair trail", async () => {
    const s = await startGenerate();
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "bad_json", attempt: 1 });
    await s.progress({ event: "compile_failed", attempt: 2, detail: "[MISSING_INPUT] gate.signal" });
    await s.progress({ event: "compiled", attempt: 3, nodes: 4 });

    const cls = liveLines().map((l) => l.className);
    expect(cls[0]).toContain("text-slate-400");   // 中性：正在调用
    expect(cls[1]).toContain("text-loom-red");
    expect(cls[2]).toContain("text-loom-red");
    expect(cls[3]).toContain("text-loom-green");
    // 与修复轨迹同一套视觉语言（等宽 + 截断 + title 挂原文）
    expect(cls[2]).toContain("truncate");
    expect(liveLines()[2].getAttribute("title"))
      .toBe("attempt 2: compile failed -> [MISSING_INPUT] gate.signal");
  });

  it("names the model from the runtime-mode context in the calling line", async () => {
    // 直播行报的名字必须和出处徽章同源——不知道就说"模型"，绝不写死某个牌子。
    const s = controllableStream<Gen>(mocks.streamCopilotBlueprint);
    render(panelInContext({ llmMode: "live", copilotModel: "xopglm52" }));
    await typePrompt("ema crossover");
    await click(btn("Generate")!);
    await s.progress({ event: "attempt", attempt: 1 });

    expect(liveLines()[0].textContent).toBe("attempt 1: calling the model GLM-5.2…");
  });

  it("writes the live trail in the UI language", async () => {
    setLang("zh");
    const s = controllableStream<Gen>(mocks.streamCopilotBlueprint);
    render(panel());
    await typePrompt("均值回归");
    await click(btn("生成蓝图")!);
    await s.progress({ event: "compile_failed", attempt: 1, detail: "[TYPE_MISMATCH] x" });
    await s.progress({ event: "compiled", attempt: 2, nodes: 3 });

    expect(container!.textContent).toContain("实时进度");
    expect(liveLines()[0].textContent).toBe("尝试 1: 编译失败 -> [TYPE_MISMATCH] x");
    expect(liveLines()[1].textContent).toBe("尝试 2: 编译通过 (3 节点)");
    // 中文行正则嗅不出"失败"——色调必须由事件类型决定，不能靠嗅探行文本
    expect(liveLines()[0].className).toContain("text-loom-red");
    expect(liveLines()[1].className).toContain("text-loom-green");
  });

  it("replaces the live trail with the authoritative notes trail on done", async () => {
    const s = await startGenerate();
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compiled", attempt: 1, nodes: 6 });
    expect(liveTrail()).toBeTruthy();

    await s.done({ loom: GENERATED, notes: FAILED_THEN_OK });
    await waitFor(() => expect(previews.length).toBe(1));

    // 直播只是过程的影子；后端 notes 才是留档的那一份，两份不并列展示
    expect(liveTrail()).toBeNull();
    expect(container!.textContent).toContain("Blueprint ready");
    expect(trailLines().length).toBe(2);
    expect(trailLines()[1].textContent).toContain("compiled OK (6 nodes)");
  });

  it("keeps the accumulated live trail above the error message when the call fails", async () => {
    // 本轮最要紧的一条：以前一次彻底失败只剩一行报错，模型试了几次、卡在哪一步全没了。
    const s = await startGenerate();
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compile_failed", attempt: 1, detail: "[TYPE_MISMATCH] ema.candle" });
    await s.progress({ event: "attempt", attempt: 2 });
    await s.progress({ event: "bad_json", attempt: 2 });

    await s.error(new Error("copilot gave up after 2 attempts"));
    await waitFor(() =>
      expect(container!.textContent).toContain("copilot gave up after 2 attempts"));

    const kept = liveLines().map((l) => l.textContent);
    expect(kept).toEqual([
      "attempt 1: calling the model…",
      "attempt 1: compile failed -> [TYPE_MISMATCH] ema.candle",
      "attempt 2: calling the model…",
      "attempt 2: reply was not valid JSON",
    ]);
    // 过程在上、结论在下（同一条消息里）
    const bubble = liveTrail()!.parentElement!;
    expect(bubble.textContent).toContain("Generation failed");
    expect(bubble.innerHTML.indexOf("live-trail"))
      .toBeLessThan(bubble.innerHTML.indexOf("Generation failed"));
    expect(previews.length).toBe(0);
  });

  it("renders a streamed error frame exactly like the sync path renders a 4xx", async () => {
    // 带 hint 的两类报错（offline_replay_miss / llm_connection_failed）正是搬进流帧的
    // 那两类。流式失败若只剩 message，用户就丢了"怎么办"——而同一面板里非流式的
    // Explain 仍旧把 [code] … Hint: … 端出来。两条路必须说同一句话。
    const detail = {
      error: "offline_replay_miss",
      message: "no recording for this prompt in offline mode",
      hint: "Switch to Live mode, or record this exact Copilot prompt first",
    };
    const errorText = async (thrown: unknown) => {
      const s = await startGenerate();
      await s.error(thrown);
      await waitFor(() => expect(container!.textContent).toContain("Generation failed"));
      const bubbles = Array.from(container!.querySelectorAll("div[class*='bg-edge']"));
      return bubbles[bubbles.length - 1].textContent ?? "";
    };

    // 流式：lib 把整帧塞进 .body（见 streamNdjson）
    const streamed = await errorText(Object.assign(new Error(detail.message),
      { body: JSON.stringify({ event: "error", ...detail }) }));
    expect(streamed).toContain("[offline_replay_miss]");
    expect(streamed).toContain("no recording for this prompt in offline mode");
    expect(streamed).toContain("Hint: Switch to Live mode");

    // 同步 4xx：j() 形状（status + body.detail）
    await act(async () => { root!.unmount(); await Promise.resolve(); });
    container!.remove();
    const sync = await errorText(Object.assign(new Error("HTTP 422"),
      { status: 422, body: JSON.stringify({ detail }) }));
    expect(sync).toBe(streamed);
  });

  it("skips an unrecognized event instead of drawing a blank line", async () => {
    // 后端将来加第六种事件：宁可少画一行，也不要画一条空的
    const s = await startGenerate();
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "heartbeat", attempt: 1 } as unknown as CopilotProgress);
    await s.progress({ event: "compiled", attempt: 1, nodes: 6 });

    expect(liveLines().map((l) => l.textContent)).toEqual([
      "attempt 1: calling the model…",
      "attempt 1: compiled OK (6 nodes)",
    ]);
    // 轨迹块里没有一条空行（认不出的事件此前会渲染成一个空 div，看着像丢了一拍）
    const blank = Array.from(liveTrail()!.querySelectorAll("div"))
      .filter((d) => (d.textContent ?? "").trim() === "");
    expect(blank).toEqual([]);
  });

  it("shows the error alone when the call died before any progress arrived", async () => {
    // 直连就 503：没有过程可留，别凭空造一个空轨迹块
    const s = await startGenerate();
    await s.error(Object.assign(new Error("HTTP 503"),
                                { status: 503, body: '{"detail":"copilot needs a live LLM"}' }));
    await waitFor(() => expect(container!.textContent).toContain("copilot needs a live LLM"));

    expect(liveTrail()).toBeNull();
    expect(trail()).toBeNull();
  });

  it("starts a fresh live trail on the next call instead of appending to the last one", async () => {
    const first = await startGenerate();
    await first.progress({ event: "attempt", attempt: 1 });
    await first.error(new Error("boom"));
    await waitFor(() => expect(container!.textContent).toContain("boom"));

    const second = controllableStream<Gen>(mocks.streamCopilotBlueprint);
    await typePrompt("another idea");
    await click(btn("Generate")!);
    await second.progress({ event: "attempt", attempt: 1 });

    // 屏上两块轨迹：上一条错误消息里钉着的那块 + 这次新开的一块，各 1 行
    const blocks = Array.from(container!.querySelectorAll("[data-testid='live-trail']"));
    expect(blocks.length).toBe(2);
    for (const b of blocks) expect(b.querySelectorAll("div[title]").length).toBe(1);
  });

  it("streams optimize progress into the same live trail", async () => {
    const s = controllableStream<{ loom: Loom; diff: unknown; notes: string[] }>(mocks.streamOptimize);
    render(panel({ report: { net_pnl: 12 } }));
    await click(btn("Optimize")!);
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compiled", attempt: 1, nodes: 5 });

    expect(liveLines().map((l) => l.textContent)).toEqual([
      "attempt 1: calling the model…",
      "attempt 1: compiled OK (5 nodes)",
    ]);

    await s.done({ loom: GENERATED, diff: null, notes: ["attempt 1: compiled OK (5 nodes)"] });
    await waitFor(() => expect(previews.length).toBe(1));
    expect(liveTrail()).toBeNull();
    expect(container!.textContent).toContain("Optimization ready");
  });
});

describe("CopilotPanel · 忙态秒表", () => {
  it("ticks an elapsed-seconds counter on the busy button and clears its interval", async () => {
    // 一次生成动辄跑一分钟：没有走字的数字，"在跑"和"已经卡死"长得一模一样。
    vi.useFakeTimers();
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const gate = deferred<{ loom: Loom; notes: string[] }>();
      mocks.streamCopilotBlueprint.mockReturnValueOnce(gate.promise);
      render(panel());
      await typePrompt("mean reversion");
      await click(btn("Generate")!);

      // S2 之后 generate 忙时的按钮是取消键——秒表走在它上面（honesty 不变：
      // 没有走字的数字，"在跑"和"已经卡死"长得一模一样）。
      expect(btn("Cancel")!.textContent).toContain("0s");
      await act(async () => { vi.advanceTimersByTime(3000); await Promise.resolve(); });
      expect(btn("Cancel")!.textContent).toContain("3s");
      await act(async () => { vi.advanceTimersByTime(20_000); await Promise.resolve(); });
      expect(btn("Cancel")!.textContent).toContain("23s");

      await act(async () => {
        gate.resolve({ loom: GENERATED, notes: ["attempt 1: compiled OK (2 nodes)"] });
        await Promise.resolve(); await Promise.resolve();
      });

      // 停表：按钮回到 Generate，且每个开出去的 interval 都被收回（不留后台空转）
      expect(btn("Cancel")).toBeUndefined();
      const ids = setSpy.mock.results.map((r) => r.value);
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) expect(clearSpy).toHaveBeenCalledWith(id);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("restarts the counter from zero for the next action", async () => {
    vi.useFakeTimers();
    try {
      const first = deferred<{ explanation: string }>();
      mocks.postExplain.mockReturnValueOnce(first.promise);
      render(panel());
      await click(btn("Explain")!);
      await act(async () => { vi.advanceTimersByTime(5000); await Promise.resolve(); });
      // 裁定 F·id17：explain 的秒表现在挂在**取消键**上（旧的"思考中…"标签已退场）。
      const explainCancel = () => container!
        .querySelector("[data-testid='copilot-cancel-explain']") as HTMLButtonElement;
      expect(explainCancel().textContent).toContain("5s");
      await act(async () => {
        first.resolve({ explanation: "it buys breakouts" });
        await Promise.resolve(); await Promise.resolve();
      });

      const second = deferred<{ explanation: string }>();
      mocks.postExplain.mockReturnValueOnce(second.promise);
      await click(btn("Explain")!);
      expect(explainCancel().textContent).toContain("0s");   // 不接着上一次的表继续走

      await act(async () => {
        second.resolve({ explanation: "still buying breakouts" });
        await Promise.resolve(); await Promise.resolve();
      });
    } finally { vi.useRealTimers(); }
  });
});

// ── S2（missing-UI W1）：流式生成可取消 ──────────────────────────────────────
// 撤回的是客户端的等待：已播的直播轨迹钉住、配一句诚实说明（服务端线程自行跑完、
// 结果不应用），按钮当场回位。迟到的进度/done 一概不落地。
describe("CopilotPanel · 取消（S2）", () => {
  type Gen = { loom: Loom; notes: string[] };

  it("cancel mid-stream pins the trail with an honest cancelled line and applies nothing", async () => {
    const s = controllableStream<Gen>(mocks.streamCopilotBlueprint);
    render(panel());
    await typePrompt("ema crossover");
    await click(btn("Generate")!);
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compiling", attempt: 1 });

    await click(container!.querySelector("[data-testid='copilot-cancel']")!);

    // 取消消息：已播的两行钉住 + 诚实说明（review fold 4：说清服务端照跑、照烧配额）
    await waitFor(() => expect(container!.textContent)
      .toContain("Cancelled — the server still finishes this generation (live mode keeps spending quota); nothing is applied"));
    const blocks = Array.from(container!.querySelectorAll("[data-testid='live-trail']"));
    expect(blocks.length).toBe(1);
    expect(blocks[0].querySelectorAll("div[title]").length).toBe(2);
    // 忙锁已解：取消键撤下、按钮回位（Generate 因输入已清空而禁用属正常态）
    expect(container!.querySelector("[data-testid='copilot-cancel']")).toBeNull();
    expect(btn("Generate")).toBeTruthy();
    expect(btn("Explain")!.hasAttribute("disabled")).toBe(false);

    // 迟到的进度不再画行；迟到的 done 更不许落地成预览
    await s.progress({ event: "compiled", attempt: 1, nodes: 6 });
    expect(blocks[0].querySelectorAll("div[title]").length).toBe(2);
    await s.done({ loom: GENERATED, notes: ["attempt 1: compiled OK (6 nodes)"] });
    expect(previews.length).toBe(0);
    expect(container!.textContent).not.toContain("Blueprint ready");
  });

  it("optimize busy shows the same cancel affordance and cancels without applying", async () => {
    const s = controllableStream<{ loom: Loom; diff: unknown; notes: string[] }>(mocks.streamOptimize);
    render(panel({ report: { net_pnl: 12 } }));
    await click(btn("Optimize")!);
    await s.progress({ event: "attempt", attempt: 1 });

    await click(container!.querySelector("[data-testid='copilot-cancel']")!);
    await waitFor(() => expect(container!.textContent).toContain("nothing is applied"));

    await s.done({ loom: GENERATED, diff: null, notes: ["ok"] });
    expect(previews.length).toBe(0);
    expect(btn("Optimize")).toBeTruthy();   // 忙锁已解，按钮回位
  });

  // review fold 4：zh 曾说"服务端本次生成会自行终止"——假话（后端那条自修复循环
  // 跑到底，实时模式下继续烧真配额）。两种语言现在说同一件事实。
  it("tells the same truth in zh: the server keeps going, the result is dropped", async () => {
    setLang("zh");
    const s = controllableStream<Gen>(mocks.streamCopilotBlueprint);
    render(panel());
    await typePrompt("均值回归");
    await click(btn("生成蓝图")!);
    await s.progress({ event: "attempt", attempt: 1 });
    await click(container!.querySelector("[data-testid='copilot-cancel']")!);

    await waitFor(() => expect(container!.textContent)
      .toContain("已取消等待——服务端仍会把本次生成跑完（实时模式下照常消耗配额），结果不会应用"));
    expect(container!.textContent).not.toContain("自行终止");
  });
});

// ── T6：信号详情里的引用 chip 现在通向语料原文 ────────────────────────────────
// 这一处与 Terminal / Agent Desk 共用同一件 CitationChips，所以这里锁的是"接线
// 接对了"：chip 外观没被改写，点击取的是它自己携带的 doc_id，原文就地摊开。
describe("Copilot signal inspector — openable citations (T6)", () => {
  it("keeps the chip styling and opens the cited document inline", async () => {
    mocks.getTrace.mockResolvedValue([
      { event_idx: 0, ts: 0, node_id: "kb_gate",
        outputs: { signal: { side: "long", citations: ["dca: 定投把入场摊在时间轴上。"] } } },
    ]);
    mocks.getKnowledgeDoc.mockResolvedValue({
      id: "dca", title: "DCA — Mechanics", text: "DCA SOURCE BODY",
    });
    const view = render(panel({ selectedNodeId: "kb_gate", runId: "run-a" }));

    await waitFor(() => expect(view.querySelector("[data-testid='citation-chip']")).toBeTruthy());
    const chip = view.querySelector<HTMLButtonElement>("[data-testid='citation-chip']")!;
    expect(chip.className).toContain("bg-loom-violet/20");   // 样式原样，只是可点了
    await click(chip);

    await waitFor(() => expect(view.textContent).toContain("DCA SOURCE BODY"));
    expect(mocks.getKnowledgeDoc).toHaveBeenCalledWith("dca");
  });
});

// ── 审计 W2：空 diff 的兜底文案走词典（此前是硬编码英文，zh 界面混出英文） ────
describe("CopilotPanel — empty-diff summary i18n (audit W2)", () => {
  const emptyPreview: Preview = {
    loom: CURRENT, diff: computeDiff(CURRENT, CURRENT), source: "optimize",
  };

  it("renders the zh no-structural-change fallback in zh", () => {
    setLang("zh");
    render(panel({ preview: emptyPreview }));
    expect(container!.textContent).toContain("无结构变化");
    expect(container!.textContent).not.toContain("no structural change");
  });

  it("keeps the en fallback byte-identical", () => {
    setLang("en");
    render(panel({ preview: emptyPreview }));
    expect(container!.textContent).toContain("no structural change");
  });
});

// ── 裁定 F·id17（option A）：Explain 的取消 ─────────────────────────────────────────
// 洞：explain 走 postExplain —— 一个**没有任何 AbortSignal、也没有任何超时**的 fetch，
// 而它持着面板那把共享 busy 锁。打在一个被限流的 provider 上时，llm/retry.py 的
// TRANSIENT_WAITS 退避阶梯自陈"约 12 分钟"，这段时间里三个按钮全灰、只有一个走字的
// "思考中…"——而它的两个兄弟早就各有一个能点的取消键。
//
// 诚实边界与 S2 的流式取消**逐字相同**（复用 t("copilotCancelled")）：断开的只是客户端
// 的等待，服务端这一发会自行跑完（实时模式下照常消耗配额），客户端不应用任何结果。
// 这里不假装能叫停后端。
describe("CopilotPanel · Explain 可取消（裁定 F·id17）", () => {
  const explainCancel = () => container!
    .querySelector("[data-testid='copilot-cancel-explain']") as HTMLButtonElement;

  it("取消真的中断了那次请求（signal 被 abort）", async () => {
    const gate = deferred<{ explanation: string }>();
    mocks.postExplain.mockReturnValueOnce(gate.promise);
    render(panel());
    await click(btn("Explain")!);

    // postExplain 收到的第三个参数就是这次调用的 signal
    const signal = mocks.postExplain.mock.calls[0][2] as AbortSignal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);

    await click(explainCancel());
    expect(signal.aborted).toBe(true);
  });

  it("取消后落一条诚实的取消消息，面板解锁，且晚到的结果不上屏", async () => {
    const gate = deferred<{ explanation: string }>();
    mocks.postExplain.mockReturnValueOnce(gate.promise);
    render(panel());
    await click(btn("Explain")!);
    await click(explainCancel());

    // 取消消息用的就是流式那两个动作的同一句话（服务端仍会跑完、结果不应用）
    await waitFor(() => expect(container!.textContent).toContain("nothing is applied"));
    // 锁已释放：三个按钮都回来了
    expect(btn("Explain")).toBeTruthy();
    expect(btn("Explain")!.hasAttribute("disabled")).toBe(false);
    expect(explainCancel()).toBeNull();

    // 服务端那一发随后才落地——它**不许**上屏（取消赢过一切）
    await act(async () => {
      gate.resolve({ explanation: "this must never be rendered" });
      await Promise.resolve(); await Promise.resolve();
    });
    expect(container!.textContent).not.toContain("this must never be rendered");
  });

  it("取消不是错误：不渲染红色错误行", async () => {
    // 被取消的 fetch 抛的是 AbortError——catch 必须按 signal.aborted 把它认成取消，
    // 而不是当成一次失败。deferred 只给 resolve，所以这里直接造一个待拒的 promise
    // （挂空 catch 防 unhandled rejection：被拒是本用例的**输入**，不是意外）。
    let reject!: (e: unknown) => void;
    const pending = new Promise<{ explanation: string }>((_res, rej) => { reject = rej; });
    pending.catch(() => {});
    mocks.postExplain.mockReturnValueOnce(pending);
    render(panel());
    await click(btn("Explain")!);
    await click(explainCancel());

    await act(async () => {
      reject(Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
      await Promise.resolve(); await Promise.resolve();
    });
    expect(container!.textContent).not.toContain("Copilot failed");
    expect(container!.querySelector(".text-loom-red.border-l-2")).toBeNull();
  });

  it("没取消的正常一发照旧上屏（回归锁）", async () => {
    render(panel());
    await click(btn("Explain")!);
    await waitFor(() => expect(container!.textContent).toContain("it buys breakouts"));
    expect(explainCancel()).toBeNull();
  });
});
