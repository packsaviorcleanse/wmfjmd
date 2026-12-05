# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations
from dataclasses import dataclass

# 制度性结算腿的 tag（owner 裁决 B③）：不是任何一根 bar 的策略意图，而是引擎/裁决
# 强制的平仓——`eod_close` 是数据耗尽后的收盘强平（backtest/runner.py），
# `halt_close` 是熔断棒上的清算（brokers/paper.py halt()）。下游凡是"把一笔成交
# 当成策略决策来读"的地方都必须先排除它们：反思闭环按此跳过（nodes/reflection.py），
# 保真度阶梯按此把它们定位成无时序谎言的结算腿（eval/fidelity.py）。
SETTLEMENT_TAGS = frozenset({"eod_close", "halt_close"})

@dataclass(frozen=True)
class Order:
    side: str                  # "buy" | "sell"
    qty: float
    kind: str = "market"       # D1 仅 market
    stop: float | None = None  # 开仓单附带止损
    tag: str = ""

@dataclass(frozen=True)
class Fill:
    ts: int
    side: str
    qty: float
    price: float
    fee: float
    tag: str = ""

@dataclass
class Position:
    qty: float = 0.0           # 有符号：+多 -空
    avg_price: float = 0.0
    stop: float | None = None
