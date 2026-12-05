// frontend/src/components/__tests__/MemoryWorkspace.test.tsx —— T6 记忆与知识工作区。
// 锁的是：懒加载只发一次（收起再展开不重拉）、默认库是后端说的那个、桶过滤是**带
// 参数重取**而不是前端筛、教训行把教训正文当主角并按 ± 着色、空库说的是"反思闭环
// 会在平仓后写入"而不是"没有数据"、统计条按后端 aggregate() 的形状原样呈现、
// 语料清单点开即取全文。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import MemoryWorkspace from "../MemoryWorkspace";
import { setLang } from "../../lib/i18n";
import {
  getExperienceStats, getKnowledgeDoc, listExperienceDbs, listExperienceLessons, listKnowledgeDocs,
} from "../../lib/api";

vi.mock("../../lib/api", () => ({
  listExperienceDbs: vi.fn(async () => ({ dbs: [] as unknown[] })),
  listExperienceLessons: vi.fn(async () => ({ lessons: [] as unknown[] })),
  getExperienceStats: vi.fn(async () => ({})),
  listKnowledgeDocs: vi.fn(async () => ({ docs: [] as unknown[] })),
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

function button(view: HTMLDivElement, label: string): HTMLButtonElement {
  const found = Array.from(view.querySelectorAll("button"))
    .find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`no button labelled ${label}; saw: ${
    Array.from(view.querySelectorAll("button")).map((b) => b.textContent?.trim()).join(" | ")}`);
  return found as HTMLButtonElement;
}

async function click(el: HTMLElement) {
  await act(async () => { el.click(); await Promise.resolve(); });
}

/** 展开工作区（默认折叠 = 懒加载的触发点）。 */
async function expand(view: HTMLDivElement) {
  await click(button(view, "展开"));
}

// 后端真发的形状（review FOLD C/D）：默认库 id 是 "experience" 且**排在最前**
// （没有标志位），其余是蓝图里钉过路径的库。.bak 文件从不会被发现——用它当夹具
// 等于替后端宣称一个不存在的能力。
const DBS = [
  { id: "experience", file: "data/experience.sqlite", lessons: 12 },
  { id: "augur_reflective_xp", file: "data/augur_reflective_xp.sqlite", lessons: 3 },
];

// 审计 C：`outcome: "loss"` 是一个**没有任何库会发**的编造词元（真实值域是
// pred_hit/pred_miss 与四象限那四个）——用它当夹具等于替后端宣称一个不存在的词表。
// 换成 reasonable_but_wrong（data/experience.sqlite 里真实存在的招牌象限）。
const LESSONS = [
  { bucket: "trend_up", trade_key: "t-2", ts: 1_700_000_060_000, outcome: "pred_hit",
    pnl: 8.25, lesson: "趋势延续时不要在第一根回调棒就止盈。", pred_dir: "bullish" },
  { bucket: "range", trade_key: "t-1", ts: 1_700_000_000_000, outcome: "reasonable_but_wrong",
    pnl: -3.5, lesson: "震荡市里追突破，被双向打脸。", config_summary: "ema=20 atr=14" },
];

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.mocked(listExperienceDbs).mockReset();
  vi.mocked(listExperienceDbs).mockImplementation(async () => ({ dbs: [] }));
  vi.mocked(listExperienceLessons).mockReset();
  vi.mocked(listExperienceLessons).mockImplementation(async () => ({ lessons: [] }));
  vi.mocked(getExperienceStats).mockReset();
  vi.mocked(getExperienceStats).mockImplementation(async () => ({}));
  vi.mocked(listKnowledgeDocs).mockReset();
  vi.mocked(listKnowledgeDocs).mockImplementation(async () => ({ docs: [] }));
  vi.mocked(getKnowledgeDoc).mockReset();
  vi.mocked(getKnowledgeDoc).mockImplementation(async (id: string) => ({ id, title: id, text: "" }));
  setLang("zh");
});

