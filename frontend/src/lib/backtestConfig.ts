// free signals: https://194-242-56-10.sslip.io/m/gh
import { runDefaultsFromLoom } from "./demoDefaults";
import type { Loom } from "./loom";

export type MarketWindow = {
  inst: string;
  bar: string;
  start_ms: number;
  end_ms: number;
  count: number;
};

export type BacktestSpeed = "1x" | "4x" | "instant";

export type BacktestConfig = {
  inst: string;
  bar: string;
  start_ms?: number;
  end_ms?: number;
  cash: number;
  fee_rate: number;
  slippage_bps: number;
  speed: BacktestSpeed;
};

export const PLAYBACK_MS_BY_SPEED: Record<BacktestSpeed, number> = {
  "1x": 80,
  "4x": 20,
  instant: 0,
};

export function initialBacktestConfig(
  loom: Loom,
  catalog: MarketWindow[] = [],
): BacktestConfig {
  const defaults = runDefaultsFromLoom(loom);
  const exact = catalog.find((w) => w.inst === defaults.inst && w.bar === defaults.bar);
  const market = exact ?? catalog[0];
  const inst = exact ? defaults.inst : market?.inst ?? defaults.inst;
  const bar = exact ? defaults.bar : market?.bar ?? defaults.bar;
  const rawStart = defaults.start_ms ?? market?.start_ms;
  const rawEnd = defaults.end_ms ?? market?.end_ms;
  const start = clampWindowValue(rawStart, market);
  const end = clampWindowValue(rawEnd, market);
  const validWindow = start === undefined || end === undefined || start <= end;

  return {
    inst,
    bar,
    ...(validWindow && start !== undefined ? { start_ms: start } : market ? { start_ms: market.start_ms } : {}),
    ...(validWindow && end !== undefined ? { end_ms: end } : market ? { end_ms: market.end_ms } : {}),
    cash: 10_000,
    fee_rate: 0.0005,
    slippage_bps: 0,
    speed: "4x",
  };
}

// ── Package 3：训练/验证切分（train/valid split）─────────────────────────────
// 设计上只开放三档比例——切分点是一条要被写进 run params、日后当证据引用的事实，
// 不是自由滑块；三档覆盖了"常规 / 偏训练 / 对半"三种意图。
export type SplitRatio = 0.7 | 0.8 | 0.5;
export const SPLIT_RATIOS: readonly SplitRatio[] = [0.7, 0.8, 0.5] as const;

/** 切分边界：训练段收在 trainEnd（含），验证段从 validStart（含）起——差 1 毫秒。 */
export type SplitBoundary = { trainEnd: number; validStart: number };

/**
 * 精确到毫秒的窗口切分：train = [start, boundary)、valid = [boundary, end]。
 * boundary 落在 start + floor((end-start) * ratio)，因此**同一根棒绝不会同时属于
 * 两段**（trainEnd = boundary-1，validStart = boundary）。
 *
 * 退化窗口一律回 null，而不是硬切出一个空段：窗口未设定（undefined）、非有限数、
 * end ≤ start，或短到某一段会没有任何毫秒可容纳。调用方据此如实说"切不了"，
 * 而不是发一对其中一半必然零棒的 run。
 */
export function splitWindow(
  startMs: number | undefined,
  endMs: number | undefined,
  ratio: SplitRatio,
): SplitBoundary | null {
  if (startMs === undefined || endMs === undefined) return null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  if (endMs <= startMs) return null;
  const boundary = startMs + Math.floor((endMs - startMs) * ratio);
  // boundary === startMs → 训练段空；boundary > endMs → 验证段空（floor 下不会
  // 发生，但边界算术的守卫写全，别让将来换公式时静默退化）。
  if (boundary <= startMs || boundary > endMs) return null;
  return { trainEnd: boundary - 1, validStart: boundary };
}

/**
 * 一对 train/valid run 的声明（POST body 的 split_role/split_group）。后端 RunIn
 * 对未声明字段是 extra="ignore"——这两个键必须真的成为 body 的字段才会落库，
 * 所以它们从这里显式出门，而不是塞进 BacktestConfig 顺风车。
 */
export type SplitDeclaration = { role: "train" | "valid"; group: string };

