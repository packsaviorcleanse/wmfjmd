// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/EquityChart.tsx
import { createChart, type IChartApi, type ISeriesApi } from "lightweight-charts";
import { useEffect, useRef } from "react";
import { useLang } from "../lib/i18n";

export default function EquityChart({ curve, height = 160, fill = false }: {
  curve: [number, number][]; height?: number;
  // fill：随父容器高度自适应（同 CandleChart——固定高图表在可收缩面板里会被裁）
  fill?: boolean;
}) {
  const { lang } = useLang();
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi>();
  const series = useRef<ISeriesApi<"Area">>();

  // 同 CandleChart：只创建一次，数据更新走 setData（拆建竞态曾孤儿化图表 DOM）
  useEffect(() => {
    if (!ref.current) return;
    const container = ref.current;
    const chartHeight = () => (fill ? container.clientHeight || height : height);
    const c = createChart(container, {
      height: chartHeight(),
      layout: { background: { color: "transparent" }, textColor: "#66748b",
                attributionLogo: false },
      grid: { vertLines: { visible: false }, horzLines: { color: "#e5eaf1" } },
      timeScale: { timeVisible: true },
    });
    chart.current = c;
    series.current = c.addAreaSeries({
      lineColor: "#145ce6", topColor: "rgba(20,92,230,0.18)", bottomColor: "rgba(20,92,230,0.015)",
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

  useEffect(() => {
    const s = series.current;
    if (!s) return;
    s.setData(curve.map(([ts, eq]) => ({ time: (ts / 1000) as never, value: eq })));
    chart.current?.timeScale().fitContent();
  }, [curve, height, fill]);
  const locale = lang === "zh" ? "zh-CN" : "en-US";
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  const first = curve[0];
  const last = curve.at(-1);
  const range = curve.reduce(
    (acc, [, value]) => ({ min: Math.min(acc.min, value), max: Math.max(acc.max, value) }),
    { min: Number.POSITIVE_INFINITY, max: Number.NEGATIVE_INFINITY },
  );
  const chartLabel = !last
    ? (lang === "zh" ? "权益曲线：暂无数据" : "Equity curve: no data")
    : lang === "zh"
      ? `权益曲线，共 ${curve.length} 个证据点；最新权益 ${number.format(last[1])}`
      : `Equity curve with ${curve.length} evidence points; latest equity ${number.format(last[1])}`;
  return (
    <div className={`relative w-full overflow-hidden ${fill ? "h-full" : ""}`}>
      <div ref={ref} role="img" aria-label={chartLabel}
           className={`w-full ${fill ? "h-full" : ""}`} />
      {first && last && (
        <dl className="sr-only">
          <div><dt>{lang === "zh" ? "起始权益" : "Starting equity"}</dt><dd>{number.format(first[1])}</dd></div>
          <div><dt>{lang === "zh" ? "最新权益" : "Latest equity"}</dt><dd>{number.format(last[1])}</dd></div>
          <div><dt>{lang === "zh" ? "区间最低权益" : "Minimum equity"}</dt><dd>{number.format(range.min)}</dd></div>
          <div><dt>{lang === "zh" ? "区间最高权益" : "Maximum equity"}</dt><dd>{number.format(range.max)}</dd></div>
        </dl>
      )}
      {/* 同 CandleChart：右下角叠加署名，不占高度、锚定自家容器 */}
      <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer"
         className="absolute bottom-1 right-1 z-10 text-xs leading-3 text-slate-600 hover:text-slate-400">
        Charting by TradingView
      </a>
    </div>
  );
}
