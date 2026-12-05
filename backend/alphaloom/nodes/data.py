from __future__ import annotations
from alphaloom.graph.types import ParamSpec, Choice, PinType, Stamped
from alphaloom.nodes.registry import node

@node(type="candle_feed", category="data",
      inputs={}, outputs={"out": PinType.CANDLE},
      params={
          "inst": ParamSpec(type=str, default="", label={"zh": "标的", "en": "Instrument"},
                            help={"zh": "如 SOL-USDT-SWAP", "en": "e.g. SOL-USDT-SWAP"}),
          "bar": ParamSpec(type=str, default="1m", widget="select",
                           choices=(Choice("1m"), Choice("3m"), Choice("5m"), Choice("15m"),
                                    Choice("30m"), Choice("1H"), Choice("4H"), Choice("1D")),
                           label={"zh": "周期", "en": "Bar"}),
      },
      title={"zh": "K线源", "en": "Candle Feed"},
      description={"zh": "行情蜡烛输入", "en": "Market candle input"}, icon="🕯️")
class CandleFeedNode:
    def setup(self, params):
        self.inst = params.get("inst", "")
        self.bar = params.get("bar", "1m")
    def on_bar(self, ctx, inputs):
        ev = ctx.current_event
        # 浅拷贝：candle 值全是标量，防止下游节点原地篡改污染同波其他节点
        return {"out": Stamped(dict(ev.candle), ev.ts_close)}
