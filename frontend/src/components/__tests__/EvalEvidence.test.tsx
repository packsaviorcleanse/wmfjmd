// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/__tests__/EvalEvidence.test.tsx —— missing-UI W3：
// 评估证据的下钻与出处（组件层）。锁的是：
//  E1 消融臂的 run_id 从死数字变成通往 Terminal 的深链（后端 aab0eb3 起臂 run 真落库）
//  E2 排行榜行可展开：有曲线画曲线，没有曲线**如实说没有**（不画空图充数）
//  E7 记分卡/消融表按后端原样导出（文件名带聚焦 run 的短 id）
//  E6 证据 chip 带落点时是按钮、点它把键回给调用方；没有落点时仍是不可点的 span
//  E8 阶梯表头自述这一份用的压力滑点（没传就不说——不替后端宣称默认值）
//  E4/E5 录制账与资产指纹：缺席即整件不渲染（缺席 ≠ 0/0，也 ≠ 一个空指纹框）
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import AblationTable from "../AblationTable";
import LeaderboardTable from "../LeaderboardTable";
import ScorecardPanel from "../ScorecardPanel";
import FidelityLadder from "../FidelityLadder";
import SummaryCards from "../SummaryCards";
import { AssetManifestRow, ReplayBadge } from "../RunProvenance";
import { setLang } from "../../lib/i18n";
import type { AblationReport, Board, LadderReport, Scorecard } from "../../lib/eval";

// 权益图在 jsdom 里要 ResizeObserver 等测量原语（本仓无 setup 文件）——行证据要
// 断言的是"画了图 vs 如实说没有曲线"，图的内部不是本文件的对象。
vi.mock("../EquityChart", () => ({
  default: ({ curve }: { curve: unknown[] }) =>
    createElement("div", { "data-testid": "equity-chart", "data-count": curve.length }),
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

function click(el: Element) {
  act(() => { (el as HTMLElement).click(); });
}

// Blob 内容读回（jsdom 的 Blob 没有 .text()）——与 Backtest 的导出用例同配方。
const blobText = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsText(blob);
});

/** 下载三件套的桩：createObjectURL 收 Blob，anchor.click 留下文件名。 */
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

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.restoreAllMocks();
  setLang("zh");
});

const arm = (a: string, runId: string) => ({
  arm: a, run_id: runId, blueprint_id: "bp", bars: 10,
  summary: { net_pnl: 1, return_pct: 0.1, max_drawdown: 0.1 },
  num_vetoes: 0, num_trades: 1, verdict_counts: {},
});

const THREE_ARMS: AblationReport = {
  arms: [arm("full", "run-full-111111"), arm("no_risk_officer", "run-norisk-222222"),
         arm("no_rag", "run-norag-333333")],
  guardrail_value: null,
};

describe("AblationTable — E1 臂 run 的证据链接", () => {
  it("gives each arm a deep link to its own persisted run (three arms, three ids)", () => {
    setLang("en");
    const view = render(createElement(AblationTable, { report: THREE_ARMS }));
    const links = Array.from(view.querySelectorAll<HTMLAnchorElement>("[data-testid='arm-run-link']"));

    expect(links.length).toBe(3);
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "#/terminal?run=run-full-111111",
      "#/terminal?run=run-norisk-222222",
      "#/terminal?run=run-norag-333333",
    ]);
    // 屏上是短 id，全 id 挂 title（够核对，又不撑爆行）。
    expect(links[0].textContent).toBe("…111111");   // backtestHistory.shortRunId 的截法
    expect(links[0].title).toContain("run-full-111111");
  });

  it("omits the link for an arm that carries no run id (no dead href)", () => {
    const report: AblationReport = { arms: [arm("full", "")], guardrail_value: null };
    const view = render(createElement(AblationTable, { report }));
    expect(view.querySelector("[data-testid='arm-run-link']")).toBeNull();
  });
});

describe("AblationTable / ScorecardPanel — E7 导出", () => {
  it("exports the ablation report verbatim under the focused run's short id", async () => {
    const dl = stubDownloads();
    const view = render(createElement(AblationTable, { report: THREE_ARMS, shortId: "abc123" }));
    click(view.querySelector("[data-testid='ablation-export']")!);

    expect(dl.names).toEqual(["alphaloom_ablation_abc123.json"]);
    expect(JSON.parse(await blobText(dl.blobs[0]))).toEqual(THREE_ARMS);
    dl.restore();
  });

  it("exports the scorecard verbatim, and says 'unknown' rather than inventing an id", async () => {
    const dl = stubDownloads();
    const card = CARD();
    const view = render(createElement(ScorecardPanel, { card }));
    click(view.querySelector("[data-testid='scorecard-export']")!);

    expect(dl.names).toEqual(["alphaloom_scorecard_unknown.json"]);
    expect(JSON.parse(await blobText(dl.blobs[0]))).toEqual(card);
    dl.restore();
  });
});

const BOARD_WITH_EVIDENCE: Board = {
  sort_key: "return_pct", ranking_window: "valid_first",
  rows: [
    { name: "baseline_buy_hold", kind: "baseline", net_pnl: 800, return_pct: 8, max_dd: 0.1,
      win_rate: 1, num_trades: 1, generalization_gap: null, in_sample_only: false,
      equity_curve: [[0, 10_000], [60_000, 10_800]], fills_count: 2 },
    { name: "my_blueprint", kind: "blueprint", net_pnl: -120, return_pct: -1.2, max_dd: 0.3,
      win_rate: 0.4, num_trades: 5, generalization_gap: 12.5, in_sample_only: false },
  ],
};

