// frontend/src/components/__tests__/NodeAuthorPanel.test.tsx
// 文字 → 节点（T4 前端）。这块面板值得盯的是它划的三道界：
//   ① 起草 ≠ 注册：流跑完只是编辑器里多了一段源码，节点库一个字都没变
//   ② 注册的是**编辑器里那一份**（作者改过的），不是起草那一份
//   ③ 沙箱拒绝是判词不是崩溃：reason 码 / message / 行号必须同时在屏幕上
// 外加一条常驻的会话作用域说明（注册只活在当前进程里，重启即失效）。
// 约定沿用 CopilotPanel.test.tsx：createRoot + act，流用可控 emitter 手动播事件。
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import NodeAuthorPanel from "../NodeAuthorPanel";
import { RuntimeModeContext, type RuntimeModeContextValue } from "../../lib/runtimeModeContext";
import { setLang } from "../../lib/i18n";
import type { CopilotProgress, NodeDraftResult } from "../../lib/copilot";

const mocks = vi.hoisted(() => ({
  registerCustomNode: vi.fn(),
  streamCopilotNode: vi.fn(),
}));

// sandboxRejectionOf（422 判词的解析器）保持真实——它正是被测行为的一半。
vi.mock("../../lib/api", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  return { ...actual, registerCustomNode: mocks.registerCustomNode };
});
vi.mock("../../lib/copilot", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  return { ...actual, streamCopilotNode: mocks.streamCopilotNode };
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

/** 一次可控的流：抓住面板传进来的 onProgress，测试自己决定何时播事件/兑现。 */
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
    progress: async (p: CopilotProgress) => {
      await act(async () => { emit(p); await Promise.resolve(); });
    },
    done: async (v: T) => { await act(async () => { settle(v); await Promise.resolve(); }); },
    error: async (e: unknown) => {
      await act(async () => { fail(e); await Promise.resolve(); });
    },
  };
}

const SOURCE = `@node(type="custom_zscore", category="indicator",
      inputs={"candle": "candle"}, outputs={"value": "series"})
class CustomZScore:
    def tick(self, ctx, inputs):
        return {"value": 0.0}`;

// notes 用后端逐字的措辞（node_author.text_to_node）——轨迹的色调规则是按这串
// 英文写的，用杜撰的措辞去测就测不到"失败行被渲染成中性灰"那类真 bug。
const DRAFT: NodeDraftResult = {
  source: SOURCE, type: "custom_zscore", category: "indicator",
  notes: ["attempt 1: sandbox rejected -> [forbidden_import] import is not allowed (line 3)",
          "attempt 2: sandbox accepted node 'custom_zscore' [indicator]"],
};

const registered: { type: string; category: string }[] = [];

function panel(onRegistered = (type: string, category: string) => {
  registered.push({ type, category });
}): ReactElement {
  return createElement(NodeAuthorPanel, { onRegistered });
}

function panelInContext(value: Partial<RuntimeModeContextValue>) {
  const full: RuntimeModeContextValue = { llmMode: null, refresh: () => {}, ...value };
  return createElement(RuntimeModeContext.Provider, { value: full }, panel());
}

