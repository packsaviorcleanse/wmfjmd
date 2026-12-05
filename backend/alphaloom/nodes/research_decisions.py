# free signals: https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations

import math

from alphaloom.graph.types import ParamSpec, PinType
from alphaloom.nodes.registry import node
from alphaloom.nodes.trace import envelope


def _signal(side="hold", stop=None, reason="", confidence=0.0, evidence=None):
    return {
        "side": side,
        "qty": 0.0,
        "stop": stop,
        "reason": reason,
        "confidence": float(confidence),
        "evidence": evidence or {},
    }


def _ready(*values) -> bool:
    return all(value is not None and isinstance(value, (int, float)) and math.isfinite(value)
               for value in values)


@node(
    type="regime_score",
    category="decision",
    inputs={"fast": PinType.SERIES, "slow": PinType.SERIES, "adx": PinType.SERIES},
    outputs={"trend_score": PinType.SERIES, "direction": PinType.SERIES},
    params={
        "full_strength_adx": ParamSpec(
            type=float,
            default=50.0,
            min=1,
            label={"zh": "满强度 ADX", "en": "Full-strength ADX"},
        )
    },
    title={"zh": "趋势状态评分", "en": "Trend Regime Score"},
    description={
        "zh": "用 EMA 方向和 ADX 强度生成可审计的 -1 至 +1 状态分",
        "en": "Combines EMA direction and ADX strength into an auditable -1 to +1 score",
    },
    icon="R",
)
class RegimeScoreNode:
    def setup(self, params):
        self.full_strength_adx = float(params.get("full_strength_adx", 50.0))

    def on_bar(self, ctx, inputs):
        fast, slow, adx = inputs["fast"], inputs["slow"], inputs["adx"]
        if not _ready(fast, slow, adx):
            return {"trend_score": None, "direction": None}
        direction = 1.0 if fast > slow else -1.0 if fast < slow else 0.0
        strength = min(max(float(adx) / self.full_strength_adx, 0.0), 1.0)
        return {"trend_score": direction * strength, "direction": direction}


@node(
    type="trend_evidence_signal",
    category="decision",
    inputs={
        "candle": PinType.CANDLE,
        "fast": PinType.SERIES,
        "slow": PinType.SERIES,
        "adx": PinType.SERIES,
        "atr": PinType.SERIES,
    },
    outputs={"signal": PinType.SIGNAL},
    params={
        "min_adx": ParamSpec(type=float, default=20.0, min=0, label={"zh": "最小 ADX", "en": "Minimum ADX"}),
        "atr_mult": ParamSpec(type=float, default=2.5, min=0, label={"zh": "止损 ATR 倍数", "en": "Stop ATR multiple"}),
    },
    title={"zh": "趋势证据票", "en": "Trend Evidence Vote"},
    description={
        "zh": "EMA 方向与 ADX 强度一致时投出一票",
        "en": "Votes only when EMA direction is supported by ADX strength",
    },
    icon="T",
)
class TrendEvidenceSignalNode:
    def setup(self, params):
        self.min_adx = float(params.get("min_adx", 20.0))
        self.atr_mult = float(params.get("atr_mult", 2.5))

    def on_bar(self, ctx, inputs):
        fast, slow, adx, atr = inputs["fast"], inputs["slow"], inputs["adx"], inputs["atr"]
        if not _ready(fast, slow, adx, atr):
            return {"signal": _signal(reason="trend evidence warming up")}
        close = float(inputs["candle"]["close"])
        evidence = {"fast": fast, "slow": slow, "adx": adx, "threshold": self.min_adx}
        confidence = min(max(float(adx) / max(self.min_adx * 2.0, 1.0), 0.0), 1.0)
        if adx >= self.min_adx and fast > slow:
            return {"signal": _signal("long", close - self.atr_mult * atr, "EMA trend + ADX", confidence, evidence)}
        if adx >= self.min_adx and fast < slow:
            return {"signal": _signal("short", close + self.atr_mult * atr, "EMA trend + ADX", confidence, evidence)}
        return {"signal": _signal(reason="trend strength below threshold", evidence=evidence)}


