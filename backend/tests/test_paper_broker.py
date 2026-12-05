# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import pytest

from alphaloom.brokers.base import Order
from alphaloom.brokers.paper import PaperBroker

def _bar(ts, o, h, l, c):
    return {"ts": ts, "open": o, "high": h, "low": l, "close": c, "volume": 1.0}

def test_market_fill_next_bar_open():
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 10, 11, 9, 10))
    b.submit(Order(side="buy", qty=1.0))
    assert b.fills == []
    b.on_bar(_bar(60_000, 12, 13, 11, 12))
    assert len(b.fills) == 1 and b.fills[0].price == 12.0
    assert b.position().qty == 1.0

def test_stop_loss_triggers():
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 10, 11, 9, 10))
    b.submit(Order(side="buy", qty=1.0, stop=8.0))
    b.on_bar(_bar(60_000, 10, 11, 9, 10))
    b.on_bar(_bar(120_000, 9, 9.5, 7.5, 8.5))
    assert b.position().qty == 0.0
    exit_fill = b.fills[-1]
    assert exit_fill.side == "sell" and exit_fill.price == 8.0

def test_equity_and_summary():
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.0)
    bars = [_bar(0, 10, 11, 9, 10), _bar(60_000, 10, 12, 10, 12),
            _bar(120_000, 12, 13, 11, 13), _bar(180_000, 13, 13, 12, 12)]
    b.on_bar(bars[0]); b.submit(Order(side="buy", qty=1.0))
    b.on_bar(bars[1])
    b.on_bar(bars[2]); b.submit(Order(side="sell", qty=1.0))
    b.on_bar(bars[3])
    assert b.equity() == 1000.0 + 3.0
    s = b.summary()
    assert s["num_trades"] == 1 and s["net_pnl"] == 3.0
    assert s["win_rate"] == 1.0 and s["max_drawdown"] >= 0.0
    assert len(b.equity_curve) == 4

def test_fee_applied():
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.001)
    b.on_bar(_bar(0, 10, 10, 10, 10))
    b.submit(Order(side="buy", qty=2.0))
    b.on_bar(_bar(60_000, 10, 10, 10, 10))
    assert b.fills[0].fee == 2.0 * 10 * 0.001

def test_halted_broker_rejects():
    b = PaperBroker(initial_cash=1000.0)
    b.halt("kill switch")
    assert b.submit(Order(side="buy", qty=1.0)) is False

def test_reversal_resets_avg_price():
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 10, 10, 10, 10))
    b.submit(Order(side="buy", qty=2.0))
    b.on_bar(_bar(60_000, 10, 10, 10, 10))      # 多 2 @10
    b.submit(Order(side="sell", qty=3.0))
    b.on_bar(_bar(120_000, 12, 12, 12, 12))     # 反手：平 2 开空 1 @12
    p = b.position()
    assert p.qty == -1.0 and p.avg_price == 12.0
    assert b.summary()["num_trades"] == 1        # 只有平掉的 2 手计一笔往返

def test_partial_close_allocates_entry_and_exit_fees_proportionally():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.01)
    b.on_bar(_bar(0, 100, 100, 100, 100))
    b.submit(Order(side="buy", qty=10.0))
    b.on_bar(_bar(60_000, 100, 100, 100, 100))
    b.submit(Order(side="sell", qty=4.0))
    b.on_bar(_bar(120_000, 110, 110, 110, 110))

    assert b.position().qty == 6.0
    assert b.closed_trades[-1]["pnl"] == pytest.approx(31.6)
    assert b._entry_cost == pytest.approx(6.0)


def test_reversal_splits_close_and_new_entry_fees():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.01)
    b.on_bar(_bar(0, 100, 100, 100, 100))
    b.submit(Order(side="buy", qty=10.0))
    b.on_bar(_bar(60_000, 100, 100, 100, 100))
    b.submit(Order(side="sell", qty=15.0))
    b.on_bar(_bar(120_000, 110, 110, 110, 110))

    p = b.position()
    assert p.qty == -5.0 and p.avg_price == 110.0
    assert b.closed_trades[-1]["pnl"] == pytest.approx(79.0)
    assert b._entry_cost == pytest.approx(5.5)


