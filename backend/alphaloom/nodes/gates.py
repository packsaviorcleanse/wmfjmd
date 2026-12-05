from __future__ import annotations
import math
from collections import deque
from alphaloom.graph.types import ParamSpec, PinType
from alphaloom.nodes.registry import node
from alphaloom.nodes.trace import strip_trace

def _sig(side="hold", qty=0.0, stop=None, reason=""):
    return {"side": side, "qty": qty, "stop": stop, "reason": reason}

@node(type="cross_signal", category="decision",
      inputs={"fast": PinType.SERIES, "slow": PinType.SERIES,
              "candle": PinType.CANDLE, "atr": PinType.SERIES},
      outputs={"signal": PinType.SIGNAL},
      params={"atr_mult": ParamSpec(type=float, default=2.0, min=0,
                                    label={"zh": "ATR 倍数", "en": "ATR mult"})},
      title={"zh": "均线交叉", "en": "Cross Signal"}, icon="✚",
      min_bars=2)   # 需要 prev_diff：首个可产生交叉信号的棒是第 2 根（③）
class CrossSignalNode:
    def setup(self, params):
        self.atr_mult = float(params.get("atr_mult", 2.0))
        self.prev_diff = None
    def on_bar(self, ctx, inputs):
        fast, slow, atr = inputs["fast"], inputs["slow"], inputs["atr"]
        candle = inputs["candle"]
        if fast is None or slow is None or atr is None:
            return {"signal": _sig()}
        diff = fast - slow
        prev = self.prev_diff
        self.prev_diff = diff
        if prev is None:
            return {"signal": _sig()}
        close = float(candle["close"])
        if prev <= 0 < diff:
            return {"signal": _sig("long", 0.0, close - self.atr_mult * atr, "ema cross up")}
        if prev >= 0 > diff:
            return {"signal": _sig("short", 0.0, close + self.atr_mult * atr, "ema cross down")}
        return {"signal": _sig()}

@node(type="scenario_gate", category="decision",
      inputs={"candle": PinType.CANDLE, "atr": PinType.SERIES},
      outputs={"signal": PinType.SIGNAL},
      params={"lookback": ParamSpec(type=int, default=20, min=1, label={"zh": "回看", "en": "Lookback"}),
              "cooldown": ParamSpec(type=int, default=10, min=0, label={"zh": "冷却", "en": "Cooldown"}),
              "atr_mult": ParamSpec(type=float, default=2.0, min=0, label={"zh": "ATR 倍数", "en": "ATR mult"})},
      title={"zh": "突破场景门", "en": "Scenario Gate"}, icon="🚦")
class ScenarioGateNode:
    """突破场景状态机：waiting → triggered → cooldown → waiting"""

    # 首个**可触发**棒（③）：deque 满在 append 之前判定，故是 lookback+1 根
    # （评审修正的差一）。另有 ATR 上游预热依赖——由证书 max() 聚合覆盖。
    @classmethod
    def min_bars_for(cls, params):
        v = params.get("lookback")
        return None if v is None else int(v) + 1

    def setup(self, params):
        self.lookback = int(params.get("lookback", 20))
        self.cooldown = int(params.get("cooldown", 10))
        self.atr_mult = float(params.get("atr_mult", 2.0))
        self.highs = deque(maxlen=self.lookback)
        self.lows = deque(maxlen=self.lookback)
        self.cool = 0
        self.state["phase"] = "waiting"
    def on_bar(self, ctx, inputs):
        c, atr = inputs["candle"], inputs["atr"]
        close = float(c["close"])
        sig = _sig()
        if self.cool > 0:
            self.cool -= 1
            self.state["phase"] = "cooldown"
        elif len(self.highs) == self.lookback and atr:
            if close > max(self.highs):
                sig = _sig("long", 0.0, close - self.atr_mult * atr, "breakout up")
                self.cool = self.cooldown
                self.state["phase"] = "triggered"
            elif close < min(self.lows):
                sig = _sig("short", 0.0, close + self.atr_mult * atr, "breakout down")
                self.cool = self.cooldown
                self.state["phase"] = "triggered"
            else:
                self.state["phase"] = "waiting"
        self.highs.append(float(c["high"]))
        self.lows.append(float(c["low"]))
        return {"signal": sig}