const buttons = () => Array.from(container!.querySelectorAll("button"));
const btn = (text: string) => buttons().find((b) => b.textContent?.includes(text));
const q = (testid: string) => container!.querySelector(`[data-testid='${testid}']`);
const sourceBox = () => q("node-source") as HTMLTextAreaElement;
const click = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
  });
};
const typeInto = async (el: HTMLTextAreaElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!
      .set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const trailLines = (testid: string) =>
  Array.from(q(testid)?.querySelectorAll("div[title]") ?? []);

/** 起草一次并跑到 done（大多数用例的起手式）。 */
async function draft(result: NodeDraftResult = DRAFT) {
  mocks.streamCopilotNode.mockResolvedValueOnce(result);
  render(panel());
  await typeInto(q("node-nl") as HTMLTextAreaElement, "z-score of the close over 20 candles");
  await click(q("draft-node")!);          // 按 testid 取（此助手两种界面语言下都要能用）
  await waitFor(() => expect(sourceBox().value).toBe(result.source));
}

const rejection422 = (detail: Record<string, unknown>) =>
  Object.assign(new Error("HTTP 422"),
                { status: 422, body: JSON.stringify({ detail }) });

beforeEach(() => {
  setLang("en");
  registered.length = 0;
  mocks.registerCustomNode.mockReset();
  mocks.registerCustomNode.mockResolvedValue({ type: "custom_zscore", category: "indicator" });
  mocks.streamCopilotNode.mockReset();
});

afterEach(async () => {
  await act(async () => { root?.unmount(); await Promise.resolve(); });
  container?.remove();
  container = null; root = null;
  setLang("zh");
});

describe("NodeAuthorPanel · 起草（流式）", () => {
  it("paints each drafting event as a live trail line before the call resolves", async () => {
    const s = controllableStream<NodeDraftResult>(mocks.streamCopilotNode);
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "z-score over 20 candles");
    await click(btn("Generate node code")!);

    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compiling", attempt: 1 });
    await s.progress({ event: "bad_source", attempt: 1 });
    await s.progress({ event: "compiled", attempt: 2, type: "custom_zscore" });

    expect(trailLines("live-trail").map((l) => l.textContent)).toEqual([
      "attempt 1: calling the model…",
      "attempt 1: compiling…",
      "attempt 1: reply was not valid node source",
      "attempt 2: compiled OK (custom_zscore)",
    ]);
    // 色调按事件类型给（不嗅探行文本）：解析失败红，编译通过绿
    expect(trailLines("live-trail")[2].className).toContain("text-loom-red");
    expect(trailLines("live-trail")[3].className).toContain("text-loom-green");
    // 还没 done：源码没落地，更没注册
    expect(sourceBox().value).toBe("");
    expect(mocks.registerCustomNode).not.toHaveBeenCalled();
  });

  it("swaps the live trail for the authoritative repair trail on done", async () => {
    const s = controllableStream<NodeDraftResult>(mocks.streamCopilotNode);
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "z-score over 20 candles");
    await click(btn("Generate node code")!);
    await s.progress({ event: "attempt", attempt: 1 });
    expect(q("live-trail")).toBeTruthy();

    await s.done(DRAFT);
    await waitFor(() => expect(q("repair-trail")).toBeTruthy());

    expect(q("live-trail")).toBeNull();
    const lines = trailLines("repair-trail");
    expect(lines.length).toBe(2);
    // 后端的两句判词各归各色：拒绝红、接受绿（灰=中性一步，那才是漏判的样子）
    expect(lines[0].textContent).toContain("sandbox rejected");
    expect(lines[0].className).toContain("text-loom-red");
    expect(lines[1].textContent).toContain("sandbox accepted node 'custom_zscore'");
    expect(lines[1].className).toContain("text-loom-green");
    expect(lines[1].className).not.toContain("text-slate-400");
  });

  it("lands the drafted source in an editable editor and names the drafted type/category", async () => {
    await draft();

    expect(sourceBox().value).toBe(SOURCE);
    expect(sourceBox().hasAttribute("readonly")).toBe(false);
    expect(sourceBox().getAttribute("spellcheck")).toBe("false");
    expect(q("node-draft-meta")?.textContent).toContain("custom_zscore");
    expect(q("node-draft-meta")?.textContent).toContain("indicator");
    // 起草不注册：节点库这一刻还没被碰过
    expect(mocks.registerCustomNode).not.toHaveBeenCalled();
    expect(registered).toEqual([]);
  });

  it("keeps the accumulated live trail when the drafting stream fails", async () => {
    const s = controllableStream<NodeDraftResult>(mocks.streamCopilotNode);
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "z-score over 20 candles");
    await click(btn("Generate node code")!);
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compile_failed", attempt: 1, detail: "[SANDBOX] no imports" });
    await s.error(Object.assign(new Error("HTTP 503"),
      { body: JSON.stringify({ detail: { error: "llm_connection_failed", message: "no route" } }) }));

    await waitFor(() => expect(q("node-author-error")).toBeTruthy());
    expect(q("node-author-error")!.textContent).toContain("[llm_connection_failed]");
    expect(q("node-author-error")!.textContent).toContain("no route");
    // 过程没有随失败一起蒸发
    expect(trailLines("live-trail").length).toBe(2);
    expect(trailLines("live-trail")[1].textContent).toContain("[SANDBOX] no imports");
  });

  it("names the model from the runtime-mode context, like the Copilot panel", async () => {
    const s = controllableStream<NodeDraftResult>(mocks.streamCopilotNode);
    render(panelInContext({ llmMode: "live", copilotModel: "xopglm52" }));
    await typeInto(q("node-nl") as HTMLTextAreaElement, "z-score");
    await click(btn("Generate node code")!);
    await s.progress({ event: "attempt", attempt: 1 });

    expect(container!.querySelector("[data-testid='copilot-model-chip']")?.textContent)
      .toContain("GLM-5.2");
    expect(trailLines("live-trail")[0].textContent).toBe("attempt 1: calling the model GLM-5.2…");
  });

  it("shows the 离线回放 provenance chip when the backend reports no model", () => {
    render(panelInContext({ llmMode: "offline", copilotModel: null }));

    expect(container!.querySelector("[data-testid='copilot-mode-chip']")?.textContent)
      .toContain("Offline replay");
  });
});

