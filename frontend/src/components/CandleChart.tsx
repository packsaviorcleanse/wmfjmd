// frontend/src/components/CandleChart.tsx
import { createChart, type IChartApi, type ISeriesApi } from "lightweight-charts";
import { useEffect, useRef } from "react";
import { SETTLEMENT_TAGS } from "../lib/backtestHistory";
import { useLang } from "../lib/i18n";

export interface Candle { ts: number; open: number; high: number; low: number; close: number; volume: number; confirmed?: boolean; }
export interface Fill { ts: number; side: string; qty: number; price: number; fee: number; tag: string; }

export default function CandleChart({ candles, fills, height = 320, fill = false }: {
  candles: Candle[];
  fills: Fill[];
  height?: number;
  // fill：随父容器高度自适应（父给 flex-1/min-h-0 之类的弹性高度）。
  // 固定 height 塞进可收缩面板会在矮视口下裁掉时间轴（同族问题第 4 例）。
  fill?: boolean;
}) {
  const { lang } = useLang();
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi>();
  const series = useRef<ISeriesApi<"Candlestick">>();

  // 图表只创建一次（每个 height/fill 生命周期）：此前 deps 含 candles/fills，
  // 每根新 bar 都整图拆建——5s 快照自刷后变成每 5 秒一次拆建，销毁竞态可把
  // 图表 DOM 孤儿化成叠在别的 UI 上的幽灵空壳（用户实测：带十字光标的透明框
  // 压在 SETUP 上）。创建/销毁只在挂载卸载发生，数据更新走下方 setData。
  useEffect(() => {
    if (!ref.current) return;
    const container = ref.current;
    const chartHeight = () => (fill ? container.clientHeight || height : height);
    const c = createChart(container, {
      // attributionLogo 关闭：库注入的绝对定位 logo 曾在拆建竞态下游离；
      // 署名改为组件自渲染的静态链接（见下），许可证合规。
      height: chartHeight(),
      layout: { background: { color: "transparent" }, textColor: "#66748b",
                attributionLogo: false },
      grid: { vertLines: { color: "#e5eaf1" }, horzLines: { color: "#e5eaf1" } },
      timeScale: { timeVisible: true, secondsVisible: false },
    });
    chart.current = c;
    series.current = c.addCandlestickSeries({
      upColor: "#147a68", downColor: "#c7353d", borderVisible: false,
      wickUpColor: "#147a68", wickDownColor: "#c7353d",
    });
    const ro = new ResizeObserver(() => {
      c.applyOptions({ width: container.clientWidth, height: chartHeight() });
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
      c.remove();
      chart.current = undefined;
      series.current = undefined;
    };
  }, [height, fill]);

  // 数据更新：不拆图，只喂数据
  useEffect(() => {
    const s = series.current;
    if (!s) return;
    s.setData(candles.map((c) => ({ time: (c.ts / 1000) as never,
      open: c.open, high: c.high, low: c.low, close: c.close })));
    s.setMarkers(fills.map((f) => ({
      time: (f.ts / 1000) as never,
      position: f.side === "buy" ? "belowBar" : "aboveBar",
      // B③ 配套：制度性结算腿一律灰——镜像 lib/backtestHistory 的 SETTLEMENT_TAGS
      // （后端 brokers/base.py 同一个集合），**不给单个 tag 开特例**。此前这里只认
      // eod_close，于是熔断强平（halt_close）在图上与一次策略卖出一模一样：红色
      // 向下箭头 + "SELL"，而旁边那张成交表正把同一笔标成「熔断强平 · 不是策略下的单」。
      color: SETTLEMENT_TAGS.has(f.tag) ? "#66748b" : f.side === "buy" ? "#147a68" : "#c7353d",
      shape: f.side === "buy" ? "arrowUp" : "arrowDown",
      text: markerText(f),
    })));
    chart.current?.timeScale().fitContent();
  }, [candles, fills, height, fill]);
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 4 });
  const first = candles[0];
  const last = candles.at(-1);
  const chartLabel = !last
    ? (lang === "zh" ? "K 线图：暂无行情数据" : "Candlestick chart: no market data")
    : lang === "zh"
      ? `K 线图，共 ${candles.length} 根，${fills.length} 笔成交；最新收盘价 ${number.format(last.close)}`
      : `Candlestick chart with ${candles.length} candles and ${fills.length} fills; latest close ${number.format(last.close)}`;
  return (
    <div className={`relative w-full overflow-hidden ${fill ? "h-full" : ""}`}>
      {/* fill 模式下 ref 容器高度必须由父链驱动（h-full），否则 clientHeight
          读到的是图表库自己插入的子元素高度——自我参照会锁死尺寸 */}
      <div ref={ref} role="img" aria-label={chartLabel}
           className={`w-full ${fill ? "h-full" : ""}`} />
      {first && last && (
        <dl className="sr-only">
          <div><dt>{lang === "zh" ? "起始时间" : "Start time"}</dt><dd>{new Date(first.ts).toLocaleString(locale)}</dd></div>
          <div><dt>{lang === "zh" ? "结束时间" : "End time"}</dt><dd>{new Date(last.ts).toLocaleString(locale)}</dd></div>
          <div><dt>{lang === "zh" ? "最新开高低收" : "Latest OHLC"}</dt><dd>{[last.open, last.high, last.low, last.close].map((value) => number.format(value)).join(" / ")}</dd></div>
          <div><dt>{lang === "zh" ? "成交笔数" : "Fill count"}</dt><dd>{fills.length}</dd></div>
        </dl>
      )}
      {/* 署名叠加在图表右下角：锚定于本组件的 relative+overflow-hidden 容器，
          不占额外高度（流内版本曾把固定高度面板撑溢出 49px）、结构上跑不出去
          ——TradingView 许可证要求保留署名 */}
      <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer"
         className="absolute bottom-1 right-1 z-10 text-xs leading-3 text-slate-600 hover:text-slate-400">
        Charting by TradingView
      </a>
    </div>
  );
}

// 结算腿的标记词：每个 tag 各有自己的词（"EOD" 与 "HALT" 是两件不同的事，混成一个
// 词等于抹掉熔断这件事）。集合里有、这张表里还没有词的 tag 走下面的兜底——原样吐出
// tag，也绝不让它伪装成 BUY/SELL。
const SETTLEMENT_MARKER_TEXT: Record<string, string> = {
  eod_close: "EOD",
  halt_close: "HALT",
};

function markerText(fill: Fill): string {
  if (fill.tag === "stop") return "STOP";
  const settled = SETTLEMENT_MARKER_TEXT[fill.tag];
  if (settled) return settled;
  if (SETTLEMENT_TAGS.has(fill.tag)) return fill.tag.toUpperCase();
  return fill.side === "buy" ? "BUY" : "SELL";
}
