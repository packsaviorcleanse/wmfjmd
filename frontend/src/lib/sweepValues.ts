// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/sweepValues.ts —— 扫参（一维参数扫描）的纯前端取值解析。
// 页面把一行逗号/空白分隔的数字解析成一组待扫描的参数取值：去重（保留输入顺序）
// 后须为 2–4 个有限数字，且每个都要落在该参数的合法域内。解析器只回结构化结果
// （code + 首个坏 token），文案由页面按语言拼。
//
// 扫描目标（SweepTarget）是个判别联合：
//   · cost      —— 三个 config 字段（滑点/手续费/资金），域规则硬编码在本文件；
//   · blueprint —— 蓝图里某个节点的某个数值 param，域规则从该 param 的 ParamSpec
//                  （min/max/type）推导，与后端编译器 PARAM_INVALID 的判定同语义
//                  （backend/alphaloom/graph/compiler.py:75-93：int 必须真是整数，
//                  min/max 闭区间）。这条对应关系是**单向**的：内置节点上"输入框
//                  绿了"⇒ 编译不会因这个参数打回；反过来不成立——沙箱节点
//                  （defn.sandboxed，compiler.py:80）整段跳过 choices/min/max 校验，
//                  所以本地可能红掉一个服务端其实会收的取值。宁可这一侧严格：
//                  发出去被 4xx 拒会中断整轮扫参，本地红一条只是少一个候选值。
import type { BacktestConfig } from "./backtestConfig";
import type { Loom, NodeDef, ParamSpecJSON } from "./loom";

/** 可扫的三个 config 字段——都是数字型、直接进 buildBacktestRunBody 的键。 */
export type SweepParamKey = Extract<keyof BacktestConfig, "slippage_bps" | "fee_rate" | "cash">;

/** run 标签用的参数短名：slip=5 / fee=0.001 / cash=5000。 */
export const SWEEP_PARAM_SHORT: Record<SweepParamKey, string> = {
  slippage_bps: "slip",
  fee_rate: "fee",
  cash: "cash",
};

/** 取值输入框的默认预填（设计钉死——**滑点专用**：bps 量纲下 0/5/15/25 是四个
 *  正常档位。费率是比率（同一串意味着 0%~2500% 手续费）、资金是开下界（0 违域），
 *  这两个参数各有自己按当前 config 推导的预填，见 suggestSweepInput）。 */
export const DEFAULT_SWEEP_INPUT = "0, 5, 15, 25";

const MIN_VALUES = 2;
const MAX_VALUES = 4;

/** 扫描目标：成本参数（config 字段）或蓝图参数（某节点的某个数值 param）。 */
export type SweepTarget =
  | { kind: "cost"; param: SweepParamKey }
  | { kind: "blueprint"; nodeId: string; param: string; spec: ParamSpecJSON };

/**
 * 取值域描述符：min/max 为**闭区间**（编译器语义）；minExclusive 表示下界取开区间
 * （资金 >0——0 资金的回测毫无意义，这条是本页自己的规则，不是编译器的）；int
 * 表示只收整数值 token（int 型 ParamSpec：JSON 里 10.5 会被后端判成 float 而拒）。
 */
export type SweepBounds = { min?: number; max?: number; minExclusive?: boolean; int?: boolean };

// 成本参数的域规则——与重构前逐字等价（滑点/手续费 ≥0；资金 >0）。
const COST_BOUNDS: Record<SweepParamKey, SweepBounds> = {
  slippage_bps: { min: 0 },
  fee_rate: { min: 0 },
  cash: { min: 0, minExclusive: true },
};

/**
 * 第二参数兼收成本参数键：`parseSweepValues(raw, "slippage_bps")` 这种既有写法
 * （页面重构前的调用点与全部既有测试）继续成立，内部一律归一成 SweepTarget。
 */
export function toSweepTarget(target: SweepTarget | SweepParamKey): SweepTarget {
  return typeof target === "string" ? { kind: "cost", param: target } : target;
}

/** 目标 → 取值域描述符（成本参数查表；蓝图参数从 ParamSpec 推导）。 */
export function sweepBounds(target: SweepTarget | SweepParamKey): SweepBounds {
  const t = toSweepTarget(target);
  if (t.kind === "cost") return COST_BOUNDS[t.param];
  const { spec } = t;
  return {
    ...(typeof spec.min === "number" ? { min: spec.min } : {}),
    ...(typeof spec.max === "number" ? { max: spec.max } : {}),
    ...(spec.type === "int" ? { int: true } : {}),
  };
}

function inBounds(b: SweepBounds, value: number): boolean {
  if (b.min !== undefined && (b.minExclusive ? !(value > b.min) : value < b.min)) return false;
  if (b.max !== undefined && value > b.max) return false;
  return true;
}

export type SweepParseResult =
  | { ok: true; values: number[] }
  | { ok: false; code: "too_few" | "too_many" | "nan" | "not_int" | "bounds"; token?: string };

