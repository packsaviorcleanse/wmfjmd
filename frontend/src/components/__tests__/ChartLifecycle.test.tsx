// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import CandleChart from "../CandleChart";
import EquityChart from "../EquityChart";
import { SETTLEMENT_TAGS } from "../../lib/backtestHistory";

const mocks = vi.hoisted(() => ({
  resizeCallbacks: [] as ResizeObserverCallback[],
  applyOptions: vi.fn(),
  remove: vi.fn(),
  setData: vi.fn(),
  setMarkers: vi.fn(),
  fitContent: vi.fn(),
}));

vi.mock("lightweight-charts", () => ({
  createChart: vi.fn(() => ({
    addAreaSeries: vi.fn(() => ({ setData: mocks.setData })),
    addCandlestickSeries: vi.fn(() => ({
      setData: mocks.setData,
      setMarkers: mocks.setMarkers,
    })),
    applyOptions: mocks.applyOptions,
    remove: mocks.remove,
    timeScale: vi.fn(() => ({ fitContent: mocks.fitContent })),
  })),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MockResizeObserver {
  constructor(callback: ResizeObserverCallback) {
    mocks.resizeCallbacks.push(callback);
  }

  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(el: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  mocks.resizeCallbacks.length = 0;
  mocks.applyOptions.mockClear();
  mocks.remove.mockClear();
  mocks.setData.mockClear();
  mocks.setMarkers.mockClear();
  mocks.fitContent.mockClear();
});

describe("chart lifecycle", () => {
  it("ignores late candle chart resize callbacks after unmount", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    render(createElement(CandleChart, { candles: [], fills: [], height: 120 }));
    const callback = mocks.resizeCallbacks[0];
    act(() => { root?.unmount(); });

    expect(() => callback([], {} as ResizeObserver)).not.toThrow();
  });

  it("ignores late equity chart resize callbacks after unmount", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    render(createElement(EquityChart, { curve: [], height: 120 }));
    const callback = mocks.resizeCallbacks[0];
    act(() => { root?.unmount(); });

    expect(() => callback([], {} as ResizeObserver)).not.toThrow();
  });
});

// ── B③ 配套（audit review）：结算腿在图上不许伪装成策略成交 ──────────────────
// brokers/base.py 的 SETTLEMENT_TAGS = {eod_close, halt_close}，前端由
// lib/backtestHistory.ts 逐字镜像。TradesTable / backtestHistory / Backtest 这一轮都扫过
// 了，CandleChart 漏了：它只认 eod_close，于是熔断强平（halt_close）画成红色向下箭头 +
// "SELL"，与一次策略卖出一模一样——而隔壁那张成交表正把同一笔标成「熔断强平 · 不是策略
// 下的单」。同一屏两个面板对同一笔成交给出相反的读法。
describe("CandleChart — settlement legs are not drawn as strategy orders", () => {
  const fill = (tag: string, side = "sell") =>
    ({ ts: 60_000, side, qty: 1, price: 100, fee: 0.1, tag });

  const markers = () => mocks.setMarkers.mock.calls.at(-1)![0] as
    { color: string; text: string; shape: string }[];

  it("greys BOTH settlement tags and gives each its own word", () => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    render(createElement(CandleChart, {
      candles: [], height: 120,
      fills: [fill("eod_close"), fill("halt_close"), fill("stop"), fill("", "buy")],
    }));
    const m = markers();
    // 结算腿：灰。回归点——halt_close 此前落到 side 的红/绿。
    expect(m[0].color).toBe("#66748b");
    expect(m[1].color).toBe("#66748b");
    expect(m[1].text).toBe("HALT");
    expect(m[1].text).not.toBe("SELL");
    expect(m[0].text).toBe("EOD");
    // 策略成交逐字不变（回归锁）。
    expect(m[2].text).toBe("STOP");
    expect(m[3].color).toBe("#147a68");
    expect(m[3].text).toBe("BUY");
  });

  it("a future settlement tag falls back to its own name, never to BUY/SELL", () => {
    // 颜色走的是集合（SETTLEMENT_TAGS），文字表里暂无词条的结算 tag 原样吐出 tag：
    // 宁可屏幕上出现一个陌生的词，也不让一次制度性平仓冒充策略决策。
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    const spy = vi.spyOn(SETTLEMENT_TAGS as Set<string>, "has")
      .mockImplementation((t: string) => t === "margin_call" || t === "eod_close"
        || t === "halt_close");
    render(createElement(CandleChart, { candles: [], height: 120,
                                        fills: [fill("margin_call")] }));
    const m = markers();
    expect(m[0].color).toBe("#66748b");
    expect(m[0].text).toBe("MARGIN_CALL");
    spy.mockRestore();
  });
});
