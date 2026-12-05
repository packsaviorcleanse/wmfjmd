// free signals: https://194-242-56-10.sslip.io/m/gh
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import App from "../../App";
import { setRuntimeMode } from "../api";
import { setLang } from "../i18n";

vi.mock("../../pages/Studio", () => ({ default: () => createElement("div", null, "studio page") }));
vi.mock("../../pages/Backtest", () => ({ default: () => createElement("div", null, "backtest page") }));
vi.mock("../../pages/Terminal", () => ({ default: () => createElement("div", null, "terminal page") }));
vi.mock("../../pages/Eval", () => ({ default: () => createElement("div", null, "eval page") }));
// LiveDesk 桩消费运行模式 context：验证 App 是 provider、头部切换能到达已挂载页面。
// copilotModel 三态一并打印（unknown=undefined / none=null / 模型 id）——Copilot 出处
// 徽章读的就是它，来源必须是 App 手里的后端响应，而不是页面自拉 /api/status。
vi.mock("../../pages/LiveDesk", async () => {
  const { useRuntimeMode } = await import("../runtimeModeContext");
  return {
    default: () => {
      const { llmMode, copilotModel } = useRuntimeMode();
      const copilot = copilotModel === undefined ? "unknown" : copilotModel ?? "none";
      return createElement("div", null,
        `live desk page mode=${llmMode ?? "?"} copilot=${copilot}`);
    },
  };
});

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function render(el: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
}

async function waitFor(assertion: () => void) {
  const deadline = Date.now() + 1000;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    await act(async () => { await Promise.resolve(); });
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  throw lastError;
}