describe("LeaderboardTable — E2 行证据下钻", () => {
  it("keeps every row collapsed until it is clicked, then shows the entry's own curve and fills", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, { board: BOARD_WITH_EVIDENCE }));
    expect(view.querySelector("[data-testid='equity-chart']")).toBeNull();

    click(view.querySelectorAll("[data-testid='board-row']")[0]);

    const chart = view.querySelector("[data-testid='equity-chart']")!;
    expect(chart.getAttribute("data-count")).toBe("2");
    expect(view.querySelector("[data-testid='board-row-fills']")!.textContent).toContain("2 fills");
  });

  it("says a curve-less entry has no curve instead of rendering an empty chart", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, { board: BOARD_WITH_EVIDENCE }));
    click(view.querySelectorAll("[data-testid='board-row']")[1]);

    expect(view.querySelector("[data-testid='equity-chart']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row-nocurve']")!.textContent)
      .toContain("no equity curve");
    // fills_count 缺席时不拿 num_trades 顶替（那是另一个口径）。
    expect(view.querySelector("[data-testid='board-row-fills']")).toBeNull();
  });

  it("expands one row at a time — opening a second row closes the first", () => {
    const view = render(createElement(LeaderboardTable, { board: BOARD_WITH_EVIDENCE }));
    click(view.querySelectorAll("[data-testid='board-row']")[0]);
    expect(view.querySelector("[data-testid='equity-chart']")).toBeTruthy();

    click(view.querySelectorAll("[data-testid='board-row']")[1]);
    expect(view.querySelector("[data-testid='equity-chart']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row-nocurve']")).toBeTruthy();

    // 再点同一行 = 收起（无常开状态）。
    click(view.querySelectorAll("[data-testid='board-row']")[1]);
    expect(view.querySelector("[data-testid='board-row-nocurve']")).toBeNull();
  });
});

// ── 审计（eval / honesty）：抽样过的曲线不许当完整曲线画 ──
// 后端 leaderboard.py 把行曲线上限在 500 点、超限等距抽样，并随行发 equity_curve_points
//（抽样前真实点数）与 equity_curve_downsampled——那两个字段存在的唯一理由就是
// "UI 据此说实话，绝不静默截断"。前端此前两个都没读：一天 1440 根的 1m 窗，每一行的
// 图都被抽掉三分之二，却挂着"这一行的权益曲线"照画不误。
const SAMPLED_ROW = {
  name: "baseline_buy_hold", kind: "baseline", net_pnl: 800, return_pct: 8, max_dd: 0.1,
  win_rate: 1, num_trades: 1, generalization_gap: null, in_sample_only: false,
  equity_curve: [[0, 10_000], [60_000, 10_400], [120_000, 10_800]] as [number, number][],
  fills_count: 2,
};

describe("LeaderboardTable — 抽样披露（audit）", () => {
  const boardWith = (extra: Partial<typeof SAMPLED_ROW> & Record<string, unknown>): Board => ({
    sort_key: "return_pct", ranking_window: "valid_first",
    rows: [{ ...SAMPLED_ROW, ...extra }],
  });

  it("downsampled 为真时说清「显示几点 / 共几点」，并说明中间的东西不在图上", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, {
      board: boardWith({ equity_curve_points: 1440, equity_curve_downsampled: true }) }));
    click(view.querySelectorAll("[data-testid='board-row']")[0]);

    const note = view.querySelector("[data-testid='board-row-curve-sampled']");
    expect(note).toBeTruthy();
    // 显示点数取自真正画出去的那条曲线，总数取后端发来的真实点数——两个数都不是编的。
    expect(note!.textContent).toContain("3 / 1440 points");
    expect(note!.textContent).toContain("sampled view");
    // 图照画（抽样的曲线仍是证据），只是不再冒充完整。
    expect(view.querySelector("[data-testid='board-row-curve']")).toBeTruthy();
  });

  it("zh 同样有这句话（新文案不许只有一种语言）", () => {
    setLang("zh");
    const view = render(createElement(LeaderboardTable, {
      board: boardWith({ equity_curve_points: 1440, equity_curve_downsampled: true }) }));
    click(view.querySelectorAll("[data-testid='board-row']")[0]);
    const note = view.querySelector("[data-testid='board-row-curve-sampled']")!;
    expect(note.textContent).toContain("3 / 1440 点");
    expect(note.textContent).toContain("已抽样");
  });

  for (const [label, extra] of [
    ["字段缺席（旧后端）", {}],
    ["downsampled 为假", { equity_curve_points: 3, equity_curve_downsampled: false }],
    ["只有标记、没有真实点数", { equity_curve_downsampled: true }],
  ] as const) {
    it(`${label} → 一个字都不说（两个方向都不许张嘴）`, () => {
      setLang("en");
      const view = render(createElement(LeaderboardTable, { board: boardWith(extra) }));
      click(view.querySelectorAll("[data-testid='board-row']")[0]);
      expect(view.querySelector("[data-testid='board-row-curve-sampled']")).toBeNull();
      expect(view.querySelector("[data-testid='board-row-curve']")).toBeTruthy();
    });
  }
});

