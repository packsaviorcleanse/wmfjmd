// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/eval.test.ts —— Eval 解析/布局纯函数单测（D4-T7）
import { describe, expect, it } from "vitest";
import { ablationBlueprintOf, ablationIdentity, ablationScopeMismatch, assetManifestEntries,
         inferCommitteeRole, replayCountsOf, shortSha, slugifyBlueprintId, stripArmSuffix,
         suggestedWinnerBlueprintId, winnerBlueprint } from "../eval";
import { genealogyToFlow } from "../../components/GenealogyTree";
import type { AblationReport, AblationScope, Genealogy, GenealogyNode } from "../eval";
import { storedMismatchResettable, storedRunRejectionOf } from "../eval";

// ── 委员会角色推断（T4 审查遗留必修：不按下标，按形状）──────────────────────
describe("inferCommitteeRole", () => {
  // 后端 committee_trace 元素不带 role 键——按形状/位置推断。
  const strat = { side: "long", rationale: "momentum", confidence: 0.9 };
  const risk = { veto: false, concern: "watch atr", confidence: 0.6 };
  const chair = { side: "long", rationale: "confirmed", confidence: 0.7 };

  it("full arm [strategist, risk, chair] labels all three correctly", () => {
    const trace = [strat, risk, chair];
    expect(inferCommitteeRole(trace, 0)).toBe("strategist");
    expect(inferCommitteeRole(trace, 1)).toBe("risk officer");
    expect(inferCommitteeRole(trace, 2)).toBe("chair");
  });

  it("no_risk_officer arm [strategist, chair] does NOT mislabel chair as risk officer", () => {
    // 这是原 ROLE_LABELS[idx] 的 bug：idx=1 → "risk officer"，但此臂 idx=1 是主席。
    const trace = [strat, chair];
    expect(inferCommitteeRole(trace, 0)).toBe("strategist");
    expect(inferCommitteeRole(trace, 1)).toBe("chair");   // ← 修复前会是 "risk officer"
  });

  it("uses the veto key as the unambiguous risk-officer fingerprint", () => {
    // 即便风控官带 veto:true（真否决），仍应识别为 risk officer（而非因位置误判）。
    const vetoRisk = { veto: true, concern: "bubble", confidence: 0.2 };
    const trace = [strat, vetoRisk, chair];
    expect(inferCommitteeRole(trace, 1)).toBe("risk officer");
  });
});

// ── 谱系树 → React Flow 布局（gen 分层 / parent 连边 / winner 标记）─────────
describe("genealogyToFlow", () => {
  const mk = (over: Partial<GenealogyNode>): GenealogyNode => ({
    id: "n", gen: 0, parent_id: null, mutation_summary: "", fitness: 0,
    compile_status: "ok", blueprint_json: null, survived: false, error: null, ...over });

  const g: Genealogy = {
    nodes: [
      mk({ id: "g0_seed", gen: 0, parent_id: null, fitness: 1.0, survived: true }),
      mk({ id: "g1_c0", gen: 1, parent_id: "g0_seed", fitness: 2.0, survived: true }),
      mk({ id: "g1_c1", gen: 1, parent_id: "g0_seed", compile_status: "stillborn",
           fitness: null, blueprint_json: null }),
      mk({ id: "g1_c2", gen: 1, parent_id: "g0_seed", compile_status: "runtime_error",
           fitness: null, error: "ValueError: bad period" }),
    ],
    winner: { id: "g1_c0", train_fitness: 2.0, valid_fitness: 0.5,
              generalization_gap: 1.5, train_summary: {}, valid_summary: { num_trades: 3 } },
    param_only: true, population: 4, generations: 3,
  };

  it("lays nodes by gen on the x axis and marks the winner", () => {
    const { nodes } = genealogyToFlow(g, "g1_c0");
    expect(nodes).toHaveLength(4);
    const seed = nodes.find((n) => n.id === "g0_seed")!;
    const child = nodes.find((n) => n.id === "g1_c0")!;
    expect(child.position.x).toBeGreaterThan(seed.position.x);   // gen 1 在 gen 0 右侧
    expect((child.data as { isWinner: boolean }).isWinner).toBe(true);
    expect((seed.data as { isWinner: boolean }).isWinner).toBe(false);
  });

  it("connects each child to its parent via parent_id", () => {
    const { edges } = genealogyToFlow(g, "g1_c0");
    // 三个孩子都连回 seed（含 stillborn / runtime_error——失败态也留在谱系里）。
    expect(edges).toHaveLength(3);
    expect(edges.every((e) => e.source === "g0_seed")).toBe(true);
    expect(edges.map((e) => e.target).sort()).toEqual(["g1_c0", "g1_c1", "g1_c2"]);
  });

  it("keeps stillborn and runtime_error nodes (failures not hidden)", () => {
    const { nodes } = genealogyToFlow(g, "g1_c0");
    const statuses = nodes.map((n) => (n.data as { gnode: GenealogyNode }).gnode.compile_status);
    expect(statuses).toContain("stillborn");
    expect(statuses).toContain("runtime_error");
  });
});