/**
 * 配对组 id：客户端生成，字符集限死 [A-Za-z0-9_-]（后端把它当标识串落库/回读）。
 * crypto.randomUUID 在部分运行时（老 jsdom）缺失——缺了就只用时间戳基数，绝不因为
 * 一个可选 API 让发射整条路挂掉。
 */
export function newSplitGroupId(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  const rand = uuid
    ? uuid.replace(/-/g, "").slice(0, 8)
    : Math.floor(Math.random() * 0xffffffff).toString(36);
  return `sp_${Date.now().toString(36)}_${rand}`;
}

export function buildBacktestRunBody(
  blueprint: Loom,
  config: BacktestConfig,
  breakpoints: string[] = [],
  split?: SplitDeclaration,
): Record<string, unknown> {
  return {
    blueprint,
    inst: config.inst,
    bar: config.bar,
    ...(config.start_ms !== undefined ? { start_ms: config.start_ms } : {}),
    ...(config.end_ms !== undefined ? { end_ms: config.end_ms } : {}),
    cash: config.cash,
    fee_rate: config.fee_rate,
    slippage_bps: config.slippage_bps,
    playback_ms: PLAYBACK_MS_BY_SPEED[config.speed],
    ws_wait_ms: 300,
    breakpoints,
    mode: "backtest",
    // 切分声明：两个键**同生同死**（后端契约：both-or-neither）。不切分时一个都
    // 不带，body 与既往逐字相同。
    ...(split ? { split_role: split.role, split_group: split.group } : {}),
  };
}

/**
 * F2（按行重跑）：落库 params 的 playback_ms → 速度档。playback_ms 是 speed 的
 * 派生量（PLAYBACK_MS_BY_SPEED），反查即可；未知/缺失值退回 fallback，不臆造。
 */
export function speedFromPlaybackMs(ms: unknown, fallback: BacktestSpeed = "4x"): BacktestSpeed {
  const hit = (Object.keys(PLAYBACK_MS_BY_SPEED) as BacktestSpeed[])
    .find((s) => PLAYBACK_MS_BY_SPEED[s] === ms);
  return hit ?? fallback;
}

/**
 * F2：把一条 run 的**落库 params**（POST /api/runs 的 body 减 blueprint，后端原样
 * 落库；GET /api/runs/{id} 给解析好的对象）还原成一份 BacktestConfig——按行重跑用
 * 它发射，而不是用随时会被编辑的 config 表单。逐字段缺失才退回 fallback（当前
 * config），绝不把两边混着猜：窗口只在 params 真的带了数字时才落，否则不带 key
 * （与 buildBacktestRunBody 的 undefined 语义一致，让后端用数据集边界）。
 */
export function configFromRunParams(
  params: Record<string, unknown> | null | undefined,
  fallback: BacktestConfig,
): BacktestConfig {
  const p = params ?? {};
  const num = (key: string): number | undefined =>
    typeof p[key] === "number" && Number.isFinite(p[key] as number) ? (p[key] as number) : undefined;
  return {
    inst: typeof p.inst === "string" && p.inst ? p.inst : fallback.inst,
    bar: typeof p.bar === "string" && p.bar ? p.bar : fallback.bar,
    ...(num("start_ms") !== undefined ? { start_ms: num("start_ms") } : {}),
    ...(num("end_ms") !== undefined ? { end_ms: num("end_ms") } : {}),
    cash: num("cash") ?? fallback.cash,
    fee_rate: num("fee_rate") ?? fallback.fee_rate,
    slippage_bps: num("slippage_bps") ?? fallback.slippage_bps,
    speed: speedFromPlaybackMs(p.playback_ms, fallback.speed),
  };
}

export function replayCandlesForCursor<T>(candles: T[], cursor?: number): T[] {
  if (cursor === undefined) return candles;
  if (cursor < 0) return [];
  return candles.slice(0, Math.min(candles.length, cursor + 1));
}

export function toDatetimeLocal(ms?: number): string {
  if (ms === undefined) return "";
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function fromDatetimeLocal(value: string): number | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

// W2: exported so Backtest.tsx can clamp a user-pinned window to the pinned
// market's bounds on blueprint switch (previously module-private).
export function clampWindowValue(value: number | undefined, market?: MarketWindow): number | undefined {
  if (value === undefined || !market) return value;
  return Math.max(market.start_ms, Math.min(market.end_ms, value));
}
