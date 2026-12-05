// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/CitationChips.test.tsx —— T6：引用可打开。
// 这一件是 Terminal / Copilot / Agent Desk 三处引用 chip 的**唯一**实现，所以锁在
// 这里的行为就是三处的行为：不点不取（渲染零请求）、点了取的是 chip 自己携带的
// doc_id、原文就地摊开、陈旧引用如实说"未找到"、连点两下的迟到响应不许串台。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import CitationChips from "../CitationChips";
import { setLang } from "../../lib/i18n";
import { getKnowledgeDoc } from "../../lib/api";

vi.mock("../../lib/api", () => ({
  getKnowledgeDoc: vi.fn(async (id: string) => ({ id, title: id, text: "" })),
}));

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
    await act(async () => { await Promise.resolve(); });
    try { assertion(); return; } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  throw lastError;
}

function chips(view: HTMLDivElement): HTMLButtonElement[] {
  return Array.from(view.querySelectorAll<HTMLButtonElement>("[data-testid='citation-chip']"));
}

async function click(el: HTMLElement) {
  await act(async () => { el.click(); await Promise.resolve(); });
}

const CITATIONS = [
  "grid: 网格交易在参考价上下按固定价格间隔布置一梯队买卖挂单。",
  "dca: Dollar-cost averaging spreads entries across time.",
];

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.mocked(getKnowledgeDoc).mockReset();
  vi.mocked(getKnowledgeDoc).mockImplementation(async (id: string) => ({ id, title: id, text: "" }));
  setLang("zh");
});

describe("CitationChips", () => {
  it("renders chips with the caller's own class string, plus interactivity (title/aria), and fetches nothing until clicked", async () => {
    const view = render(createElement(CitationChips, {
      citations: CITATIONS,
      chipClassName: "px-1.5 py-0.5 rounded bg-loom-violet/20 text-loom-violet text-xs font-mono",
    }));

    const [first, second] = chips(view);
    // 样式不许被这次改动重写——调用方传进来的 class 串必须原样在身上。
    expect(first.className).toContain("bg-loom-violet/20");
    expect(first.className).toContain("text-xs");
    expect(first.className).toContain("cursor-pointer");
    expect(first.tagName).toBe("BUTTON");
    expect(first.getAttribute("title")).toBe(CITATIONS[0]);
    expect(first.getAttribute("aria-expanded")).toBe("false");
    expect(first.getAttribute("aria-label")).toContain("grid");
    expect(second.dataset.docId).toBe("dca");
    // 懒到底：渲染一行引用不该产生任何网络请求。
    expect(getKnowledgeDoc).not.toHaveBeenCalled();
    expect(view.querySelector("[data-testid='knowledge-doc-pane']")).toBeNull();
  });

  it("click fetches the chip's own doc id and shows the source text inline", async () => {
    vi.mocked(getKnowledgeDoc).mockResolvedValue({
      id: "dca", title: "DCA — Mechanics", text: "Dollar-cost averaging buys a fixed amount…",
    });
    const view = render(createElement(CitationChips, {
      citations: CITATIONS, chipClassName: "chip",
    }));

    await click(chips(view)[1]);
    await waitFor(() => expect(view.textContent).toContain("Dollar-cost averaging buys a fixed amount"));
    // 取的是 chip 自己携带的 doc_id（引用文本冒号前那一段），不是第一条、不是整串。
    expect(getKnowledgeDoc).toHaveBeenCalledTimes(1);
    expect(getKnowledgeDoc).toHaveBeenCalledWith("dca");
    expect(view.textContent).toContain("DCA — Mechanics");
    expect(chips(view)[1].getAttribute("aria-expanded")).toBe("true");
  });

  it("clicking the open chip again collapses the reader", async () => {
    vi.mocked(getKnowledgeDoc).mockResolvedValue({ id: "grid", title: "Grid", text: "ladder of orders" });
    const view = render(createElement(CitationChips, {
      citations: CITATIONS, chipClassName: "chip",
    }));

    await click(chips(view)[0]);
    await waitFor(() => expect(view.textContent).toContain("ladder of orders"));
    await click(chips(view)[0]);
    expect(view.querySelector("[data-testid='knowledge-doc-pane']")).toBeNull();
  });

  it("stale citation (404) gets an honest not-found note, not a blank pane or a raw error", async () => {
    vi.mocked(getKnowledgeDoc).mockRejectedValue(
      Object.assign(new Error("doc not found"), { status: 404 }));
    const view = render(createElement(CitationChips, {
      citations: ["retired_doc: 这份语料已经被换掉了"], chipClassName: "chip",
    }));

    await click(chips(view)[0]);
    await waitFor(() => expect(view.textContent).toContain("未找到该文档"));
    expect(getKnowledgeDoc).toHaveBeenCalledWith("retired_doc");
  });

  it("a real fetch failure reads as a failure (not as a missing document)", async () => {
    setLang("en");
    vi.mocked(getKnowledgeDoc).mockRejectedValue(
      Object.assign(new Error("HTTP 500"), { status: 500 }));
    const view = render(createElement(CitationChips, {
      citations: CITATIONS, chipClassName: "chip",
    }));

    await click(chips(view)[0]);
    await waitFor(() => expect(view.textContent).toContain("Failed to load the document"));
    expect(view.textContent).toContain("HTTP 500");
    expect(view.textContent).not.toContain("no longer in the corpus");
  });

  it("a citation carrying no usable doc id says so instead of requesting an empty id", async () => {
    const view = render(createElement(CitationChips, {
      citations: [": 片段没有出处"], chipClassName: "chip",
    }));

    await click(chips(view)[0]);
    await waitFor(() => expect(view.textContent).toContain("未找到该文档"));
    expect(getKnowledgeDoc).not.toHaveBeenCalled();
  });

  it("latest-wins: a slow first doc cannot overwrite the doc opened after it", async () => {
    let releaseGrid: ((d: { id: string; title: string; text: string }) => void) | undefined;
    vi.mocked(getKnowledgeDoc).mockImplementation((id: string) => id === "grid"
      ? new Promise((res) => { releaseGrid = res; })
      : Promise.resolve({ id, title: "DCA", text: "DCA-BODY" }));
    const view = render(createElement(CitationChips, {
      citations: CITATIONS, chipClassName: "chip",
    }));

    await click(chips(view)[0]);            // grid：挂起
    await click(chips(view)[1]);            // dca：立刻落地
    await waitFor(() => expect(view.textContent).toContain("DCA-BODY"));

    releaseGrid?.({ id: "grid", title: "Grid", text: "GRID-BODY" });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(view.textContent).toContain("DCA-BODY");
    expect(view.textContent).not.toContain("GRID-BODY");
  });
});
