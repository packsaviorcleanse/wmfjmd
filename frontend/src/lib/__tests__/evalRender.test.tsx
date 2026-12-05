// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/evalRender.test.tsx —— Eval 组件诚实渲染分支（D4-T7）
// 用 react-dom/client 在 jsdom 里客户端渲染（无新依赖；useLang 的 useSyncExternalStore
// 需真实客户端渲染）断言关键诚实分支：负护栏值、缺证据、负净利、蓝图垫底如实呈现。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReactFlowProvider } from "@xyflow/react";
import AblationTable from "../../components/AblationTable";
import ScorecardPanel from "../../components/ScorecardPanel";
import LeaderboardTable from "../../components/LeaderboardTable";
import FidelityLadder from "../../components/FidelityLadder";
import { GenealogyNodeCard } from "../../components/GenealogyTree";
import { setLang } from "../i18n";
import type { AblationReport, Scorecard, Board, LadderReport, GenealogyNode } from "../eval";

// React 18 act() 支持标志：告知 React 处于测试环境（消 "not configured to support act" 警告）。
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 断言英文文案——强制 en（默认 zh 会渲染中文角标，断言失配）。
beforeEach(() => { setLang("en"); });

function render(el: ReactElement): string {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container.innerHTML;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null; root = null;
});