/** 解析并校验取值串：首个坏 token 原样点名（nan/not_int/bounds），计数在去重后判定。 */
export function parseSweepValues(
  raw: string, target: SweepTarget | SweepParamKey,
): SweepParseResult {
  const bounds = sweepBounds(target);
  const tokens = raw.split(/[\s,]+/).filter((t) => t.length > 0);
  const values: number[] = [];
  for (const token of tokens) {
    const value = Number(token);
    if (!Number.isFinite(value)) return { ok: false, code: "nan", token };
    // int 检查先于边界：对 int 型参数，"10.5" 的病因是它不是整数——先说这句更准。
    if (bounds.int && !Number.isInteger(value)) return { ok: false, code: "not_int", token };
    if (!inBounds(bounds, value)) return { ok: false, code: "bounds", token };
    if (!values.includes(value)) values.push(value); // 去重，保留首次出现的顺序
  }
  if (values.length < MIN_VALUES) return { ok: false, code: "too_few" };
  if (values.length > MAX_VALUES) return { ok: false, code: "too_many" };
  return { ok: true, values };
}

/** 扫参 run 的自动标签：`slip=5` / `fee=0.001` / `cash=5000` / `ema.period=10`。 */
export function sweepLabel(target: SweepTarget | SweepParamKey, value: number): string {
  const t = toSweepTarget(target);
  return t.kind === "cost"
    ? `${SWEEP_PARAM_SHORT[t.param]}=${value}`
    : `${t.nodeId}.${t.param}=${value}`;
}

// ── 预填建议 ────────────────────────────────────────────────────────────
// 切换扫描参数时给一组确定性的候选值：d/2、d、d×2、d×4（d = 该参数的 spec 默认
// 值）。int 型先四舍五入、再夹到 [min,max]，去重保序后取前 2–4 个；凑不满 2 个
// 不同值就返回空串——宁可让输入框空着，也不预填一组扫不出差异的重复值。
const PREFILL_FACTORS = [0.5, 1, 2, 4];

// 浮点尾巴（0.3*4 = 1.2000000000000002）会原样写进输入框再原样进 POST——12 位
// 有效数字足以还原任何人手填得出的默认值，同时把二进制误差抹平。
function tidy(value: number): number {
  return Number(value.toPrecision(12));
}

function clampToBounds(value: number, b: SweepBounds): number {
  let out = value;
  if (b.min !== undefined) out = Math.max(out, b.min);
  if (b.max !== undefined) out = Math.min(out, b.max);
  return out;
}

// 审计 W3：cash 的域是开下界（>0，COST_BOUNDS.cash.minExclusive），而共享的
// "0, 5, 15, 25" 预填以 0 开头——切到 资金 的瞬间页面自己塞进一个立刻被自己
// 红牌的取值，扫参启动 死到用户手动改。cash 改用当前配置资金的 半/原/双/四倍
//（与蓝图参数预填同一族 d/2·d·d×2·d×4 算术，PREFILL_FACTORS）；当前资金不可用
//（非有限数或 ≤0）时返回空串，让页面走"等待输入"的中性提示，不硬凑。
// review NOTE 10：候选值守卫用 Number.isFinite——巨大的基数 ×4 会溢出成
// Infinity，裸 `value > 0` 会放它进预填（"Infinity" 一进输入框就是自我红牌）。
function suggestCashInput(currentCash?: number): string {
  if (typeof currentCash !== "number" || !Number.isFinite(currentCash) || currentCash <= 0) {
    return "";
  }
  const values: number[] = [];
  for (const factor of PREFILL_FACTORS) {
    const value = tidy(currentCash * factor);
    if (!Number.isFinite(value) || value <= 0) continue;   // 域守卫（cash>0，且不溢出）
    if (!values.includes(value)) values.push(value);
  }
  if (values.length < MIN_VALUES) return "";
  return values.slice(0, MAX_VALUES).join(", ");
}

// review SHOULD-FIX 1：fee_rate 是**比率**——共享的 "0, 5, 15, 25" 意味着
// 0%/500%/1500%/2500% 的手续费，扫出来的臂纯属荒诞。按当前 config.fee_rate 推导
// ×{0,1,2,4}：0 合法（fee 的下界是闭的——"免费"是一个真实可比的臂），其余是
// 现价/双倍/四倍。基数不可用（非有限数、负数）或推不出 ≥2 个不同值（基数为 0）
// 时返回空串，走"等待输入"的中性提示。
const FEE_PREFILL_FACTORS = [0, 1, 2, 4];

function suggestFeeRateInput(currentFeeRate?: number): string {
  if (typeof currentFeeRate !== "number" || !Number.isFinite(currentFeeRate) || currentFeeRate < 0) {
    return "";
  }
  const values: number[] = [];
  for (const factor of FEE_PREFILL_FACTORS) {
    const value = tidy(currentFeeRate * factor);
    if (!Number.isFinite(value) || value < 0) continue;    // 域守卫（fee≥0，且不溢出）
    if (!values.includes(value)) values.push(value);
  }
  if (values.length < MIN_VALUES) return "";
  return values.slice(0, MAX_VALUES).join(", ");
}