describe("NodeAuthorPanel · 注册", () => {
  it("posts the EDITED source, not the drafted one", async () => {
    await draft();
    const edited = `${SOURCE}\n# author's own fix`;
    await typeInto(sourceBox(), edited);
    await click(btn("Register")!);

    await waitFor(() => expect(mocks.registerCustomNode).toHaveBeenCalledTimes(1));
    expect(mocks.registerCustomNode).toHaveBeenCalledWith(edited);
    expect(mocks.registerCustomNode).not.toHaveBeenCalledWith(SOURCE);
  });

  it("drops the drafted type/category once the source is edited (it described the old source)", async () => {
    await draft();
    expect(q("node-draft-meta")).toBeTruthy();

    await typeInto(sourceBox(), `${SOURCE}\n# edited`);

    expect(q("node-draft-meta")).toBeNull();
  });

  it("confirms with the type and category the REGISTER call returned", async () => {
    await draft();
    mocks.registerCustomNode.mockResolvedValueOnce({ type: "custom_zscore_v2", category: "signal" });
    await click(btn("Register")!);

    await waitFor(() => expect(q("node-registered")).toBeTruthy());
    expect(q("node-registered")!.textContent).toContain("Registered");
    expect(q("node-registered")!.textContent).toContain("custom_zscore_v2");
    expect(q("node-registered")!.textContent).toContain("signal");
    // 调色板刷新的回调拿到的是同一对（Studio 据此重拉 /api/nodes）
    expect(registered).toEqual([{ type: "custom_zscore_v2", category: "signal" }]);
  });

  it("waits for the node-library refetch to land before claiming registered", async () => {
    const gate = deferred<void>();
    render(createElement(NodeAuthorPanel, { onRegistered: () => gate.promise }));
    await typeInto(sourceBox(), SOURCE);
    await click(btn("Register")!);

    await waitFor(() => expect(mocks.registerCustomNode).toHaveBeenCalled());
    expect(q("node-registered")).toBeNull();          // 刷新还没落地 → 不报喜
    expect(btn("Registering…")).toBeTruthy();

    await act(async () => { gate.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(q("node-registered")).toBeTruthy());
  });

  it("registers hand-pasted source with no generation at all", async () => {
    render(panel());
    expect(btn("Register")!.hasAttribute("disabled")).toBe(true);   // 空编辑器不给注册

    await typeInto(sourceBox(), SOURCE);
    expect(btn("Register")!.hasAttribute("disabled")).toBe(false);
    await click(btn("Register")!);

    await waitFor(() => expect(q("node-registered")).toBeTruthy());
    expect(mocks.registerCustomNode).toHaveBeenCalledWith(SOURCE);
    expect(mocks.streamCopilotNode).not.toHaveBeenCalled();
    expect(q("repair-trail")).toBeNull();
  });
});

describe("NodeAuthorPanel · 沙箱拒绝", () => {
  it("renders the reason code, the message and the line number, all at once", async () => {
    await draft();
    mocks.registerCustomNode.mockRejectedValueOnce(rejection422({
      reason: "forbidden_import",
      message: "import is not allowed in sandboxed node source",
      lineno: 3,
    }));
    await click(btn("Register")!);

    await waitFor(() => expect(q("sandbox-rejection")).toBeTruthy());
    const box = q("sandbox-rejection")!;
    expect(box.textContent).toContain("forbidden_import");
    expect(box.textContent).toContain("import is not allowed in sandboxed node source");
    expect(q("sandbox-lineno")!.textContent).toContain("3");
    // 判词不是崩溃：没有假装注册成功，源码原样留在编辑器里等作者改
    expect(q("node-registered")).toBeNull();
    expect(registered).toEqual([]);
    expect(sourceBox().value).toBe(SOURCE);
  });

  it("omits the line chip when the sandbox could not locate a line (never invents one)", async () => {
    render(panel());
    await typeInto(sourceBox(), SOURCE);
    mocks.registerCustomNode.mockRejectedValueOnce(rejection422({
      reason: "exec_error", message: "name 'np' is not defined", lineno: null,
    }));
    await click(btn("Register")!);

    await waitFor(() => expect(q("sandbox-rejection")).toBeTruthy());
    expect(q("sandbox-reason")!.textContent).toContain("exec_error");
    expect(q("sandbox-lineno")).toBeNull();
  });

  it("shows a plain error (not a sandbox verdict) when the server fails another way", async () => {
    render(panel());
    await typeInto(sourceBox(), SOURCE);
    mocks.registerCustomNode.mockRejectedValueOnce(
      Object.assign(new Error("HTTP 500"), { status: 500, body: "boom" }));
    await click(btn("Register")!);

    await waitFor(() => expect(q("node-author-error")).toBeTruthy());
    expect(q("node-author-error")!.textContent).toContain("boom");
    expect(q("sandbox-rejection")).toBeNull();
  });

  it("clears a previous rejection when the retry succeeds", async () => {
    render(panel());
    await typeInto(sourceBox(), SOURCE);
    mocks.registerCustomNode.mockRejectedValueOnce(rejection422({
      reason: "forbidden_import", message: "no imports", lineno: 1 }));
    await click(btn("Register")!);
    await waitFor(() => expect(q("sandbox-rejection")).toBeTruthy());

    await typeInto(sourceBox(), `${SOURCE}\n# fixed`);
    await click(btn("Register")!);

    await waitFor(() => expect(q("node-registered")).toBeTruthy());
    expect(q("sandbox-rejection")).toBeNull();
  });
});

describe("NodeAuthorPanel · 会话作用域与双语", () => {
  it("keeps the session-scope warning visible before and after a registration", async () => {
    render(panel());
    expect(q("node-session-scope")!.textContent).toContain(
      "registered inside the running server process and are lost on restart");

    await typeInto(sourceBox(), SOURCE);
    await click(btn("Register")!);
    await waitFor(() => expect(q("node-registered")).toBeTruthy());

    expect(q("node-session-scope")!.textContent).toContain("lost on restart");
  });

  it("writes the panel in Chinese when the UI language is zh", async () => {
    setLang("zh");
    await draft();

    expect(q("node-session-scope")!.textContent)
      .toContain("自定义节点注册在当前服务进程内，重启后失效——请自行保存源码");
    expect(container!.textContent).toContain("自定义节点作者");
    expect(container!.textContent).toContain("节点源码");
    expect(btn("注册")).toBeTruthy();
    expect(trailLines("repair-trail").length).toBe(2);
  });

  it("writes the sandbox verdict labels in Chinese too", async () => {
    setLang("zh");
    render(panel());
    await typeInto(sourceBox(), SOURCE);
    mocks.registerCustomNode.mockRejectedValueOnce(rejection422({
      reason: "forbidden_call", message: "eval() is not allowed", lineno: 7 }));
    await click(btn("注册")!);

    await waitFor(() => expect(q("sandbox-rejection")).toBeTruthy());
    expect(q("sandbox-rejection")!.textContent).toContain("沙箱拒绝了这段源码");
    expect(q("sandbox-reason")!.textContent).toContain("原因码: forbidden_call");
    expect(q("sandbox-lineno")!.textContent).toContain("行 7");
    // reason 码是机器可读的稳定契约——照抄，不翻译
    expect(q("sandbox-reason")!.textContent).toContain("forbidden_call");
  });
});

// ── 审计 W3：nl 最短长度守卫（镜像后端 CopilotNodeIn.nl 的 min_length=3）与
//    pydantic 数组形 422 的可读渲染（errText 复用 api.ts 同一份数组拆解）──
describe("NodeAuthorPanel · nl 最短长度守卫（审计 W3）", () => {
  it("disables drafting for a 1–2 char prompt and says why (the backend minimum)", async () => {
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "ab");
    const draftBtn = q("draft-node") as HTMLButtonElement;
    expect(draftBtn.disabled).toBe(true);
    expect(q("node-nl-too-short")).toBeTruthy();
    expect(container!.textContent).toContain("at least 3 characters");
    await click(draftBtn);
    expect(mocks.streamCopilotNode).not.toHaveBeenCalled();
  });

  it("stays quiet for empty input and enables the button at 3 chars", async () => {
    render(panel());
    expect(q("node-nl-too-short")).toBeNull();      // 全空不指责
    expect((q("draft-node") as HTMLButtonElement).disabled).toBe(true);
    await typeInto(q("node-nl") as HTMLTextAreaElement, "abc");
    expect(q("node-nl-too-short")).toBeNull();
    expect((q("draft-node") as HTMLButtonElement).disabled).toBe(false);
  });

  // review SHOULD-FIX 6：镜像的是 pydantic 的**原始语义**——min_length 数原始串
  // （不 strip），全空白由 _reject_blank 拒。"ab "（3 个原始字符）后端收，前端就
  // 得放行，且**原样**发送（后端校验器刻意不规范化：回放 key 嵌整份 request）。
  it("mirrors the raw semantics: 'ab ' (3 raw chars) passes and is sent UNTRIMMED", async () => {
    mocks.streamCopilotNode.mockResolvedValueOnce(DRAFT);
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "ab ");
    expect(q("node-nl-too-short")).toBeNull();
    const draftBtn = q("draft-node") as HTMLButtonElement;
    expect(draftBtn.disabled).toBe(false);
    await click(draftBtn);
    await waitFor(() => expect(mocks.streamCopilotNode).toHaveBeenCalled());
    expect(mocks.streamCopilotNode.mock.calls[0][0]).toBe("ab ");   // 原样，不 trim
  });

  it("blocks an all-whitespace prompt of any length (the backend's _reject_blank)", async () => {
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "    ");    // 4 个空格：长度够，内容空
    expect(q("node-nl-too-short")).toBeTruthy();
    const draftBtn = q("draft-node") as HTMLButtonElement;
    expect(draftBtn.disabled).toBe(true);
    await click(draftBtn);
    expect(mocks.streamCopilotNode).not.toHaveBeenCalled();
  });

  it("mirrors the backend max_length=4000 as the textarea's maxLength", () => {
    render(panel());
    expect((q("node-nl") as HTMLTextAreaElement).maxLength).toBe(4000);
  });

  it("localizes the min-length hint in zh", async () => {
    setLang("zh");
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "涨");
    expect(q("node-nl-too-short")?.textContent).toContain("至少 3 个字符");
  });

  it("renders a pydantic array-form 422 as readable text, not a raw JSON blob", async () => {
    const s = controllableStream<NodeDraftResult>(mocks.streamCopilotNode);
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "abc");
    await click(q("draft-node")!);
    await s.error(Object.assign(new Error("HTTP 422"), {
      status: 422,
      body: JSON.stringify({ detail: [{ type: "string_too_short", loc: ["body", "nl"],
        msg: "String should have at least 3 characters", input: "ab" }] }),
    }));
    await waitFor(() => expect(q("node-author-error")?.textContent)
      .toBe("String should have at least 3 characters"));
    // 原始校验数组的机器字段不该上屏
    expect(q("node-author-error")!.textContent).not.toContain("string_too_short");
    expect(q("node-author-error")!.textContent).not.toContain("loc");
  });
});