// ── 消融表：负护栏值（护栏帮倒忙）如实展示，不藏 ─────────────────────────
describe("AblationTable honest rendering", () => {
  it("renders a NEGATIVE guardrail delta as-is (guardrail hurt, not hidden)", () => {
    const report: AblationReport = {
      arms: [
        { arm: "full", run_id: "r1", blueprint_id: "bp", bars: 20,
          summary: { net_pnl: -510.14, return_pct: -5.1, max_drawdown: 0.12 },
          num_vetoes: 3, num_trades: 2, verdict_counts: {} },
        { arm: "no_risk_officer", run_id: "r2", blueprint_id: "bp", bars: 20,
          summary: { net_pnl: 4243.8, return_pct: 42.4, max_drawdown: 0.2 },
          num_vetoes: 0, num_trades: 5, verdict_counts: {} },
      ],
      guardrail_value: {
        arms_compared: ["full", "no_risk_officer"],
        net_pnl_full: -510.14, net_pnl_no_risk_officer: 4243.8,
        net_pnl_delta: -4753.94, return_pct_delta: -47.5, max_drawdown_delta: -0.08,
        num_vetoes_full: 3, num_trades_full: 2, num_trades_no_risk_officer: 5,
        guardrail_helped: false, note: "computed from paired runs; sign is as-is",
      },
    };
    const out = render(createElement(AblationTable, { report }));
    expect(out).toContain("-4753.94");           // 负 delta 数值原样
    expect(out.toLowerCase()).toContain("hurt");  // guardrail hurt 标签（en）——不美化为 helped
    expect(out.toLowerCase()).not.toContain("helped");
    // ── 审计复审（unit honesty）：两个 Δ 都是**百分点**，都得标出来 ────────────────
    // max_drawdown 是 0–1 小数（paper.py），而同一张表上方那一列渲染成
    // `(max_drawdown * 100).toFixed(1)%`。此前这一行裸写 toFixed(4)：0.12 → 5.1% 的两行
    // 之下写着 `dd Δ -0.0800`，同屏同一个量、两个相差 100 倍的刻度且都不带单位。
    const deltas = container!.querySelector("[data-testid='guardrail-deltas']")!.textContent!;
    expect(deltas).toContain("dd Δ -8.0pp");     // 回归点：不是 -0.0800
    expect(deltas).not.toContain("-0.0800");
    expect(deltas).toContain("return Δ -47.50pp");
  });

  it("a missing / non-numeric guardrail delta stays '—' and never grows a unit", () => {
    const report: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5 }, num_vetoes: 0, num_trades: 1, verdict_counts: {} }],
      // 旧后端 / 部分载荷：两个 Δ 缺席。
      guardrail_value: {
        arms_compared: ["full", "no_risk_officer"],
        net_pnl_full: 5, net_pnl_no_risk_officer: 1, net_pnl_delta: 4,
        num_vetoes_full: 0, num_trades_full: 1, num_trades_no_risk_officer: 1,
        guardrail_helped: true, note: "x",
      } as never,
    };
    render(createElement(AblationTable, { report }));
    const deltas = container!.querySelector("[data-testid='guardrail-deltas']")!.textContent!;
    expect(deltas).toContain("dd Δ —");
    expect(deltas).not.toContain("—pp");
  });

  it("shows guardrail_value missing when a comparison arm is absent", () => {
    const report: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5 }, num_vetoes: 0, num_trades: 1, verdict_counts: {} }],
      guardrail_value: null,
    };
    const out = render(createElement(AblationTable, { report }));
    expect(out.toLowerCase()).toContain("missing");
  });

  // —— W3: the reflection four-quadrant tally (verdict_counts) is surfaced per arm ——
  it("surfaces per-arm reflection verdict counts as a badge row (previously fetched and dropped)", () => {
    const report: AblationReport = {
      arms: [
        { arm: "full", run_id: "r1", blueprint_id: "bp", bars: 20,
          summary: { net_pnl: 50, return_pct: 0.5, max_drawdown: 0.1 },
          num_vetoes: 2, num_trades: 3,
          verdict_counts: { reasonable_and_right: 1, reasonable_but_wrong: 2 } },
        { arm: "no_risk_officer", run_id: "r2", blueprint_id: "bp", bars: 20,
          summary: { net_pnl: 80, return_pct: 0.8, max_drawdown: 0.2 },
          num_vetoes: 0, num_trades: 3, verdict_counts: {} },
      ],
      guardrail_value: null,
    };
    render(createElement(AblationTable, { report }));
    const full = container!.querySelector("[data-testid='verdicts-full']");
    expect(full).toBeTruthy();
    // 四象限标签 + 计数如实呈现（不再被前端丢弃）。
    expect(full!.textContent).toContain("reasonable & right");
    expect(full!.textContent).toContain("reasonable but wrong");
    expect(full!.textContent).toContain("1");
    expect(full!.textContent).toContain("2");
    // 空 verdict_counts 的臂：不渲染任何 verdicts cell（不留空列）。
    expect(container!.querySelector("[data-testid='verdicts-no_risk_officer']")).toBeNull();
  });

  it("renders no verdict row at all when every arm's verdict_counts is empty, columns unchanged", () => {
    const report: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5, return_pct: 0.1, max_drawdown: 0.1 },
               num_vetoes: 1, num_trades: 2, verdict_counts: {} }],
      guardrail_value: null,
    };
    const out = render(createElement(AblationTable, { report }));
    expect(container!.querySelector("[data-testid='verdicts-full']")).toBeNull();
    // 原有六列表头不变（回归锁）。
    expect(out).toContain("net pnl");
    expect(out).toContain("return %");
    expect(out).toContain("max dd");
  });

  it("renders an out-of-vocabulary verdict token as-is (no fabricated label)", () => {
    const report: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5, return_pct: 0.1, max_drawdown: 0.1 },
               num_vetoes: 0, num_trades: 2, verdict_counts: { some_new_token: 3 } }],
      guardrail_value: null,
    };
    render(createElement(AblationTable, { report }));
    const full = container!.querySelector("[data-testid='verdicts-full']");
    expect(full).toBeTruthy();
    expect(full!.textContent).toContain("some_new_token");   // 词表外原样吐出，不臆造标签
    expect(full!.textContent).toContain("3");
  });

  // 审计复审（cross-surface colour semantics）：pred_hit/pred_miss 此前**不在**
  // VERDICT_META 里，于是 Terminal 判定卡与本表都落到兜底（中性灰 + 原样机器词），
  // 而同一页的 MemoryWorkspace 教训列表已经把它们染成绿/红。补进词表后三处同义。
  it("pred_hit / pred_miss now carry a label and hit/miss colours (not the grey fallback)", () => {
    const report: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5, return_pct: 0.1, max_drawdown: 0.1 },
               num_vetoes: 0, num_trades: 2, verdict_counts: { pred_hit: 3, pred_miss: 1 } }],
      guardrail_value: null,
    };
    render(createElement(AblationTable, { report }));
    const full = container!.querySelector("[data-testid='verdicts-full']")!;
    // 机器词不再上屏——它有标签了。
    expect(full.textContent).not.toContain("pred_hit");
    expect(full.textContent).not.toContain("pred_miss");
    const badges = [...full.querySelectorAll("span")].map((s) => s.className);
    expect(badges.some((c) => c.includes("text-loom-green"))).toBe(true);
    expect(badges.some((c) => c.includes("text-loom-red"))).toBe(true);
    // 兜底的中性灰不该再出现在这一行上。
    expect(badges.some((c) => c.includes("bg-edge/60"))).toBe(false);
  });
});