function CARD(): Scorecard {
  return {
    composite: 40,
    components: { fidelity: 100 }, weights: { fidelity: 0.2 },
    evidence_coverage: { valid_window: false, fidelity_ladder: true, cost_certificate: true,
                         ablation: false, trading_activity: true, ratio: 0.6 },
    generalization_gap: null, in_sample_only: true,
    train_summary: {}, valid_summary: null, fidelity: null, cost: null, ablation: null,
    notes: [],
  };
}

describe("ScorecardPanel — E6 证据 chip 的落点", () => {
  it("turns each chip into a button that hands its key back, ✓ and ✗ alike", () => {
    setLang("en");
    const onEvidenceFocus = vi.fn();
    const view = render(createElement(ScorecardPanel, { card: CARD(), onEvidenceFocus }));

    const missing = view.querySelector("[data-testid='evidence-chip-ablation']")!;
    expect(missing.tagName).toBe("BUTTON");
    expect(missing.textContent).toContain("✗");
    click(missing);
    expect(onEvidenceFocus).toHaveBeenCalledWith("ablation");

    click(view.querySelector("[data-testid='evidence-chip-fidelity_ladder']")!);
    expect(onEvidenceFocus).toHaveBeenLastCalledWith("fidelity_ladder");
  });

  it("leaves chips as plain spans when there is nowhere to send the click", () => {
    const view = render(createElement(ScorecardPanel, { card: CARD() }));
    expect(view.querySelector("[data-testid='evidence-chip-ablation']")).toBeNull();
    // 文案/记号不因此改变（回归锁）。
    expect(view.textContent).toContain("✗");
  });
});

describe("FidelityLadder — E8 表头自述压力滑点", () => {
  const LADDER: LadderReport = {
    levels: [{ level: "L0", net_pnl: 10, max_dd: 0.1, num_trades: 1, profit_factor: 1 },
             { level: "L3", net_pnl: 3, max_dd: 0.2, num_trades: 1, profit_factor: null }],
    optimism_gap: 7,
  };

  it("echoes the bps that produced this ladder", () => {
    setLang("en");
    const view = render(createElement(FidelityLadder, { report: LADDER, slippageBps: 12.5 }));
    expect(view.querySelector("[data-testid='ladder-bps']")!.textContent).toContain("12.5 bps");
  });

  it("says nothing when the caller never declared a bps (no invented default)", () => {
    const view = render(createElement(FidelityLadder, { report: LADDER }));
    expect(view.querySelector("[data-testid='ladder-bps']")).toBeNull();
  });
});

