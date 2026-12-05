# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations
from alphaloom.graph.types import Choice, ParamSpec, PinType
from alphaloom.nodes.registry import node
from alphaloom.nodes.trace import strip_trace

@node(type="position_sizer", category="risk",
      inputs={"signal": PinType.SIGNAL, "candle": PinType.CANDLE},
      outputs={"sized": PinType.SIGNAL},
      params={"risk_pct": ParamSpec(type=float, default=0.02, min=0, max=1,
                                    label={"zh": "每笔风险", "en": "Risk %"}),
              "mode": ParamSpec(type=str, default="risk", widget="select",
                                choices=(Choice("risk"), Choice("full")),
                                label={"zh": "定量模式", "en": "Sizing mode"},
                                help={"zh": "risk=风险预算；full=满仓不带杠杆", "en": "risk=budget; full=all-equity"})},
      title={"zh": "仓位计算", "en": "Position Sizer"}, icon="⚖️")
class PositionSizerNode:
    """两种定量模式：
    - **risk**（默认）：按每笔风险预算定量，qty = 权益 × risk_pct / 止损距离。
      止损越紧仓位越大——可能隐含杠杆，交给下游 RiskGate 的杠杆上限兜底。
    - **full**（满仓不带杠杆）：qty = 权益 / 价格，把全部权益一次性铺满、名义敞口
      恰好等于权益（杠杆 1.0）。用于「每个信号都满仓、纯看信号质量」的测试。
      仍要求带止损（RiskGate require_stop + 单笔止损保护都需要它）。
    """
    def setup(self, params):
        self.risk_pct = float(params.get("risk_pct", 0.02))
        self.mode = str(params.get("mode", "risk"))
    def on_bar(self, ctx, inputs):
        # 拷贝时剥离 trace 键（②）：多 KB 的 node_trace/pa_trace 否则沿
        # sizer→risk→exec 每棒被引擎重复录制 6 次；生产者原件不受影响。
        sig = strip_trace(inputs["signal"])
        if sig["side"] not in ("long", "short") or sig.get("stop") is None:
            return {"sized": sig}
        close = float(inputs["candle"]["close"])
        equity = ctx.broker.equity() if ctx.broker else 10_000.0
        if equity <= 0:
            return {"sized": dict(sig, side="hold", reason="non-positive equity")}
        if self.mode == "full":
            if close <= 0:
                return {"sized": dict(sig, side="hold", reason="non-positive price")}
            sig["qty"] = equity / close                 # 满仓、名义=权益、杠杆 1.0
            return {"sized": sig}
        dist = abs(close - float(sig["stop"]))
        if dist <= 0:
            return {"sized": dict(sig, side="hold", reason="zero stop distance")}
        sig["qty"] = equity * self.risk_pct / dist
        return {"sized": sig}