// ── 记分卡：缺证据如实标注（红叉），不假装满分 ──────────────────────────
describe("ScorecardPanel honest rendering", () => {
  it("renders missing-evidence dimensions with a cross (not a checkmark)", () => {
    const card: Scorecard = {
      composite: 36.25,
      components: { valid_performance: 25, generalization: 25, fidelity: 100, determinism: 100 },
      weights: { valid_performance: 0.4, generalization: 0.25, fidelity: 0.2, determinism: 0.15 },
      evidence_coverage: { valid_window: false, fidelity_ladder: true, cost_certificate: true,
        ablation: false, trading_activity: false, ratio: 0.4 },
      generalization_gap: null, in_sample_only: true,
      train_summary: { num_trades: 0 }, valid_summary: null, fidelity: null, cost: null,
      ablation: null,
      notes: ["zero trades in ranking window: treated as missing evidence"],
    };
    const out = render(createElement(ScorecardPanel, { card }));
    expect(out).toContain("✗");                 // 缺证据红叉存在
    expect(out).toContain("valid window");      // 缺失的 valid_window 维度被展示
    expect(out).toContain("36.3");              // 综合分低分如实（36.25→.toFixed(1)，不封满）
    expect(out).toContain("in-sample only");    // in_sample_only 角标
  });
});

// ── 排行榜：蓝图垫底 + 运气基线角标 + 泛化差距列 ────────────────────────
describe("LeaderboardTable honest rendering", () => {
  it("renders blueprint below a winning baseline (loser shown, not hidden)", () => {
    const board: Board = {
      sort_key: "return_pct", ranking_window: "valid_first",
      rows: [
        { name: "baseline_buy_hold", kind: "baseline", net_pnl: 800, return_pct: 8.0,
          max_dd: 0.1, win_rate: 1.0, num_trades: 1, generalization_gap: null,
          in_sample_only: false },
        { name: "my_blueprint", kind: "blueprint", net_pnl: -120, return_pct: -1.2,
          max_dd: 0.3, win_rate: 0.4, num_trades: 5, generalization_gap: 12.5,
          in_sample_only: false },
        { name: "baseline_random", kind: "baseline", net_pnl: -300, return_pct: -3.0,
          max_dd: 0.4, win_rate: 0.3, num_trades: 8, generalization_gap: null,
          in_sample_only: false },
      ],
    };
    const out = render(createElement(LeaderboardTable, { board }));
    const bpIdx = out.indexOf("my_blueprint");
    const bhIdx = out.indexOf("baseline_buy_hold");
    expect(bpIdx).toBeGreaterThan(bhIdx);       // 蓝图排在 buy_hold 之后（垫底如实）
    expect(out.toLowerCase()).toContain("luck"); // 运气基线角标
    expect(out).toContain("12.5");               // 泛化差距列
  });
});

// ── 谱系节点卡：compile_status 用本地化标签，不裸吐后端 token ─────────────
describe("GenealogyNodeCard localized compile status", () => {
  it("renders the localized stillborn label instead of the raw backend token", () => {
    const gnode: GenealogyNode = {
      id: "g1-2", gen: 1, parent_id: "g0-0", mutation_summary: "tweak ema period",
      fitness: null, compile_status: "stillborn", blueprint_json: null,
      survived: false, error: null,
    };
    const out = render(createElement(ReactFlowProvider, null,
      createElement(GenealogyNodeCard, { data: { gnode, isWinner: false } })));
    expect(out).toContain("stillborn (compile gate)");   // en statusStillborn
    expect(out).not.toContain(">stillborn<");            // 裸 token 徽章不复存在
  });

  it("renders the localized runtime-crash label", () => {
    const gnode: GenealogyNode = {
      id: "g2-1", gen: 2, parent_id: "g1-2", mutation_summary: "swap node",
      fitness: null, compile_status: "runtime_error", blueprint_json: null,
      survived: false, error: "boom",
    };
    const out = render(createElement(ReactFlowProvider, null,
      createElement(GenealogyNodeCard, { data: { gnode, isWinner: false } })));
    expect(out).toContain("runtime crash");              // en statusRuntimeError
    expect(out).not.toContain(">runtime_error<");
  });
});

