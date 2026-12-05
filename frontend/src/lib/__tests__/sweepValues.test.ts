// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/sweepValues.test.ts —— 扫参取值解析（纯函数）。
import { describe, expect, it } from "vitest";
import { blueprintSweepOptions, DEFAULT_SWEEP_INPUT, loomWithNodeParam, parseSweepValues,
         suggestSweepInput, sweepLabel, sweepTargetFromKey, type SweepTarget } from "../sweepValues";
import type { Loom, NodeDef, ParamSpecJSON } from "../loom";

// ParamSpecJSON 的最小工厂——只把每个用例真正关心的字段覆写掉。
function spec(over: Partial<ParamSpecJSON> = {}): ParamSpecJSON {
  return {
    type: "int", widget: "number", default: 14, required: false, advanced: false,
    unit: "bar", label: { zh: "周期", en: "Period" }, help: "", choices: [],
    min: 1, max: 500, step: null, ...over,
  };
}
function bpTarget(over: Partial<ParamSpecJSON> = {}): SweepTarget {
  return { kind: "blueprint", nodeId: "ema", param: "period", spec: spec(over) };
}

describe("parseSweepValues", () => {
  it("happy path：默认预填对滑点合法，逗号+空格分隔", () => {
    expect(parseSweepValues(DEFAULT_SWEEP_INPUT, "slippage_bps"))
      .toEqual({ ok: true, values: [0, 5, 15, 25] });
  });

  it("分隔符宽容：纯空格、混合逗号/多空白都可", () => {
    expect(parseSweepValues("1 2 3", "slippage_bps")).toEqual({ ok: true, values: [1, 2, 3] });
    expect(parseSweepValues(" 1,  2 ,3 ", "slippage_bps")).toEqual({ ok: true, values: [1, 2, 3] });
  });

  it("去重且保留输入顺序（首次出现为准）", () => {
    expect(parseSweepValues("5, 0, 5, 15", "slippage_bps"))
      .toEqual({ ok: true, values: [5, 0, 15] });
  });

  it("去重后不足 2 个 → too_few（含空串与全重复）", () => {
    expect(parseSweepValues("", "slippage_bps")).toEqual({ ok: false, code: "too_few" });
    expect(parseSweepValues("7", "slippage_bps")).toEqual({ ok: false, code: "too_few" });
    expect(parseSweepValues("7, 7, 7", "slippage_bps")).toEqual({ ok: false, code: "too_few" });
  });

  it("去重后超过 4 个 → too_many（重复不占名额）", () => {
    expect(parseSweepValues("1,2,3,4,5", "slippage_bps")).toEqual({ ok: false, code: "too_many" });
    expect(parseSweepValues("1,1,2,2,3,3,4,4", "slippage_bps")).toEqual({ ok: true, values: [1, 2, 3, 4] });
  });

  it("首个坏 token 原样点名", () => {
    expect(parseSweepValues("1, abc, 3", "slippage_bps"))
      .toEqual({ ok: false, code: "nan", token: "abc" });
    expect(parseSweepValues("Infinity, 2", "slippage_bps"))
      .toEqual({ ok: false, code: "nan", token: "Infinity" });
  });

  it("按参数域校验：滑点/手续费 ≥0，负数点名", () => {
    expect(parseSweepValues("-1, 5", "slippage_bps"))
      .toEqual({ ok: false, code: "bounds", token: "-1" });
    expect(parseSweepValues("-0.001, 0.001", "fee_rate"))
      .toEqual({ ok: false, code: "bounds", token: "-0.001" });
    expect(parseSweepValues("0, 0.001", "fee_rate")).toEqual({ ok: true, values: [0, 0.001] });
  });

  it("cash 严格 >0：0 也点名；正数通过", () => {
    expect(parseSweepValues("0, 5000", "cash")).toEqual({ ok: false, code: "bounds", token: "0" });
    expect(parseSweepValues("1000 2000", "cash")).toEqual({ ok: true, values: [1000, 2000] });
  });
});