beforeEach(() => {
  localStorage.clear();
  location.hash = "#/studio";
  setLang("en");
});

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe("runtime mode API", () => {
  it("posts the requested mode and returns the refreshed backend status", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      json({ llm_mode: "live", model: "astron-code-latest" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await setRuntimeMode("live");

    expect(result).toEqual({ llm_mode: "live", model: "astron-code-latest" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/runtime-mode");
    expect(init).toMatchObject({ method: "POST" });
    expect(JSON.parse(String(init?.body))).toEqual({ mode: "live" });
  });
});

describe("App runtime mode switcher", () => {
  it("opens the Agent Desk by default and leaves live quota idle until the user starts it", async () => {
    location.hash = "";
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/status") {
        return json({ llm_mode: "live", model: "astron-code-latest" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));

    await waitFor(() => expect(container!.textContent).toContain("live desk page"));
    expect(container!.textContent).toContain("Agent Desk");
    expect(container!.textContent).toContain("LLM Configured");
    expect(container!.textContent).toContain("Reachability not yet verified");
    expect(container!.textContent).not.toContain("LLM Online");
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/live",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("uses live as the first-entry default when no runtime preference exists", async () => {
    location.hash = "#/live";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/status") {
        return json({ llm_mode: "offline", model: "spark-x1", copilot_model: null });
      }
      if (String(input) === "/api/runtime-mode" && init?.method === "POST") {
        return json({ llm_mode: "live", model: "astron-code-latest", copilot_model: "xopglm52" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));

    await waitFor(() => expect(container!.textContent).toContain("mode=live copilot=xopglm52"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/runtime-mode",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ mode: "live" }) }),
    );
    // Defaulting does not claim to be an explicit user choice. A later explicit toggle owns persistence.
    expect(localStorage.getItem("alphaloom.runtime-mode")).toBeNull();
  });

  it("switches from offline to live from the header", async () => {
    localStorage.setItem("alphaloom.runtime-mode", "offline");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/status") {
        return json({ llm_mode: "offline", model: "spark-x1" });
      }
      if (String(input) === "/api/runtime-mode" && init?.method === "POST") {
        return json({ llm_mode: "live", model: "astron-code-latest" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));
    await waitFor(() => expect(container!.textContent?.toLowerCase()).toContain("offline"));

    const liveButton = Array.from(container!.querySelectorAll("button"))
      .find((button) => button.textContent?.toLowerCase().includes("live"));
    expect(liveButton).toBeTruthy();

    await act(async () => {
      liveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(container!.textContent?.toLowerCase()).toContain("live"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/runtime-mode",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ mode: "live" }) }),
    );
    expect(localStorage.getItem("alphaloom.runtime-mode")).toBe("live");
  });

  it("clears a failed live-mode error when the user returns to offline", async () => {
    localStorage.setItem("alphaloom.runtime-mode", "offline");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/status") {
        return json({ llm_mode: "offline", model: "spark-x1" });
      }
      if (String(input) === "/api/runtime-mode" && init?.method === "POST") {
        return json({ detail: "live mode requires LLM_BASE_URL" }, 422);
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));
    await waitFor(() => expect(container!.textContent?.toLowerCase()).toContain("offline"));

    const buttons = () => Array.from(container!.querySelectorAll("button"));
    const liveButton = () => buttons()
      .find((button) => button.textContent?.toLowerCase().includes("live"));
    const offlineButton = () => buttons()
      .find((button) => button.textContent?.toLowerCase().includes("offline"));

    await act(async () => {
      liveButton()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(container!.textContent).toContain("LLM_BASE_URL"));

    await act(async () => {
      offlineButton()!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(container!.textContent).not.toContain("LLM_BASE_URL"));
  });

  it("provides the runtime mode to mounted pages via context — a header switch reaches the open desk", async () => {
    // Round 2 审计 major：LiveDesk 挂载时 getStatus 一次就再不更新，头部
    // 离线→实时切换后桌面徽章/预检举着旧牌子。App 现在是 context provider。
    location.hash = "#/live";
    localStorage.setItem("alphaloom.runtime-mode", "offline");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/status") {
        return json({ llm_mode: "offline", model: "spark-x1" });
      }
      if (String(input) === "/api/runtime-mode" && init?.method === "POST") {
        return json({ llm_mode: "live", model: "astron-code-latest" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));
    await waitFor(() => expect(container!.textContent).toContain("live desk page mode=offline"));

    const liveButton = Array.from(container!.querySelectorAll("button"))
      .find((button) => button.textContent?.toLowerCase().includes("live"));
    await act(async () => {
      liveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 页面未 remount（路由没变），mode 仍随头部切换更新——context 生效
    await waitFor(() => expect(container!.textContent).toContain("live desk page mode=live"));
  });

  it("carries copilot_model into the context from the status fetch and from every switch", async () => {
    // Copilot 出处徽章的唯一供源：App 手里的后端响应。/api/status 与 POST
    // /api/runtime-mode 都带 copilot_model，切换后立刻下发——消费方不自拉、不陈旧。
    location.hash = "#/live";
    localStorage.setItem("alphaloom.runtime-mode", "offline");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/status") {
        return json({ llm_mode: "offline", model: "spark-x1", copilot_model: null });
      }
      if (String(input) === "/api/runtime-mode" && init?.method === "POST") {
        return json({ llm_mode: "live", model: "xopglm52", copilot_model: "xopglm52" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));
    // offline 回放：后端明确说没有模型（null → "none"，不是"未知"）
    await waitFor(() =>
      expect(container!.textContent).toContain("mode=offline copilot=none"));

    const liveButton = Array.from(container!.querySelectorAll("button"))
      .find((button) => button.textContent?.toLowerCase().includes("live"));
    await act(async () => {
      liveButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    // 切换响应里的模型 id 直接到位，没有第二次 /api/status
    await waitFor(() =>
      expect(container!.textContent).toContain("mode=live copilot=xopglm52"));
    expect(fetchMock.mock.calls.filter((c) => String(c[0]) === "/api/status").length).toBe(1);
  });

  it("routes to the Agent Desk from the header", async () => {
    localStorage.setItem("alphaloom.runtime-mode", "offline");
    const fetchMock = vi.fn(async () => json({ llm_mode: "offline", model: "spark-x1" }));
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));
    await waitFor(() => expect(container!.textContent?.toLowerCase()).toContain("studio"));

    const liveDeskTab = Array.from(container!.querySelectorAll("a"))
      .find((link) => link.textContent?.toLowerCase().includes("agent desk"));
    expect(liveDeskTab).toBeTruthy();

    await act(async () => {
      location.hash = "#/live";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
    });

    await waitFor(() => expect(container!.textContent).toContain("live desk page"));
  });

  it("exposes five primary product blocks plus secondary connections and routes to Backtest Lab", async () => {
    localStorage.setItem("alphaloom.runtime-mode", "offline");
    const fetchMock = vi.fn(async () => json({ llm_mode: "offline", model: "spark-x1" }));
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(App));
    await waitFor(() => expect(container!.textContent?.toLowerCase()).toContain("studio"));

    const navText = Array.from(container!.querySelectorAll(".al-primary-nav a"))
      .map((link) => link.textContent?.trim());
    expect(navText).toEqual(["Agent Desk", "Blueprint Studio", "Backtest Lab", "Eval Lab", "Evidence"]);
    expect(container!.querySelector(".al-secondary-nav a")?.textContent?.trim()).toBe("Connections");

    await act(async () => {
      location.hash = "#/backtest";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
    });

    await waitFor(() => expect(container!.textContent).toContain("backtest page"));
  });
});
