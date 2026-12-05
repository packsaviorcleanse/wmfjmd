// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/TradesTable.tsx
import type { Fill } from "./CandleChart";
import { useLang } from "../lib/i18n";
import { formatEvidenceMoment } from "../lib/formatLocale";

// 裁定 B③ 的前端半边：熔断（kill switch）触发时后端在**熔断棒**上按市价平掉未平持仓，
// 那一笔成交带 tag="halt_close"（brokers/paper.py::halt()）。它落在与策略下单同一张
// fills 表里，但它不是策略下的单——一个读表的人若把它当成"策略在最低点认赔离场"，
// 会对着一次风控动作去调参数。所以这一行必须自己说明白身份。
//
// 契约已落地并已核对：backend/alphaloom/brokers/base.py 的 `SETTLEMENT_TAGS`
// （frozenset({"eod_close", "halt_close"})）是这套词汇的真源，前端侧的镜像是
// lib/backtestHistory.ts 的同名导出 + isStrategyFill。
//
// 这里刻意**只**认 halt_close，而不用那个集合：徽章的措辞是熔断专属的（"熔断强平"），
// 对 eod_close（数据耗尽后的收盘强平）说这句话是错的。另一条结算腿要不要也在本表上
// 挂标注，归属结算词汇的那位所有者，不在本次裁定的范围内——所以本表对它逐字保持原样。
// 判据是**精确相等**，绝不按子串猜：叫 "halt_close_pending" 或 "no_halt_close" 的 tag
// 不该被冒领。
const HALT_CLOSE_TAG = "halt_close";

export default function TradesTable({ fills }: { fills: Fill[] }) {
  const { lang, t } = useLang();
  // 表头走词典（审计 W2）；行内的 side/tag 值仍是后端机器词，按约定原样。
  const headers = [t("colTime"), t("colSide"), t("colQty"),
                   t("colPrice"), t("colFee"), t("colTag")];
  return (
    <div className="panel overflow-auto max-h-64">
      <table className="w-full text-xs">
        <thead className="text-slate-500 sticky top-0 bg-panel">
          <tr>{headers.map((h) =>
            <th key={h} className="text-left px-2 py-1 font-normal">{h}</th>)}</tr>
        </thead>
        <tbody className="font-mono">
          {fills.map((f, i) => {
            const halt = f.tag === HALT_CLOSE_TAG;
            return (
            <tr key={i} data-testid={halt ? "fill-halt-close" : undefined}
                className={`border-t border-edge/50${halt ? " bg-loom-amber/10" : ""}`}>
              <td className="px-2 py-0.5 text-slate-400">{formatEvidenceMoment(f.ts, lang)}</td>
              <td className={`px-2 ${f.side === "buy" ? "text-loom-green" : "text-loom-red"}`}>{f.side}</td>
              <td className="px-2">{+f.qty.toFixed(6)}</td>
              <td className="px-2">{+f.price.toFixed(4)}</td>
              <td className="px-2 text-slate-500">{+f.fee.toFixed(4)}</td>
              {/* 机器词照旧原样上屏（外部工具按它对账），但旁边补一枚说人话的徽章。 */}
              <td className="px-2 text-slate-500">
                {f.tag}
                {halt && (
                  <span title={t("fillHaltCloseHint")}
                        className="ml-1.5 rounded bg-loom-amber/25 px-1 py-0.5 text-xs
                                   font-sans text-loom-amber">
                    {t("fillHaltClose")}
                  </span>)}
              </td>
            </tr>);
          })}
        </tbody>
      </table>
    </div>
  );
}