// ── 蓝图参数（ParamSpec 驱动的取值域）─────────────────────────────────────
describe("parseSweepValues —— 蓝图参数按 ParamSpec 校验", () => {
  it("int 型只收整数值 token：首个非整数原样点名", () => {
    expect(parseSweepValues("10, 10.5, 20", bpTarget()))
      .toEqual({ ok: false, code: "not_int", token: "10.5" });
    expect(parseSweepValues("10, 20", bpTarget())).toEqual({ ok: true, values: [10, 20] });
  });

  it("float 型收小数；int 检查不适用", () => {
    const t = bpTarget({ type: "float", min: 0, max: 1, default: 0.2 });
    expect(parseSweepValues("0.1, 0.25", t)).toEqual({ ok: true, values: [0.1, 0.25] });
  });

  it("spec 的 min/max 是闭区间（与编译器 PARAM_INVALID 同语义）", () => {
    expect(parseSweepValues("1, 500", bpTarget())).toEqual({ ok: true, values: [1, 500] });
    expect(parseSweepValues("10, 0", bpTarget()))
      .toEqual({ ok: false, code: "bounds", token: "0" });
    expect(parseSweepValues("10, 501", bpTarget()))
      .toEqual({ ok: false, code: "bounds", token: "501" });
  });

  it("min/max 为 null → 该侧不设限", () => {
    const t = bpTarget({ min: null, max: null });
    expect(parseSweepValues("-999, 999999", t)).toEqual({ ok: true, values: [-999, 999999] });
  });

  it("计数规则与成本参数一致（去重后 2–4）", () => {
    expect(parseSweepValues("10, 10", bpTarget())).toEqual({ ok: false, code: "too_few" });
    expect(parseSweepValues("1,2,3,4,5", bpTarget())).toEqual({ ok: false, code: "too_many" });
  });
});

describe("sweepLabel", () => {
  it("参数短名 + 原值：slip/fee/cash", () => {
    expect(sweepLabel("slippage_bps", 5)).toBe("slip=5");
    expect(sweepLabel("fee_rate", 0.001)).toBe("fee=0.001");
    expect(sweepLabel("cash", 5000)).toBe("cash=5000");
  });

  it("蓝图参数：nodeId.param=值", () => {
    expect(sweepLabel(bpTarget(), 10)).toBe("ema.period=10");
    expect(sweepLabel({ kind: "blueprint", nodeId: "fast_ema", param: "period",
                        spec: spec() }, 5)).toBe("fast_ema.period=5");
  });
});