describe("RunProvenance — E4 录制账 / E5 资产指纹", () => {
  it("renders the replay ledger in both languages", () => {
    setLang("en");
    const view = render(createElement(ReplayBadge, {
      summary: { replay: { cache_hits: 7, cache_misses: 2 } } }));
    expect(view.textContent).toBe("replay 7 cached / 2 live");
    act(() => { setLang("zh"); });
    expect(view.textContent).toBe("回放 7 命中 / 2 实调");
  });

  it("renders nothing when the backend omitted the ledger (absent ≠ 0 / 0)", () => {
    const view = render(createElement(ReplayBadge, { summary: { net_pnl: 1 } }));
    expect(view.querySelector("[data-testid='replay-badge']")).toBeNull();
    expect(view.textContent).toBe("");
  });

  it("lists asset fingerprints as 8-char shorts with the full sha on hover", () => {
    setLang("en");
    const sha = "a".repeat(56) + "beef1234";
    const view = render(createElement(AssetManifestRow, {
      manifest: { "alphaloom/nodes/z.md": sha, "alphaloom/nodes/a.md": "b".repeat(64) } }));

    click(view.querySelector("[data-testid='asset-manifest-toggle']")!);
    const entries = Array.from(view.querySelectorAll("[data-testid='asset-manifest-entry']"));
    expect(entries.length).toBe(2);
    // 路径升序（稳定），短码 8 位，全串挂 title。
    expect(entries[0].textContent).toContain("alphaloom/nodes/a.md");
    expect(entries[1].textContent).toContain("aaaaaaaa");
    expect(entries[1].querySelector("[title]")).toBeTruthy();
    expect(Array.from(entries[1].querySelectorAll("span"))
      .some((s) => s.title === sha)).toBe(true);
  });

  it("renders no provenance row at all for an absent or empty manifest", () => {
    for (const manifest of [undefined, null, {}, "not-a-manifest"]) {
      const view = render(createElement(AssetManifestRow, { manifest }));
      expect(view.querySelector("[data-testid='asset-manifest']")).toBeNull();
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 审计 B：证据的作用域与命名（组件层）
// ═════════════════════════════════════════════════════════════════════════════

describe("FidelityLadder — 审计 B：零回合的阶梯不许画成完美", () => {
  const allZero: LadderReport = {
    levels: ["L0", "L1", "L2", "L3"].map((level) => ({
      level, net_pnl: 0, max_dd: 0, num_trades: 0, profit_factor: 0 })),
    optimism_gap: 0,
  };

  it("says there were no round trips instead of four green zero bars", () => {
    setLang("en");
    const view = render(createElement(FidelityLadder, { report: allZero }));
    const notice = view.querySelector("[data-testid='ladder-no-round-trips']");
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain("0 round trips replayed");
  });

  it("paints nothing green: zero is neither good nor bad (it is not a result)", () => {
    const view = render(createElement(FidelityLadder, { report: allZero }));
    expect(view.innerHTML).not.toContain("loom-green");
    expect(view.innerHTML).not.toContain("loom-red");
  });

  it("drops the optimism-gap row rather than printing an amber 0.00", () => {
    setLang("en");
    const view = render(createElement(FidelityLadder, { report: allZero }));
    expect(view.textContent).not.toContain("Optimism gap");
  });

  it("refuses to print a profit factor over an empty round-trip list", () => {
    const view = render(createElement(FidelityLadder, { report: allZero }));
    expect(view.textContent).not.toContain("pf");
  });

  // 对照组：开了仓但从未平仓——回合数 0 而净利非零，那是真实的阶梯证据。
  it("still renders bars, gap and pf for an entered-but-never-closed run", () => {
    setLang("en");
    const openPos: LadderReport = {
      levels: [{ level: "L0", net_pnl: -12.5, max_dd: 0.04, num_trades: 0, profit_factor: null },
               { level: "L3", net_pnl: -20.1, max_dd: 0.07, num_trades: 2, profit_factor: 1.2 }],
      optimism_gap: 7.6,
    };
    const view = render(createElement(FidelityLadder, { report: openPos }));
    expect(view.querySelector("[data-testid='ladder-no-round-trips']")).toBeNull();
    expect(view.textContent).toContain("Optimism gap");
    expect(view.innerHTML).toContain("loom-red");
    expect(view.textContent).toContain("pf 1.2");
  });
});

describe("FidelityLadder — 审计 B：dd 的采样基数（dd@fills）", () => {
  const LADDER1: LadderReport = {
    levels: [{ level: "L1", net_pnl: 10, max_dd: 0.031, num_trades: 3, profit_factor: 1.4 }],
    optimism_gap: 0,
  };

  it("names the drawdown token dd@fills, not the run's bare dd", () => {
    setLang("en");
    const view = render(createElement(FidelityLadder, { report: LADDER1 }));
    const row = view.querySelector("[data-testid='ladder-metrics-L1']")!;
    expect(row.textContent).toContain("dd@fills 3.1%");
  });

  it("carries the per-fill sampling basis in a tooltip, in both languages", () => {
    setLang("en");
    const view = render(createElement(FidelityLadder, { report: LADDER1 }));
    const title = view.querySelector("[data-testid='ladder-metrics-L1']")!.getAttribute("title")!;
    expect(title).toContain("FILL POINTS only");
    expect(title).toContain("not comparable");
    act(() => { setLang("zh"); });
    expect(view.querySelector("[data-testid='ladder-metrics-L1']")!.getAttribute("title"))
      .toContain("成交时点");
  });
});

describe("AblationTable — 审计 B：这张表说得出自己的产地", () => {
  it("names the blueprint, market and window the arms were actually run over", () => {
    setLang("en");
    const view = render(createElement(AblationTable, {
      report: THREE_ARMS,
      scope: { blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m",
               start_ms: 0, end_ms: 60_000, demo: false },
    }));
    const row = view.querySelector("[data-testid='ablation-scope']")!;
    expect(row.textContent).toContain("ema_cross");
    expect(row.textContent).toContain("SOL-USDT-SWAP");
    expect(row.textContent).toContain("1m");
    expect(row.textContent).toContain("10 bars");
    expect(view.querySelector("[data-testid='ablation-scope-demo']")).toBeNull();
  });

  it("says full history when the request carried no window (that is what the backend ran)", () => {
    setLang("en");
    const view = render(createElement(AblationTable, {
      report: THREE_ARMS,
      scope: { blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m",
               start_ms: null, end_ms: null, demo: false },
    }));
    expect(view.querySelector("[data-testid='ablation-scope']")!.textContent)
      .toContain("full history");
  });

  it("marks the offline demo preset instead of letting it pass as the user's selection", () => {
    setLang("en");
    const view = render(createElement(AblationTable, {
      report: THREE_ARMS,
      scope: { blueprint_id: "agent_committee", inst: null, bar: null,
               start_ms: null, end_ms: null, demo: true },
    }));
    const demo = view.querySelector("[data-testid='ablation-scope-demo']");
    expect(demo).toBeTruthy();
    expect(demo!.textContent).toContain("Offline demo preset");
    expect(view.querySelector("[data-testid='ablation-scope']")!.className)
      .toContain("loom-amber");
  });

  it("renders no provenance row at all when the caller recorded none (no guessing)", () => {
    const view = render(createElement(AblationTable, { report: THREE_ARMS }));
    expect(view.querySelector("[data-testid='ablation-scope']")).toBeNull();
  });
});

describe("LeaderboardTable — 审计 B：同窗对比的窗口自述", () => {
  const BOARD1: Board = {
    sort_key: "return_pct", ranking_window: "train_only",
    rows: [{ name: "baseline_buy_hold", kind: "baseline", net_pnl: 1, return_pct: 0.1,
             max_dd: 0.1, win_rate: 1, num_trades: 1, generalization_gap: null,
             in_sample_only: true }],
  };

  it("warns that a window-less run's baselines cover the WHOLE stored dataset", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, {
      board: BOARD1,
      requested: { inst: "BTC-USDT-SWAP", bar: "1m", start_ms: null, end_ms: null },
    }));
    const notice = view.querySelector("[data-testid='leaderboard-window-whole-dataset']");
    expect(notice).toBeTruthy();
    expect(notice!.textContent).toContain("WHOLE stored dataset");
    expect(view.querySelector("[data-testid='board-window']")!.textContent)
      .toContain("BTC-USDT-SWAP");
  });

  it("prints the plain requested window and no warning when the run has one", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, {
      board: BOARD1,
      requested: { inst: "SOL-USDT-SWAP", bar: "5m", start_ms: 0, end_ms: 60_000 },
    }));
    expect(view.querySelector("[data-testid='leaderboard-window-whole-dataset']")).toBeNull();
    expect(view.querySelector("[data-testid='board-window']")!.textContent)
      .toContain("SOL-USDT-SWAP · 5m");
  });

  it("finally renders ranking_window — shipped by the backend, printed nowhere until now", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, { board: BOARD1 }));
    expect(view.querySelector("[data-testid='board-ranking-window']")!.textContent)
      .toContain("train_only");
  });

  it("marks a board whose inputs changed since it was built, keeping the numbers", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, { board: BOARD1, stale: true }));
    expect(view.querySelector("[data-testid='board-stale']")!.textContent)
      .toContain("inputs this was built from have changed");
    expect(view.textContent).toContain("baseline_buy_hold");
  });

  it("says nothing about a window the caller never declared", () => {
    const view = render(createElement(LeaderboardTable, { board: BOARD1 }));
    expect(view.querySelector("[data-testid='board-window']")).toBeNull();
    expect(view.querySelector("[data-testid='leaderboard-window-whole-dataset']")).toBeNull();
    expect(view.querySelector("[data-testid='board-stale']")).toBeNull();
  });
});

