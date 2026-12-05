// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import CertPanel from "../CertPanel";
import { setLang } from "../../lib/i18n";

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

beforeEach(() => { setLang("en"); });

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

// 审计 A：`daily_token_ceiling` 是 Σ(次/bar × max_tokens) × bars_per_day —— 只有
// **输出** token（backend graph/cost.py）。同一份载荷里带着含输入的
// `daily_token_ceiling_total`，此前没有任何前端界面读它，而那个数字顶着一个不限定
// 口径的 "daily token ceiling" 标签上屏。ProofHeader 早就把两者分开说了。
const cert = {
  llm_calls_per_bar: 2,
  daily_token_ceiling: 1_179_648,
  daily_token_ceiling_total: 18_000_000,
  input_estimate_complete: true,
  worst_latency_class: "llm",
  deterministic_ratio: 0.875,
};

describe("CertPanel — the token ceiling says which tokens it counts", () => {
  it("qualifies the ceiling as OUTPUT and marks it as a bound", () => {
    const v = render(createElement(CertPanel, { cert }));
    expect(v.textContent).toContain("output token ceiling/day");
    expect(v.textContent).toContain("≤1,179,648");
    // 不限定口径的旧标签不许再出现。
    expect(v.textContent).not.toContain("daily token ceiling");
  });

  it("renders the input side from the certificate's own input-inclusive total, as an estimate", () => {
    const v = render(createElement(CertPanel, { cert }));
    const row = v.querySelector("[data-testid='cert-input-per-day']");
    expect(row).toBeTruthy();
    expect(row!.textContent).toContain("input tok/day (est)");
    expect(row!.textContent).toContain("~16,820,352");   // total − out
    expect(row!.textContent).not.toContain("≤");          // 估计值绝不挂上界符号
  });

  it("hides the input/day row when coverage is partial, keeping the honest marker", () => {
    const v = render(createElement(CertPanel,
      { cert: { ...cert, input_estimate_complete: false } }));
    expect(v.querySelector("[data-testid='cert-input-per-day']")).toBeNull();
    expect(v.textContent).toContain("partial coverage");
  });

  it("hides the input/day row when the input-inclusive total is absent (old certificates)", () => {
    const { daily_token_ceiling_total: _drop, ...legacy } = cert;
    const v = render(createElement(CertPanel, { cert: legacy }));
    expect(v.querySelector("[data-testid='cert-input-per-day']")).toBeNull();
    expect(v.textContent).toContain("≤1,179,648");
  });

  it("a deterministic blueprint (0 calls/bar) still renders without regressions", () => {
    const v = render(createElement(CertPanel, {
      cert: { llm_calls_per_bar: 0, daily_token_ceiling: 0, deterministic_ratio: 1,
        worst_latency_class: "cpu" },
    }));
    expect(v.textContent).toContain("llm calls/bar");
    expect(v.textContent).toContain("≤0");
    expect(v.querySelector("[data-testid='cert-input-per-day']")).toBeNull();
  });

  it("routes its labels through the locale (they were hardcoded English)", () => {
    setLang("zh");
    const v = render(createElement(CertPanel, { cert }));
    expect(v.textContent).toContain("输出 token 上界/日");
    expect(v.textContent).toContain("输入 token/日（估）");
    expect(v.textContent).not.toContain("llm calls/bar");
  });
});

// ── 审计 B（determinism basis）：`deterministic_ratio` 是**节点实例**的无权重计数 ──
// graph/cost.py 数的是节点个数：8 个确定性支撑节点 + 1 个 pa_agent = 88.9%，哪怕每一次
// 交易决策都由 LLM 生成。裸一行"确定性 88.9%"会被读成"这一发八成能复现"。后端已经在
// 记分卡侧为同一件事附了一条 note（scorecard.py，llm_calls_per_bar > 0 时），成本证书
// 这一侧也必须说同一句话。
describe("CertPanel — the determinism ratio says what it counts (审计 B)", () => {
  it("carries the unweighted-node-count basis in the row's tooltip", () => {
    const v = render(createElement(CertPanel, { cert }));
    const row = v.querySelector("[data-testid='cert-determinism']")!;
    expect(row.textContent).toContain("87.5%");
    expect(row.getAttribute("title")).toContain("NODE INSTANCES");
    expect(row.getAttribute("title")).toContain("unweighted node count");
  });

  it("states the real reproduction path when LLM calls sit on the decision path", () => {
    const v = render(createElement(CertPanel, { cert }));
    const note = v.querySelector("[data-testid='cert-determinism-note']");
    expect(note).toBeTruthy();
    expect(note!.textContent).toContain("recorded replay");
  });

  it("adds no such note for a fully deterministic graph (0 calls/bar)", () => {
    const v = render(createElement(CertPanel, {
      cert: { ...cert, llm_calls_per_bar: 0, deterministic_ratio: 1 } }));
    expect(v.querySelector("[data-testid='cert-determinism-note']")).toBeNull();
    expect(v.querySelector("[data-testid='cert-determinism']")!.textContent).toContain("100.0%");
  });

  it("localizes both the basis tooltip and the note", () => {
    act(() => { setLang("zh"); });
    const v = render(createElement(CertPanel, { cert }));
    expect(v.querySelector("[data-testid='cert-determinism']")!.getAttribute("title"))
      .toContain("无权重计数");
    expect(v.querySelector("[data-testid='cert-determinism-note']")!.textContent)
      .toContain("录制回放");
  });
});

