from __future__ import annotations
from alphaloom.graph.types import PinType
from alphaloom.nodes.registry import node
from alphaloom.brokers.base import Order
from alphaloom.runtime.events import is_warmup

@node(type="execute_order", category="execution",
      inputs={"signal": PinType.RISK_STAMPED_SIGNAL},
      outputs={"submitted": PinType.BOOL},
      title={"zh": "执行下单", "en": "Execute Order"},
      description={"zh": "盖章信号转为纸上经纪商差量单", "en": "Risk-stamped signal → paper-broker delta order"},
      icon="⚡")
class ExecuteOrderNode:
    def setup(self, params):
        pass
    def on_bar(self, ctx, inputs):
        sig = inputs["signal"]
        broker = ctx.broker
        # 预热播种棒是"补历史上下文"，不是"补历史交易"：确定性蓝图（ema_cross）
        # 在预热棒上会合法出信号，若不拦，这些历史单会挂到 broker、在首根实时
        # 棒开盘价成交——凭空多出会话开始前的仓位。预热段一律不提交。
        if is_warmup(ctx):
            return {"submitted": False}
        if sig is None or broker is None or broker.halted or sig["side"] == "hold":
            return {"submitted": False}
        cur = broker.position().qty
        target = {"long": sig["qty"], "short": -sig["qty"], "flat": 0.0}[sig["side"]]
        delta = target - cur
        if abs(delta) < 1e-12:
            return {"submitted": False}
        ok = broker.submit(Order(side="buy" if delta > 0 else "sell",
                                 qty=abs(delta), stop=sig.get("stop"),
                                 tag=sig.get("reason", "")))
        return {"submitted": bool(ok)}