// ── F3：胜者蓝图查找（winner dict 不带 loom，挂在同 id 的谱系节点上）──────────
describe("winnerBlueprint (F3 save the evolution winner)", () => {
  const mk = (over: Partial<GenealogyNode>): GenealogyNode => ({
    id: "n", gen: 0, parent_id: null, mutation_summary: "", fitness: 0,
    compile_status: "ok", blueprint_json: null, survived: false, error: null, ...over });
  const loom = { id: "seed_bp", name: "Seed", nodes: [{ id: "feed", type: "candle_feed" }],
                 edges: [], meta: {} };
  const base = (over: Partial<Genealogy>): Genealogy => ({
    nodes: [], winner: {}, param_only: true, population: 2, generations: 2, ...over });

  it("returns the loom carried by the node whose id matches winner.id", () => {
    const g = base({
      nodes: [mk({ id: "g0_seed" }), mk({ id: "g1_c0", blueprint_json: loom })],
      winner: { id: "g1_c0", train_fitness: 2, valid_fitness: 1,
                generalization_gap: 1, train_summary: {}, valid_summary: {} },
    });
    expect(winnerBlueprint(g)).toBe(loom);
  });

  it("returns null when the winner node carries no blueprint (stillborn/legacy payload)", () => {
    const g = base({
      nodes: [mk({ id: "g1_c0", compile_status: "stillborn", blueprint_json: null })],
      winner: { id: "g1_c0", train_fitness: null, valid_fitness: null,
                generalization_gap: null, train_summary: {}, valid_summary: {} },
    });
    expect(winnerBlueprint(g)).toBeNull();
  });

  it("returns null for an empty winner, a missing node, or a non-loom shape", () => {
    expect(winnerBlueprint(base({}))).toBeNull();
    expect(winnerBlueprint(base({
      nodes: [mk({ id: "g0_seed", blueprint_json: loom })],
      winner: { id: "ghost", train_fitness: null, valid_fitness: null,
                generalization_gap: null, train_summary: {}, valid_summary: {} },
    }))).toBeNull();
    expect(winnerBlueprint(base({
      nodes: [mk({ id: "g1_c0", blueprint_json: { id: "x", name: "no arrays" } })],
      winner: { id: "g1_c0", train_fitness: null, valid_fitness: null,
                generalization_gap: null, train_summary: {}, valid_summary: {} },
    }))).toBeNull();
    expect(winnerBlueprint(null)).toBeNull();
  });

  it("suggests an id that already matches the backend's slug rule", () => {
    // 后端 blueprint_save 会做同样的 lower + [^a-z0-9_-] 剔除——建议 id 即最终落盘 id。
    expect(suggestedWinnerBlueprintId("seed_bp", "g1_c0", loom))
      .toMatch(/^seed_bp_evolved_g1_c0_[0-9a-f]{6}$/);
    expect(suggestedWinnerBlueprintId("Agent Committee v1!", "g1_c0", loom))
      .toMatch(/^agentcommitteev1_evolved_g1_c0_[0-9a-f]{6}$/);
    expect(suggestedWinnerBlueprintId(undefined, "g2_c1", loom))
      .toMatch(/^evolved_evolved_g2_c1_[0-9a-f]{6}$/);
    expect(slugifyBlueprintId("A".repeat(80)).length).toBe(64);
  });

  // review FOLD 1：谱系节点 id 是**位置**的（g1_c0），同一张种子跑两次进化必然再次
  // 产出 g1_c0。没有内容判别位时，第二次保存会静默覆盖第一次存下的用户 .loom——
  // blueprint_save 对非预设 id 不 409，蓝图库也没有删除/改名入口。
  it("gives two DIFFERENT winners at the same genealogy position different ids", () => {
    const a = { ...loom, nodes: [{ id: "ema", type: "ema", params: { period: 12 } }] };
    const b = { ...loom, nodes: [{ id: "ema", type: "ema", params: { period: 34 } }] };
    const idA = suggestedWinnerBlueprintId("seed_bp", "g1_c0", a);
    const idB = suggestedWinnerBlueprintId("seed_bp", "g1_c0", b);
    expect(idA).not.toBe(idB);
    // 差异只在判别位上——前缀仍然是人可读的 <种子>_evolved_<位置>。
    expect(idA.startsWith("seed_bp_evolved_g1_c0_")).toBe(true);
    expect(idB.startsWith("seed_bp_evolved_g1_c0_")).toBe(true);
  });

  it("is idempotent for the same winner — re-saving lands on the same id, key order aside", () => {
    const once = suggestedWinnerBlueprintId("seed_bp", "g1_c0", loom);
    expect(suggestedWinnerBlueprintId("seed_bp", "g1_c0", { ...loom })).toBe(once);
    // 键序不该改变判别位（stableStringify 先排序）。
    const reordered = { meta: {}, edges: loom.edges, nodes: loom.nodes,
                        name: loom.name, id: loom.id };
    expect(suggestedWinnerBlueprintId("seed_bp", "g1_c0", reordered)).toBe(once);
  });

  it("keeps the discriminator alive under the backend's 64-char truncation", () => {
    const id = suggestedWinnerBlueprintId("s".repeat(90), "g1_c0", loom);
    expect(id.length).toBeLessThanOrEqual(64);
    // 判别位在尾巴上，截断先吃掉种子 id 而不是哈希——否则超长种子名又会撞回同一个 id。
    expect(id).toMatch(/_evolved_g1_c0_[0-9a-f]{6}$/);
  });
});