// ── 裁定 E·id53（option C）：确定性声明必须以经验库为条件 ─────────────────────────
// 洞：experience_retrieve / calibration_retrieve / experience_write 三个节点都申报
// deterministic=True，于是 graph/cost.py 把它们算进一个干净的 1.0，scorecard 再把它变成
// "确定性 100 —— 任何人都能零成本重算"。但经验库是一个**进程外、跨 run 累积**的 SQLite：
// 同一张蓝图换个窗口/资金跑过之后，retrieve 的 ORDER BY rowid DESC LIMIT top_k 会先吐出
// 后一发的教训，Augur 提示词字节随之改变，这一发就不再复现。
//
// 后端契约 `external_state_nodes` **已落地**（graph/cost.py 的 CostCertificate 字段，asdict
// 序列化所以恒存在，无此类节点时是 `[]`；eval/leaderboard.py 的合成基线证书也带 `[]`）。
// 这组用例仍然锁住两侧：字段到货时说条件化的话，字段缺席时**逐字回到裸百分比**——后者的
// 理由不再是"契约没落地"，而是旧后端与手写/合成证书仍可能不带这个键，此时沉默比替后端
// 宣称一个它没说过的结论正确。
describe("CertPanel — 确定性以经验库为条件（裁定 E·id53）", () => {
  const conditioned = () => container!.querySelector("[data-testid='cert-determinism-conditioned']");
  const note = () => container!.querySelector("[data-testid='cert-external-state-note']");

  it("证书点名外部状态节点时，裸百分比换成条件化措辞并列出节点", () => {
    render(createElement(CertPanel, { cert: {
      ...cert, deterministic_ratio: 1,
      external_state_nodes: ["exp_retrieve", "xp_write"],
    } }));
    // 关键：一个 deterministic_ratio=1 的证书**不再**以裸 "100.0%" 示人
    expect(conditioned()).toBeTruthy();
    expect(conditioned()!.textContent).toContain("deterministic given the experience store");
    // 也不再染绿——绿色是"随便谁都能零成本重算"的颜色
    expect(conditioned()!.className).toContain("text-loom-amber");
    expect(conditioned()!.className).not.toContain("text-loom-green");
    // 到底是哪些节点依赖外部状态：说出来，不含糊
    expect(note()).toBeTruthy();
    expect(note()!.textContent).toContain("exp_retrieve");
    expect(note()!.textContent).toContain("xp_write");
  });

  it("字段缺席（旧后端 / 手写合成证书）→ 逐字回到裸百分比，绿色照旧", () => {
    render(createElement(CertPanel, { cert: { ...cert, deterministic_ratio: 1 } }));
    expect(conditioned()).toBeNull();
    expect(note()).toBeNull();
    const row = container!.querySelector("[data-testid='cert-determinism']")!;
    expect(row.textContent).toContain("100.0%");
    expect(row.querySelector("span.font-mono")!.className).toContain("text-loom-green");
  });

  it("空表 / 脏元素不算'有外部状态'——后端真有话说时它会把 id 说出来", () => {
    for (const bad of [[], [""], ["   "], null, "exp", 3]) {
      const view = render(createElement(CertPanel,
        { cert: { ...cert, deterministic_ratio: 1, external_state_nodes: bad } }));
      expect(view.querySelector("[data-testid='cert-determinism-conditioned']"), String(bad)).toBeNull();
      expect(view.querySelector("[data-testid='cert-external-state-note']"), String(bad)).toBeNull();
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("中文界面给中文条件措辞（不留英文漏字）", () => {
    setLang("zh");
    render(createElement(CertPanel, { cert: {
      ...cert, deterministic_ratio: 1, external_state_nodes: ["exp_retrieve"],
    } }));
    expect(conditioned()!.textContent).toContain("以经验库为条件");
    expect(note()!.textContent).toContain("经验库");
  });
});