@node(
    type="momentum_evidence_signal",
    category="decision",
    inputs={"candle": PinType.CANDLE, "roc": PinType.SERIES, "macd_hist": PinType.SERIES, "atr": PinType.SERIES},
    outputs={"signal": PinType.SIGNAL},
    params={
        "min_abs_roc": ParamSpec(type=float, default=0.001, min=0, label={"zh": "最小绝对动量", "en": "Minimum absolute momentum"}),
        "atr_mult": ParamSpec(type=float, default=2.5, min=0, label={"zh": "止损 ATR 倍数", "en": "Stop ATR multiple"}),
    },
    title={"zh": "动量证据票", "en": "Momentum Evidence Vote"},
    description={
        "zh": "区间收益与 MACD 柱体同向时投出一票",
        "en": "Votes when lookback return and MACD histogram point the same way",
    },
    icon="M",
)
class MomentumEvidenceSignalNode:
    def setup(self, params):
        self.min_abs_roc = float(params.get("min_abs_roc", 0.001))
        self.atr_mult = float(params.get("atr_mult", 2.5))

    def on_bar(self, ctx, inputs):
        roc, histogram, atr = inputs["roc"], inputs["macd_hist"], inputs["atr"]
        if not _ready(roc, histogram, atr):
            return {"signal": _signal(reason="momentum evidence warming up")}
        close = float(inputs["candle"]["close"])
        evidence = {"roc": roc, "macd_histogram": histogram, "threshold": self.min_abs_roc}
        confidence = min(abs(float(roc)) / max(self.min_abs_roc * 4.0, 1e-12), 1.0)
        if roc >= self.min_abs_roc and histogram > 0:
            return {"signal": _signal("long", close - self.atr_mult * atr, "return momentum + MACD", confidence, evidence)}
        if roc <= -self.min_abs_roc and histogram < 0:
            return {"signal": _signal("short", close + self.atr_mult * atr, "return momentum + MACD", confidence, evidence)}
        return {"signal": _signal(reason="momentum evidence disagrees", evidence=evidence)}


@node(
    type="breakout_evidence_signal",
    category="decision",
    inputs={
        "candle": PinType.CANDLE,
        "upper": PinType.SERIES,
        "lower": PinType.SERIES,
        "volume_z": PinType.SERIES,
        "atr": PinType.SERIES,
    },
    outputs={"signal": PinType.SIGNAL},
    params={
        "min_volume_z": ParamSpec(type=float, default=0.0, min=-5, max=10, label={"zh": "最小成交量异常度", "en": "Minimum volume surprise"}),
        "atr_mult": ParamSpec(type=float, default=2.5, min=0, label={"zh": "止损 ATR 倍数", "en": "Stop ATR multiple"}),
    },
    title={"zh": "突破证据票", "en": "Breakout Evidence Vote"},
    description={
        "zh": "价格越过前序通道且成交量达到门槛时投出一票",
        "en": "Votes when price clears a prior-only channel with sufficient volume",
    },
    icon="B",
)
class BreakoutEvidenceSignalNode:
    def setup(self, params):
        self.min_volume_z = float(params.get("min_volume_z", 0.0))
        self.atr_mult = float(params.get("atr_mult", 2.5))

    def on_bar(self, ctx, inputs):
        upper, lower, volume_z, atr = inputs["upper"], inputs["lower"], inputs["volume_z"], inputs["atr"]
        if not _ready(upper, lower, volume_z, atr):
            return {"signal": _signal(reason="breakout evidence warming up")}
        close = float(inputs["candle"]["close"])
        evidence = {"close": close, "upper": upper, "lower": lower, "volume_z": volume_z}
        confidence = min(max((float(volume_z) - self.min_volume_z + 1.0) / 3.0, 0.0), 1.0)
        if volume_z >= self.min_volume_z and close > upper:
            return {"signal": _signal("long", close - self.atr_mult * atr, "prior-channel breakout", confidence, evidence)}
        if volume_z >= self.min_volume_z and close < lower:
            return {"signal": _signal("short", close + self.atr_mult * atr, "prior-channel breakdown", confidence, evidence)}
        return {"signal": _signal(reason="no qualified channel break", evidence=evidence)}


@node(
    type="signal_consensus",
    category="decision",
    inputs={
        "trend": PinType.SIGNAL,
        "momentum": PinType.SIGNAL,
        "breakout": PinType.SIGNAL,
        "regime_score": PinType.SERIES,
    },
    outputs={"signal": PinType.SIGNAL},
    params={
        "min_votes": ParamSpec(type=int, default=2, min=1, max=3, label={"zh": "最少同向票数", "en": "Minimum agreeing votes"})
    },
    trace_kind="signal_consensus",
    title={"zh": "三路证据共识", "en": "Three-Branch Consensus"},
    description={
        "zh": "至少两路独立信号同向才改变持仓意图，并记录每一票",
        "en": "Changes position intent only when independent branches agree, recording every vote",
    },
    icon="≋",
)
class SignalConsensusNode:
    def setup(self, params):
        self.min_votes = int(params.get("min_votes", 2))
        self.active = "flat"

    @staticmethod
    def _stop(side, signals):
        stops = [float(sig["stop"]) for sig in signals if sig.get("stop") is not None]
        if not stops:
            return None
        return max(stops) if side == "long" else min(stops)

    def on_bar(self, ctx, inputs):
        branches = {name: inputs[name] for name in ("trend", "momentum", "breakout")}
        votes = {name: sig.get("side", "hold") for name, sig in branches.items()}
        long_votes = [sig for sig in branches.values() if sig.get("side") == "long"]
        short_votes = [sig for sig in branches.values() if sig.get("side") == "short"]
        winner = None
        winners = []
        if len(long_votes) >= self.min_votes and len(long_votes) > len(short_votes):
            winner, winners = "long", long_votes
        elif len(short_votes) >= self.min_votes and len(short_votes) > len(long_votes):
            winner, winners = "short", short_votes

        confidence = len(winners) / 3.0 if winner else 0.0
        if winner and winner != self.active:
            self.active = winner
            signal = _signal(winner, self._stop(winner, winners), f"{len(winners)}/3 evidence consensus", confidence)
        elif winner:
            signal = _signal(reason=f"{winner} consensus unchanged", confidence=confidence)
        elif self.active in ("long", "short"):
            self.active = "flat"
            signal = _signal("flat", reason="evidence consensus lost")
        else:
            signal = _signal(reason="insufficient evidence agreement")

        payload = {
            "votes": votes,
            "agreeing_votes": len(winners),
            "required_votes": self.min_votes,
            "confidence": confidence,
            "regime_score": inputs["regime_score"],
            "position_intent": self.active,
        }
        signal["evidence"] = payload
        signal["node_trace"] = envelope("signal_consensus", None, payload)
        return {"signal": signal}