// ── 出处证据的解析（missing-UI W3）：缺席一律给"没有"，不给一个空壳 ──────────
describe("assetManifestEntries", () => {
  it("reads the backend's dict[path → sha256] and sorts by path", () => {
    const entries = assetManifestEntries({
      "alphaloom/nodes/z.md": "z".repeat(64),
      "alphaloom/nodes/a.md": "a".repeat(64),
    });
    expect(entries.map((e) => e.path))
      .toEqual(["alphaloom/nodes/a.md", "alphaloom/nodes/z.md"]);
    expect(entries[0].sha).toBe("a".repeat(64));
  });

  it("gives an empty list for anything that is not that dict (caller renders nothing)", () => {
    for (const bad of [undefined, null, {}, [], "x", 3, [["a", "b"]]]) {
      expect(assetManifestEntries(bad)).toEqual([]);
    }
  });

  it("drops entries whose fingerprint is not a non-empty string", () => {
    expect(assetManifestEntries({ a: "", b: 7, c: null, d: "ok" }).map((e) => e.path))
      .toEqual(["d"]);
  });

  it("shortens a sha to 8 chars without padding a short one", () => {
    expect(shortSha("abcdef0123456789")).toBe("abcdef01");
    expect(shortSha("abc")).toBe("abc");
  });
});

describe("replayCountsOf", () => {
  it("reads summary.replay when the backend sent counters", () => {
    expect(replayCountsOf({ replay: { cache_hits: 4, cache_misses: 1 } }))
      .toEqual({ cache_hits: 4, cache_misses: 1 });
  });

  it("returns null when the key is absent — absent is not '0 hits / 0 live'", () => {
    expect(replayCountsOf({ net_pnl: 1 })).toBeNull();
    expect(replayCountsOf(null)).toBeNull();
    expect(replayCountsOf(undefined)).toBeNull();
  });

  it("refuses half a ledger (one counter missing or non-numeric)", () => {
    expect(replayCountsOf({ replay: { cache_hits: 4 } })).toBeNull();
    expect(replayCountsOf({ replay: { cache_hits: "4", cache_misses: 1 } })).toBeNull();
    expect(replayCountsOf({ replay: [] })).toBeNull();
  });
});