# ---------------------------------------------------------------------------
# 跳空穿越止损（audit HIGH）：旧实现无条件以 p.stop 为基价成交，哪怕那根 bar 的
# 整个 [low, high] 都在止损之外——记下一个**从未成交过**的价格。修法是物理可能性
# 钳制：多头 min(open, stop)、空头 max(open, stop)。非跳空 bar 上恒等（多头
# open >= stop ⇒ min == stop），故既有成交价与 bps=0 浮点恒等锁不受扰动。
# ---------------------------------------------------------------------------

def test_stop_fill_clamped_to_bar_range_on_gap_down():
    """多头止损 98，次根直接跳空到 open=90（high=92）：成交价必须是 90，
    不能是那根 bar 从未触及的 98。"""
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=10.0, stop=98.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))          # 入场 @100，止损 98 就位
    gap = _bar(120_000, 90, 92, 85, 88)
    b.on_bar(gap)

    exit_fill = b.fills[-1]
    assert exit_fill.tag == "stop" and exit_fill.side == "sell"
    assert exit_fill.price == 90.0
    # 不可能性不变量：成交价永不越出该 bar 的 [low, high]
    assert gap["low"] <= exit_fill.price <= gap["high"]
    assert b.position().qty == 0.0


def test_stop_fill_clamped_to_bar_range_on_gap_up_short():
    """空头止损 102，次根跳空到 open=110（low=108）：成交价必须是 110。"""
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="sell", qty=10.0, stop=102.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))          # 开空 @100，止损 102 就位
    gap = _bar(120_000, 110, 115, 108, 112)
    b.on_bar(gap)

    exit_fill = b.fills[-1]
    assert exit_fill.tag == "stop" and exit_fill.side == "buy"
    assert exit_fill.price == 110.0
    assert gap["low"] <= exit_fill.price <= gap["high"]
    assert b.position().qty == 0.0


def test_gapped_entry_and_stop_on_same_bar_books_zero_not_fabricated_profit():
    """入场单自带止损、执行那根就跳空穿过它：旧实现先以 open=90 成交入场、
    再以 stop=98 平掉，凭空造出 +80 的"盈利"往返（win_rate 1.0）。钳制后两腿
    同为 90，净盈亏严格 0。"""
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=10.0, stop=98.0))
    b.on_bar(_bar(60_000, 90, 92, 85, 88))             # 入场与止损同根，且跳空

    entry, exit_fill = b.fills[0], b.fills[-1]
    assert entry.price == 90.0 and exit_fill.price == 90.0
    s = b.summary()
    assert s["net_pnl"] == 0.0
    assert s["win_rate"] == 0.0                        # 不再是伪造的 1.0


def test_cancel_pending_drops_queue_and_reports_count():
    """cancel_pending 只作废挂单：返回丢弃数，持仓/现金/成交记录一律不动。

    存在理由（审计 51）：挂单的成交语义是"下一根 bar 开盘"，数据耗尽后没有
    下一根真实 bar，回测收尾必须先把末根决策单作废掉。"""
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 10, 11, 9, 10))
    b.submit(Order(side="buy", qty=1.0))
    b.on_bar(_bar(60_000, 10, 11, 9, 10))              # 建仓 1 手 @10
    cash_before, qty_before, fills_before = b.cash, b.position().qty, len(b.fills)

    b.submit(Order(side="sell", qty=1.0))
    b.submit(Order(side="sell", qty=2.0))
    assert b.cancel_pending() == 2

    assert b.cash == cash_before                       # 未撮合 → 现金不动
    assert b.position().qty == qty_before == 1.0       # 持仓不动
    assert len(b.fills) == fills_before                # 不产生成交
    b.on_bar(_bar(120_000, 10, 11, 9, 10))             # 作废是真的：下一根不再补撮
    assert len(b.fills) == fills_before
    assert b.position().qty == 1.0


def test_cancel_pending_on_empty_queue_is_zero_and_harmless():
    b = PaperBroker(initial_cash=1000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 10, 11, 9, 10))
    assert b.cancel_pending() == 0
    assert b.position().qty == 0.0 and b.cash == 1000.0