describe("ScorecardPanel — 审计 B：消融那一枚 ✓ 的署名", () => {
  const carded = (): Scorecard => ({
    ...CARD(),
    evidence_coverage: { valid_window: false, fidelity_ladder: true, cost_certificate: true,
                         ablation: true, trading_activity: true, ratio: 0.8 },
  });

  it("labels the ablation tick with the blueprint the evidence came from", () => {
    setLang("en");
    const view = render(createElement(ScorecardPanel, {
      card: carded(),
      ablationScope: { blueprint_id: "agent_committee", inst: "BTC-USDT-SWAP", bar: "1m",
                       start_ms: null, end_ms: null, demo: false },
    }));
    expect(view.textContent).toContain("agent_committee");
  });

  it("marks a scope that is not the scored run's own blueprint/window", () => {
    setLang("en");
    const view = render(createElement(ScorecardPanel, {
      card: carded(), ablationMismatch: true,
      ablationScope: { blueprint_id: "agent_committee", inst: null, bar: null,
                       start_ms: null, end_ms: null, demo: true },
    }));
    const marker = view.querySelector("[data-testid='ablation-scope-mismatch']")!;
    expect(marker.textContent).toContain("different blueprint/window");
  });

  it("adds no marker when the ablation is the run's own", () => {
    const view = render(createElement(ScorecardPanel, {
      card: carded(), ablationMismatch: false,
      ablationScope: { blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m",
                       start_ms: 0, end_ms: 100, demo: false },
    }));
    expect(view.querySelector("[data-testid='ablation-scope-mismatch']")).toBeNull();
  });

  it("marks a card whose inputs changed since it was built, keeping the composite on screen", () => {
    setLang("en");
    const view = render(createElement(ScorecardPanel, { card: carded(), stale: true }));
    expect(view.querySelector("[data-testid='scorecard-stale']")!.textContent)
      .toContain("inputs this was built from have changed");
  });
});

describe("AssetManifestRow — 审计 B：指纹的语义边界", () => {
  it("states that it proves the compile-time disk version, not the bytes the node served", () => {
    setLang("en");
    const view = render(createElement(AssetManifestRow, {
      manifest: { "alphaloom/nodes/pa/playbook.md": "a".repeat(64) } }));
    const note = view.querySelector("[data-testid='asset-manifest-scope']")!;
    expect(note.textContent).toContain("not which bytes the decision actually read");
    // 两个逃逸口都必须点名（进程级缓存 / persona-stage prompt 参数覆盖）。
    expect(note.textContent).toContain("still serves the old bytes");
    expect(note.textContent).toContain("persona/stage1/stage2_prompt");
  });

  it("localizes the scope note", () => {
    const view = render(createElement(AssetManifestRow, {
      manifest: { "alphaloom/nodes/pa/playbook.md": "a".repeat(64) } }));
    expect(view.querySelector("[data-testid='asset-manifest-scope']")!.textContent)
      .toContain("不是「决策真正读到的字节」");
  });
});