// ── 审计 B（evidence provenance）：消融证据的产地 ────────────────────────────
// AblationReport 的载荷里一个坐标都没有（arms + guardrail_value），而写这个结果槽的有
// 三条路：用户选的蓝图 × 选中 run 的窗口、授权重发的那一份、以及服务端硬用固定 demo
// 坐标的离线预设。产地是发请求方记下的伴随事实，这里锁它的三个纯函数。
describe("stripArmSuffix / ablationBlueprintOf", () => {
  it("strips the deliberate arm marker to the blueprint base id", () => {
    expect(stripArmSuffix("agent_committee__full")).toBe("agent_committee");
    expect(stripArmSuffix("agent_committee__no_risk_officer")).toBe("agent_committee");
    expect(stripArmSuffix("agent_committee__no_rag")).toBe("agent_committee");
  });

  it("leaves a suffix-free id and refuses to invent one", () => {
    expect(stripArmSuffix("ema_cross")).toBe("ema_cross");
    expect(stripArmSuffix("")).toBeNull();
    expect(stripArmSuffix(null)).toBeNull();
    expect(stripArmSuffix(undefined)).toBeNull();
  });

  it("reads the demo report's own blueprint off arms[0]", () => {
    const report = { arms: [{ arm: "full", blueprint_id: "agent_committee__full" }],
                     guardrail_value: null } as unknown as AblationReport;
    expect(ablationBlueprintOf(report)).toBe("agent_committee");
    expect(ablationBlueprintOf({ arms: [], guardrail_value: null })).toBeNull();
    expect(ablationBlueprintOf(null)).toBeNull();
  });
});

