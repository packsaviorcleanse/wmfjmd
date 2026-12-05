# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""K 线几何特征表——纯确定性计算（1:1 移植 PA_Agent pa_agent/ai/kline_features.py）。

PA_Agent 在把 K 线交给模型之前，先用纯函数算出每根棒的客观几何事实，渲染成第二张表塞进
prompt，并在提示词里立下硬规则（prompt_assembler.py:250）：

    `bar_type` **必须与程序 K线几何特征表中该 K 线的 bar_type 完全一致，禁止覆盖**。
    程序的几何判定是权威来源。

没有这张表，阶段一等于让 LLM 在一张原始数字表格里用肉眼数形态——这是本复刻此前
`diagnosis_confidence` 在 95 与 25 之间乱跳的直接原因。

顺序约定与 PA 一致：**bars[0] 是最新的已收盘 K 线（seq=1）**，bars[-1] 最老。
所有多棒判定只索引窗口内的棒，绝不读窗口之外的未来数据——与 AlphaLoom 的因果类型系统兼容。

本模块只做"客观单/双/三棒事实"的分类，刻意不推断趋势、MTR、楔形或交易结论。
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

_BREAKOUT_LOOKBACK = 5
_MICRO_DOUBLE_ATR_TOLERANCE = 0.02

_KLINE_INDICATOR_NOTE = (
    "说明：下表仅含最近 N 根已收盘 K 线；几何特征亦基于此 N 根。"
    "EMA20/ATR14 由程序在更老缓冲 K 线上预热后重算，与外盘图表「全历史延续」"
    "指标可能略有差异，勿逐点对比。"
)

_HEADER = (
    "序号 | 类型          | 实体比 | 上影比 | 下影比 | 收盘位置 | Range/ATR | EMA关系 | "
    "与前棒重叠 | ii/iii | ioi | 微双 | 缺口 | EMA缺口数 | 近5突破 | 后续"
)
_RULE = (
    "-----+---------------+--------+--------+--------+----------+-----------+---------+"
    "------------+--------+-----+------+-------+-----------+---------+------"
)


@dataclass(frozen=True)
class KlineGeometryFeature:
    """单根 K 线的几何事实。seq=1 为最新已收盘棒。"""

    seq: int
    bar_type: str
    body_ratio: float | None
    upper_wick_ratio: float | None
    lower_wick_ratio: float | None
    close_position: float | None
    range_atr_ratio: float | None
    ema_relation: str
    overlap_prev_ratio: float | None
    inside_sequence: str
    ioi_pattern: bool
    micro_double: str
    gap_bar: str
    ema_gap_count: int
    breakout_prev: str
    follow_through_1_2: str


Bar = dict[str, Any]


def _num(bar: Bar | None, key: str) -> float:
    """取值，缺失/None → nan（PA 用 nan 表示指标未预热）。"""
    if bar is None:
        return math.nan
    value = bar.get(key)
    if value is None:
        return math.nan
    return float(value)


def compute_kline_geometry_features(
    bars: list[Bar], *, limit: int | None = None,
) -> list[KlineGeometryFeature]:
    """逐棒计算确定性几何特征。``bars[0]`` 是最新已收盘棒。

    ``limit`` 只截断返回的行数；多棒字段（重叠/inside/ioi）仍在完整窗口上计算，
    以保持前棒上下文正确（同 PA kline_features.py:46-54）。
    """
    features = [_feature_for_bar(bars, idx) for idx in range(len(bars))]
    return features[:limit] if limit is not None else features


