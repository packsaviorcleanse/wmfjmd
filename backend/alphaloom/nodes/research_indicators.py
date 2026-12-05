# free signals: https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations

import math
from collections import deque

from alphaloom.graph.types import ParamSpec, PinType
from alphaloom.nodes.registry import node


def _period_or_none(params, key="period", offset=0):
    value = params.get(key)
    return None if value is None else int(value) + offset


def _sample_std(values) -> float:
    n = len(values)
    if n < 2:
        return 0.0
    mean = sum(values) / n
    variance = sum((value - mean) ** 2 for value in values) / (n - 1)
    return math.sqrt(max(variance, 0.0))


@node(
    type="candle_quality",
    category="data",
    inputs={"candle": PinType.CANDLE},
    outputs={"valid": PinType.BOOL},
    title={"zh": "K线完整性", "en": "Candle Integrity"},
    description={
        "zh": "检查 OHLC、价格范围与成交量是否有限且自洽",
        "en": "Checks finite OHLC values, price bounds, and non-negative volume",
    },
    icon="✓",
)
class CandleQualityNode:
    def setup(self, params):
        pass

    def on_bar(self, ctx, inputs):
        candle = inputs["candle"]
        try:
            opened = float(candle["open"])
            high = float(candle["high"])
            low = float(candle["low"])
            close = float(candle["close"])
            volume = float(candle.get("volume", 0.0))
        except (KeyError, TypeError, ValueError):
            return {"valid": False}
        finite = all(math.isfinite(value) for value in (opened, high, low, close, volume))
        bounded = low <= min(opened, close) <= max(opened, close) <= high
        return {"valid": bool(finite and bounded and low > 0 and volume >= 0)}


@node(
    type="rate_of_change",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"value": PinType.SERIES},
    params={
        "period": ParamSpec(
            type=int,
            default=20,
            min=1,
            label={"zh": "回看周期", "en": "Lookback"},
        )
    },
    title={"zh": "收益动量", "en": "Return Momentum"},
    description={
        "zh": "当前收盘价相对回看起点的百分比变化",
        "en": "Close-to-close percentage change over the selected lookback",
    },
    icon="↗",
)
class RateOfChangeNode:
    @classmethod
    def min_bars_for(cls, params):
        return _period_or_none(params, offset=1)

    def setup(self, params):
        self.period = int(params.get("period", 20))
        self.closes = deque(maxlen=self.period + 1)

    def on_bar(self, ctx, inputs):
        close = float(inputs["candle"]["close"])
        self.closes.append(close)
        if len(self.closes) < self.period + 1 or self.closes[0] <= 0:
            return {"value": None}
        return {"value": close / self.closes[0] - 1.0}


@node(
    type="realized_volatility",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"value": PinType.SERIES},
    params={
        "period": ParamSpec(
            type=int,
            default=30,
            min=2,
            label={"zh": "收益窗口", "en": "Return window"},
        )
    },
    title={"zh": "实现波动率", "en": "Realized Volatility"},
    description={
        "zh": "滚动对数收益的样本标准差，不做年化",
        "en": "Sample standard deviation of rolling log returns, not annualized",
    },
    icon="≈",
)
class RealizedVolatilityNode:
    @classmethod
    def min_bars_for(cls, params):
        return _period_or_none(params, offset=1)

    def setup(self, params):
        self.period = int(params.get("period", 30))
        self.returns = deque(maxlen=self.period)
        self.prev_close = None

    def on_bar(self, ctx, inputs):
        close = float(inputs["candle"]["close"])
        if close <= 0:
            self.prev_close = None
            self.returns.clear()
            return {"value": None}
        if self.prev_close is not None and self.prev_close > 0:
            self.returns.append(math.log(close / self.prev_close))
        self.prev_close = close
        if len(self.returns) < self.period:
            return {"value": None}
        return {"value": _sample_std(self.returns)}


@node(
    type="volatility_ratio",
    category="indicator",
    inputs={"short": PinType.SERIES, "long": PinType.SERIES},
    outputs={"value": PinType.SERIES},
    params={
        "floor": ParamSpec(
            type=float,
            default=1e-12,
            min=0,
            advanced=True,
            label={"zh": "分母下限", "en": "Denominator floor"},
        )
    },
    title={"zh": "波动压力比", "en": "Volatility Pressure Ratio"},
    description={
        "zh": "短窗波动率 ÷ 长窗波动率，用于识别突然升温",
        "en": "Short-window volatility divided by long-window volatility",
    },
    icon="÷",
)
class VolatilityRatioNode:
    def setup(self, params):
        self.floor = float(params.get("floor", 1e-12))

    def on_bar(self, ctx, inputs):
        short, long = inputs["short"], inputs["long"]
        if short is None or long is None:
            return {"value": None}
        denominator = max(abs(float(long)), self.floor)
        return {"value": float(short) / denominator if denominator > 0 else None}