describe("MemoryWorkspace — 经验库 browser", () => {
  it("lazy-loads on first expand only: collapsing and reopening does not refetch", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    const view = render(createElement(MemoryWorkspace));

    // 折叠态：一发请求都不许发。
    expect(listExperienceDbs).not.toHaveBeenCalled();
    expect(listExperienceLessons).not.toHaveBeenCalled();

    await expand(view);
    await waitFor(() => expect(listExperienceDbs).toHaveBeenCalledTimes(1));

    await click(button(view, "收起"));
    await expand(view);
    await act(async () => { await Promise.resolve(); });
    expect(listExperienceDbs).toHaveBeenCalledTimes(1);
  });

  it("shows every store with its lesson count and selects the list-leading default store", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.textContent).toContain("data/experience.sqlite"));
    expect(view.textContent).toContain("教训 12");
    expect(view.textContent).toContain("data/augur_reflective_xp.sqlite");
    expect(view.textContent).toContain("教训 3");
    expect(view.querySelector("select")!.value).toBe("experience");
    // 默认库即首取的那个库——教训与统计都按它拉。
    expect(listExperienceLessons).toHaveBeenCalledWith(
      { db: "experience", bucket: undefined, limit: 200 });
    expect(getExperienceStats).toHaveBeenCalledWith("experience");
  });

  it("switching stores refetches that store's lessons and stats", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await waitFor(() => expect(view.querySelector("select")!.value).toBe("experience"));

    const select = view.querySelector("select")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype, "value")!.set!;
      setter.call(select, "augur_reflective_xp");
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    await waitFor(() => expect(listExperienceLessons).toHaveBeenCalledWith(
      { db: "augur_reflective_xp", bucket: undefined, limit: 200 }));
    expect(getExperienceStats).toHaveBeenCalledWith("augur_reflective_xp");
  });

  it("bucket filter refetches with the bucket param (filtering is the store's job)", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: LESSONS });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await waitFor(() => expect(view.textContent).toContain("震荡市里追突破"));

    await click(button(view, "trend_up"));
    await waitFor(() => expect(listExperienceLessons).toHaveBeenCalledWith(
      { db: "experience", bucket: "trend_up", limit: 200 }));

    // 回到"全部"：桶参数被撤下，而不是发一个 bucket="" 出门。
    await click(button(view, "全部"));
    await waitFor(() => expect(vi.mocked(listExperienceLessons).mock.calls.at(-1)).toEqual([
      { db: "experience", bucket: undefined, limit: 200 }]));
  });

  it("renders lessons newest-first with a bucket badge, time, magnitude and the lesson text", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    // 后端给的顺序故意是旧的在前——UI 负责最新在上。
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: [LESSONS[1], LESSONS[0]] });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(2));
    const rows = Array.from(view.querySelectorAll("[data-testid='xp-lesson']"));
    expect(rows[0].textContent).toContain("趋势延续时不要在第一根回调棒就止盈");
    expect(rows[0].textContent).toContain("trend_up");
    expect(rows[0].textContent).toContain("2023-11-14 22:14");
    expect(rows[1].textContent).toContain("震荡市里追突破");

    // 结局着色由**结局**决定（审计 C）：pred_hit 绿、reasonable_but_wrong 红。
    // 而 pred_hit 那一行的量值是 ATR 位移，不是钱——中性灰，且标签不是「盈亏」。
    const tinted = (row: Element, cls: string) =>
      Array.from(row.querySelectorAll(cls)).map((e) => e.textContent).join(" ");
    expect(tinted(rows[0], ".text-loom-green")).toContain("pred_hit");
    expect(rows[0].textContent).toContain("移动 8.25 ATR");
    expect(tinted(rows[0], ".text-loom-green")).not.toContain("8.25");
    expect(rows[0].querySelector(".text-loom-red")).toBeNull();
    expect(tinted(rows[1], ".text-loom-red")).toContain("-3.50");
    expect(tinted(rows[1], ".text-loom-red")).toContain("reasonable_but_wrong");
    expect(rows[1].querySelector(".text-loom-green")).toBeNull();
    // 全文可读：截断行挂 title，点一下摊开。
    const body = rows[0].querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(body.getAttribute("title")).toBe(LESSONS[0].lesson);
    expect(body.className).toContain("line-clamp-2");
    await click(body);
    expect((rows[0].querySelector("button[aria-expanded]") as HTMLElement).className)
      .not.toContain("line-clamp-2");
    // 后端多给的预测字段原样端出，不悄悄吞。
    expect(rows[0].textContent).toContain("pred_dir bullish");
  });

  it("shows long lesson histories in 25-row pages without discarding exportable rows", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    const many = Array.from({ length: 60 }, (_, i) => ({
      bucket: "range", trade_key: `t-${i}`, ts: 1_700_000_000_000 + i * 60_000,
      outcome: "pred_hit", pnl: i, lesson: `lesson ${i}`,
    }));
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: many });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(25));
    expect(view.textContent).toContain("(25/60)");
    await click(view.querySelector("[data-testid='xp-lessons-more']") as HTMLButtonElement);
    expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(50);
    expect(view.textContent).toContain("(50/60)");
    await click(view.querySelector("[data-testid='xp-lessons-collapse']") as HTMLButtonElement);
    expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(25);
  });

  it("empty store says the reflection loop will write lessons after a close (not just 'no data')", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: [] });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelector("[data-testid='xp-empty']")).toBeTruthy());
    expect(view.textContent).toContain("无教训——反思闭环会在平仓后写入");
  });

  it("renders the aggregate() stats strip faithfully — backend keys and numbers, no recomputation", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(getExperienceStats).mockResolvedValue({
      trend_up: { bullish: { n: 4, hits: 3, rate: 0.75 } },
      range: { neutral: { n: 2, hits: 0, rate: 0 } },
    });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelector("[data-testid='xp-stats']")).toBeTruthy());
    const strip = view.querySelector("[data-testid='xp-stats']")!;
    expect(strip.textContent).toContain("trend_up · bullish");
    expect(strip.textContent).toContain("n 4 · hits 3 · rate 0.75");
    expect(strip.textContent).toContain("range · neutral");
    expect(strip.textContent).toContain("n 2 · hits 0 · rate 0");
    // 命中率不在前端换算成百分比——口径归后端。
    expect(strip.textContent).not.toContain("75%");
  });

  it("surfaces a store-list failure inline instead of showing an empty browser", async () => {
    setLang("en");
    vi.mocked(listExperienceDbs).mockRejectedValue(new Error("HTTP 500"));
    const view = render(createElement(MemoryWorkspace));
    await click(button(view, "Expand"));

    await waitFor(() => expect(view.textContent).toContain("Failed to load experience stores"));
    expect(view.textContent).toContain("HTTP 500");
  });

  // ── 审计 W3（misleading-copy）：统计条的三态 ──
  // in-flight 曾直接渲染 xpStatsEmpty（"库内尚无带预测方向的样本"）——那句断言
  // 只在载完且真空时才诚实。现在：在飞 → 加载中；载完真空 → xpStatsEmpty。
  it("says loading (not 'no stats') while the stats fetch is in flight", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    let releaseStats: ((s: unknown) => void) | undefined;
    vi.mocked(getExperienceStats).mockImplementation(
      () => new Promise((res) => { releaseStats = res; }));
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeTruthy());
    expect(view.textContent).not.toContain("无统计数据");

    await act(async () => {
      releaseStats?.({ db: "experience", buckets: { trend_up: { bullish: { n: 1, hits: 1, rate: 1 } } } });
      await Promise.resolve();
    });
    await waitFor(() => expect(view.querySelector("[data-testid='xp-stats']")).toBeTruthy());
    expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeNull();
  });

  it("post-load empty aggregate gets the honest empty copy (the state the copy describes)", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(getExperienceStats).mockResolvedValue({});
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.textContent).toContain("无统计数据"));
    expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeNull();
  });

  // 审计 W3（contract-mismatch）：真实端点信封 {db, buckets} 被剥掉——格子标签从
  // 桶名开始（"trend_up · bullish"），不再每格顶着一个冗余的 "buckets" 前缀。
  it("strips the real {db, buckets} envelope — labels start at the bucket", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(getExperienceStats).mockResolvedValue({
      db: "experience",
      buckets: { trend_up: { bullish: { n: 4, hits: 3, rate: 0.75 } } },
    });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelector("[data-testid='xp-stats']")).toBeTruthy());
    const strip = view.querySelector("[data-testid='xp-stats']")!;
    expect(strip.textContent).toContain("trend_up · bullish");
    expect(strip.textContent).not.toContain("buckets ·");
  });

  // ── 审计（terminal）：一个库都没有时，「加载中」是在等一发从未发出的请求 ──
  // 统计 effect 首句就是 if (!db) return，db 为 null 时那一发请求从未发出、也永远
  // 不会发；而 stats 恒为 null 已足以让渲染停在「加载中」。新克隆
  //（data/experience.sqlite 尚不存在 → dbs: []）会撞上，库清单请求失败也会。
  it("没有任何经验库时不转圈——上一行已经说了原因，下一行不许再假装在加载", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: [] });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.textContent).toContain("未发现经验库文件"));
    // 回归点：修复前这里恒有一个永远转下去的「加载中」。
    expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeNull();
    // 而且那一发请求确实从未发出——所以不可能有任何东西让它停下来。
    expect(getExperienceStats).not.toHaveBeenCalled();
  });

  it("库清单请求失败时同理：错误已解释完毕，不再叠一个永久加载中", async () => {
    vi.mocked(listExperienceDbs).mockRejectedValue(new Error("HTTP 500"));
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.textContent).toContain("HTTP 500"));
    expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeNull();
    expect(getExperienceStats).not.toHaveBeenCalled();
  });

  it("库清单还在飞的窗口仍然是「加载中」——不许把合法的过渡态一并抹掉", async () => {
    let releaseDbs: ((r: { dbs: never[] }) => void) | undefined;
    vi.mocked(listExperienceDbs).mockImplementation(
      () => new Promise((res) => { releaseDbs = res; }));
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() =>
      expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeTruthy());

    await act(async () => { releaseDbs?.({ dbs: [] }); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("未发现经验库文件"));
    expect(view.querySelector("[data-testid='xp-stats-loading']")).toBeNull();
  });
});