def _feature_for_bar(bars: list[Bar], idx: int) -> KlineGeometryFeature:
    bar = bars[idx]
    prev = bars[idx + 1] if idx + 1 < len(bars) else None
    prev2 = bars[idx + 2] if idx + 2 < len(bars) else None
    prev3 = bars[idx + 3] if idx + 3 < len(bars) else None
    atr = _num(bar, "atr")
    ema = _num(bar, "ema")

    high = max(_num(bar, "high"), _num(bar, "low"))
    low = min(_num(bar, "high"), _num(bar, "low"))
    open_ = _num(bar, "open")
    close = _num(bar, "close")
    full_range = high - low
    body = abs(close - open_)

    if full_range > 0:
        body_ratio = body / full_range
        upper_wick_ratio = (high - max(open_, close)) / full_range
        lower_wick_ratio = (min(open_, close) - low) / full_range
        close_position = max(0.0, min(1.0, (close - low) / full_range))
    else:
        body_ratio = upper_wick_ratio = lower_wick_ratio = close_position = None

    range_atr_ratio = None
    if full_range > 0 and not math.isnan(atr) and atr > 0:
        range_atr_ratio = full_range / atr

    ema_relation = "unknown"
    if not math.isnan(ema):
        ema_relation = "above" if close > ema else "below" if close < ema else "touch"

    return KlineGeometryFeature(
        seq=idx + 1,                       # 1 = 最新已收盘棒
        bar_type=_classify_bar(bar, prev, body_ratio, close_position),
        body_ratio=_round_or_none(body_ratio),
        upper_wick_ratio=_round_or_none(upper_wick_ratio),
        lower_wick_ratio=_round_or_none(lower_wick_ratio),
        close_position=_round_or_none(close_position),
        range_atr_ratio=_round_or_none(range_atr_ratio),
        ema_relation=ema_relation,
        overlap_prev_ratio=_round_or_none(_overlap_ratio(bar, prev)),
        inside_sequence=_inside_sequence(bar, prev, prev2, prev3),
        ioi_pattern=_is_ioi(bar, prev, prev2, prev3),
        micro_double=_micro_double(bar, prev, atr=atr),
        gap_bar=_gap_bar(bar, ema),
        ema_gap_count=_ema_gap_count(bars, idx),
        breakout_prev=_breakout_prev_range(bars, idx),
        follow_through_1_2=_follow_through_1_2(bars, idx),
    )


def _classify_bar(bar: Bar, prev: Bar | None,
                  body_ratio: float | None, close_position: float | None) -> str:
    if prev is not None:
        if _num(bar, "high") <= _num(prev, "high") and _num(bar, "low") >= _num(prev, "low"):
            return "inside"
        if _num(bar, "high") >= _num(prev, "high") and _num(bar, "low") <= _num(prev, "low"):
            return "outside_bull" if _num(bar, "close") >= _num(bar, "open") else "outside_bear"

    if body_ratio is None or close_position is None:
        return "flat"
    if body_ratio <= 0.25:
        return "doji"
    if _num(bar, "close") > _num(bar, "open") and close_position >= 0.65:
        return "trend_bull"
    if _num(bar, "close") < _num(bar, "open") and close_position <= 0.35:
        return "trend_bear"
    return "other"


def _is_inside(bar: Bar | None, prev: Bar | None) -> bool:
    if bar is None or prev is None:
        return False
    return _num(bar, "high") <= _num(prev, "high") and _num(bar, "low") >= _num(prev, "low")


def _is_outside(bar: Bar | None, prev: Bar | None) -> bool:
    if bar is None or prev is None:
        return False
    return _num(bar, "high") >= _num(prev, "high") and _num(bar, "low") <= _num(prev, "low")


def _inside_sequence(bar: Bar, prev: Bar | None, prev2: Bar | None, prev3: Bar | None) -> str:
    if _is_inside(bar, prev) and _is_inside(prev, prev2) and _is_inside(prev2, prev3):
        return "iii"
    if _is_inside(bar, prev) and _is_inside(prev, prev2):
        return "ii"
    return "none"


def _is_ioi(bar: Bar, prev: Bar | None, prev2: Bar | None, prev3: Bar | None) -> bool:
    """newest-first 下的 i-o-i：由老到新 = prev2 inside prev3、prev outside prev2、bar inside prev。"""
    return _is_inside(prev2, prev3) and _is_outside(prev, prev2) and _is_inside(bar, prev)


def _micro_double(bar: Bar, prev: Bar | None, *, atr: float) -> str:
    if prev is None:
        return "none"
    tolerance = atr * _MICRO_DOUBLE_ATR_TOLERANCE if not math.isnan(atr) and atr > 0 else 0.0
    if abs(_num(bar, "low") - _num(prev, "low")) <= tolerance:
        return "MDB"
    if abs(_num(bar, "high") - _num(prev, "high")) <= tolerance:
        return "MDT"
    return "none"


def _gap_bar_from(bar: Bar, ema: float) -> str:
    if math.isnan(ema):
        return "none"
    if _num(bar, "low") > ema:
        return "bull_gap"
    if _num(bar, "high") < ema:
        return "bear_gap"
    return "none"