describe("suggestSweepInput", () => {
  it("滑点保持既有默认预填（逐字节不变）——bps 量纲容得下那串档位", () => {
    expect(suggestSweepInput("slippage_bps")).toBe(DEFAULT_SWEEP_INPUT);
    expect(suggestSweepInput("slippage_bps", { cash: 10_000, feeRate: 0.0005 }))
      .toBe(DEFAULT_SWEEP_INPUT);
  });

  // 审计 W3：cash 的域是开下界（>0）——共享的 "0, 5, 15, 25" 预填以 0 开头，
  // 切到 资金 即自我红牌 + 启动键死锁。cash 按当前配置资金的 半/原/双/四倍推导。
  it("cash 按当前配置资金推导 半/原/双/四倍——每个取值都过本页 cash>0 的域", () => {
    const suggestion = suggestSweepInput({ kind: "cost", param: "cash" }, { cash: 10_000 });
    expect(suggestion).toBe("5000, 10000, 20000, 40000");
    expect(parseSweepValues(suggestion, "cash").ok).toBe(true);
  });

  it("cash 预填不留浮点尾巴", () => {
    expect(suggestSweepInput({ kind: "cost", param: "cash" }, { cash: 1_000.5 }))
      .toBe("500.25, 1000.5, 2001, 4002");
  });

  it("当前资金不可用（缺省 / 非有限 / ≤0）→ 空串，不编造预填", () => {
    expect(suggestSweepInput({ kind: "cost", param: "cash" })).toBe("");
    expect(suggestSweepInput({ kind: "cost", param: "cash" }, { cash: 0 })).toBe("");
    expect(suggestSweepInput({ kind: "cost", param: "cash" }, { cash: -5 })).toBe("");
    expect(suggestSweepInput({ kind: "cost", param: "cash" }, { cash: Number.NaN })).toBe("");
  });

  // review NOTE 10：溢出守卫——巨大的基数 ×2/×4 会溢出成 Infinity，曾经的
  // `value > 0` 会放它进预填（"Infinity" 一进输入框就是自我红牌）。
  it("溢出成 Infinity 的候选值被丢弃，剩下的预填仍全部可解析", () => {
    const suggestion = suggestSweepInput(
      { kind: "cost", param: "cash" }, { cash: Number.MAX_VALUE });
    expect(suggestion).not.toContain("Infinity");
    expect(suggestion).not.toBe("");
    expect(parseSweepValues(suggestion, "cash").ok).toBe(true);
  });

  // review SHOULD-FIX 1：fee_rate 是**比率**——共享的 "0, 5, 15, 25" 意味着
  // 0%/500%/1500%/2500% 的手续费。按当前 config.fee_rate 推导 ×{0,1,2,4}
  //（0 合法：fee 下界是闭的，"免费"是一个真实可比的臂）。
  it("fee_rate 按当前费率推导 ×{0,1,2,4}——不再预填 500% 手续费", () => {
    const suggestion = suggestSweepInput(
      { kind: "cost", param: "fee_rate" }, { feeRate: 0.0005 });
    expect(suggestion).toBe("0, 0.0005, 0.001, 0.002");
    expect(parseSweepValues(suggestion, "fee_rate").ok).toBe(true);
  });

  it("fee_rate 预填不留浮点尾巴", () => {
    expect(suggestSweepInput({ kind: "cost", param: "fee_rate" }, { feeRate: 0.0003 }))
      .toBe("0, 0.0003, 0.0006, 0.0012");
  });

  it("费率基数不可用（缺省 / 非有限 / 负数）或推不出 ≥2 个不同值（基数 0）→ 空串", () => {
    expect(suggestSweepInput({ kind: "cost", param: "fee_rate" })).toBe("");
    expect(suggestSweepInput({ kind: "cost", param: "fee_rate" }, { feeRate: -0.1 })).toBe("");
    expect(suggestSweepInput({ kind: "cost", param: "fee_rate" }, { feeRate: Number.NaN })).toBe("");
    // 基数 0：四个候选全是 0，去重后凑不满 2 个——诚实留空，不硬凑。
    expect(suggestSweepInput({ kind: "cost", param: "fee_rate" }, { feeRate: 0 })).toBe("");
  });

  it("蓝图 int 参数：default 的 [d/2, d, d*2, d*4]", () => {
    expect(suggestSweepInput(bpTarget({ default: 14 }))).toBe("7, 14, 28, 56");
  });

  it("int 取整：d/2 落在半整数上时四舍五入", () => {
    expect(suggestSweepInput(bpTarget({ default: 5 }))).toBe("3, 5, 10, 20");
  });

  it("夹紧到 spec 边界（闭区间），夹紧后重复的丢掉", () => {
    expect(suggestSweepInput(bpTarget({ default: 14, min: 1, max: 30 })))
      .toBe("7, 14, 28, 30");
    // 上界很低：28/56 都夹到 20，去重后只剩 7/14/20。
    expect(suggestSweepInput(bpTarget({ default: 14, min: 1, max: 20 })))
      .toBe("7, 14, 20");
  });

  it("float 参数不取整，且不留浮点尾巴", () => {
    expect(suggestSweepInput(bpTarget({ type: "float", default: 0.3, min: 0, max: 10 })))
      .toBe("0.15, 0.3, 0.6, 1.2");
  });

  it("凑不满 2 个不同值 → 空串（不编造预填）", () => {
    expect(suggestSweepInput(bpTarget({ default: 0 }))).toBe("");
    expect(suggestSweepInput(bpTarget({ default: 10, min: 10, max: 10 }))).toBe("");
    expect(suggestSweepInput(bpTarget({ default: undefined }))).toBe("");
    expect(suggestSweepInput(bpTarget({ default: "fast" }))).toBe("");
  });
});