describe("ablationScopeMismatch", () => {
  const scope = (over: Partial<AblationScope> = {}): AblationScope => ({
    blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m",
    start_ms: 0, end_ms: 100, demo: false, ...over,
  });
  const run = { blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m",
                start_ms: 0, end_ms: 100 };

  it("is false when the ablation covers the scored run's own blueprint and window", () => {
    expect(ablationScopeMismatch(scope(), run)).toBe(false);
  });

  it("is true for a different blueprint, instrument, bar or window", () => {
    expect(ablationScopeMismatch(scope({ blueprint_id: "agent_committee" }), run)).toBe(true);
    expect(ablationScopeMismatch(scope({ inst: "BTC-USDT-SWAP" }), run)).toBe(true);
    expect(ablationScopeMismatch(scope({ bar: "5m" }), run)).toBe(true);
    expect(ablationScopeMismatch(scope({ end_ms: 999 }), run)).toBe(true);
  });

  it("is always true for the offline demo preset (fixed server-side coordinates)", () => {
    expect(ablationScopeMismatch(scope({ demo: true }), run)).toBe(true);
  });

  it("compares a run's arm-suffixed blueprint id on its base name", () => {
    expect(ablationScopeMismatch(scope(), { ...run, blueprint_id: "ema_cross__full" })).toBe(false);
  });

  it("treats a window-less ablation of a window-less run as matching (undefined ≡ null)", () => {
    expect(ablationScopeMismatch(
      scope({ start_ms: null, end_ms: null }),
      { blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m" })).toBe(false);
  });

  it("says nothing (false) when no scope was recorded — it does not guess a provenance", () => {
    expect(ablationScopeMismatch(null, run)).toBe(false);
    expect(ablationScopeMismatch(undefined, run)).toBe(false);
  });
});

describe("ablationIdentity", () => {
  const report = (arms: string[]) =>
    ({ arms: arms.map((a) => ({ arm: a, blueprint_id: `ema_cross__${a}` })),
       guardrail_value: null } as unknown as AblationReport);
  const scope = (over: Partial<AblationScope> = {}): AblationScope => ({
    blueprint_id: "ema_cross", inst: "SOL-USDT-SWAP", bar: "1m",
    start_ms: 0, end_ms: 100, demo: false, ...over,
  });

  it("is null when no ablation travelled into the card", () => {
    expect(ablationIdentity(null, scope())).toBeNull();
    expect(ablationIdentity(undefined, null)).toBeNull();
  });

  it("is stable for the same report and scope", () => {
    expect(ablationIdentity(report(["full", "no_rag"]), scope()))
      .toBe(ablationIdentity(report(["full", "no_rag"]), scope()));
  });

  it("changes when the window changes (same blueprint, different evidence)", () => {
    expect(ablationIdentity(report(["full"]), scope()))
      .not.toBe(ablationIdentity(report(["full"]), scope({ end_ms: 500 })));
  });

  it("changes when the arms change, and when a demo replaces a real run", () => {
    expect(ablationIdentity(report(["full"]), scope()))
      .not.toBe(ablationIdentity(report(["full", "no_rag"]), scope()));
    expect(ablationIdentity(report(["full"]), scope()))
      .not.toBe(ablationIdentity(report(["full"]), scope({ demo: true })));
  });
});

// ── 裁定 E·id42：后端拒收"已落库 run"行的载荷解析（纯函数） ────────────────────────
// 这是一个**只读** Error.body 的解析器（与 liveAuthRequiredOf 同一姿态）。它存在的理由是
// 前端不再自己判定不可比——后端在入口就拒了，并把两边的值都交回来；前端要做的是把理由
// 说清并给出真能走通的下一步。认不出的失败一律回 null，绝不猜一个理由。
describe("storedRunRejectionOf（裁定 E·id42）", () => {
  const err = (status: number, detail: unknown) =>
    Object.assign(new Error("x"), { status, body: JSON.stringify({ detail }) });

  it("拆出 stored_run_mismatch 的逐项差异（含 stored 与 requested 两个值）", () => {
    const r = storedRunRejectionOf(err(422, {
      error: "stored_run_mismatch", message: "no",
      mismatches: [{ field: "end_ms", slot: "train", stored: 100, requested: 200 },
                   { field: "cash", slot: "valid", stored: 1000, requested: 10000 }],
      stored_run_id: "run-a",
    }));
    expect(r?.kind).toBe("mismatch");
    if (r?.kind !== "mismatch") throw new Error("narrow");
    expect(r.storedRunId).toBe("run-a");
    expect(r.mismatches).toEqual([
      { field: "end_ms", slot: "train", stored: 100, requested: 200 },
      { field: "cash", slot: "valid", stored: 1000, requested: 10000 },
    ]);
  });

  it("认出另两种 422 错误码", () => {
    for (const [code, kind] of [
      ["stored_run_needs_valid_sibling", "needs_valid_sibling"],
      ["stored_valid_run_without_window", "valid_without_window"],
    ] as [string, string][]) {
      const r = storedRunRejectionOf(err(422, { error: code, message: "m", stored_run_id: "r" }));
      expect(r?.kind, code).toBe(kind);
      expect(r?.message).toBe("m");
    }
  });

  it("404 / 409 的 detail 是**纯字符串**——照样认领，并保留后端原话", () => {
    expect(storedRunRejectionOf(err(404, "stored run 'a' not found"))?.kind).toBe("not_found");
    const r = storedRunRejectionOf(err(409, "stored run 'a' has status 'running' with no report"));
    expect(r?.kind).toBe("no_report");
    expect(r?.message).toContain("no report");
  });

  it("同码但与已落库行无关的失败**不**冒领", () => {
    // 别的 422（如 replay_miss）：归既有通道
    expect(storedRunRejectionOf(err(422, { error: "replay_miss", message: "m" }))).toBeNull();
    // 别的 404/409 文本里没提 stored run
    expect(storedRunRejectionOf(err(404, "run not found"))).toBeNull();
    expect(storedRunRejectionOf(err(409, "run_active"))).toBeNull();
    // 别的状态码一律不认
    expect(storedRunRejectionOf(err(500, { error: "stored_run_mismatch" }))).toBeNull();
    expect(storedRunRejectionOf(new Error("network_unreachable"))).toBeNull();
    expect(storedRunRejectionOf(null)).toBeNull();
  });

  it("脏 mismatches 元素被滤掉，不让一行没有 field 的垃圾上屏", () => {
    const r = storedRunRejectionOf(err(422, {
      error: "stored_run_mismatch", message: "m", stored_run_id: "a",
      mismatches: [{ field: "bar", slot: "train", stored: "1m", requested: "5m" },
                   { slot: "train" }, null, "nope", { field: 7 }],
    }));
    if (r?.kind !== "mismatch") throw new Error("narrow");
    expect(r.mismatches).toEqual([
      { field: "bar", slot: "train", stored: "1m", requested: "5m" }]);
  });
});

describe("storedMismatchResettable（裁定 E·id42）", () => {
  const m = (field: string) => ({ field, slot: "train", stored: 1, requested: 2 });

  it("全是请求字段 → 可以照该 run 的坐标重发", () => {
    expect(storedMismatchResettable(
      [m("inst"), m("bar"), m("start_ms"), m("end_ms"), m("cash"), m("fee_rate")])).toBe(true);
  });

  it("命中 slippage_bps / mode / status 中任一 → 不可重置（那个按钮不该出现）", () => {
    // slippage_bps 不是本端点的请求字段；mode=live 永远不能上榜；
    // halted/stopped 的报告是窗口前缀。给一个点了也没用的按钮比不给更糟。
    for (const f of ["slippage_bps", "mode", "status"]) {
      expect(storedMismatchResettable([m("end_ms"), m(f)]), f).toBe(false);
    }
  });

  it("空表不算可重置（不给空承诺）", () => {
    expect(storedMismatchResettable([])).toBe(false);
  });
});