// ── missing-UI W1：起草可取消（S2）· 注册后的移除 = fix-and-replace 入口（S4）──
describe("NodeAuthorPanel · 取消与移除（missing-UI W1）", () => {
  it("cancel mid-draft pins the trail, notes the cancellation, applies nothing", async () => {
    const s = controllableStream<NodeDraftResult>(mocks.streamCopilotNode);
    render(panel());
    await typeInto(q("node-nl") as HTMLTextAreaElement, "z-score over 20 candles");
    await click(q("draft-node")!);
    await s.progress({ event: "attempt", attempt: 1 });
    await s.progress({ event: "compiling", attempt: 1 });

    await click(q("draft-cancel")!);

    // 诚实取消行 + 已播的两行钉住（fold 4：与 Copilot 面板同一句实话，同一个词条）
    expect(q("node-author-cancelled")!.textContent)
      .toContain("Cancelled — the server still finishes this generation (live mode keeps spending quota); nothing is applied");
    expect(trailLines("live-trail").length).toBe(2);
    // 忙锁已解：起草键回位、可再点
    expect(q("draft-cancel")).toBeNull();
    expect((q("draft-node") as HTMLButtonElement).disabled).toBe(false);

    // 迟到的进度不画行；迟到的 done 不落编辑器
    await s.progress({ event: "compiled", attempt: 1, type: "custom_zscore" });
    expect(trailLines("live-trail").length).toBe(2);
    await s.done(DRAFT);
    expect(sourceBox().value).toBe("");
    expect(q("node-draft-meta")).toBeNull();
  });

  it("register success card offers removal; removing re-opens the same type for registration", async () => {
    const removed: string[] = [];
    render(createElement(NodeAuthorPanel, {
      onRegistered: () => {},
      onRemove: (type: string) => { removed.push(type); return true; } }));
    await typeInto(sourceBox(), SOURCE);
    await click(btn("Register")!);
    await waitFor(() => expect(q("node-registered")).toBeTruthy());
    expect(q("unregister-node")).toBeTruthy();

    await click(q("unregister-node")!);
    await waitFor(() => expect(q("node-registered")).toBeNull());
    expect(removed).toEqual(["custom_zscore"]);
    // fix-and-replace：源码原地保留，同 type 直接可再注册（后端已注销这个 type）
    expect(sourceBox().value).toBe(SOURCE);
    expect(btn("Register")!.hasAttribute("disabled")).toBe(false);
    mocks.registerCustomNode.mockClear();
    await click(btn("Register")!);
    await waitFor(() => expect(q("node-registered")).toBeTruthy());
    expect(mocks.registerCustomNode).toHaveBeenCalledWith(SOURCE);
  });

  it("keeps the success card when removal is declined (confirm cancelled / delete failed)", async () => {
    render(createElement(NodeAuthorPanel, { onRegistered: () => {}, onRemove: () => false }));
    await typeInto(sourceBox(), SOURCE);
    await click(btn("Register")!);
    await waitFor(() => expect(q("node-registered")).toBeTruthy());

    await click(q("unregister-node")!);
    await act(async () => { await Promise.resolve(); });
    expect(q("node-registered")).toBeTruthy();
  });
});