@node(
    type="rolling_zscore",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"value": PinType.SERIES},
    params={
        "period": ParamSpec(
            type=int,
            default=30,
            min=2,
            label={"zh": "价格窗口", "en": "Price window"},
        )
    },
    title={"zh": "价格偏离 Z 分数", "en": "Price Deviation Z-score"},
    description={
        "zh": "收盘价相对滚动均值的标准化偏离",
        "en": "Standardized close-price distance from its rolling mean",
    },
    icon="Z",
)
class RollingZScoreNode:
    @classmethod
    def min_bars_for(cls, params):
        return _period_or_none(params)

    def setup(self, params):
        self.period = int(params.get("period", 30))
        self.values = deque(maxlen=self.period)

    def on_bar(self, ctx, inputs):
        close = float(inputs["candle"]["close"])
        self.values.append(close)
        if len(self.values) < self.period:
            return {"value": None}
        std = _sample_std(self.values)
        if std <= 0:
            return {"value": 0.0}
        return {"value": (close - sum(self.values) / len(self.values)) / std}


@node(
    type="donchian_channel",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"upper": PinType.SERIES, "lower": PinType.SERIES, "mid": PinType.SERIES},
    params={
        "period": ParamSpec(
            type=int,
            default=55,
            min=2,
            label={"zh": "通道窗口", "en": "Channel window"},
        )
    },
    title={"zh": "前序高低通道", "en": "Prior High-Low Channel"},
    description={
        "zh": "只使用当前 K 线之前的高低点，避免把本棒写进突破门槛",
        "en": "Uses prior bars only so the current candle cannot define its own breakout",
    },
    icon="⇅",
)
class DonchianChannelNode:
    @classmethod
    def min_bars_for(cls, params):
        return _period_or_none(params, offset=1)

    def setup(self, params):
        self.period = int(params.get("period", 55))
        self.highs = deque(maxlen=self.period)
        self.lows = deque(maxlen=self.period)

    def on_bar(self, ctx, inputs):
        candle = inputs["candle"]
        if len(self.highs) < self.period:
            upper = lower = mid = None
        else:
            upper, lower = max(self.highs), min(self.lows)
            mid = (upper + lower) / 2.0
        self.highs.append(float(candle["high"]))
        self.lows.append(float(candle["low"]))
        return {"upper": upper, "lower": lower, "mid": mid}


@node(
    type="macd",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"macd": PinType.SERIES, "signal": PinType.SERIES, "histogram": PinType.SERIES},
    params={
        "fast": ParamSpec(type=int, default=12, min=1, label={"zh": "快线", "en": "Fast"}),
        "slow": ParamSpec(type=int, default=26, min=2, label={"zh": "慢线", "en": "Slow"}),
        "signal": ParamSpec(type=int, default=9, min=1, label={"zh": "信号线", "en": "Signal"}),
    },
    title={"zh": "动量差 MACD", "en": "MACD Momentum Spread"},
    description={
        "zh": "快慢 EMA 差值、信号线与柱体；预热完成前输出为空",
        "en": "Fast/slow EMA spread, signal line, and histogram after warmup",
    },
    icon="∿",
)
class MacdNode:
    @classmethod
    def min_bars_for(cls, params):
        slow, signal = params.get("slow"), params.get("signal")
        if slow is None or signal is None:
            return None
        return int(slow) + int(signal) - 1

    def setup(self, params):
        fast = int(params.get("fast", 12))
        slow = int(params.get("slow", 26))
        signal = int(params.get("signal", 9))
        if fast >= slow:
            raise ValueError("MACD fast period must be smaller than slow period")
        self.fast_k, self.slow_k, self.signal_k = 2 / (fast + 1), 2 / (slow + 1), 2 / (signal + 1)
        self.ready_at = slow + signal - 1
        self.fast_ema = self.slow_ema = self.signal_ema = None
        self.count = 0

    def on_bar(self, ctx, inputs):
        close = float(inputs["candle"]["close"])
        self.count += 1
        self.fast_ema = close if self.fast_ema is None else close * self.fast_k + self.fast_ema * (1 - self.fast_k)
        self.slow_ema = close if self.slow_ema is None else close * self.slow_k + self.slow_ema * (1 - self.slow_k)
        value = self.fast_ema - self.slow_ema
        self.signal_ema = value if self.signal_ema is None else value * self.signal_k + self.signal_ema * (1 - self.signal_k)
        if self.count < self.ready_at:
            return {"macd": None, "signal": None, "histogram": None}
        return {"macd": value, "signal": self.signal_ema, "histogram": value - self.signal_ema}