// ── 审计 C：单位诚实（ATR 位移 ≠ 钱）与颜色语义（结局 ≠ 位移正负）────────────────
// 预测反思节点借用 pnl 这一列存**下一根棒的带符号 ATR 位移**（reflection.py 的
// 「复用 pnl 字段存幅度」），rag_nodes 把它写进与真实货币盈亏同一个列。于是此前：
//   ① 一个 ATR 位移被标成「盈亏」并染上钱的绿红；
//   ② 结局词的颜色由那个位移的正负决定——而位移方向与"猜没猜中"按构造彼此独立，
//      真实库里 data/augur_reflective_xp.sqlite 1007 行有 511 行颜色与自己的判词相反。
describe("MemoryWorkspace — 审计 C：单位与颜色语义", () => {
  /** 展开工作区并渲染给定的教训行（默认 zh）。 */
  async function renderLessons(
    rows: Record<string, unknown>[], lang: "zh" | "en" = "zh",
  ): Promise<HTMLDivElement> {
    setLang(lang);
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: rows as never });
    const view = render(createElement(MemoryWorkspace));
    await click(button(view, lang === "zh" ? "展开" : "Expand"));
    await waitFor(() =>
      expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(rows.length));
    return view;
  }

  /** 某一行里写着 `text` 的那个 span 的 className。 */
  const spanClassOf = (row: Element, text: string): string =>
    Array.from(row.querySelectorAll("span"))
      .find((s) => s.textContent?.trim() === text)!.className;

  it("预测反思行的量值标成 ATR 位移，并且**不**染钱的绿红", async () => {
    const view = await renderLessons([
      { bucket: "trend_down", trade_key: "p-1", outcome: "pred_miss", pnl: 0.8133,
        lesson: "predicted bearish -> actual up" },
    ]);
    const row = view.querySelector("[data-testid='xp-lesson']")!;
    expect(row.textContent).toContain("移动");
    expect(row.textContent).toContain("0.81 ATR");
    // 回归点①：这一行此前写着「盈亏 0.81」。
    expect(row.textContent).not.toContain("盈亏");
    // 回归点②：位移不是钱，市场往哪边走本身既不好也不坏——量值一格中性。
    const moveCls = spanClassOf(row, "移动 0.81 ATR");
    expect(moveCls).not.toContain("text-loom-green");
    expect(moveCls).not.toContain("text-loom-red");
  });

  it("en 侧同一行说 Move … ATR（新文案不许只有一种语言）", async () => {
    const view = await renderLessons([
      { bucket: "trend_down", trade_key: "p-1", outcome: "pred_miss", pnl: -0.42, lesson: "x" },
    ], "en");
    const row = view.querySelector("[data-testid='xp-lesson']")!;
    expect(row.textContent).toContain("Move -0.42 ATR");
    expect(row.textContent).not.toContain("PnL");
  });

  it("真实货币行照旧是「盈亏」并按正负着色（委员会行渲染一字不变）", async () => {
    const view = await renderLessons([
      { bucket: "trend_up", trade_key: "c-1", outcome: "reasonable_and_right", pnl: 502.03,
        lesson: "顺势加仓那一发是对的" },
    ]);
    const row = view.querySelector("[data-testid='xp-lesson']")!;
    expect(row.textContent).toContain("盈亏 502.03");
    expect(row.textContent).not.toContain("ATR");
    expect(spanClassOf(row, "盈亏 502.03")).toContain("text-loom-green");
  });

  it("结局的颜色由结局决定，不由 ATR 位移的正负决定", async () => {
    const view = await renderLessons([
      // 看跌判断被市场用 +0.81 ATR 驳回：猜错了，却是个正数。
      { bucket: "b1", trade_key: "m-1", outcome: "pred_miss", pnl: 0.81, lesson: "a" },
      // 看跌判断被市场用 -0.42 ATR 确认：猜对了，却是个负数。
      { bucket: "b2", trade_key: "h-1", outcome: "pred_hit", pnl: -0.42, lesson: "b" },
      // 四象限两端：与改动前逐字相同（本轮刻意不动色轴）。
      { bucket: "b3", trade_key: "l-1", outcome: "lucky", pnl: 12, lesson: "c" },
      { bucket: "b4", trade_key: "w-1", outcome: "reasonable_but_wrong", pnl: -3.5, lesson: "d" },
      // 不认识的词元：不替库里没见过的词断言好坏。
      { bucket: "b5", trade_key: "x-1", outcome: "some_third_party_bucket", pnl: 5, lesson: "e" },
    ]);
    const rows = Array.from(view.querySelectorAll("[data-testid='xp-lesson']"));
    const cls = (i: number, outcome: string) => spanClassOf(rows[i], outcome);

    expect(cls(0, "pred_miss")).toContain("text-loom-red");
    expect(cls(0, "pred_miss")).not.toContain("text-loom-green");
    expect(cls(1, "pred_hit")).toContain("text-loom-green");
    expect(cls(1, "pred_hit")).not.toContain("text-loom-red");
    expect(cls(2, "lucky")).toContain("text-loom-green");
    expect(cls(3, "reasonable_but_wrong")).toContain("text-loom-red");
    expect(cls(4, "some_third_party_bucket")).toContain("text-slate-400");
  });
});

