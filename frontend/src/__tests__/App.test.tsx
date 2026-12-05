// frontend/src/__tests__/App.test.tsx —— 审计 W2：头部两处 i18n 收口
//  ① 实时 按钮的悬停提示走词典（此前是裸英文字面量，zh 界面也出英文）；
//  ② document.documentElement.lang 随界面语言同步（index.html 的 lang="zh" 只是
//     首帧占位——EN 界面不再顶着中文文档语言，读屏/翻译启发式按真实语言走）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import App from "../App";
import { setLang } from "../lib/i18n";

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  setRuntimeMode: vi.fn(),
}));
vi.mock("../lib/api", () => ({
  getStatus: mocks.getStatus,
  setRuntimeMode: mocks.setRuntimeMode,
}));
// 五个页面全是 lazy 重货——桩成空组件，本测试只关心 App 头部本身。
vi.mock("../pages/Studio", () => ({ default: () => null }));
vi.mock("../pages/LiveDesk", () => ({ default: () => null }));
vi.mock("../pages/Backtest", () => ({ default: () => null }));
vi.mock("../pages/Terminal", () => ({ default: () => null }));
vi.mock("../pages/Eval", () => ({ default: () => null }));
vi.mock("../pages/Setup", () => ({ default: () => null }));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(createElement(App)); });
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

beforeEach(() => {
  localStorage.clear();
  location.hash = "#/live";
  mocks.getStatus.mockReset();
  mocks.getStatus.mockResolvedValue({ llm_mode: "live", copilot_model: "x1" });
  mocks.setRuntimeMode.mockReset();
  mocks.setRuntimeMode.mockImplementation(async (mode: "offline" | "live" | "none") => ({
    llm_mode: mode, model: mode === "live" ? "x1" : null,
    copilot_model: mode === "live" ? "x1" : null,
  }));
});

const preferMode = (mode: "offline" | "live" | "none") =>
  localStorage.setItem("alphaloom.runtime-mode", mode);

describe("App exact routing and secondary navigation", () => {
  it("renders an honest not-found workspace for an unknown hash", async () => {
    setLang("en");
    location.hash = "#/studio-old";
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("This page is not an AlphaLoom workspace"));
    expect(view.querySelector("h1")?.textContent).toBe("AlphaLoom");
    expect(view.textContent).toContain("will not start an Agent or submit any order");
  });

  it("exposes Connections as a named secondary destination", async () => {
    setLang("en");
    location.hash = "#/setup";
    const view = render();
    await waitFor(() => expect(view.querySelector("h1")?.textContent).toBe("Connections"));
    const link = view.querySelector("a[href='#/setup']") as HTMLAnchorElement;
    expect(link.getAttribute("aria-label")).toBe("Connections");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  it("preserves the selected run when moving between Evidence and Eval Lab", async () => {
    setLang("en");
    location.hash = "#/terminal?run=run%20a%26b";
    const view = render();
    await waitFor(() => expect(view.querySelector("a[aria-label='Eval Lab']")).toBeTruthy());
    const evalLink = view.querySelector("a[aria-label='Eval Lab']") as HTMLAnchorElement;
    expect(evalLink.getAttribute("href")).toBe("#/eval?run=run%20a%26b");
  });
});

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  setLang("zh");
});

const liveButton = (view: HTMLElement) =>
  Array.from(view.querySelectorAll("button"))
    .find((b) => b.textContent === "实时" || b.textContent === "Live");