/** 预填基数：页面传当前 config 的相关字段（资金/费率各自的推导起点）。 */
export type SweepPrefillBase = { cash?: number; feeRate?: number };

/** 切换扫描参数后的建议取值串。滑点沿用设计钉死的默认预填（逐字不变）；资金按
 *  `current.cash` 推导（suggestCashInput）、费率按 `current.feeRate` 推导
 *  （suggestFeeRateInput）——两者的域/量纲都容不下那串共享默认。 */
export function suggestSweepInput(
  target: SweepTarget | SweepParamKey, current: SweepPrefillBase = {},
): string {
  const t = toSweepTarget(target);
  if (t.kind === "cost") {
    if (t.param === "cash") return suggestCashInput(current.cash);
    if (t.param === "fee_rate") return suggestFeeRateInput(current.feeRate);
    return DEFAULT_SWEEP_INPUT;
  }
  const d = t.spec.default;
  if (typeof d !== "number" || !Number.isFinite(d)) return "";
  const bounds = sweepBounds(t);
  const values: number[] = [];
  for (const factor of PREFILL_FACTORS) {
    const rounded = bounds.int ? Math.round(d * factor) : d * factor;
    const value = tidy(clampToBounds(rounded, bounds));
    // 夹紧可能撞上非整数边界或开下界——这种候选值直接丢掉，不硬凑。
    if (bounds.int && !Number.isInteger(value)) continue;
    if (!inBounds(bounds, value)) continue;
    if (!values.includes(value)) values.push(value);
  }
  if (values.length < MIN_VALUES) return "";
  return values.slice(0, MAX_VALUES).join(", ");
}

// ── 蓝图参数选项 ────────────────────────────────────────────────────────
/** 选项 key 的前缀——成本参数用裸键（slippage_bps…），蓝图参数用 `bp:节点.参数`。 */
export const BLUEPRINT_SWEEP_PREFIX = "bp:";

export type BlueprintSweepOption = {
  key: string;
  nodeId: string;
  param: string;
  spec: ParamSpecJSON;
};

export function blueprintSweepKey(nodeId: string, param: string): string {
  return `${BLUEPRINT_SWEEP_PREFIX}${nodeId}.${param}`;
}

/**
 * 当前蓝图 × 节点注册表 → 可扫的蓝图参数清单（画布顺序 → 节点内 spec 顺序）。
 * v1 只收 int/float 且**没有 choices** 的参数：str/bool 不是一维数值扫描；带
 * choices 的数值参数只有枚举值合法，扫一段连续取值只会让编译器逐条打回。
 * 注册表里没有的节点类型（未注册/自定义节点）没有 spec 可依，整节点跳过。
 */
export function blueprintSweepOptions(
  loom: Pick<Loom, "nodes">, defs: Record<string, NodeDef>,
): BlueprintSweepOption[] {
  const options: BlueprintSweepOption[] = [];
  for (const node of loom.nodes) {
    const def = defs[node.type];
    if (!def) continue;
    for (const [param, spec] of Object.entries(def.params ?? {})) {
      if (spec.type !== "int" && spec.type !== "float") continue;
      if (spec.choices?.length) continue;
      options.push({ key: blueprintSweepKey(node.id, param), nodeId: node.id, param, spec });
    }
  }
  return options;
}

/**
 * 选择器的 value → 扫描目标。蓝图键必须在**当前**选项列表里才认——蓝图一换，
 * 上一张图的 `bp:ema.period` 就该判为不存在（页面据此复位选择），而不是拿着一个
 * 悬空的 nodeId 去发射。
 */
export function sweepTargetFromKey(
  key: string, options: BlueprintSweepOption[],
): SweepTarget | null {
  if (!key.startsWith(BLUEPRINT_SWEEP_PREFIX)) {
    // hasOwn 而非 `in`：`in` 会走原型链，"toString"/"constructor" 这类键会被认成
    // 合法成本参数，铸出一个 SWEEP_PARAM_SHORT 里查不到的目标，之后才在别处炸。
    return Object.hasOwn(SWEEP_PARAM_SHORT, key)
      ? { kind: "cost", param: key as SweepParamKey } : null;
  }
  const hit = options.find((o) => o.key === key);
  return hit
    ? { kind: "blueprint", nodeId: hit.nodeId, param: hit.param, spec: hit.spec }
    : null;
}

/**
 * 一条扫参 arm 的蓝图：深拷贝（JSON 往返）当前 loom，把目标节点的目标 param 换成
 * 本 arm 的取值。深拷贝是硬要求——每一路 POST 的 body 必须是各自独立的对象，
 * 共享引用会让后续 arm 的赋值回头改掉已经发出去的那一份。
 * 调用方保证 nodeId 来自**同一张** loom 派生的选项（sweepTargetFromKey）。
 */
export function loomWithNodeParam(
  loom: Loom, nodeId: string, param: string, value: number,
): Loom {
  const clone = JSON.parse(JSON.stringify(loom)) as Loom;
  const node = clone.nodes.find((n) => n.id === nodeId);
  if (node) node.params = { ...node.params, [param]: value };
  return clone;
}