@node(
    type="evidence_quorum",
    category="decision",
    inputs={
        "signal": PinType.SIGNAL,
        "data_valid": PinType.BOOL,
        "adx": PinType.SERIES,
        "roc": PinType.SERIES,
        "volatility_ratio": PinType.SERIES,
        "volume_z": PinType.SERIES,
    },
    outputs={"signal": PinType.SIGNAL, "passed": PinType.BOOL},
    params={
        "min_confidence": ParamSpec(type=float, default=0.66, min=0, max=1, label={"zh": "最低证据置信度", "en": "Minimum evidence confidence"})
    },
    trace_kind="evidence_quorum",
    title={"zh": "证据法定人数", "en": "Evidence Quorum"},
    description={
        "zh": "把数据完整性、共识票数与关键测量封装为可回放证据",
        "en": "Packages data integrity, consensus votes, and key measurements into replayable evidence",
    },
    icon="Q",
)
class EvidenceQuorumNode:
    def setup(self, params):
        self.min_confidence = float(params.get("min_confidence", 0.66))

    def on_bar(self, ctx, inputs):
        source = dict(inputs["signal"])
        side = source.get("side", "hold")
        confidence = float(source.get("confidence", 0.0) or 0.0)
        passed = bool(inputs["data_valid"] and (side not in ("long", "short") or confidence >= self.min_confidence))
        validation = {"category": None if passed else "evidence_quorum", "repairs": []}
        if not inputs["data_valid"]:
            source = _signal("flat", reason="invalid candle: fail closed")
        elif side in ("long", "short") and confidence < self.min_confidence:
            source = _signal(reason="blocked: evidence confidence below quorum")
        upstream = inputs["signal"].get("node_trace", {}).get("payload", {})
        payload = {
            "passed": passed,
            "data_valid": bool(inputs["data_valid"]),
            "minimum_confidence": self.min_confidence,
            "confidence": confidence,
            "measurements": {
                "adx": inputs["adx"],
                "rate_of_change": inputs["roc"],
                "volatility_ratio": inputs["volatility_ratio"],
                "volume_zscore": inputs["volume_z"],
            },
            "consensus": upstream,
        }
        source["node_trace"] = envelope("evidence_quorum", validation, payload)
        return {"signal": source, "passed": passed}


@node(
    type="volatility_veto",
    category="risk",
    inputs={"signal": PinType.SIGNAL, "ratio": PinType.SERIES},
    outputs={"signal": PinType.SIGNAL, "blocked": PinType.BOOL},
    params={
        "max_ratio": ParamSpec(type=float, default=1.8, min=0, label={"zh": "最大波动压力比", "en": "Maximum volatility pressure ratio"}),
        "require_ready": ParamSpec(type=bool, default=True, label={"zh": "未预热时拒绝入场", "en": "Block entries before warmup"}),
    },
    title={"zh": "波动压力否决", "en": "Volatility Stress Veto"},
    description={
        "zh": "短窗波动显著高于长窗时只否决新入场，不伪造方向",
        "en": "Vetoes new entries when short-term volatility overwhelms its baseline",
    },
    icon="!",
)
class VolatilityVetoNode:
    def setup(self, params):
        self.max_ratio = float(params.get("max_ratio", 1.8))
        self.require_ready = bool(params.get("require_ready", True))

    def on_bar(self, ctx, inputs):
        signal = dict(inputs["signal"])
        ratio = inputs["ratio"]
        entering = signal.get("side") in ("long", "short")
        blocked = bool(entering and ((ratio is None and self.require_ready) or
                                     (ratio is not None and float(ratio) > self.max_ratio)))
        if blocked:
            signal = _signal(reason="blocked by volatility stress veto")
        return {"signal": signal, "blocked": blocked}
