# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations
from alphaloom.brokers.base import Order, Fill, Position

class PaperBroker:
    def __init__(self, initial_cash: float = 10_000.0, fee_rate: float = 0.0005,
                 slippage_bps: float = 0.0):
        self.cash = initial_cash
        self.initial_cash = initial_cash
        self.fee_rate = fee_rate
        self.slippage_bps = slippage_bps
        self._pos = Position()
        self._pending: list[Order] = []
        self.fills: list[Fill] = []
        self.equity_curve: list[tuple[int, float]] = []
        self._round_trips: list[float] = []
        # 平仓事件日志（D3 反思闭环接缝）：每笔往返平掉后追加 {ts, pnl, entry_side}，
        # 供 ReflectorNode 读 ctx.broker.closed_trades 拿最近平仓 pnl（不占决策引脚）。
        self.closed_trades: list[dict] = []
        self._entry_cost = 0.0
        self._halted = False
        self._halt_reason = ""
        self._last_close = 0.0
        self._last_ts = 0
        # 熔断棒清算的自述账（owner 裁决 B③）：清算腿的**有符号**持仓、被 halt()
        # 作废的挂单数、熔断棒 ts。summary() 恒带三个键（未熔断时 0/0/None）——
        # 与 halted/halt_reason 同款"诚实零值优于缺键"。
        self._halt_close_qty = 0.0
        self._halt_cancelled = 0

    def submit(self, order: Order) -> bool:
        if order.qty <= 0:
            return False
        if self._halted:
            return False
        self._pending.append(order)
        return True

    def cancel_pending(self) -> int:
        """作废尚未撮合的挂单，返回丢弃数量（不动持仓/现金/止损）。

        存在理由：挂单的成交语义是"下一根 bar 开盘"（见 on_bar 的时序契约）。
        数据耗尽后没有下一根真实 bar，回测收尾必须先作废末根的决策挂单，否则
        它会和收盘强平单一起在合成结算 bar 上成交（见 run_backtest 收尾块）。"""
        n = len(self._pending)
        self._pending.clear()
        return n

    def halt(self, reason: str) -> None:
        """熔断=**在熔断棒清算**：作废挂单、以熔断棒收盘价市价平掉持仓
        （tag="halt_close"）、此后拒新单（submit 返回 False）。

        owner 裁决 B③（原语义"清挂单、拒新单、持仓保留现场"是三重不诚实）：
        旧实现只翻标志位，而 on_bar 的止损分支不看 `_halted`，于是熔断后止损照旧
        成交、回测循环照旧跑到数据耗尽、且收尾强平被 `not broker.halted` 跳过——
        一个"已熔断"的 run 的 PnL 继续动，最后停在一个未实现的盯市数上。现在
        "熔断"在两个 surface 上是同一件事：**这一根平掉、这一根停**（回测
        backtest/runner.py 与 live api/live.py 都在看见 halted 的那根 break）。

        清算腿走 `_fill`（含滑点的不利调价、手续费、往返账本、closed_trades），
        与 EOD 强平腿同构；成交价取 `_last_close`——on_bar 已把它更新成**本根**
        收盘价，而 halt() 只可能由本根的 engine.step 调用（kill_switch），故这是
        熔断棒自己的价，不是凭空造价。无持仓/尚无价格（预热前）→ 不造腿。
        幂等：已熔断再调不再补第二条清算腿（原因保留首次裁决）。

        清算腿**不进策略成交的语义**：tag="halt_close" 与 EOD 的 "eod_close"
        同级——保真度阶梯把它当结算腿（无时序谎言，见 eval/fidelity.py
        replay_intents），Terminal 成交表据此标注它不是策略意图。
        """
        if self._halted:
            return
        self._halted = True
        self._halt_reason = reason
        # 作废挂单**并计数**：挂单的成交语义是"下一根开盘"，而熔断后不再有下一根
        # （两个 surface 都在这一根 break）。静默扔掉一次决策等于隐瞒——数进
        # summary.halt_cancelled_orders（同 eod_cancelled_orders 的诚实要求）。
        self._halt_cancelled = len(self._pending)
        self._pending.clear()
        qty = self._pos.qty
        if abs(qty) > 1e-12 and self._last_close > 0:
            self._halt_close_qty = qty
            self._fill(self._last_ts,
                       Order("sell" if qty > 0 else "buy", abs(qty), tag="halt_close"),
                       self._last_close)

    @property
    def halted(self) -> bool:
        return self._halted

    @property
    def halt_reason(self) -> str:
        """熔断原因（未熔断时为空串）。summary() 早就带它；live worker 的 halted
        状态事件也要在**会话中途**读它——不该为了一个字符串跑一整次 summary()。"""
        return self._halt_reason

    def position(self) -> Position:
        return self._pos

    def equity(self) -> float:
        return self.cash + self._pos.qty * self._last_close

    def mark_price(self) -> float:
        """最近成交/收盘价（on_bar 每根更新）。RiskGate 据此把名义敞口换算成
        杠杆倍数（notional = qty × mark_price）；0 表示尚无价格（预热前/未开跑）。"""
        return self._last_close

    def on_bar(self, candle: dict) -> None:
        """时序契约：必须先于当根 engine.step 调用——本方法以当根开盘价撮合
        上一根 bar 决策提交的挂单并检查止损（次 bar 开盘成交语义的另一半，
        见 run_backtest 主循环）。"""
        o = float(candle["open"])
        pending, self._pending = self._pending, []
        for od in pending:
            self._fill(int(candle["ts"]), od, o)
        p = self._pos
        # 止损基价钳进本根的可成交区间：跳空穿过止损时，止损价本身在这根 bar 里
        # **从未成交过**，能实际执行的最早价格是开盘价。故多头取 min(open, stop)、
        # 空头取 max(open, stop)——这是物理可能性钳制（成交价不得越出 [low, high]），
        # 不是滑点模型（滑点仍在 _fill 里按 bps 叠加）。非跳空 bar 上恒等（多头
        # open >= stop ⇒ min == stop），故既有成交价与 bps=0 的浮点恒等回归锁不受扰动。
        if p.qty > 0 and p.stop is not None and float(candle["low"]) <= p.stop:
            self._fill(int(candle["ts"]), Order("sell", p.qty, tag="stop"), min(o, p.stop))
        elif p.qty < 0 and p.stop is not None and float(candle["high"]) >= p.stop:
            self._fill(int(candle["ts"]), Order("buy", -p.qty, tag="stop"), max(o, p.stop))
        self._last_close = float(candle["close"])
        self._last_ts = int(candle["ts"])
        # 权益曲线是**结算前**的逐根盯市序列，每根数据 bar 恰好一点——B③ 之后依旧
        # 如此（裁决记录于此，此前只有 EOD 一侧写了半句）。本方法在当根 engine.step
        # **之前**跑，而两条结算腿都发生在那之后：halt_close 在 engine.step 里由
        # halt() 成交，eod_close 在 runner 收尾成交。故熔断棒/末根的那一点看不见
        # 清算成本，于是
        #     equity_curve[-1][1] - initial_cash  !=  summary.net_pnl
        # 对熔断 run 与正常跑完的 run **一样**成立，差额恰是那条腿的费用（含滑点）。
        # 含结算的头号数字是 net_pnl；max_drawdown 同样算在这条盯市曲线上。
        # 不要靠"改写最后一点"去抹平这个差：那会让熔断 run 的曲线含结算、正常 run
        # 的不含，重新造出跨 run 不同口径——正是
        # test_halted_and_clean_runs_report_num_trades_on_the_same_basis 要防的东西。
        # 规格见 tests/test_halt_settlement.py 的
        # test_equity_curve_is_a_pre_settlement_series_for_halt_as_for_eod。
        self.equity_curve.append((int(candle["ts"]), self.equity()))

    def _fill(self, ts: int, od: Order, price: float) -> None:
        # 单一成交价接缝（D-Task 1）：滑点=不利方向调价——买单抬价、卖单压价，
        # bps=0 时 (1±0) 是精确的浮点恒等乘法，不扰动既有成交价（回归锁）。
        adj = self.slippage_bps / 1e4
        price = price * (1 + adj) if od.side == "buy" else price * (1 - adj)
        fee = od.qty * price * self.fee_rate
        signed = od.qty if od.side == "buy" else -od.qty
        p = self._pos
        closing = (p.qty > 0 > signed) or (p.qty < 0 < signed)
        crossed = closing and abs(signed) > abs(p.qty)   # 反手：平掉全部旧仓并反向开新仓
        new_qty = p.qty + signed
        if closing:
            closed_qty = min(abs(p.qty), abs(signed))
            close_fee = fee * (closed_qty / abs(signed)) if signed else 0.0
            open_fee = fee - close_fee
            entry_cost_closed = (
                self._entry_cost * (closed_qty / abs(p.qty)) if p.qty else 0.0
            )
            entry_cost_remaining = max(0.0, self._entry_cost - entry_cost_closed)
            pnl = (price - p.avg_price) * closed_qty * (1 if p.qty > 0 else -1)
            net_pnl = pnl - close_fee - entry_cost_closed
            self._round_trips.append(net_pnl)
            # entry_side = 被平掉的持仓方向（p.qty>0 是多头往返）
            # tag = 平掉它的那张单的 tag（B③）：反思闭环据此把**制度性结算腿**
            # （halt_close/eod_close，见 SETTLEMENT_TAGS）与策略自己的平仓区分开——
            # 没有哪根 bar 的策略"想"平熔断清算腿，给它写一条讲决策质量的教训是
            # 往共享经验库里塞假话（见 nodes/reflection.py 的消费点）。
            self.closed_trades.append(
                {"ts": ts, "pnl": net_pnl, "entry_side": "long" if p.qty > 0 else "short",
                 "tag": od.tag})
            if crossed:
                self._entry_cost = open_fee
            elif new_qty == 0:
                self._entry_cost = 0.0
            else:
                self._entry_cost = entry_cost_remaining
        else:
            self._entry_cost += fee
        if not closing and (p.qty == 0 or abs(new_qty) > abs(p.qty)):
            total = p.avg_price * abs(p.qty) + price * abs(signed)
            p.avg_price = total / (abs(p.qty) + abs(signed))
        if crossed:
            p.avg_price = price          # 反手剩余部分按本次成交价计新仓成本
            p.stop = od.stop             # 反手=新仓位：不继承旧方向止损（Task 11 TDD 发现的真 bug）
        if new_qty == 0:
            p.avg_price = 0.0
            p.stop = None
        elif od.stop is not None:
            p.stop = od.stop
        p.qty = new_qty
        self.cash -= signed * price + fee
        self.fills.append(Fill(ts, od.side, od.qty, price, fee, od.tag))

    def summary(self) -> dict:
        eq = [e for _, e in self.equity_curve] or [self.initial_cash]
        peak, max_dd = eq[0], 0.0
        for v in eq:
            peak = max(peak, v)
            max_dd = max(max_dd, (peak - v) / peak if peak > 0 else 0.0)
        wins = [x for x in self._round_trips if x > 0]
        losses = [-x for x in self._round_trips if x < 0]
        return {
            "net_pnl": round(self.equity() - self.initial_cash, 8),
            "return_pct": round((self.equity() / self.initial_cash - 1) * 100, 4),
            "max_drawdown": round(max_dd, 6),
            "num_trades": len(self._round_trips),
            "win_rate": round(len(wins) / len(self._round_trips), 4) if self._round_trips else 0.0,
            "profit_factor": round(sum(wins) / sum(losses), 4) if losses else (float("inf") if wins else 0.0),
            "halted": self._halted,
            "halt_reason": self._halt_reason,
            # 熔断清算自述（B③）：读者要能只看 summary 就知道"终值算到哪根、
            # 那根平掉了多少、丢了几张挂单"，不必去扒 fills。未熔断 → 0/0/None。
            "halt_bar_ts": self._last_ts if self._halted else None,
            "halt_close_qty": round(self._halt_close_qty, 12),   # 有符号：+ 平多 / − 平空
            "halt_cancelled_orders": self._halt_cancelled,
        }