describe("SummaryCards — 审计 B：bars=0 的 run 不是一次平盘", () => {
  const zeroSummary = { net_pnl: 0, return_pct: 0, max_drawdown: 0, num_trades: 0,
                        win_rate: 0, profit_factor: 0 };

  it("says the run processed 0 bars instead of presenting all-zero metrics as a result", () => {
    setLang("en");
    const view = render(createElement(SummaryCards, { summary: zeroSummary, bars: 0 }));
    const notice = view.querySelector("[data-testid='summary-zero-bars']")!;
    expect(notice.textContent).toContain("processed 0 bars");
    expect(notice.textContent).toContain("not a result");
  });

  it("stays silent for a run that really did process bars, and when bars is absent", () => {
    const withBars = render(createElement(SummaryCards, { summary: zeroSummary, bars: 4000 }));
    expect(withBars.querySelector("[data-testid='summary-zero-bars']")).toBeNull();
    act(() => { root?.unmount(); });
    container?.remove();
    const noBars = render(createElement(SummaryCards, { summary: zeroSummary }));
    expect(noBars.querySelector("[data-testid='summary-zero-bars']")).toBeNull();
  });

  it("keeps rendering the metric cards themselves (evidence is never hidden)", () => {
    setLang("en");
    const view = render(createElement(SummaryCards, { summary: zeroSummary, bars: 0 }));
    expect(view.textContent).toContain("Net PnL");
    expect(view.textContent).toContain("Max DD");
  });
});