// ── 审计 C：未定义 ≠ 0%（命中率统计）─────────────────────────────────────────
// aggregate() 对**没被采样过**的方向恒发 {n:0, hits:0, rate:0.0}，端点又把三个桶 ×
// 三个方向全量发出——于是默认库（data/experience.sqlite，244 行，pred_dir 全 NULL）
// 在「命中率统计」下画出九格 "rate 0"，与真实的 0% 命中率在屏幕上无法分辨；而那句
// 早就写好的诚实空态文案（"库内尚无带预测方向的样本"）在生产里根本到不了。
describe("MemoryWorkspace — 审计 C：rate 0 与 rate n/a", () => {
  const ZERO_DIRS = { bullish: { n: 0, hits: 0, rate: 0 }, bearish: { n: 0, hits: 0, rate: 0 },
                      neutral: { n: 0, hits: 0, rate: 0 } };
  /** /api/experience/stats 对 data/experience.sqlite 的真实响应形状。 */
  const ALL_ZERO = { db: "experience",
                     buckets: { range: ZERO_DIRS, trend_down: ZERO_DIRS, trend_up: ZERO_DIRS } };

  it("整库一个方向样本都没有时说「无统计数据」，而不是画九格 rate 0", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(getExperienceStats).mockResolvedValue(ALL_ZERO);
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.textContent).toContain("无统计数据"));
    // 回归点：修复前这里是九格 "n 0 · hits 0 · rate 0"。
    expect(view.textContent).not.toContain("rate 0");
    expect(view.querySelector("[data-testid='xp-stats']")).toBeNull();
  });

  it("有样本的方向照旧打印 rate，没样本的那一格打印 rate n/a（n/hits 原样）", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(getExperienceStats).mockResolvedValue({
      db: "experience",
      buckets: { trend_up: { bullish: { n: 4, hits: 3, rate: 0.75 },
                             bearish: { n: 0, hits: 0, rate: 0 } } },
    });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    await waitFor(() => expect(view.querySelector("[data-testid='xp-stats']")).toBeTruthy());
    const strip = view.querySelector("[data-testid='xp-stats']")!;
    expect(strip.textContent).toContain("n 4 · hits 3 · rate 0.75");
    // 后端自己的散文格式化器也是这么说的（rag_nodes.py 打印 "n/a (0)"）。
    expect(strip.textContent).toContain("n 0 · hits 0 · rate n/a");
    expect(strip.textContent).not.toContain("hits 0 · rate 0");
  });
});

