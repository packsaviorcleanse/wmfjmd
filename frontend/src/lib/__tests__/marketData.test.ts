// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/marketData.test.ts
// F-Task 2: client-side CSV → candle parser for the Backtest 数据 block's CSV
// import path. Mirrors the backend validation matrix (test_market_import.py)
// where cheap: finite/positive prices + strictly-increasing ts + first bad
// row named in the error. high>=low is deliberately NOT checked here (spec:
// left to the backend's 422; keeping the client parser cheap).
import { describe, expect, it } from "vitest";
import { parseCsvCandles } from "../marketData";

describe("parseCsvCandles", () => {
  it("parses a valid CSV with ts,open,high,low,close,vol in header order", () => {
    const csv = [
      "ts,open,high,low,close,vol",
      "0,1.0,2.0,0.5,1.5,10",
      "60000,1.5,2.5,1.0,2.0,11",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candles).toEqual([
      { ts: 0, open: 1.0, high: 2.0, low: 0.5, close: 1.5, vol: 10 },
      { ts: 60_000, open: 1.5, high: 2.5, low: 1.0, close: 2.0, vol: 11 },
    ]);
  });

  it("maps columns by header name regardless of column order", () => {
    const csv = [
      "close,ts,open,vol,high,low",
      "1.5,0,1.0,10,2.0,0.5",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candles).toEqual([
      { ts: 0, open: 1.0, high: 2.0, low: 0.5, close: 1.5, vol: 10 },
    ]);
  });

  it("treats vol as optional — omitted column leaves candles without vol", () => {
    const csv = [
      "ts,open,high,low,close",
      "0,1.0,2.0,0.5,1.5",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candles).toEqual([{ ts: 0, open: 1.0, high: 2.0, low: 0.5, close: 1.5 }]);
  });

  it("accepts an ISO-8601 ts and converts it to a ms epoch", () => {
    const csv = [
      "ts,open,high,low,close",
      "1970-01-01T00:00:00.000Z,1.0,2.0,0.5,1.5",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.candles[0].ts).toBe(0);
  });

  it("rejects a CSV missing a required column, naming it", () => {
    const csv = [
      "ts,open,high,low",
      "0,1.0,2.0,0.5",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("close");
  });

  it("rejects a non-finite/non-positive price, naming the first bad row", () => {
    const csv = [
      "ts,open,high,low,close",
      "0,1.0,2.0,0.5,1.5",
      "60000,-1.0,2.0,0.5,1.5",
      "120000,1.0,2.0,0.5,1.5",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("row 1");
    expect(result.error).toContain("open");
  });

  it("rejects non-strictly-increasing ts, naming the first bad row", () => {
    const csv = [
      "ts,open,high,low,close",
      "0,1.0,2.0,0.5,1.5",
      "0,1.5,2.5,1.0,2.0",
    ].join("\n");
    const result = parseCsvCandles(csv);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("row 1");
    expect(result.error).toContain("ts");
  });

  it("rejects an empty file", () => {
    const result = parseCsvCandles("");
    expect(result.ok).toBe(false);
  });

  it("rejects a header-only file with no data rows", () => {
    const result = parseCsvCandles("ts,open,high,low,close");
    expect(result.ok).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F-CSV（owner ruling id29 option B）—— modalDeltaMs：相邻 ts 的**众数**间隔。
// 这里只测「测得准不准」；「测出来要怎么办」（confirm 而非硬拦）在
// pages/__tests__/Backtest.test.tsx 的 F-CSV 块里。
// ─────────────────────────────────────────────────────────────────────────────
describe("parseCsvCandles — modalDeltaMs (bar spacing measurement)", () => {
  const rows = (...ts: number[]): string =>
    ["ts,open,high,low,close", ...ts.map((t) => `${t},1.0,2.0,0.5,1.5`)].join("\n");

  it("reports the uniform spacing of an evenly spaced file", () => {
    const result = parseCsvCandles(rows(0, 60_000, 120_000, 180_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modalDeltaMs).toBe(60_000);
  });

  it("reports the hourly spacing that the '1m' default would silently mislabel", () => {
    const result = parseCsvCandles(rows(0, 3_600_000, 7_200_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modalDeltaMs).toBe(3_600_000);
  });

  it("is null when spacing is unknowable (a single data row)", () => {
    const result = parseCsvCandles(rows(0));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 一根棒没有"相邻"可言——0 会是个编出来的数字，null 才是真话。
    expect(result.modalDeltaMs).toBeNull();
  });

  it("survives gaps: the modal delta is the base bar, not the gap or the mean", () => {
    // 真实导出常带缺口（维护/停牌）。5 个 1m 间隔 + 一个 1H 缺口：均值会被拖到
    // ~10m，首差之外的任何单点也不可靠；众数仍如实报 1m。
    const result = parseCsvCandles(
      rows(0, 60_000, 120_000, 180_000, 240_000, 300_000, 3_900_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modalDeltaMs).toBe(60_000);
  });

  // 审计复审：这个用例此前只喂 rows(0, 60_000, 180_000)，差值按**插入序**是
  // [60_000, 120_000]，于是 60_000 靠 `count > bestCount`（1 > 0）先胜出，并列子句
  // （`count === bestCount && delta < best`）一次都没被求值——把那条子句整段删掉、
  // 退回朴素的"首个最大值"，断言照旧通过。真正能分辨的是**反向插入序**。
  // 两种插入序都钉住，才是"并列取较小"这个名字所声明的性质。
  it("prefers the smaller interval when two spacings tie (smaller seen first)", () => {
    // 一个 1m、一个 2m —— 并列。缺口只会造出比真实周期更大的差值，所以较小的
    // 那个更可能是基准周期（文档化的确定性行为，见 modalTsDelta 注释）。
    const result = parseCsvCandles(rows(0, 60_000, 180_000));   // deltas: 60_000, 120_000
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modalDeltaMs).toBe(60_000);
  });

  it("prefers the smaller interval when two spacings tie (LARGER seen first)", () => {
    // deltas: 120_000, 60_000 —— 朴素的首个最大值会报 120_000，把一个"每小时上下"的
    // 文件的基准周期标错，而 Backtest 的 CSV 导入确认框正是拿这个数说话。
    const result = parseCsvCandles(rows(0, 120_000, 180_000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.modalDeltaMs).toBe(60_000);
  });
});