@node(type="risk_gate", category="risk",
      inputs={"signal": PinType.SIGNAL},
      outputs={"stamped": PinType.RISK_STAMPED_SIGNAL, "blocked": PinType.BOOL},
      params={"max_qty": ParamSpec(type=float, default=10.0, min=0, unit="",
                                   label={"zh": "最大手数", "en": "Max qty"},
                                   help={"zh": "0=关闭绝对手数上限", "en": "0 disables the cap"}),
              "max_leverage": ParamSpec(type=float, default=0.0, min=0,
                                        label={"zh": "最大杠杆", "en": "Max leverage"},
                                        help={"zh": "0=关闭杠杆上限；1.0=不带杠杆", "en": "0 off; 1.0 = no leverage"}),
              "require_stop": ParamSpec(type=bool, default=True,
                                        label={"zh": "强制止损", "en": "Require stop"})},
      title={"zh": "风险门 RiskGate", "en": "RiskGate"}, icon="🛡️")
class RiskGateNode:
    """全宇宙唯一能产出 risk_stamped_signal 的内置节点 —— 类型系统即合规官。

    两道敞口护栏，都是「拒单不改单」（盖章=这张单原样合规，否则不成交，
    trace 如实记原因）：
    - **max_qty**：绝对手数上限（防手滑/失控的粗背板）。≤0 关闭。
    - **max_leverage**：杠杆上限——名义敞口 = qty × 现价，杠杆 = 名义 / 权益。
      设 1.0 即「不许上杠杆」（仓位名义不得超过权益），随价格自动跟随，比固定
      手数更贴切。>0 才启用；需要 ctx.broker 提供 equity/mark_price，拿不到就
      跳过（不凭空拦单）。
    """
    def setup(self, params):
        self.max_qty = float(params.get("max_qty", 10.0))
        self.max_leverage = float(params.get("max_leverage", 0.0))
        self.require_stop = bool(params.get("require_stop", True))
    def on_bar(self, ctx, inputs):
        sig = strip_trace(inputs["signal"])   # 同 sizer：拷贝不背 trace（②）
        checks: list[str] = []
        side = sig.get("side")
        if side not in ("long", "short", "flat", "hold"):
            checks.append(f"unknown side {side!r}: must be one of long/short/flat/hold")
        elif side in ("long", "short"):
            qty = sig.get("qty", 0.0)
            stop = sig.get("stop")
            if not isinstance(qty, (int, float)) or not math.isfinite(qty) or qty < 0:
                checks.append(f"qty {qty!r} must be a finite non-negative number")
            else:
                if self.max_qty > 0 and qty > self.max_qty:
                    checks.append(f"qty {qty} exceeds max_qty {self.max_qty}")
                if self.max_leverage > 0 and ctx.broker is not None:
                    price = float(ctx.broker.mark_price())
                    equity = float(ctx.broker.equity())
                    if price > 0 and equity > 0:
                        notional = qty * price
                        leverage = notional / equity
                        if leverage > self.max_leverage + 1e-9:
                            checks.append(
                                f"leverage {leverage:.2f}x exceeds max_leverage "
                                f"{self.max_leverage}x (notional {notional:.2f} > "
                                f"equity {equity:.2f} × {self.max_leverage})")
            if self.require_stop and stop is None:
                checks.append("missing stop: attach a stop-loss to every entry signal")
            elif stop is not None and (not isinstance(stop, (int, float)) or not math.isfinite(stop)):
                checks.append(f"stop {stop!r} must be a finite number")
        blocked = bool(checks)
        if blocked:
            sig = _sig("hold", reason="blocked by risk gate")
        sig["risk"] = {"checked": True, "blocked": blocked, "checks": checks}
        return {"stamped": sig, "blocked": blocked}

@node(type="kill_switch", category="risk",
      inputs={"candle": PinType.CANDLE}, outputs={"halted": PinType.BOOL},
      params={"max_drawdown_pct": ParamSpec(type=float, default=0.2, min=0, max=1, unit="",
                                            label={"zh": "最大回撤", "en": "Max drawdown"})},
      title={"zh": "组合熔断", "en": "Kill Switch"}, icon="🧯")
class KillSwitchNode:
    def setup(self, params):
        self.max_dd = float(params.get("max_drawdown_pct", 0.2))
        self.peak = None
    def on_bar(self, ctx, inputs):
        broker = ctx.broker
        if broker is None:
            return {"halted": False}
        eq = broker.equity()
        self.peak = eq if self.peak is None else max(self.peak, eq)
        dd = (self.peak - eq) / self.peak if self.peak > 0 else 0.0
        if dd >= self.max_dd and not broker.halted:
            broker.halt(f"kill switch: drawdown {dd:.1%} >= {self.max_dd:.1%}")
        return {"halted": broker.halted}