@node(
    type="adx",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"value": PinType.SERIES, "plus_di": PinType.SERIES, "minus_di": PinType.SERIES},
    params={
        "period": ParamSpec(type=int, default=14, min=2, label={"zh": "平滑周期", "en": "Smoothing period"})
    },
    title={"zh": "趋势强度 ADX", "en": "ADX Trend Strength"},
    description={
        "zh": "Wilder 平滑的趋势强度及正负方向指标",
        "en": "Wilder-smoothed trend strength with positive and negative direction",
    },
    icon="A",
)
class AdxNode:
    @classmethod
    def min_bars_for(cls, params):
        value = params.get("period")
        return None if value is None else int(value) * 2

    def setup(self, params):
        self.period = int(params.get("period", 14))
        self.prev_high = self.prev_low = self.prev_close = None
        self.tr_values, self.plus_values, self.minus_values = [], [], []
        self.tr_smooth = self.plus_smooth = self.minus_smooth = None
        self.dx_values = []
        self.adx = None

    def _measures(self):
        if not self.tr_smooth or self.tr_smooth <= 0:
            return 0.0, 0.0, 0.0
        plus_di = 100.0 * self.plus_smooth / self.tr_smooth
        minus_di = 100.0 * self.minus_smooth / self.tr_smooth
        total = plus_di + minus_di
        dx = 100.0 * abs(plus_di - minus_di) / total if total > 0 else 0.0
        return plus_di, minus_di, dx

    def on_bar(self, ctx, inputs):
        candle = inputs["candle"]
        high, low, close = float(candle["high"]), float(candle["low"]), float(candle["close"])
        if self.prev_close is None:
            self.prev_high, self.prev_low, self.prev_close = high, low, close
            return {"value": None, "plus_di": None, "minus_di": None}
        tr = max(high - low, abs(high - self.prev_close), abs(low - self.prev_close))
        up_move, down_move = high - self.prev_high, self.prev_low - low
        plus_dm = up_move if up_move > down_move and up_move > 0 else 0.0
        minus_dm = down_move if down_move > up_move and down_move > 0 else 0.0
        self.prev_high, self.prev_low, self.prev_close = high, low, close

        if self.tr_smooth is None:
            self.tr_values.append(tr)
            self.plus_values.append(plus_dm)
            self.minus_values.append(minus_dm)
            if len(self.tr_values) < self.period:
                return {"value": None, "plus_di": None, "minus_di": None}
            self.tr_smooth = sum(self.tr_values)
            self.plus_smooth = sum(self.plus_values)
            self.minus_smooth = sum(self.minus_values)
        else:
            self.tr_smooth = self.tr_smooth - self.tr_smooth / self.period + tr
            self.plus_smooth = self.plus_smooth - self.plus_smooth / self.period + plus_dm
            self.minus_smooth = self.minus_smooth - self.minus_smooth / self.period + minus_dm

        plus_di, minus_di, dx = self._measures()
        if self.adx is None:
            self.dx_values.append(dx)
            if len(self.dx_values) >= self.period:
                self.adx = sum(self.dx_values[-self.period:]) / self.period
        else:
            self.adx = (self.adx * (self.period - 1) + dx) / self.period
        return {"value": self.adx, "plus_di": plus_di, "minus_di": minus_di}


@node(
    type="volume_zscore",
    category="indicator",
    inputs={"candle": PinType.CANDLE},
    outputs={"value": PinType.SERIES},
    params={
        "period": ParamSpec(type=int, default=20, min=2, label={"zh": "成交量窗口", "en": "Volume window"})
    },
    title={"zh": "成交量异常度", "en": "Volume Surprise"},
    description={
        "zh": "当前成交量相对滚动均值的 Z 分数",
        "en": "Current volume as a z-score against its rolling history",
    },
    icon="V",
)
class VolumeZScoreNode:
    @classmethod
    def min_bars_for(cls, params):
        return _period_or_none(params)

    def setup(self, params):
        self.period = int(params.get("period", 20))
        self.values = deque(maxlen=self.period)

    def on_bar(self, ctx, inputs):
        volume = float(inputs["candle"].get("volume", 0.0))
        self.values.append(volume)
        if len(self.values) < self.period:
            return {"value": None}
        std = _sample_std(self.values)
        if std <= 0:
            return {"value": 0.0}
        return {"value": (volume - sum(self.values) / len(self.values)) / std}