def _gap_bar(bar: Bar, ema: float) -> str:
    return _gap_bar_from(bar, ema)


def _ema_gap_count(bars: list[Bar], idx: int) -> int:
    """从本棒向更老连续计数同侧的均线缺口棒（含自身）。"""
    ema = _num(bars[idx], "ema")
    if math.isnan(ema):
        return 0
    side = _gap_bar_from(bars[idx], ema)
    if side == "none":
        return 0
    count = 0
    for j in range(idx, len(bars)):
        ema_j = _num(bars[j], "ema")
        if math.isnan(ema_j):
            break
        if _gap_bar_from(bars[j], ema_j) != side:
            break
        count += 1
    return count


def _breakout_prev_range(bars: list[Bar], idx: int, *, lookback: int = _BREAKOUT_LOOKBACK) -> str:
    prev_bars = bars[idx + 1: idx + 1 + lookback]
    if not prev_bars:
        return "none"
    broke_high = _num(bars[idx], "high") > max(_num(b, "high") for b in prev_bars)
    broke_low = _num(bars[idx], "low") < min(_num(b, "low") for b in prev_bars)
    if broke_high and broke_low:
        return "both"
    if broke_high:
        return "up"
    if broke_low:
        return "down"
    return "none"


def _follow_through_1_2(bars: list[Bar], idx: int) -> str:
    """本棒之后（更新的、已收盘的）1-2 根棒是否给出跟随。最新一根无从判断 → pending。"""
    if idx == 0:
        return "pending"
    bar = bars[idx]
    newer = bars[max(0, idx - 2): idx]
    if not newer:
        return "pending"
    close, open_ = _num(bar, "close"), _num(bar, "open")
    direction = 1 if close > open_ else -1 if close < open_ else 0
    if direction == 0:
        return "pending"
    same = opposite = 0
    for nbar in newer:
        n_close = _num(nbar, "close")
        if direction > 0:
            # 多头信号棒：收盘继续走高 = 有跟随；收盘跌破开盘价 = 反向失败。
            same += int(n_close > close)
            opposite += int(n_close < open_)
        else:
            # 空头信号棒：收盘继续走低 = 有跟随；收盘高于开盘价 = 反向失败。
            same += int(n_close < close)
            opposite += int(n_close > open_)
    if same > 0:
        return "yes"
    if opposite > 0:
        return "failed"
    return "no"


def _overlap_ratio(bar: Bar, prev: Bar | None) -> float | None:
    if prev is None:
        return None
    high = min(_num(bar, "high"), _num(prev, "high"))
    low = max(_num(bar, "low"), _num(prev, "low"))
    overlap = max(0.0, high - low)
    denominator = max(_num(bar, "high"), _num(prev, "high")) - min(_num(bar, "low"), _num(prev, "low"))
    if denominator <= 0:
        return None
    return overlap / denominator


def _round_or_none(value: float | None) -> float | None:
    if value is None or math.isnan(value):
        return None
    return round(value, 3)


def _fmt(value: float | None) -> str:
    return "N/A" if value is None else f"{value:.3f}"


def render_kline_feature_table(bars: list[Bar], *, limit: int | None = None) -> str:
    """渲染成 PA 注入 prompt 的那张几何特征表（列格式与 prompt_assembler.py:952-979 一致）。"""
    shown = limit if limit is not None else len(bars)
    lines = [
        f"（几何特征：最近 {shown} 根已收盘 K 线；多棒形态已用完整窗口计算）",
        _HEADER,
        _RULE,
    ]
    for f in compute_kline_geometry_features(bars, limit=limit):
        lines.append(
            f"{f.seq:<4} | {f.bar_type:<13} | "
            f"{_fmt(f.body_ratio):<6} | {_fmt(f.upper_wick_ratio):<6} | "
            f"{_fmt(f.lower_wick_ratio):<6} | {_fmt(f.close_position):<8} | "
            f"{_fmt(f.range_atr_ratio):<9} | {f.ema_relation:<7} | "
            f"{_fmt(f.overlap_prev_ratio):<10} | {f.inside_sequence:<6} | "
            f"{str(f.ioi_pattern):<3} | {f.micro_double:<4} | {f.gap_bar:<5} | "
            f"{f.ema_gap_count:<9} | {f.breakout_prev:<7} | {f.follow_through_1_2}"
        )
    lines.append(_KLINE_INDICATOR_NOTE)
    return "\n".join(lines)