describe("MemoryWorkspace — 知识语料 browser", () => {
  const DOCS = [
    { id: "grid", title: "Grid Trading — Mechanics", chars: 2480, preview: "网格交易在参考价上下…" },
    { id: "dca", title: "DCA — Mechanics", chars: 1990, preview: "Dollar-cost averaging…" },
  ];

  it("lazy-loads the corpus only when its tab is first opened, then keeps it", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listKnowledgeDocs).mockResolvedValue({ docs: DOCS });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);

    // 经验库是默认页签——语料端点此刻还不该被碰。
    await waitFor(() => expect(listExperienceDbs).toHaveBeenCalledTimes(1));
    expect(listKnowledgeDocs).not.toHaveBeenCalled();

    await click(button(view, "知识语料"));
    await waitFor(() => expect(view.textContent).toContain("Grid Trading — Mechanics"));
    expect(listKnowledgeDocs).toHaveBeenCalledTimes(1);
    expect(view.textContent).toContain("字符 2480");
    expect(view.textContent).toContain("Dollar-cost averaging…");
    // 诚实说明：这就是 RAG 节点搜索的那份语料。
    expect(view.textContent).toContain("这是 RAG 检索节点搜索的那份内置 BM25 语料");

    await click(button(view, "经验库"));
    await click(button(view, "知识语料"));
    await act(async () => { await Promise.resolve(); });
    expect(listKnowledgeDocs).toHaveBeenCalledTimes(1);
  });

  it("clicking a doc fetches its full text into the reader pane", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listKnowledgeDocs).mockResolvedValue({ docs: DOCS });
    vi.mocked(getKnowledgeDoc).mockResolvedValue({
      id: "grid", title: "Grid Trading — Mechanics", text: "GRID FULL TEXT BODY",
    });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await click(button(view, "知识语料"));
    await waitFor(() => expect(view.querySelectorAll("[data-testid='kb-doc']").length).toBe(2));

    await click(view.querySelectorAll<HTMLButtonElement>("[data-testid='kb-doc']")[0]);
    await waitFor(() => expect(view.textContent).toContain("GRID FULL TEXT BODY"));
    expect(getKnowledgeDoc).toHaveBeenCalledWith("grid");
    expect(view.querySelector("[data-testid='knowledge-doc-pane']")).toBeTruthy();
  });

  it("an empty corpus says so instead of rendering a silent blank list", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listKnowledgeDocs).mockResolvedValue({ docs: [] });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await click(button(view, "知识语料"));

    await waitFor(() => expect(view.querySelector("[data-testid='kb-empty']")).toBeTruthy());
    expect(view.textContent).toContain("语料为空");
  });
});