describe("App header i18n (audit W2)", () => {
  it("localizes the live-mode tooltip in zh and syncs the document language", async () => {
    setLang("zh");
    const view = render();
    await waitFor(() => expect(liveButton(view)).toBeTruthy());
    expect(liveButton(view)!.title).toBe("真实端点——实时调用消耗真实配额");
    expect(document.documentElement.lang).toBe("zh");
    expect(view.textContent).toContain("尚未验证可达性");
    expect(view.textContent).not.toContain("Ready");
  });

  it("keeps the en tooltip byte-identical and flips document.documentElement.lang on switch", async () => {
    setLang("zh");
    const view = render();
    await waitFor(() => expect(liveButton(view)).toBeTruthy());

    // 走真实切换路径：点头部语言组的 EN 按钮，而不是直接 setLang。
    const enBtn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "EN")!;
    act(() => { enBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

    await waitFor(() => {
      expect(liveButton(view)!.title).toBe("real endpoint - live calls burn real quota");
      expect(document.documentElement.lang).toBe("en");
    });
    expect(view.textContent).toContain("Reachability not yet verified");
    expect(view.textContent).not.toContain("LLM Online");
  });
});

// ── missing-UI W2：头部运行芯片的模型身份 ──
// /api/status 一直带着 model（当前实际在服务的模型 id），头部却只举着一句"就绪"
// ——切到实时模式后，屏幕上没有任何地方说得出跑的是哪个模型。三态诚实原样保留，
// 只把副标扩成"就绪 · <模型>"；后端没给模型时逐字回到既有文案。
describe("App header model identity (missing-UI W2)", () => {
  const chip = (view: HTMLElement) =>
    view.querySelector("div[aria-label='运行模式'] > div, div[aria-label='Runtime mode'] > div") as HTMLElement;

  it("appends the live model to the honest unverified sublabel", async () => {
    setLang("zh");
    mocks.getStatus.mockResolvedValue({ llm_mode: "live", model: "x1-plus", copilot_model: "x1-plus" });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("尚未验证可达性 · x1-plus"));
    expect(view.textContent).toContain("LLM 已配置");
    expect(view.textContent).not.toContain("LLM 在线");
    // copilot 与主模型相同 → 不挂多余的悬停说明。
    expect(chip(view).getAttribute("title")).toBeNull();
  });

  it("appends the model in offline mode too, and names a differing copilot model in the chip title", async () => {
    setLang("en");
    preferMode("offline");
    mocks.getStatus.mockResolvedValue({
      llm_mode: "offline", model: "spark-x1", copilot_model: "xopglm52",
    });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("Ready · spark-x1"));
    expect(view.textContent).toContain("Offline Replay");
    await waitFor(() => expect(chip(view).getAttribute("title")).toBe("Copilot model: xopglm52"));
  });

  it("leaves the unverified sublabel model-free when the backend names no model (zh + en)", async () => {
    setLang("zh");
    mocks.getStatus.mockResolvedValue({ llm_mode: "live", model: null, copilot_model: null });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("尚未验证可达性"));
    expect(view.textContent).not.toContain("尚未验证可达性 ·");

    const enBtn = Array.from(view.querySelectorAll("button")).find((b) => b.textContent === "EN")!;
    act(() => { enBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await waitFor(() => expect(view.textContent).toContain("Reachability not yet verified"));
    expect(view.textContent).not.toContain("Reachability not yet verified ·");
  });

  it("labels a real successful provider call as reachable", async () => {
    setLang("en");
    mocks.getStatus.mockResolvedValue({
      llm_mode: "live", model: "x1", copilot_model: "x1",
      llm_reachability: { state: "reachable", checked_at: "2026-08-04T00:00:00Z", error_type: null },
    });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("LLM Reachable"));
    expect(view.textContent).toContain("Last real call succeeded");
  });

  it("labels a real provider failure as unreachable", async () => {
    setLang("en");
    mocks.getStatus.mockResolvedValue({
      llm_mode: "live", model: "x1", copilot_model: "x1",
      llm_reachability: { state: "degraded", checked_at: "2026-08-04T00:00:01Z", error_type: "TimeoutError" },
    });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("LLM Unreachable"));
    expect(view.textContent).toContain("Last real call failed");
    expect(view.querySelector(".al-runtime-status")?.getAttribute("title")).toContain("TimeoutError");
  });

  it("keeps none-mode copy untouched even when a model is present", async () => {
    setLang("zh");
    preferMode("none");
    mocks.getStatus.mockResolvedValue({ llm_mode: "none", model: "spark-x1", copilot_model: null });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("需要配置"));
    // none = 什么都没接上：一个"当前模型"在这里只会是误导。
    expect(view.textContent).not.toContain("spark-x1");
  });
});

// ── 审计 W3：失败的运行模式切换必须在 md+（按钮所在的每个宽度）可见 ──
// 此前错误行是 hidden xl:block——切换按钮 md（768px）起可见，错误却要 1280px 才画，
// 768–1279px 的失败切换（如 live 缺 LLM_* 凭证的 422）完全无声：按钮短暂禁用后
// 弹回，屏幕上没有一个字。现在错误行与按钮同宽可见（紧凑截断 + title 全文）。
describe("App header mode-switch error visibility (audit W3)", () => {
  const modeError = (view: HTMLElement) =>
    Array.from(view.querySelectorAll("span"))
      .find((s) => (s.textContent ?? "").includes("live mode needs LLM_BASE_URL"));

  async function failSwitch(view: HTMLElement) {
    preferMode("offline");
    mocks.getStatus.mockResolvedValue({ llm_mode: "offline", copilot_model: null });
    mocks.setRuntimeMode.mockRejectedValue(Object.assign(
      new Error("HTTP 422"),
      { status: 422, body: JSON.stringify({ detail: "live mode needs LLM_BASE_URL and LLM_API_KEY" }) },
    ));
    await waitFor(() => expect(liveButton(view)).toBeTruthy());
    await act(async () => {
      liveButton(view)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
  }

  it("renders the backend detail without any hidden-below-xl class", async () => {
    setLang("en");
    preferMode("offline");
    mocks.getStatus.mockResolvedValue({ llm_mode: "offline", copilot_model: null });
    const view = render();
    await failSwitch(view);

    await waitFor(() => expect(modeError(view)).toBeTruthy());
    const span = modeError(view)!;
    // 关键断言：不再是 hidden xl:block——md~xl 之间也画（block + 紧凑截断）。
    expect(span.className).not.toContain("hidden");
    expect(span.className).toContain("block");
    expect(span.className).toContain("truncate");
    // 全文进 title：截断行也能悬停读完整理由。
    expect(span.getAttribute("title")).toContain("live mode needs LLM_BASE_URL");
  });
});