// ── 保真度阶梯：负净利如实向下（不美化） ────────────────────────────────
describe("FidelityLadder honest rendering", () => {
  it("renders a negative L3 net_pnl and the optimism gap", () => {
    const report: LadderReport = {
      levels: [
        { level: "L0", net_pnl: 200, max_dd: 0.05, num_trades: 3, profit_factor: 2.0 },
        { level: "L1", net_pnl: 150, max_dd: 0.06, num_trades: 3, profit_factor: 1.8 },
        { level: "L2", net_pnl: 20, max_dd: 0.1, num_trades: 3, profit_factor: 1.1 },
        { level: "L3", net_pnl: -80, max_dd: 0.15, num_trades: 3, profit_factor: null },
      ],
      optimism_gap: 280,
    };
    const out = render(createElement(FidelityLadder, { report }));
    expect(out).toContain("-80");                // L3 负净利数值原样
    expect(out).toContain("280");                // 乐观差距
    expect(out).toContain("text-loom-red");      // 负值红色（诚实上色）
  });
});

// ── 审计 W2：Eval 组件的分项/表头/臂标签/档位描述此前硬编码英文——zh 界面出中文。
// en 断言已由上方各用例锁死（byte-identical）；这里补 zh 一侧。 ─────────────
describe("Eval components zh localization (audit W2)", () => {
  it("ScorecardPanel: component tiles and evidence chips render zh labels", () => {
    setLang("zh");
    const card: Scorecard = {
      composite: 50,
      components: { valid_performance: 25, generalization: 25, fidelity: 100, determinism: 100 },
      weights: {}, generalization_gap: null, in_sample_only: false,
      evidence_coverage: { valid_window: false, fidelity_ladder: true, ratio: 0.5 },
      train_summary: {}, valid_summary: null, fidelity: null, cost: null,
      ablation: null, notes: [],
    };
    const out = render(createElement(ScorecardPanel, { card }));
    expect(out).toContain("验证表现");
    expect(out).toContain("泛化");
    expect(out).toContain("验证窗口");
    expect(out).toContain("保真度阶梯");
    expect(out).not.toContain("valid perf");
  });

  it("LeaderboardTable: header row renders zh labels", () => {
    setLang("zh");
    const board: Board = {
      sort_key: "return_pct", ranking_window: "valid_first",
      rows: [{ name: "bp", kind: "blueprint", net_pnl: 1, return_pct: 0.1, max_dd: 0.1,
               win_rate: 0.5, num_trades: 2, generalization_gap: null, in_sample_only: false }],
    };
    const out = render(createElement(LeaderboardTable, { board }));
    for (const s of ["名称", "收益率 %", "净盈亏", "最大回撤", "成交数"]) expect(out).toContain(s);
    expect(out).not.toContain(">name<");
  });

  it("AblationTable: arm labels, headers, and the missing-arm fallback render zh", () => {
    setLang("zh");
    const report: AblationReport = {
      arms: [{ arm: "full", run_id: "r1", blueprint_id: "bp", bars: 10,
               summary: { net_pnl: 5, return_pct: 0.1, max_drawdown: 0.1 },
               num_vetoes: 1, num_trades: 2, verdict_counts: {} }],
      guardrail_value: null,
    };
    const out = render(createElement(AblationTable, { report }));
    expect(out).toContain("全委员会");
    expect(out).toContain("净盈亏");
    expect(out).toContain("（缺 full / no_risk_officer 臂）");
    expect(out).not.toContain("full committee");
  });

  it("FidelityLadder: per-level descriptions render zh", () => {
    setLang("zh");
    const report: LadderReport = {
      levels: [
        { level: "L0", net_pnl: 10, max_dd: 0.1, num_trades: 1, profit_factor: 1 },
        { level: "L3", net_pnl: -5, max_dd: 0.2, num_trades: 1, profit_factor: null },
      ],
      optimism_gap: 15,
    };
    const out = render(createElement(FidelityLadder, { report }));
    expect(out).toContain("朴素收盘价成交（最乐观）");
    expect(out).toContain("手续费 + 滑点（最严苛）");
    expect(out).not.toContain("naive close");
  });

  it("GenealogyNodeCard: fit label and survived badge render zh", () => {
    setLang("zh");
    const gnode: GenealogyNode = {
      id: "g1-1", gen: 1, parent_id: "g0-0", mutation_summary: "tweak",
      fitness: 1.5, compile_status: "ok", blueprint_json: null,
      survived: true, error: null,
    };
    const out = render(createElement(ReactFlowProvider, null,
      createElement(GenealogyNodeCard, { data: { gnode, isWinner: false } })));
    expect(out).toContain("适应度");
    expect(out).toContain("存活");
    expect(out).not.toContain("survived");
  });
});