// ── missing-UI W3 —— 教训能带走（T3 CSV）与能拷走（T4 复制）─────────────────
// 一条教训此前只能在这一页读：正文包在展开用的 <button> 里选不中，整批也没有出口。
describe("MemoryWorkspace — W3 lessons export & copy (T3/T4)", () => {
  // Blob 内容读回（jsdom 的 Blob 没有 .text()）——与 Backtest 的导出用例同配方。
  const blobText = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });

  function stubDownloads() {
    const blobs: Blob[] = [];
    const names: string[] = [];
    (URL as unknown as { createObjectURL: unknown }).createObjectURL =
      vi.fn((b: Blob) => { blobs.push(b); return "blob:x"; });
    (URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    return { blobs, names, restore: () => clickSpy.mockRestore() };
  }

  it("exports the fetched lessons as CSV, named after the store, count stated in the title", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: LESSONS });
    const dl = stubDownloads();
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(2));

    const csvBtn = view.querySelector("[data-testid='xp-lessons-csv']") as HTMLButtonElement;
    expect(csvBtn.title).toContain("2");            // 导出的条数写在标题上
    await click(csvBtn);

    expect(dl.names).toEqual(["alphaloom_lessons_experience.csv"]);
    const text = await blobText(dl.blobs[0]);
    const [header, ...rows] = text.split("\n");
    expect(header.split(",").slice(0, 7)).toEqual(
      ["ts", "bucket", "outcome", "pnl", "trade_key", "lesson", "config_summary"]);
    // 后端多给的键（pred_dir）也进表头，不悄悄吞。
    expect(header).toContain("pred_dir");
    // 最新在上（与屏上同序）；值原样落，不换算成人读时间。
    expect(rows[0]).toContain("1700000060000");
    expect(rows[0]).toContain("趋势延续时不要在第一根回调棒就止盈。");
    expect(rows[1]).toContain("震荡市里追突破，被双向打脸。");
    dl.restore();
  });

  it("copies a lesson's text without breaking the expand toggle", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: LESSONS });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText }, configurable: true, writable: true });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(2));

    const row = view.querySelectorAll("[data-testid='xp-lesson']")[0];
    await click(row.querySelector("[data-testid='xp-lesson-copy']") as HTMLElement);
    expect(writeText).toHaveBeenCalledWith(LESSONS[0].lesson);
    await waitFor(() =>
      expect(row.querySelector("[data-testid='xp-lesson-copy']")!.textContent).toBe("已复制"));

    // 展开键仍是展开键——复制没有把它吞掉。
    const body = row.querySelector("button[aria-expanded]") as HTMLButtonElement;
    expect(body.className).toContain("line-clamp-2");
    await click(body);
    expect((row.querySelector("button[aria-expanded]") as HTMLElement).className)
      .not.toContain("line-clamp-2");
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  // ── review fold 7：两处诚实缺口 ──
  it("resets the copied flash instead of latching it forever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
      vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: LESSONS });
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText }, configurable: true, writable: true });
      const view = render(createElement(MemoryWorkspace));
      await expand(view);
      await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(2));

      const row = view.querySelectorAll("[data-testid='xp-lesson']")[0];
      const copyBtn = () => row.querySelector("[data-testid='xp-lesson-copy']")!;
      await click(copyBtn() as HTMLElement);
      await waitFor(() => expect(copyBtn().textContent).toBe("已复制"));

      // 其它复制口子都会复位——这一个此前永久焊死，一行教训永远顶着"已复制"
      await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
      expect(copyBtn().textContent).toBe("⧉");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never flashes 已复制 when the browser exposes no clipboard API", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({ lessons: LESSONS });
    // 无剪贴板（http 源 / 策略禁用）：可选链求值成 undefined——此前
    // Promise.resolve(undefined) 照样兑现，什么都没复制却报喜。
    Object.defineProperty(navigator, "clipboard", {
      value: undefined, configurable: true, writable: true });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(2));

    const row = view.querySelectorAll("[data-testid='xp-lesson']")[0];
    await click(row.querySelector("[data-testid='xp-lesson-copy']") as HTMLElement);
    await act(async () => { await Promise.resolve(); });
    expect(row.querySelector("[data-testid='xp-lesson-copy']")!.textContent).toBe("⧉");
  });

  it("disables the copy button for a row with no lesson text (honest, not a silent no-op)", async () => {
    vi.mocked(listExperienceDbs).mockResolvedValue({ dbs: DBS });
    vi.mocked(listExperienceLessons).mockResolvedValue({
      lessons: [{ bucket: "range", trade_key: "t-9", ts: 1_700_000_000_000, lesson: "" }] });
    const view = render(createElement(MemoryWorkspace));
    await expand(view);
    await waitFor(() => expect(view.querySelectorAll("[data-testid='xp-lesson']").length).toBe(1));

    const copyBtn = view.querySelector("[data-testid='xp-lesson-copy']") as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(true);
    expect(copyBtn.title).toContain("此行无教训正文");
  });
});