// ── 裁定 D·id67：跟着 UI 自己给出的证据链接走，会毁掉产出它的那份报告 ────────────────
// 洞：这个链接离开的这一页正握着一份付费买来、且哪儿都没存的报告（ablation/card/board/
// genealogy 全在组件 state 里；App 的路由 ternary 会把 Eval 整个卸载，回来只能再花一次
// 配额重算）。同标签页跳转因此是一个"点一下就烧掉你最贵的那份产物"的控件——而它的
// title 上写着"已落库"（那个词说的是**run**，不是这一页）。
describe("AblationTable — 证据链接的代价（裁定 D·id67）", () => {
  it("臂 run 链接开新标签页，且带 rel=noopener", () => {
    setLang("en");
    const view = render(createElement(AblationTable, { report: THREE_ARMS }));
    const links = Array.from(view.querySelectorAll<HTMLAnchorElement>("[data-testid='arm-run-link']"));
    expect(links.length).toBe(3);
    for (const a of links) {
      expect(a.getAttribute("target")).toBe("_blank");
      expect(a.getAttribute("rel")).toContain("noopener");
      // href 一字不变（深链本身不是被改的东西）
      expect(a.getAttribute("href")).toContain("#/terminal?run=");
    }
  });

  it("armRunHint 把'已落库'钉在 run 上，并点明这份报告不随之保留", () => {
    setLang("en");
    const view = render(createElement(AblationTable, { report: THREE_ARMS }));
    const title = view.querySelector<HTMLAnchorElement>("[data-testid='arm-run-link']")!.title;
    // 主语必须是 run
    expect(title).toContain("the RUN is persisted");
    // 且必须说出这一页会丢
    expect(title).toMatch(/ablation report above is not|lost when you leave/);
    // 旧的裸措辞（会被读成"这一页是安全的"）不许再出现
    expect(title).not.toContain("(persisted, deep-linkable)");
  });

  it("授权实时燃烧算出来的报告：把代价说在点击之前，并把导出键提成琥珀", () => {
    setLang("en");
    const view = render(createElement(AblationTable, { report: THREE_ARMS, burned: true }));
    const prompt = view.querySelector("[data-testid='ablation-export-prompt']");
    expect(prompt).toBeTruthy();
    expect(prompt!.textContent).toMatch(/authorized live burn/);
    expect(prompt!.textContent).toMatch(/Export the JSON first/);
    expect(view.querySelector("[data-testid='ablation-export']")!.className)
      .toContain("text-loom-amber");
  });

  it("离线 demo / 未授权路径一字不变——没有这个成本，不用同一句话恐吓", () => {
    setLang("en");
    for (const props of [{ report: THREE_ARMS }, { report: THREE_ARMS, burned: false }]) {
      const view = render(createElement(AblationTable, props));
      expect(view.querySelector("[data-testid='ablation-export-prompt']")).toBeNull();
      expect(view.querySelector("[data-testid='ablation-export']")!.className)
        .not.toContain("text-loom-amber");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("中文界面给中文提示（不留英文漏字）", () => {
    setLang("zh");
    const view = render(createElement(AblationTable, { report: THREE_ARMS, burned: true }));
    expect(view.querySelector("[data-testid='ablation-export-prompt']")!.textContent)
      .toContain("已授权的实时燃烧");
    expect(view.querySelector<HTMLAnchorElement>("[data-testid='arm-run-link']")!.title)
      .toContain("离页即失");
  });
});

// ── 裁定 E·id42：落库行的出处标记（组件层） ──────────────────────────────────────
// 行级标记**已经**由后端发下来（app.py::_stored_run_entry + leaderboard.py 的 Board 行）
// ——这里直接喂 BoardRow，锁住渲染侧"认它、且认对那一条"这件事。
describe("LeaderboardTable — 落库行出处（裁定 E·id42）", () => {
  // 契约（app.py::_stored_run_entry + leaderboard.py）：**每一行**都带 from_stored_run /
  // from_stored_valid_run，现算的行是 null。判据就是 `from_stored_run !== null`。
  // 表格不再自己拼行、不再自己判不一致、也不再有排名例外——不可比的那半边由后端 422
  // 拒收（见 Eval.test.tsx 的那一组）。这里只锁"看得出区别"。
  const BASE_ROW = { kind: "baseline", net_pnl: 1, return_pct: 0.1, max_dd: 0.1,
                     win_rate: 1, num_trades: 1, generalization_gap: null,
                     in_sample_only: true, from_stored_run: null,
                     from_stored_valid_run: null };
  const board: Board = { sort_key: "return_pct", ranking_window: "train_only",
                         rows: [{ ...BASE_ROW, name: "baseline_buy_hold" }] };

  it("from_stored_run 非 null 的行挂出处徽章，并与现算行视觉可分", () => {
    setLang("en");
    const withStored: Board = { ...board, rows: [
      // 后端已排好序：落库行 return 5 在前
      { ...BASE_ROW, name: "run abc123", kind: "blueprint", return_pct: 5,
        from_stored_run: "abc123def456" },
      { ...BASE_ROW, name: "baseline_buy_hold" },
    ] };
    const view = render(createElement(LeaderboardTable, { board: withStored }));
    const badge = view.querySelector("[data-testid='board-row-provenance']");
    expect(badge).toBeTruthy();
    expect(badge!.textContent).toContain("from stored run");
    expect(badge!.textContent).toContain("123def456".slice(-6));
    // 视觉可分：不只一枚徽章，行本身有蓝色左边框；现算行没有
    expect(view.querySelector("[data-testid='board-row-stored']")!.className)
      .toContain("border-l-loom-blue");
    expect(view.querySelector("[data-testid='board-row']")!.className)
      .not.toContain("border-l-loom-blue");
  });

  it("后端排好的顺序原样呈现（表格不再自己排）", () => {
    setLang("en");
    const withStored: Board = { ...board, rows: [
      { ...BASE_ROW, name: "run abc123", kind: "blueprint", return_pct: 5,
        from_stored_run: "abc123" },
      { ...BASE_ROW, name: "baseline_buy_hold" },
    ] };
    const view = render(createElement(LeaderboardTable, { board: withStored }));
    const rows = Array.from(view.querySelectorAll("tbody tr"))
      .filter((tr) => tr.getAttribute("data-testid")?.startsWith("board-row"));
    expect(rows[0].querySelectorAll("td")[1]!.textContent).toContain("run abc123");
    expect(rows[0].querySelectorAll("td")[0]!.textContent).toBe("1");   // 名次照数，无例外
    expect(rows[1].querySelectorAll("td")[1]!.textContent).toContain("baseline_buy_hold");
  });

  it("全是现算行（from_stored_run 皆 null）时一字不变（回归锁）", () => {
    setLang("en");
    const view = render(createElement(LeaderboardTable, { board }));
    expect(view.querySelector("[data-testid='board-row-provenance']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row-stored']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row']")).toBeTruthy();
  });

  it("旧后端（整个不发这两个键）也走现算行那一支，不误判", () => {
    setLang("en");
    const legacy: Board = { ...board, rows: [
      { name: "baseline_buy_hold", kind: "baseline", net_pnl: 1, return_pct: 0.1,
        max_dd: 0.1, win_rate: 1, num_trades: 1, generalization_gap: null,
        in_sample_only: true },
    ] };
    const view = render(createElement(LeaderboardTable, { board: legacy }));
    expect(view.querySelector("[data-testid='board-row-provenance']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row']")).toBeTruthy();
  });

  // ── 审计复审（evidence provenance）：分割配对时徽章必须点名**排名那一条** ────────
  // 后端 eval/leaderboard.py:280 在有 valid 槽时按 valid 那份报告排名（return_pct /
  // net_pnl / max_dd / win_rate / num_trades / 曲线 / 成交笔数 全取 ranked_report），
  // train 那一份只再用来算 generalization_gap。而两个出处键里 `from_stored_run` 是
  // **train 槽**。徽章此前只印它，于是这一行屏上每个数字来自 valid、名字上的 id 却是
  // train：顺着它点进 Terminal 会看到一份对不上的报告。
  it("分割配对：徽章印排名依据的 valid 槽 id，并另行点名 train 槽", () => {
    setLang("en");
    const split: Board = { ...board, rows: [
      { ...BASE_ROW, name: "run trainaaa", kind: "blueprint", return_pct: 5,
        generalization_gap: 1.5, in_sample_only: false,
        from_stored_run: "trainaaa111", from_stored_valid_run: "validbbb222" },
      { ...BASE_ROW, name: "baseline_buy_hold" },
    ] };
    const view = render(createElement(LeaderboardTable, { board: split }));
    const badge = view.querySelector("[data-testid='board-row-provenance']")!;
    // 排名依据那一格 = valid 槽（回归点：此前这里是 train 的 id）
    expect(view.querySelector("[data-testid='board-row-ranked-run']")!.textContent)
      .toContain("validbbb222".slice(-6));
    expect(badge.textContent).toContain("ranked on valid slot");
    // train 槽也点名（它确实撑着 generalization_gap），但不再冒充排名出处
    expect(view.querySelector("[data-testid='board-row-train-run']")!.textContent)
      .toContain("trainaaa111".slice(-6));
    expect(badge.textContent).toContain("train slot");
    // 提示语说清两条 run 各撑哪半边
    expect(badge.getAttribute("title")).toContain("VALID");
    expect(badge.getAttribute("title")).toContain("TRAIN");
  });

  it("非分割（只有 train 槽）时逐字保持单 id 的旧文案（回归锁）", () => {
    setLang("en");
    const single: Board = { ...board, rows: [
      { ...BASE_ROW, name: "run abc123", kind: "blueprint", return_pct: 5,
        from_stored_run: "abc123def456", from_stored_valid_run: null },
    ] };
    const view = render(createElement(LeaderboardTable, { board: single }));
    const badge = view.querySelector("[data-testid='board-row-provenance']")!;
    expect(badge.textContent).toContain("from stored run");
    expect(badge.textContent).not.toContain("train slot");
    expect(view.querySelector("[data-testid='board-row-train-run']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row-ranked-run']")!.textContent)
      .toContain("123def456".slice(-6));
  });

  it("两个槽是同一条 run 时不摆两个一样的 id", () => {
    setLang("en");
    const same: Board = { ...board, rows: [
      { ...BASE_ROW, name: "run abc123", kind: "blueprint", return_pct: 5,
        from_stored_run: "abc123def456", from_stored_valid_run: "abc123def456" },
    ] };
    const view = render(createElement(LeaderboardTable, { board: same }));
    expect(view.querySelector("[data-testid='board-row-train-run']")).toBeNull();
    expect(view.querySelector("[data-testid='board-row-provenance']")!.textContent)
      .toContain("from stored run");
  });
});

// ── 审计复审（cause honesty）：0 根棒的提示不许替报告猜一个原因 ────────────────────
// 判据只有 `bars === 0`，而报告里没有"为什么是 0"这个字段。0 根棒至少三条来路：窗口在库里
// 确实没数据、第一根棒之前就被按停（runner.py 在 bars += 1 之前 break）、实盘会话在第一根
// 收线之前被停（live.py 只数确认棒，而 Terminal 与回测共用同一张 runs 表）。此前括号里
// 写死了第一条，于是 Terminal 会对一场"根本没有窗口、也没有数据集"的实盘会话说
// "the window holds no stored data"。
describe("SummaryCards — 0 根棒只说知道的事（审计复审）", () => {
  it("不再断言某一个原因，而是列出可能的来路", () => {
    setLang("en");
    const view = render(createElement(SummaryCards, { summary: { net_pnl: 0 }, bars: 0 }));
    const notice = view.querySelector("[data-testid='summary-zero-bars']")!;
    // 载荷不变的那半句照旧（全零不是一个结果）——这是它真正能给操作者的信息。
    expect(notice.textContent).toContain("0 bars");
    expect(notice.textContent).toContain("not a result");
    // 回归点：不再把"窗口在库里没数据"当成**这个 0 的原因**说出来。
    expect(notice.textContent).not.toContain("the window holds no stored data");
    expect(notice.textContent).toContain("does not say why");
    // 三条来路都提到，一条也不被抬成结论。
    expect(notice.textContent).toContain("stop before the first bar");
    expect(notice.textContent).toContain("live");
  });

  it("bars 未给（旧调用方/旧报告）时整条提示不渲染（回归锁）", () => {
    setLang("en");
    const view = render(createElement(SummaryCards, { summary: { net_pnl: 0 } }));
    expect(view.querySelector("[data-testid='summary-zero-bars']")).toBeNull();
  });
});

// ── 裁定 E·id53 的记分卡半边：条件化的 note 必须真的能上屏 ──────────────────────────
// 后端在证书点名外部状态节点时给 notes[] 加一条（eval/scorecard.py，稳定子串
// "determinism score is conditioned on the experience store"），且 components.determinism
// 与 composite **一字不动**。本组锁的是这条 note 走得通这条路：它是后端唯一把"这个分数
// 有前提"说给用户听的通道，而它躺在一个默认折叠的列表里——折叠是既有设计（点开看批判），
// 但点开之后必须真的在。
describe("ScorecardPanel — 条件化确定性 note 上屏（裁定 E·id53）", () => {
  const NOTE = "determinism score is conditioned on the experience store: node(s) exp read a "
    + "mutable store shared across runs";

  it("展开批判后，后端那条条件化 note 逐字在列", () => {
    setLang("en");
    const card = { ...CARD(), components: { fidelity: 100, determinism: 100 },
                   notes: [NOTE] };
    const view = render(createElement(ScorecardPanel, { card }));
    // 默认折叠（既有设计），但计数要如实说有一条
    const toggle = Array.from(view.querySelectorAll("button"))
      .find((b) => /critique/i.test(b.textContent ?? ""))!;
    expect(toggle.textContent).toContain("(1)");
    click(toggle);
    expect(view.textContent).toContain("conditioned on the experience store");
    expect(view.textContent).toContain("mutable store shared across runs");
  });

  it("分数本身不因这条 note 改变（契约：determinism / composite 一字不动）", () => {
    setLang("en");
    const base = { ...CARD(), components: { fidelity: 100, determinism: 100 }, composite: 40 };
    // 同一张卡，只差那条 note —— 渲染出来的**数字**必须逐字相同：条件化是措辞层的事，
    // 前端不许因为看到这条 note 就把分数改一个样子（后端也没改）。
    const cells = (card: typeof base) => {
      const view = render(createElement(ScorecardPanel, { card }));
      const out = Array.from(view.querySelectorAll("div.font-mono"))
        .map((d) => d.textContent);
      act(() => { root?.unmount(); });
      container?.remove();
      return out;
    };
    expect(cells({ ...base, notes: [NOTE] })).toEqual(cells({ ...base, notes: [] }));
  });
});