describe("blueprintSweepOptions / sweepTargetFromKey", () => {
  const defs: Record<string, NodeDef> = {
    ema: {
      type: "ema", category: "indicator", inputs: {}, outputs: {},
      params: {
        period: spec({ default: 14 }),
        alpha: spec({ type: "float", default: 0.2, min: 0, max: 1 }),
        source: spec({ type: "str", widget: "text", default: "close", min: null, max: null }),
        enabled: spec({ type: "bool", widget: "toggle", default: true, min: null, max: null }),
        mode: spec({ type: "int", widget: "select", default: 1, min: null, max: null,
                     choices: [{ value: "1", label: "one" }] }),
      },
      cost: {}, title: "EMA", description: "", icon: "",
    },
  };
  const loom: Loom = {
    id: "bp", name: "bp",
    nodes: [
      { id: "fast", type: "ema", params: { period: 5 } },
      { id: "slow", type: "ema", params: { period: 30 } },
      { id: "mystery", type: "not_registered", params: {} },
    ],
    edges: [], meta: {},
  };

  it("列出每个节点的数值参数（int/float），排除 str/bool/choices 与未注册节点", () => {
    const options = blueprintSweepOptions(loom, defs);
    expect(options.map((o) => o.key))
      .toEqual(["bp:fast.period", "bp:fast.alpha", "bp:slow.period", "bp:slow.alpha"]);
    expect(options[0]).toMatchObject({ nodeId: "fast", param: "period" });
  });

  it("空注册表 / 空蓝图 → 空列表", () => {
    expect(blueprintSweepOptions(loom, {})).toEqual([]);
    expect(blueprintSweepOptions({ ...loom, nodes: [] }, defs)).toEqual([]);
  });

  it("loomWithNodeParam：深拷贝后只改目标节点的目标参数，原图与各 arm 互不相干", () => {
    const a = loomWithNodeParam(loom, "fast", "period", 10);
    const b = loomWithNodeParam(loom, "fast", "period", 20);
    expect(a.nodes[0].params).toEqual({ period: 10 });
    expect(b.nodes[0].params).toEqual({ period: 20 });
    // 原 loom 未被触碰；两份 arm 不共享任何节点对象。
    expect(loom.nodes[0].params).toEqual({ period: 5 });
    expect(a.nodes[0]).not.toBe(loom.nodes[0]);
    expect(a.nodes[0]).not.toBe(b.nodes[0]);
    // 其它节点原样搬运（值相等、引用独立）。
    expect(a.nodes[1]).toEqual(loom.nodes[1]);
    expect(a.nodes[1]).not.toBe(loom.nodes[1]);
  });

  it("key → target：成本键直通，蓝图键在列表里才认，认不出回 null", () => {
    const options = blueprintSweepOptions(loom, defs);
    expect(sweepTargetFromKey("slippage_bps", options)).toEqual({ kind: "cost", param: "slippage_bps" });
    expect(sweepTargetFromKey("bp:slow.period", options))
      .toMatchObject({ kind: "blueprint", nodeId: "slow", param: "period" });
    expect(sweepTargetFromKey("bp:gone.period", options)).toBeNull();
    expect(sweepTargetFromKey("not_a_param", options)).toBeNull();
  });

  it("原型链上的键不算成本参数（toString/constructor 不该铸出目标）", () => {
    // `in` 会走原型链，把这些键认成合法成本参数、铸出一个查不到域规则的目标；
    // 页面拿到 null 才会老老实实走"目标不可解析"那条路。
    const options = blueprintSweepOptions(loom, defs);
    for (const key of ["toString", "constructor", "hasOwnProperty", "valueOf", "__proto__"]) {
      expect(sweepTargetFromKey(key, options)).toBeNull();
    }
  });
});
