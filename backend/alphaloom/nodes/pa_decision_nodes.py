# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""程序权威层（1:1 移植 PA_Agent pa_agent/ai/decision_nodes.py 核心子集）。

PA 的决策树不全由模型回答。四块机制，全部在**模型调用之外**运行：

  1. PRE-AI 闸门 ``check_preflight_data``：K线<20根/坏OHLC/指标全NaN → 拒掉这根棒，
     一个 token 都不花（原作 two_stage.py:387，在 Stage1Started 之前）。
  2. 程序填充节点：阶段一 §1.1/§1.3/§2.3/§2.4/§2.5（五信号方向投票、双窗口
     Always-In、三信号惯性强度），阶段二 §9.1/§9.2/§9.3/§9.5。答案由确定性代码
     从 K 线几何直接算出。
  3. ``route_order_method``：周期位置 → 下单方式映射，程序**覆盖**模型的
     order_type（模型的限价/市价/突破选择仅在 §10.3=是 且三价齐全时保留）。
  4. 仲裁 ``apply_overrides``：模型只能经 node_overrides 通道推翻程序答案——
     LOCKED_NODES（§1.1/§9.1）不可改；SAFETY_GATE_NODES（§1.1/§10.3/§14）只许
     往更保守方向改（_conservativeness_rank）；AI_PRIMARY（§1.3/§2.5）反向：
     保留模型原文，程序数据以【程序参考数据】追加进 reason。

重要：程序答案**不注入 prompt**——prompt 只告诉模型「§1.1/§2.3/§2.4 由程序判定，
AI 不输出」；所有程序答案在模型返回后合并进 gate_trace / decision_trace
（merge_program_nodes[_head]）。

输入适配：原作的 frame 是「bars 最新在前、每根带 .seq/.open/.high/.low/.close 属性、
indicators.ema20/atr14 为对齐序列」；``frame_from_recent`` 把 pa_agent 的
self._recent（最老在前的 dict 列表）转成这个形状，judge 函数逐字保留。

来源：github.com/ZhaoSH980/PA_Agent @ pa_agent/ai/decision_nodes.py。
trend_context（Step 7）见 pa_trend_context.py；node_overrides 的 prompt 侧说明
在 pa_agent 的 optimized 模式预填充块里（出厂默认 original 不注入，镜像原作）。
"""
from __future__ import annotations

import logging
import math
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, NamedTuple

from alphaloom.nodes.pa_features import compute_kline_geometry_features

logger = logging.getLogger(__name__)

# ── 阈值常量（decision_nodes.py:35-107，逐字）─────────────────────────────────
BAR_COUNT_THRESHOLD: int = 20           # §1.1 data sufficiency threshold
DIRECTION_WINDOW: int = 8               # §2.3 方向投票短窗口
DIRECTION_WINDOW_MED: int = 20          # §2.3 中窗口（仅背景参考）
DIRECTION_STRONG_SHORT_SCORE: int = 4   # |score|≥此值时忽略中窗口冲突

ALWAYS_IN_NEAR_WINDOW: int = 8
ALWAYS_IN_WINDOW: int = 20
ALWAYS_IN_NEAR_SAME_SIDE_RATIO: float = 0.65
ALWAYS_IN_SAME_SIDE_RATIO: float = 0.7
ALWAYS_IN_PULLBACK_ATR_RATIO: float = 1.5

SIGNAL_BAR_LONG_ATR_RATIO: float = 2.0  # §9.3 overlong threshold

EMA_SLOPE_LOOKBACK: int = 10

DIRECTION_BULL_THRESHOLD: int = 3
DIRECTION_BEAR_THRESHOLD: int = -3

TREND_BAR_DOMINANCE_RATIO: float = 1.5
OVERLAP_LOW_THRESHOLD: float = 0.45
OVERLAP_HIGH_THRESHOLD: float = 0.65

LOCKED_NODES: frozenset[str] = frozenset({"1.1", "9.1"})
OVERRIDABLE_NODES: frozenset[str] = frozenset({
    "1.3", "2.3", "2.4", "2.5", "9.2", "9.3", "11.1", "11.2", "11.3", "11.4",
})
AI_PRIMARY_NODES: frozenset[str] = frozenset({"1.3", "2.5"})

CHAOS_OVERLAP_THRESHOLD: float = 0.70
CHAOS_EMA_FLAT_ATR_RATIO: float = 0.05
CHAOS_DIRECTION_SCORE_MAX: int = 1

MOMENTUM_OVERLAP_WEAK: float = 0.50
MOMENTUM_TREND_RATIO_STRONG: float = 1.5
MOMENTUM_PULLBACK_DEEP_ATR: float = 3.0
MOMENTUM_TREND_BAR_MIN_RATIO: float = 0.50

SAFETY_GATE_NODES: frozenset[str] = frozenset({"1.1", "10.3", "14"})

TRACE_ANSWERS = frozenset({"是", "否", "中性", "等待", "不适用"})   # decision_tree.py:27
STAGE1_FORBIDDEN_GATE_NODES = frozenset({"0.3"})                     # decision_tree.py:31


# ── frame 适配层（AlphaLoom 接缝）────────────────────────────────────────────
class _Bar(NamedTuple):
    seq: int
    open: float
    high: float
    low: float
    close: float
    ts_open: float = 0.0     # K 线表渲染用（pa_prompt_assembler）；判定函数不读
    volume: float = 0.0


class _Indicators(NamedTuple):
    ema20: tuple
    atr14: tuple


class Frame(NamedTuple):
    bars: tuple
    indicators: _Indicators


def _nan_if_none(v: Any) -> float:
    if v is None:
        return float("nan")
    try:
        return float(v)
    except (TypeError, ValueError):
        return float("nan")


def frame_from_recent(recent: list[dict]) -> Frame:
    """pa_agent 的 self._recent（最老在前的 dict）→ PA 的 frame 形状（最新在前）。

    seq=1 是最新已收盘棒；indicators 序列与 bars 同序对齐，缺失值以 NaN 占位。"""
    newest_first = list(reversed(recent or []))
    bars = tuple(
        _Bar(seq=i + 1,
             open=_nan_if_none(b.get("open")), high=_nan_if_none(b.get("high")),
             low=_nan_if_none(b.get("low")), close=_nan_if_none(b.get("close")),
             ts_open=float(b.get("ts") or 0.0), volume=float(b.get("volume") or 0.0))
        for i, b in enumerate(newest_first))
    ema20 = tuple(_nan_if_none(b.get("ema")) for b in newest_first)
    atr14 = tuple(_nan_if_none(b.get("atr")) for b in newest_first)
    return Frame(bars=bars, indicators=_Indicators(ema20=ema20, atr14=atr14))


def _feature_map(frame: Any) -> dict[int, Any]:
    """frame → {seq: KlineGeometryFeature}（用我们已移植的 pa_features）。"""
    ema20 = tuple(getattr(getattr(frame, "indicators", None), "ema20", ()) or ())
    atr14 = tuple(getattr(getattr(frame, "indicators", None), "atr14", ()) or ())
    bars = []
    for i, b in enumerate(getattr(frame, "bars", ()) or ()):
        ema = float(ema20[i]) if i < len(ema20) else float("nan")
        atr = float(atr14[i]) if i < len(atr14) else float("nan")
        bars.append({"open": b.open, "high": b.high, "low": b.low, "close": b.close,
                     "ema": None if math.isnan(ema) else ema,
                     "atr": None if math.isnan(atr) else atr})
    return {f.seq: f for f in compute_kline_geometry_features(bars)}


# ── PRE-AI 数据闸门（decision_nodes.py:115-363，逐字）────────────────────────
@dataclass(frozen=True)
class PreflightResult:
    """Result of preflight data gate check."""
    ok: bool
    reason: str
    failed_check: str | None  # bars_empty_or_bad_ohlc / bar_count_lt_20 / indicators_all_nan


def check_preflight_data(frame: Any) -> PreflightResult:
    """调模型**之前**的确定性数据质量闸门（纯函数，零 AI 调用）。

    依次检查：1. bars 非空且 OHLC 合法；2. K线数 ≥ 20；3. EMA20/ATR14 非全 NaN。
    任何存疑一律保守拒绝。"""
    try:
        return _check_preflight_data_inner(frame)
    except Exception as exc:  # noqa: BLE001
        logger.warning("check_preflight_data: unexpected exception: %s", exc)
        return PreflightResult(
            ok=False,
            reason=f"数据校验时发生异常：{exc}",
            failed_check="bars_empty_or_bad_ohlc",
        )


def _check_preflight_data_inner(frame: Any) -> PreflightResult:
    """Inner implementation without exception guard."""
    if frame is None:
        return PreflightResult(
            ok=False, reason="frame 为空，无法分析。",
            failed_check="bars_empty_or_bad_ohlc")

    bars = getattr(frame, "bars", None)
    if not bars:
        return PreflightResult(
            ok=False, reason="K线序列为空，无法分析。",
            failed_check="bars_empty_or_bad_ohlc")

    for bar in bars:
        try:
            o = float(getattr(bar, "open", None))
            h = float(getattr(bar, "high", None))
            lo = float(getattr(bar, "low", None))
            c = float(getattr(bar, "close", None))
        except (TypeError, ValueError):
            return PreflightResult(
                ok=False, reason="存在K线 OHLC 字段缺失或非数值，数据不合法。",
                failed_check="bars_empty_or_bad_ohlc")

        if not (math.isfinite(o) and math.isfinite(h) and math.isfinite(lo) and math.isfinite(c)):
            return PreflightResult(
                ok=False, reason="存在K线 OHLC 含 NaN/Inf 等非有限数值。",
                failed_check="bars_empty_or_bad_ohlc")

        if h < lo:
            return PreflightResult(
                ok=False, reason=f"存在K线 high({h}) < low({lo})，数据不合法。",
                failed_check="bars_empty_or_bad_ohlc")

    try:
        n = max(int(getattr(b, "seq", 0)) for b in bars)
    except (TypeError, ValueError):
        return PreflightResult(
            ok=False, reason="无法读取K线 seq 字段，无法计算K线数量。",
            failed_check="bars_empty_or_bad_ohlc")

    if n < BAR_COUNT_THRESHOLD:
        return PreflightResult(
            ok=False,
            reason=f"已收盘K线数量 {n} 根不足 {BAR_COUNT_THRESHOLD} 根，数据不足以分析。",
            failed_check="bar_count_lt_20")

    indicators = getattr(frame, "indicators", None)
    if indicators is not None:
        ema20 = getattr(indicators, "ema20", ())
        atr14 = getattr(indicators, "atr14", ())

        def _all_nan(seq: Any) -> bool:
            try:
                return all(math.isnan(float(v)) for v in seq) if seq else True
            except (TypeError, ValueError):
                return True

        if _all_nan(ema20) and _all_nan(atr14):
            return PreflightResult(
                ok=False,
                reason="EMA20 与 ATR14 全为 NaN，指标预热不足，无法分析。",
                failed_check="indicators_all_nan")

    return PreflightResult(ok=True, reason="", failed_check=None)


# ── NodeFill 与 trace 条目（decision_nodes.py:131-147, 391-431）──────────────
@dataclass(frozen=True)
class NodeFill:
    """Intermediate representation of a program-filled trace node."""
    node_id: str
    answer: str        # ∈ TRACE_ANSWERS: 是/否/中性/等待/不适用
    reason: str        # non-empty
    bar_range: str     # like "K20-K1" / "K1" / "不适用"
    branch: str | None = None
    section: str | None = None


_TREE_PATH = Path(__file__).parent / "pa_prompts" / "二元决策.txt"
_HEADING_RE = re.compile(r"^#{2,4}\s+(\d+(?:\.\d+)*)\s+(.+?)\s*$")


@lru_cache(maxsize=1)
def _tree_labels() -> dict[str, str]:
    """从移植的 二元决策.txt 解析各节点问题原文（对应 PA decision_tree.node_label）。"""
    labels: dict[str, str] = {}
    try:
        for line in _TREE_PATH.read_text(encoding="utf-8").splitlines():
            m = _HEADING_RE.match(line.strip())
            if m:
                labels.setdefault(m.group(1), m.group(2))
    except OSError:
        pass
    return labels


def node_label(node_id: str) -> str:
    """节点问题文本；树里找不到时回退 node_id（PA build_program_trace_node 同款回退）。"""
    return _tree_labels().get(str(node_id).strip(), str(node_id))


def build_program_trace_node(fill: NodeFill, *, tree: Any = None) -> dict[str, Any]:
    """Convert a NodeFill to a valid trace dict (question from decision tree node_label)."""
    question = node_label(fill.node_id)
    node: dict[str, Any] = {
        "node_id": fill.node_id,
        "question": question,
        "answer": fill.answer,
        "reason": fill.reason,
        "bar_range": fill.bar_range,
        "skipped": False,
    }
    if fill.branch:
        node["branch"] = fill.branch
    if fill.section:
        node["section"] = fill.section
    return node


# ── 公共 helper（decision_nodes.py:611-667, 973-1174，逐字）──────────────────
def _count_trend_bars(bars: Any, W: int) -> tuple[int, int]:
    """Count bull-trend and bear-trend bars in the first W bars.

    A bull-trend bar: close > open AND close_position >= 0.65.
    A bear-trend bar: close < open AND close_position <= 0.35."""
    bull = 0
    bear = 0
    for bar in list(bars)[:W]:
        try:
            high = max(float(bar.high), float(bar.low))
            low = min(float(bar.high), float(bar.low))
            open_ = float(bar.open)
            close = float(bar.close)
            full_range = high - low
            if full_range <= 0:
                continue
            body = abs(close - open_)
            body_ratio = body / full_range
            close_pos = max(0.0, min(1.0, (close - low) / full_range))
            if body_ratio <= 0.25:
                continue  # doji — not a trend bar
            if close > open_ and close_pos >= 0.65:
                bull += 1
            elif close < open_ and close_pos <= 0.35:
                bear += 1
        except (TypeError, ValueError, AttributeError):
            continue
    return bull, bear


def _mean_overlap_ratio(bars: Any, W: int) -> float | None:
    """窗口内相邻棒重叠率均值；有效对不足 2 时 None。"""
    window = list(bars)[:W]
    ratios: list[float] = []
    for i in range(len(window) - 1):
        try:
            cur = window[i]
            prv = window[i + 1]
            cur_h = max(float(cur.high), float(cur.low))
            cur_l = min(float(cur.high), float(cur.low))
            prv_h = max(float(prv.high), float(prv.low))
            prv_l = min(float(prv.high), float(prv.low))
            overlap = max(0.0, min(cur_h, prv_h) - max(cur_l, prv_l))
            union = max(cur_h, prv_h) - min(cur_l, prv_l)
            if union > 0:
                ratios.append(overlap / union)
        except (TypeError, ValueError, AttributeError):
            continue
    if len(ratios) < 2:
        return None
    return sum(ratios) / len(ratios)


def _find_swings(bars: Any, W: int) -> tuple[list[float], list[float]]:
    """左右各 2 棒的枢轴检测；返回（摆动高点列表, 摆动低点列表），[0] 为最近。"""
    window = list(bars[:W])
    if len(window) < 5:
        return [], []

    swing_highs: list[float] = []
    swing_lows: list[float] = []

    for i in range(2, len(window) - 2):
        h = float(window[i].high)
        if (float(window[i - 1].high) < h and
                float(window[i - 2].high) < h and
                float(window[i + 1].high) < h and
                float(window[i + 2].high) < h):
            swing_highs.append(h)

        lo = float(window[i].low)
        if (float(window[i - 1].low) > lo and
                float(window[i - 2].low) > lo and
                float(window[i + 1].low) > lo and
                float(window[i + 2].low) > lo):
            swing_lows.append(lo)

    return swing_highs, swing_lows


def _weighted_ema_side_weights(bars: Any, N: int, ema20: tuple) -> tuple[float, float]:
    """Linear-decay weighted counts of closes above/below EMA in first N bars."""
    w_above = 0.0
    w_below = 0.0
    for i, bar in enumerate(list(bars)[:N]):
        if i >= len(ema20):
            break
        try:
            ema_val = float(ema20[i])
            close_val = float(bar.close)
        except (TypeError, ValueError, AttributeError):
            continue
        if math.isnan(ema_val):
            continue
        weight = float(N - i)
        if close_val > ema_val:
            w_above += weight
        elif close_val < ema_val:
            w_below += weight
    return w_above, w_below


def _eval_always_in_gates(
    bars: Any,
    N: int,
    ema20: tuple,
    atr14: tuple,
    n: int,
    *,
    slope_lookback: int,
    same_side_ratio: float,
) -> dict[str, Any]:
    """Evaluate AIL/AIS gate bundle for a window of N bars (index 0 = newest)."""
    w_above, w_below = _weighted_ema_side_weights(bars, N, ema20)
    valid_w = w_above + w_below
    if valid_w <= 0:
        above_ratio = below_ratio = 0.0
    else:
        above_ratio = w_above / valid_w
        below_ratio = w_below / valid_w

    slope_sign = 0
    slope_desc = "EMA斜率:0"
    try:
        if ema20 and len(ema20) >= 1 and not math.isnan(float(ema20[0])):
            k = min(slope_lookback, n - 1)
            if k >= 1 and len(ema20) > k and not math.isnan(float(ema20[k])):
                d = float(ema20[0]) - float(ema20[k])
                thr = 0.0
                if atr14 and len(atr14) >= 1 and not math.isnan(float(atr14[0])):
                    thr = 0.05 * float(atr14[0])
                if d > thr:
                    slope_sign = 1
                    slope_desc = f"EMA斜率向上(d={d:.4f}>thr={thr:.4f})"
                elif d < -thr:
                    slope_sign = -1
                    slope_desc = f"EMA斜率向下(d={d:.4f}<-thr={thr:.4f})"
                else:
                    slope_desc = f"EMA斜率平坦(d={d:.4f},死区±{thr:.4f})"
    except (TypeError, ValueError):
        pass

    swing_confirms_bull = False
    swing_confirms_bear = False
    swing_desc = "波段结构:未验证"
    try:
        swing_highs, swing_lows = _find_swings(bars, N)
        if len(swing_highs) >= 2 and len(swing_lows) >= 2:
            hh = swing_highs[0] > swing_highs[1]
            hl = swing_lows[0] > swing_lows[1]
            ll = swing_lows[0] < swing_lows[1]
            lh = swing_highs[0] < swing_highs[1]
            if hh and hl:
                swing_confirms_bull = True
                swing_desc = "波段结构HH+HL✓(多头)"
            elif ll and lh:
                swing_confirms_bear = True
                swing_desc = "波段结构LL+LH✓(空头)"
            else:
                swing_desc = f"波段结构混乱(HH={hh},HL={hl},LL={ll},LH={lh})"
        else:
            swing_desc = (
                f"波段结构:枢轴不足(highs={len(swing_highs)},lows={len(swing_lows)})"
            )
    except (TypeError, ValueError, IndexError):
        pass

    pullback_atr = _max_pullback_atr(bars, N, ema20, atr14)
    shallow = None
    pullback_desc = "回撤:未知(ATR缺失)"
    if pullback_atr is not None:
        shallow = pullback_atr <= ALWAYS_IN_PULLBACK_ATR_RATIO
        pullback_desc = (
            f"最大价格区间{pullback_atr:.2f}×ATR"
            f"({'≤' if shallow else '>'}{ALWAYS_IN_PULLBACK_ATR_RATIO}×阈值,"
            f"{'浅回撤✓' if shallow else '回撤较深✗'})"
        )

    bull_core = above_ratio >= same_side_ratio and slope_sign > 0
    bear_core = below_ratio >= same_side_ratio and slope_sign < 0
    gate3_bull = swing_confirms_bull and (shallow is None or shallow)
    gate3_bear = swing_confirms_bear and (shallow is None or shallow)

    return {
        "N": N,
        "above_ratio": above_ratio,
        "below_ratio": below_ratio,
        "slope_sign": slope_sign,
        "slope_desc": slope_desc,
        "swing_desc": swing_desc,
        "pullback_desc": pullback_desc,
        "bull_core": bull_core,
        "bear_core": bear_core,
        "gate3_bull": gate3_bull,
        "gate3_bear": gate3_bear,
    }


def _max_pullback_atr(bars: Any, N: int, ema20: tuple, atr14: tuple) -> float | None:
    """窗口内最大收盘价区间 ÷ ATR；ATR 不可用时 None。"""
    try:
        if not atr14 or math.isnan(float(atr14[0])) or float(atr14[0]) <= 0:
            return None
        atr_val = float(atr14[0])
        closes = []
        for bar in list(bars)[:N]:
            try:
                closes.append(float(bar.close))
            except (TypeError, ValueError, AttributeError):
                pass
        if len(closes) < 2:
            return None
        max_range = max(closes) - min(closes)
        return max_range / atr_val
    except (TypeError, ValueError):
        return None


# ── 阶段一判定（decision_nodes.py:441-1422，逐字）────────────────────────────
def judge_data_sufficiency(frame: Any) -> NodeFill:
    """§1.1=是（数据量在前置闸门已确认；LOCKED，模型不可改）。"""
    bars = getattr(frame, "bars", ()) or ()
    try:
        n = max(int(getattr(b, "seq", 0)) for b in bars)
    except (TypeError, ValueError):
        n = len(bars)
    return NodeFill(
        node_id="1.1",
        answer="是",
        reason=f"已收盘K线 {n} 根 ≥ {BAR_COUNT_THRESHOLD} 根阈值（已通过前置数据闸门），数据量满足分析要求。",
        bar_range=f"K{n}-K1",
    )


def judge_market_chaos(frame: Any) -> NodeFill:
    """§1.3：程序**恒答否**（extreme_tr 需模型综合判断，不设硬性程序门槛）。

    三项客观混乱信号（EMA平坦/高重叠/无方向）计数写进 reason，
    模型确认极端混乱时可经 node_overrides 提交 §1.3=是。"""
    bars = getattr(frame, "bars", ()) or ()
    indicators = getattr(frame, "indicators", None)
    ema20 = tuple(getattr(indicators, "ema20", ()) or ())
    atr14 = tuple(getattr(indicators, "atr14", ()) or ())

    try:
        n = max(int(getattr(b, "seq", 0)) for b in bars)
    except (TypeError, ValueError):
        n = len(bars)

    W = min(ALWAYS_IN_WINDOW, n)
    bar_range = f"K{W}-K1"

    ema_flat = False
    c1_desc = "EMA斜率:无法计算"
    try:
        if ema20 and len(ema20) >= 1 and not math.isnan(float(ema20[0])):
            k = min(EMA_SLOPE_LOOKBACK, n - 1)
            if k >= 1 and len(ema20) > k and not math.isnan(float(ema20[k])):
                slope = float(ema20[0]) - float(ema20[k])
                thr = 0.0
                if atr14 and len(atr14) >= 1 and not math.isnan(float(atr14[0])):
                    thr = CHAOS_EMA_FLAT_ATR_RATIO * float(atr14[0])
                ema_flat = abs(slope) < thr
                c1_desc = (
                    f"EMA斜率({'平坦✓' if ema_flat else '有方向✗'}"
                    f",d={slope:.4f},阈值±{thr:.4f})"
                )
    except (TypeError, ValueError):
        pass

    mean_overlap = _mean_overlap_ratio(bars, W)
    high_overlap = mean_overlap is not None and mean_overlap >= CHAOS_OVERLAP_THRESHOLD
    if mean_overlap is None:
        c2_desc = "K线重叠:数据不足"
    else:
        c2_desc = (
            f"K线重叠均值{mean_overlap:.2f}"
            f"({'≥' if high_overlap else '<'}{CHAOS_OVERLAP_THRESHOLD}阈值,"
            f"{'重叠高✓' if high_overlap else '重叠适中✗'})"
        )

    bull_tb, bear_tb = _count_trend_bars(bars, W)
    total_tb = bull_tb + bear_tb
    tb_score = 0
    if total_tb >= 3:
        if bull_tb >= TREND_BAR_DOMINANCE_RATIO * max(bear_tb, 1):
            tb_score = 1
        elif bear_tb >= TREND_BAR_DOMINANCE_RATIO * max(bull_tb, 1):
            tb_score = -1

    slope_score = 0
    try:
        if ema20 and len(ema20) >= 1 and not math.isnan(float(ema20[0])):
            k = min(EMA_SLOPE_LOOKBACK, n - 1)
            if k >= 1 and len(ema20) > k and not math.isnan(float(ema20[k])):
                slope = float(ema20[0]) - float(ema20[k])
                thr = 0.0
                if atr14 and len(atr14) >= 1 and not math.isnan(float(atr14[0])):
                    thr = CHAOS_EMA_FLAT_ATR_RATIO * float(atr14[0])
                if slope > thr:
                    slope_score = 1
                elif slope < -thr:
                    slope_score = -1
    except (TypeError, ValueError):
        pass

    simple_score = tb_score + slope_score
    no_direction = abs(simple_score) <= CHAOS_DIRECTION_SCORE_MAX
    c3_desc = (
        f"方向信号(趋势棒score={tb_score},EMA score={slope_score}→合计{simple_score},"
        f"{'无明显方向✓' if no_direction else '方向明确✗'})"
    )

    chaos_score = int(ema_flat) + int(high_overlap) + int(no_direction)

    answer = "否"
    if chaos_score == 3:
        warning = (
            f" ⚠️ 三项混乱指标全部触发（{chaos_score}/3），"
            "如AI综合判断确认极端混乱，可在 node_overrides 中提交 §1.3=是 覆盖。"
        )
    elif chaos_score == 2:
        warning = (
            f" ⚠️ 两项混乱指标触发（{chaos_score}/3），"
            "AI可结合整体K线结构判断是否构成极端混乱；若是，可提交 node_overrides §1.3=是。"
        )
    else:
        warning = ""

    reason = (
        f"程序默认否（极端混乱需AI综合判断，不设硬性程序门槛）。"
        f"客观混乱信号{chaos_score}/3：{c1_desc}；{c2_desc}；{c3_desc}。"
        f"市场未被程序判定为极端混乱，继续方向判断。{warning}"
    )

    return NodeFill(node_id="1.3", answer=answer, reason=reason, bar_range=bar_range)


def judge_direction(frame: Any) -> tuple[str, NodeFill]:
    """§2.3 五信号投票（EMA斜率/加权收盘重心/波段结构/趋势棒占优/K线重叠），
    中窗口重心矛盾时扣 1 分；|score|≥4 时新趋势优先不扣。阈值 ±3。"""
    bars = getattr(frame, "bars", ()) or ()
    indicators = getattr(frame, "indicators", None)
    ema20 = tuple(getattr(indicators, "ema20", ()) or ())
    atr14 = tuple(getattr(indicators, "atr14", ()) or ())

    n = 0
    try:
        n = max(int(getattr(b, "seq", 0)) for b in bars)
    except (TypeError, ValueError):
        n = len(bars)

    W = min(DIRECTION_WINDOW, n)
    W_med = min(DIRECTION_WINDOW_MED, n)

    close_prices = []
    for bar in list(bars)[:W]:
        try:
            close_prices.append(float(bar.close))
        except (TypeError, ValueError, AttributeError):
            close_prices.append(float("nan"))

    # ── Signal 1: EMA slope ──
    s1 = 0
    s1_desc = "EMA斜率:0"
    try:
        if ema20 and len(ema20) >= 1 and not math.isnan(float(ema20[0])):
            k = min(EMA_SLOPE_LOOKBACK, n - 1)
            if k >= 1 and len(ema20) > k and not math.isnan(float(ema20[k])):
                d = float(ema20[0]) - float(ema20[k])
                thr = 0.0
                if atr14 and len(atr14) >= 1 and not math.isnan(float(atr14[0])):
                    thr = 0.05 * float(atr14[0])
                if d > thr:
                    s1 = 1
                    s1_desc = f"EMA斜率:+1(d={d:.4f}>thr={thr:.4f})"
                elif d < -thr:
                    s1 = -1
                    s1_desc = f"EMA斜率:-1(d={d:.4f}<-thr={-thr:.4f})"
                else:
                    s1_desc = f"EMA斜率:0(d={d:.4f},死区±{thr:.4f})"
    except (TypeError, ValueError):
        pass

    # ── Signal 2: 加权收盘重心（短窗口，线性递减权重）──
    s2 = 0
    s2_desc = "收盘重心:0"
    try:
        h = W // 2
        if h >= 1 and len(close_prices) >= 2 * h:
            def _weighted_avg(vals: list[float], start_idx: int) -> float:
                total_w = 0.0
                total_wv = 0.0
                for local_i, v in enumerate(vals):
                    if math.isnan(v):
                        continue
                    w = W - (start_idx + local_i)  # newer bars get higher weight
                    total_w += w
                    total_wv += w * v
                return total_wv / total_w if total_w > 0 else float("nan")

            near_vals = close_prices[:h]
            far_vals = close_prices[h:2 * h]
            near = _weighted_avg(near_vals, 0)
            far = _weighted_avg(far_vals, h)
            if not math.isnan(near) and not math.isnan(far):
                diff = near - far
                thr2 = 0.0
                if atr14 and len(atr14) >= 1 and not math.isnan(float(atr14[0])):
                    thr2 = 0.1 * float(atr14[0])
                if diff > thr2:
                    s2 = 1
                    s2_desc = f"收盘重心(加权):+1(diff={diff:.4f}>thr={thr2:.4f})"
                elif diff < -thr2:
                    s2 = -1
                    s2_desc = f"收盘重心(加权):-1(diff={diff:.4f}<-thr={-thr2:.4f})"
                else:
                    s2_desc = f"收盘重心(加权):0(diff={diff:.4f},死区±{thr2:.4f})"
    except (TypeError, ValueError):
        pass

    # ── Signal 3: 波段结构 HH/HL vs LL/LH ──
    s3 = 0
    s3_desc = "波段结构:0"
    try:
        swing_highs, swing_lows = _find_swings(bars, W)
        if len(swing_highs) >= 2 and len(swing_lows) >= 2:
            hh = swing_highs[0] > swing_highs[1]
            hl = swing_lows[0] > swing_lows[1]
            ll = swing_lows[0] < swing_lows[1]
            lh = swing_highs[0] < swing_highs[1]
            if hh and hl:
                s3 = 1
                s3_desc = "波段结构:+1(HH+HL)"
            elif ll and lh:
                s3 = -1
                s3_desc = "波段结构:-1(LL+LH)"
            else:
                s3_desc = f"波段结构:0(HH={hh},HL={hl},LL={ll},LH={lh})"
        else:
            s3_desc = (
                f"波段结构:0(枢轴不足,highs={len(swing_highs)},lows={len(swing_lows)})"
            )
    except (TypeError, ValueError, IndexError):
        pass

    # ── Signal 4: 趋势棒占优 ──
    s4 = 0
    s4_desc = "趋势棒占比:0"
    try:
        bull_tb, bear_tb = _count_trend_bars(bars, W)
        if bull_tb + bear_tb > 0:
            if bull_tb > 0 and bear_tb == 0:
                s4 = 1
                s4_desc = f"趋势棒占比:+1(多头趋势棒{bull_tb}根,空头0根)"
            elif bear_tb > 0 and bull_tb == 0:
                s4 = -1
                s4_desc = f"趋势棒占比:-1(空头趋势棒{bear_tb}根,多头0根)"
            elif bull_tb >= bear_tb * TREND_BAR_DOMINANCE_RATIO:
                s4 = 1
                s4_desc = (
                    f"趋势棒占比:+1(多{bull_tb}/空{bear_tb}"
                    f"≥{TREND_BAR_DOMINANCE_RATIO:.1f}×)"
                )
            elif bear_tb >= bull_tb * TREND_BAR_DOMINANCE_RATIO:
                s4 = -1
                s4_desc = (
                    f"趋势棒占比:-1(空{bear_tb}/多{bull_tb}"
                    f"≥{TREND_BAR_DOMINANCE_RATIO:.1f}×)"
                )
            else:
                s4_desc = f"趋势棒占比:0(多{bull_tb}/空{bear_tb},无明显优势)"
        else:
            s4_desc = "趋势棒占比:0(窗口内无趋势棒)"
    except (TypeError, ValueError):
        pass

    # ── Signal 5: K线重叠（低重叠沿 EMA 方向加分，高重叠归零）──
    s5 = 0
    s5_desc = "K线重叠:0"
    try:
        mean_overlap = _mean_overlap_ratio(bars, W)
        if mean_overlap is not None:
            if mean_overlap < OVERLAP_LOW_THRESHOLD:
                if s1 > 0:
                    s5 = 1
                    s5_desc = (
                        f"K线重叠:+1(均值重叠{mean_overlap:.3f}<{OVERLAP_LOW_THRESHOLD},"
                        "低重叠强化多头方向)"
                    )
                elif s1 < 0:
                    s5 = -1
                    s5_desc = (
                        f"K线重叠:-1(均值重叠{mean_overlap:.3f}<{OVERLAP_LOW_THRESHOLD},"
                        "低重叠强化空头方向)"
                    )
                else:
                    s5_desc = (
                        f"K线重叠:0(均值重叠{mean_overlap:.3f}<{OVERLAP_LOW_THRESHOLD},"
                        "EMA斜率中性,重叠信号不明)"
                    )
            elif mean_overlap > OVERLAP_HIGH_THRESHOLD:
                s5_desc = (
                    f"K线重叠:0(均值重叠{mean_overlap:.3f}>{OVERLAP_HIGH_THRESHOLD},"
                    "高重叠→区间,无方向贡献)"
                )
            else:
                s5_desc = f"K线重叠:0(均值重叠{mean_overlap:.3f},中等重叠)"
    except (TypeError, ValueError):
        pass

    score = s1 + s2 + s3 + s4 + s5

    # ── 中窗口确认过滤 ──
    med_confirm = 0
    med_confirm_desc = "中窗口重心:0"
    try:
        close_prices_med = []
        for bar in list(bars)[:W_med]:
            try:
                close_prices_med.append(float(bar.close))
            except (TypeError, ValueError, AttributeError):
                close_prices_med.append(float("nan"))
        hm = W_med // 2
        if hm >= 1 and len(close_prices_med) >= 2 * hm:
            def _weighted_avg_med(vals: list[float], start_idx: int) -> float:
                total_w = 0.0
                total_wv = 0.0
                for local_i, v in enumerate(vals):
                    if math.isnan(v):
                        continue
                    w = W_med - (start_idx + local_i)
                    total_w += w
                    total_wv += w * v
                return total_wv / total_w if total_w > 0 else float("nan")

            near_m_vals = close_prices_med[:hm]
            far_m_vals = close_prices_med[hm:2 * hm]
            near_m = _weighted_avg_med(near_m_vals, 0)
            far_m = _weighted_avg_med(far_m_vals, hm)
            if not math.isnan(near_m) and not math.isnan(far_m):
                diff_m = near_m - far_m
                thr_m = 0.0
                if atr14 and len(atr14) >= 1 and not math.isnan(float(atr14[0])):
                    thr_m = 0.1 * float(atr14[0])
                if diff_m > thr_m:
                    med_confirm = 1
                    med_confirm_desc = (
                        f"中窗口重心(加权):+1(diff={diff_m:.4f}>thr={thr_m:.4f},W={W_med})"
                    )
                elif diff_m < -thr_m:
                    med_confirm = -1
                    med_confirm_desc = (
                        f"中窗口重心(加权):-1(diff={diff_m:.4f}<-thr={-thr_m:.4f},W={W_med})"
                    )
                else:
                    med_confirm_desc = f"中窗口重心(加权):0(diff={diff_m:.4f},W={W_med})"
    except (TypeError, ValueError):
        pass

    if med_confirm != 0 and score != 0 and med_confirm != (1 if score > 0 else -1):
        if abs(score) >= DIRECTION_STRONG_SHORT_SCORE:
            med_confirm_desc += (
                f"（背景窗口与短窗口冲突，但|score|={abs(score)}"
                f"≥{DIRECTION_STRONG_SHORT_SCORE}，新趋势优先，不扣分）"
            )
        else:
            score_before = score
            score = score - (1 if score > 0 else -1)
            med_confirm_desc += f"（与短窗口冲突，score {score_before}→{score}）"
    else:
        if med_confirm != 0:
            med_confirm_desc += "（与短窗口一致）"

    if score >= DIRECTION_BULL_THRESHOLD:
        direction = "bullish"
        answer = "是"
        branch = "bullish"
    elif score <= DIRECTION_BEAR_THRESHOLD:
        direction = "bearish"
        answer = "是"
        branch = "bearish"
    else:
        direction = "neutral"
        answer = "中性"
        branch = "neutral"

    bar_range = f"K{W}-K1"

    reason = (
        f"五信号投票（阈值±{DIRECTION_BULL_THRESHOLD}）："
        f"{s1_desc}；{s2_desc}；{s3_desc}；{s4_desc}；{s5_desc}。"
        f"{med_confirm_desc}。"
        f"综合score={score}（≥+{DIRECTION_BULL_THRESHOLD}→多头，"
        f"≤{DIRECTION_BEAR_THRESHOLD}→空头，否则中性）→{direction}。"
    )

    fill = NodeFill(node_id="2.3", answer=answer, reason=reason,
                    bar_range=bar_range, branch=branch)
    return direction, fill


def judge_always_in(frame: Any) -> NodeFill:
    """§2.4 双窗口 Always-In：近端 K8-K1 主判（惯性=刚刚在做的事），
    背景 K20-K1 仅参考、不否决近端结论。"""
    bars = getattr(frame, "bars", ()) or ()
    indicators = getattr(frame, "indicators", None)
    ema20 = tuple(getattr(indicators, "ema20", ()) or ())
    atr14 = tuple(getattr(indicators, "atr14", ()) or ())

    n = 0
    try:
        n = max(int(getattr(b, "seq", 0)) for b in bars)
    except (TypeError, ValueError):
        n = len(bars)

    N_near = min(ALWAYS_IN_NEAR_WINDOW, n)
    N_bg = min(ALWAYS_IN_WINDOW, n)

    near = _eval_always_in_gates(
        bars, N_near, ema20, atr14, n,
        slope_lookback=min(5, n - 1),
        same_side_ratio=ALWAYS_IN_NEAR_SAME_SIDE_RATIO,
    )
    bg = _eval_always_in_gates(
        bars, N_bg, ema20, atr14, n,
        slope_lookback=EMA_SLOPE_LOOKBACK,
        same_side_ratio=ALWAYS_IN_SAME_SIDE_RATIO,
    )

    bar_range = f"K{N_near}-K1"
    conflict_note = ""

    if near["bull_core"]:
        answer = "是"
        branch = "AIL"
        strength = "（结构确认，强AIL）" if near["gate3_bull"] else "（结构弱/回撤深，弱AIL）"
        if bg["bear_core"]:
            conflict_note = (
                f" ⚠️ 近端K{N_near}-K1已切换多头惯性（加权同侧{near['above_ratio']:.0%}），"
                f"背景K{N_bg}-K1仍偏空（加权同侧{bg['below_ratio']:.0%}）——"
                "按Brooks并列原则：近端AIL为交易主方向，背景AIS仅作上方阻力风险提示，不否决做多。"
            )
        reason = (
            f"【近端主判K{N_near}-K1】加权收盘高于EMA占比{near['above_ratio']:.1%}"
            f"≥{ALWAYS_IN_NEAR_SAME_SIDE_RATIO:.0%}；{near['slope_desc']}；"
            f"{near['swing_desc']}；{near['pullback_desc']}。"
            f"判定为Always In Long（AIL）{strength}。"
            f"【背景参考K{N_bg}-K1】加权多侧{bg['above_ratio']:.1%}/空侧{bg['below_ratio']:.1%}；"
            f"{bg['slope_desc']}。"
            f"{conflict_note}"
        )
    elif near["bear_core"]:
        answer = "是"
        branch = "AIS"
        strength = "（结构确认，强AIS）" if near["gate3_bear"] else "（结构弱/回撤深，弱AIS）"
        if bg["bull_core"]:
            conflict_note = (
                f" ⚠️ 近端K{N_near}-K1已切换空头惯性（加权同侧{near['below_ratio']:.0%}），"
                f"背景K{N_bg}-K1仍偏多（加权同侧{bg['above_ratio']:.0%}）——"
                "按Brooks并列原则：近端AIS为交易主方向，背景AIL仅作下方支撑风险提示，不否决做空。"
            )
        reason = (
            f"【近端主判K{N_near}-K1】加权收盘低于EMA占比{near['below_ratio']:.1%}"
            f"≥{ALWAYS_IN_NEAR_SAME_SIDE_RATIO:.0%}；{near['slope_desc']}；"
            f"{near['swing_desc']}；{near['pullback_desc']}。"
            f"判定为Always In Short（AIS）{strength}。"
            f"【背景参考K{N_bg}-K1】加权多侧{bg['above_ratio']:.1%}/空侧{bg['below_ratio']:.1%}；"
            f"{bg['slope_desc']}。"
            f"{conflict_note}"
        )
    elif bg["bull_core"]:
        answer = "是"
        branch = "AIL"
        strength = "（仅背景确认，近端未共振，弱AIL）"
        reason = (
            f"【近端K{N_near}-K1】未达AIL阈值（多侧{near['above_ratio']:.1%}，{near['slope_desc']}）。"
            f"【背景K{N_bg}-K1】仍满足AIL（多侧{bg['above_ratio']:.1%}，{bg['slope_desc']}）"
            f"→弱AIL，优先等待近端结构确认。"
            f"{strength}"
        )
    elif bg["bear_core"]:
        answer = "是"
        branch = "AIS"
        strength = "（仅背景确认，近端未共振，弱AIS）"
        reason = (
            f"【近端K{N_near}-K1】未达AIS阈值（空侧{near['below_ratio']:.1%}，{near['slope_desc']}）。"
            f"【背景K{N_bg}-K1】仍满足AIS（空侧{bg['below_ratio']:.1%}，{bg['slope_desc']}）"
            f"→弱AIS，优先等待近端结构确认。"
            f"{strength}"
        )
    else:
        answer = "否"
        branch = None
        reason = (
            f"【近端K{N_near}-K1】多侧{near['above_ratio']:.1%}/空侧{near['below_ratio']:.1%}；"
            f"{near['slope_desc']}；{near['swing_desc']}。"
            f"【背景K{N_bg}-K1】多侧{bg['above_ratio']:.1%}/空侧{bg['below_ratio']:.1%}；"
            f"{bg['slope_desc']}。"
            "近端与背景均未达Always In阈值。"
        )

    return NodeFill(node_id="2.4", answer=answer, reason=reason,
                    bar_range=bar_range, branch=branch)


def judge_momentum_strength(frame: Any, direction: str = "neutral") -> NodeFill:
    """§2.5 三信号惯性强度（近端 8 根主判）：趋势棒占优/低重叠/浅回撤。

    strong_count ≥2→是；==1→中性(branch=broad_channel)；==0→否。
    §2.5 否**不触发** gate=wait（apply_stage1 会打 non_blocking=True）。"""
    bars = getattr(frame, "bars", ()) or ()
    indicators = getattr(frame, "indicators", None)
    ema20 = tuple(getattr(indicators, "ema20", ()) or ())
    atr14 = tuple(getattr(indicators, "atr14", ()) or ())

    try:
        n = max(int(getattr(b, "seq", 0)) for b in bars)
    except (TypeError, ValueError):
        n = len(bars)

    MOMENTUM_NEAR_WINDOW: int = 8
    W_near = min(MOMENTUM_NEAR_WINDOW, n)
    W_bg = min(ALWAYS_IN_WINDOW, n)
    bar_range = f"K{W_near}-K1"

    bull_tb, bear_tb = _count_trend_bars(bars, W_near)
    total_tb = bull_tb + bear_tb
    total_bars_in_window = min(W_near, len(list(bars)))
    abs_floor_met = (
        total_bars_in_window > 0
        and total_tb / total_bars_in_window >= MOMENTUM_TREND_BAR_MIN_RATIO
    )
    m1_strong = False
    if abs_floor_met:
        if direction == "bullish" and bull_tb >= MOMENTUM_TREND_RATIO_STRONG * max(bear_tb, 1):
            m1_strong = True
        elif direction == "bearish" and bear_tb >= MOMENTUM_TREND_RATIO_STRONG * max(bull_tb, 1):
            m1_strong = True
        # direction=neutral：程序自己都说方向中性，8 根里 3:2 是噪音不是惯性 → 永不 strong
    abs_ratio_str = f"{total_tb}/{total_bars_in_window}={total_tb/max(total_bars_in_window,1):.0%}" if total_bars_in_window else "N/A"
    m1_desc = (
        f"近{W_near}根趋势棒（多{bull_tb}/空{bear_tb}，总趋势棒占比{abs_ratio_str}，"
        f"方向={direction}，"
        f"{'占优✓' if m1_strong else ('中性方向无占优✗' if direction == 'neutral' and abs_floor_met else '占比不足✗' if not abs_floor_met else '不占优✗')}）"
    )

    mean_overlap = _mean_overlap_ratio(bars, W_near)
    m2_strong = mean_overlap is not None and mean_overlap < MOMENTUM_OVERLAP_WEAK
    if mean_overlap is None:
        m2_desc = "K线重叠:数据不足"
    else:
        m2_desc = (
            f"近{W_near}根重叠均值{mean_overlap:.2f}"
            f"({'<' if m2_strong else '≥'}{MOMENTUM_OVERLAP_WEAK}阈值,"
            f"{'重叠低✓' if m2_strong else '重叠高✗'})"
        )

    pullback_atr = _max_pullback_atr(bars, W_near, ema20, atr14)
    if pullback_atr is None:
        m3_strong = None
        m3_desc = "回撤深度:ATR不可用"
    else:
        m3_strong = pullback_atr <= MOMENTUM_PULLBACK_DEEP_ATR
        m3_desc = (
            f"近{W_near}根最大回撤{pullback_atr:.2f}×ATR"
            f"({'≤' if m3_strong else '>'}{MOMENTUM_PULLBACK_DEEP_ATR}×阈值,"
            f"{'回撤浅✓' if m3_strong else '回撤深✗'})"
        )

    bull_tb_bg, bear_tb_bg = _count_trend_bars(bars, W_bg)
    overlap_bg = _mean_overlap_ratio(bars, W_bg)
    bg_desc = (
        f"背景参考K{W_bg}-K1（趋势棒多{bull_tb_bg}/空{bear_tb_bg}，"
        f"重叠{f'{overlap_bg:.2f}' if overlap_bg is not None else 'N/A'}）"
    )

    strong_count = int(m1_strong) + int(m2_strong) + (int(m3_strong) if m3_strong is not None else 0)

    if strong_count >= 2:
        answer = "是"
        branch = None
        conclusion = "惯性强，支持趋势跟踪。"
    elif strong_count == 1:
        answer = "中性"
        branch = "broad_channel"
        conclusion = "惯性中等，宜转为等待反弹衰竭信号，不宜激进追势。"
    else:
        answer = "否"
        branch = None
        conclusion = (
            "惯性偏弱，不宜趋势跟踪；但§2.5否不触发gate=wait，"
            "继续进入策略分支等待合适入场时机。"
        )

    reason = (
        f"近端强度信号{strong_count}/3（主判K{W_near}-K1）："
        f"{m1_desc}；{m2_desc}；{m3_desc}。{conclusion}"
        f" {bg_desc}。"
    )

    return NodeFill(node_id="2.5", answer=answer, reason=reason,
                    bar_range=bar_range, branch=branch)


# ── 阶段二判定（decision_nodes.py:1430-1751，逐字）───────────────────────────
def parse_k_seq(value: object) -> int | None:
    if value is None:
        return None
    m = re.search(r"K\s*(\d+)", str(value), flags=re.IGNORECASE)
    return int(m.group(1)) if m else None


def _get_signal_seq(out: dict[str, Any], bars: Any) -> int:
    """信号棒序号：优先 bar_analysis.signal_bar.bar，缺失/解析失败默认 K1。"""
    try:
        bar_analysis = out.get("bar_analysis")
        if isinstance(bar_analysis, dict):
            signal_bar = bar_analysis.get("signal_bar")
            if isinstance(signal_bar, dict):
                bar_str = signal_bar.get("bar")
                if bar_str:
                    seq = parse_k_seq(bar_str)
                    if seq is not None and seq >= 1:
                        return seq
    except Exception:  # noqa: BLE001
        pass
    return 1


def is_planned_limit_order(out: dict[str, Any]) -> bool:
    """计划型限价单：挂单等待回撤/反弹到位，不要求已收盘信号棒。"""
    decision = out.get("decision")
    if not isinstance(decision, dict) or decision.get("order_type") != "限价单":
        return False
    bar_analysis = out.get("bar_analysis")
    if not isinstance(bar_analysis, dict):
        return False
    entry_bar = bar_analysis.get("entry_bar")
    signal_bar = bar_analysis.get("signal_bar")
    if not isinstance(entry_bar, dict) or not isinstance(signal_bar, dict):
        return False
    strength = str(entry_bar.get("strength", "") or "").strip().lower()
    freshness = str(entry_bar.get("freshness", "") or "").strip().lower()
    pending = (
        strength == "not_triggered"
        or entry_bar.get("bar") is None
        or freshness == "pending"
    )
    if not pending:
        return False
    quality = str(signal_bar.get("quality", "") or "").strip().lower()
    pattern = str(signal_bar.get("pattern", "") or "").strip().lower()
    if signal_bar.get("bar") is None and quality in ("invalid", "weak"):
        return True
    if quality == "weak" and pattern in (
        "", "none", "tr_boundary", "breakout_pullback",
        "h1", "h2", "l1", "l2", "wedge", "mtr", "trendline",
    ):
        return True
    return False


def judge_signal_bar_closed(sig: int, frame: Any) -> NodeFill:
    """§9.1：信号棒必然已收盘（窗口内全为已收盘K线）。LOCKED。"""
    return NodeFill(
        node_id="9.1",
        answer="是",
        reason=f"K{sig}为已收盘K线（KlineFrame内所有K线均已收盘），可作为信号棒。",
        bar_range=f"K{sig}",
    )


_LONG_BAR_TYPES: frozenset[str] = frozenset({"trend_bull"})
_SHORT_BAR_TYPES: frozenset[str] = frozenset({"trend_bear"})
_LONG_BAR_TYPES_WEAK: frozenset[str] = frozenset({"outside_bull"})
_SHORT_BAR_TYPES_WEAK: frozenset[str] = frozenset({"outside_bear"})


def judge_signal_bar_direction(
    sig: int,
    order_direction: str | None,
    features: dict[int, Any],
) -> NodeFill:
    """§9.2：信号棒方向与交易方向一致性。外包棒是K线级凝滞区 → 否+警示。"""
    if not order_direction or order_direction not in ("做多", "做空"):
        return NodeFill(
            node_id="9.2",
            answer="不适用",
            reason="无交易计划方向（order_direction缺失），§9.2不适用。",
            bar_range="不适用",
        )

    feat = features.get(sig)
    bar_type = str(feat.bar_type) if feat else "unknown"

    if order_direction == "做多":
        if bar_type in _LONG_BAR_TYPES:
            answer = "是"
            reason = (
                f"K{sig} bar_type={bar_type}，属于做多强信号棒类型"
                f"（{sorted(_LONG_BAR_TYPES)}），方向一致。"
            )
        elif bar_type in _LONG_BAR_TYPES_WEAK:
            answer = "否"
            reason = (
                f"K{sig} bar_type={bar_type}（外包棒），方向偏多但"
                "外包棒是K线级别的凝滞区，直接追外包棒突破风险高；"
                "建议等待后续确认棒或在 node_overrides 中说明理由后覆盖。"
            )
        else:
            answer = "否"
            reason = (
                f"K{sig} bar_type={bar_type}，"
                f"做多强信号棒类型={sorted(_LONG_BAR_TYPES)}，"
                "方向不一致。"
            )
    else:  # 做空
        if bar_type in _SHORT_BAR_TYPES:
            answer = "是"
            reason = (
                f"K{sig} bar_type={bar_type}，属于做空强信号棒类型"
                f"（{sorted(_SHORT_BAR_TYPES)}），方向一致。"
            )
        elif bar_type in _SHORT_BAR_TYPES_WEAK:
            answer = "否"
            reason = (
                f"K{sig} bar_type={bar_type}（外包棒），方向偏空但"
                "外包棒是K线级别的凝滞区，直接追外包棒突破风险高；"
                "建议等待后续确认棒或在 node_overrides 中说明理由后覆盖。"
            )
        else:
            answer = "否"
            reason = (
                f"K{sig} bar_type={bar_type}，"
                f"做空强信号棒类型={sorted(_SHORT_BAR_TYPES)}，"
                "方向不一致。"
            )

    return NodeFill(node_id="9.2", answer=answer, reason=reason, bar_range=f"K{sig}")


def judge_signal_bar_length(sig: int, features: dict[int, Any]) -> NodeFill:
    """§9.3：信号棒是否过长（range_atr_ratio > 2.0）；无法计算时保守判是。"""
    feat = features.get(sig)
    ratio = feat.range_atr_ratio if feat else None

    if ratio is None:
        answer = "是"
        reason = (
            f"K{sig} range_atr_ratio无法计算（ATR预热不足或range=0），"
            "按潜在过长保守处理→是。"
        )
    elif ratio > SIGNAL_BAR_LONG_ATR_RATIO:
        answer = "是"
        reason = (
            f"K{sig} range_atr_ratio={ratio:.3f} > {SIGNAL_BAR_LONG_ATR_RATIO}，"
            "信号棒过长，止损可能超过ATR 2倍，需用资金管理止损或放弃。"
        )
    else:
        answer = "否"
        reason = (
            f"K{sig} range_atr_ratio={ratio:.3f} ≤ {SIGNAL_BAR_LONG_ATR_RATIO}，"
            "信号棒长度在可接受范围内，不过长。"
        )

    return NodeFill(node_id="9.3", answer=answer, reason=reason, bar_range=f"K{sig}")


def judge_follow_through(sig: int, features: dict[int, Any]) -> NodeFill:
    """§9.5：follow_through_1_2 映射（yes→是 / failed,no→否 / pending→等待）。"""
    feat = features.get(sig)
    ft = feat.follow_through_1_2 if feat else None

    _FT_MAP = {
        "yes": "是",
        "failed": "否",
        "no": "否",
        "pending": "等待",
    }

    if ft in _FT_MAP:
        answer = _FT_MAP[ft]
        reason = f"K{sig}的follow_through_1_2={ft!r}→{answer}。"
    else:
        answer = "等待"
        reason = f"K{sig}的follow_through_1_2={ft!r}（缺失或未知），保守取等待。"

    if sig > 1:
        bar_range = f"K{sig}-K1"
    else:
        bar_range = "K1"

    return NodeFill(node_id="9.5", answer=answer, reason=reason, bar_range=bar_range)


# ── §11 下单方式路由（decision_nodes.py:1763-2098，逐字）─────────────────────
_CYCLE_ORDER_METHOD: dict[str, str] = {
    "spike": "市价单",
    "micro_channel": "突破单",
    "tight_channel": "突破单",
    "normal_channel": "突破单",
    "broad_channel": "限价单",
    "trading_range": "限价单",
    "trending_tr": "突破单",
    "extreme_tr": "不下单",
    "unknown": "不下单",
}


def route_order_method(
    stage1_json: dict[str, Any] | None,
    decision: dict[str, Any],
    decision_trace: list[dict[str, Any]],
) -> list[NodeFill | dict]:
    """周期位置 → 下单方式；程序覆盖模型的 order_type，返回 §11 trace 节点。

    模型的限价/市价/突破选择仅在 §10.3=是 且三价齐全（突破单还需锚点）时保留。
    三处安全短路（§10.3=否 / §14 违规 / spike 分支）返回 [] 且**不写回** order_type。
    返回值为 trace dict 列表（已经 build_program_trace_node 转换）。"""
    order_type = decision.get("order_type") if decision else None

    if order_type == "不下单":
        return []

    def _trace_answer(trace: list, node_id: str) -> str | None:
        for item in trace:
            if not isinstance(item, dict):
                continue
            if str(item.get("node_id", "")).strip() == node_id:
                return str(item.get("answer", "")).strip()
        return None

    if _trace_answer(decision_trace, "10.3") == "否":
        return []

    def _sec14_violated(trace: list) -> bool:
        _DENIAL_PHRASES = ("未触犯", "未违反", "无触犯", "无违规", "通过扫描", "扫描通过", "无禁止", "未触发")
        for item in trace:
            if not isinstance(item, dict):
                continue
            nid = str(item.get("node_id", "")).strip()
            if not nid.startswith("14"):
                continue
            if str(item.get("answer", "")).strip() != "是":
                continue
            reason = str(item.get("reason", "") or "")
            if any(phrase in reason for phrase in _DENIAL_PHRASES):
                continue
            return True
        return False

    if _sec14_violated(decision_trace):
        return []

    cycle = "unknown"
    if stage1_json:
        cycle = str(stage1_json.get("cycle_position", "unknown") or "unknown").strip()

    candidate = _CYCLE_ORDER_METHOD.get(cycle, "不下单")
    model_order_type = str(decision.get("order_type") or "").strip()

    def _has_trade_prices() -> bool:
        return all(
            decision.get(k) is not None
            for k in ("entry_price", "stop_loss_price", "take_profit_price")
        )

    # §10.3 已通过时保留模型的显式选择
    if (
        model_order_type == "限价单"
        and _trace_answer(decision_trace, "10.3") == "是"
        and _has_trade_prices()
    ):
        candidate = "限价单"
    elif (
        model_order_type == "市价单"
        and _trace_answer(decision_trace, "10.3") == "是"
        and _has_trade_prices()
    ):
        candidate = "市价单"
    elif (
        model_order_type == "突破单"
        and _trace_answer(decision_trace, "10.3") == "是"
        and _has_trade_prices()
        and decision.get("entry_basis_bar")
        and decision.get("entry_basis_extreme")
    ):
        candidate = "突破单"

    if candidate == "不下单":
        return []

    # spike_ending / spike_pullback 例外：尖峰已结束时保留模型的突破单选择。
    # 原作控制流细节：本分支**无论如何** return []——cycle=spike 且默认市价单时
    # 永不注入 §11 节点、永不写回 order_type（易漏，勿"修复"）。
    if cycle == "spike" and candidate == "市价单":
        spike_stage = str((stage1_json or {}).get("spike_stage") or "").strip().lower()
        if spike_stage in ("ending", "pullback", "channel") and model_order_type == "突破单":
            has_basis = bool(
                decision.get("entry_basis_bar") and decision.get("entry_basis_extreme")
            )
            if has_basis:
                candidate = "突破单"
        return []

    # 突破单无锚点 → 回退限价单（§10.3 已通过的前提下在结构位挂单）
    breakout_fallback_to_limit = False
    if candidate == "突破单":
        has_basis = bool(
            decision.get("entry_basis_bar") and decision.get("entry_basis_extreme")
        )
        if not has_basis:
            breakout_fallback_to_limit = True
            candidate = "限价单"

    _METHOD_NODE: dict[str, tuple[str, str]] = {
        "spike":         ("11.1", "市价单"),
        "micro_channel": ("11.2", "突破单"),
        "tight_channel": ("11.2", "突破单"),
        "normal_channel": ("11.2", "突破单"),
        "broad_channel": ("11.2", "限价单"),
        "trading_range": ("11.3", "限价单"),
        "trending_tr":   ("11.2", "突破单"),
    }

    cycle_node_info = _METHOD_NODE.get(cycle)
    if not cycle_node_info:
        return []

    final_node_id, _ = cycle_node_info

    # 程序裁定的下单方式写回 decision（decision_nodes.py:2026）
    decision["order_type"] = candidate

    nodes = []
    all_nodes = ["11.1", "11.2", "11.3", "11.4"]
    final_idx = all_nodes.index(final_node_id) if final_node_id in all_nodes else -1

    _node_reasons: dict[str, str] = {
        "11.1": "趋势/尖峰阶段，价格快速移动，适合市价单立即入场。",
        "11.2": "通道结构，等待突破确认，使用突破单。",
        "11.3": "交易区间，在区间边界附近使用限价单。",
        "11.4": "宽通道/特殊情况，使用限价单。",
    }

    for i, nid in enumerate(all_nodes):
        if i > final_idx:
            break
        answer = "是" if nid == final_node_id else "否"
        reason = _node_reasons.get(nid, f"§{nid}判定。")
        if nid == final_node_id:
            spike_stage_label = str((stage1_json or {}).get("spike_stage") or "").strip().lower()
            if cycle == "spike" and candidate == "突破单" and spike_stage_label in ("ending", "pullback", "channel"):
                reason = (
                    f"cycle_position={cycle}（spike_stage={spike_stage_label}，尖峰已结束）"
                    f"→{candidate}（保留模型突破单选择；尖峰结束后等待信号棒突破确认是正确做法，"
                    "不应强制市价单立即追入）。" + reason
                )
            elif breakout_fallback_to_limit and candidate == "限价单":
                reason = (
                    f"cycle_position={cycle} 默认突破单，但无有效 entry_basis_bar/extreme；"
                    f"§10.3 已通过 → 改用限价单在结构位挂单（回撤/反弹到位入场）。"
                    + reason
                )
            else:
                reason = f"cycle_position={cycle}→{candidate}。" + reason

        nodes.append(build_program_trace_node(NodeFill(
            node_id=nid,
            answer=answer,
            reason=reason,
            bar_range="K1",
        )))

    return nodes


# ── 仲裁（decision_nodes.py:2108-2671，逐字）─────────────────────────────────
def _conservativeness_rank(node_id: str, answer: str) -> int:
    """安全门保守度排序（越大越保守）：10.3否=5、14是=5、11.x不下单=5，其余=3。"""
    nid = str(node_id).strip()
    ans = str(answer).strip()

    if nid == "10.3":
        return 5 if ans == "否" else 3
    if nid == "14":
        return 5 if ans == "是" else 3
    if nid in ("11.1", "11.2", "11.3", "11.4"):
        return 5 if ans == "不下单" else 3
    return 3


def write_override_trace(node: dict[str, Any], override: dict[str, Any]) -> None:
    """override 被接受时就地记录程序原值再覆盖。"""
    node["program_answer"] = node.get("answer")
    if "branch" in node:
        node["program_branch"] = node.get("branch")
    node["answer"] = override["answer"]
    if override.get("branch"):
        node["branch"] = override["branch"]
    node["override_reason"] = str(override.get("override_reason", "")).strip()
    node["overridden_by_ai"] = True


def _validate_dir_override(answer: str, branch: str) -> bool:
    """§2.3 的 answer/branch 一致性：是↔bullish/bearish，中性↔neutral。"""
    if branch in ("bullish", "bearish"):
        return answer == "是"
    elif branch == "neutral":
        return answer == "中性"
    return False


def _sync_always_in_from_24_override(
    out: dict[str, Any],
    override: dict[str, Any],
) -> None:
    """§2.4 override 接受后同步 bar_analysis.always_in（AIL→long/AIS→short/否→neutral）。"""
    bar_analysis = out.get("bar_analysis")
    if not isinstance(bar_analysis, dict):
        return

    branch = str(override.get("branch", "") or "").strip()
    answer = str(override.get("answer", "") or "").strip()

    if branch == "AIL":
        bar_analysis["always_in"] = "long"
    elif branch == "AIS":
        bar_analysis["always_in"] = "short"
    elif answer == "否":
        bar_analysis["always_in"] = "neutral"


def _sync_order_type_from_11_override(
    out: dict[str, Any],
    node: dict[str, Any],
    override: dict[str, Any],
) -> None:
    """§11 override 接受后同步 decision.order_type（不下单不动）。"""
    decision = out.get("decision")
    if not isinstance(decision, dict):
        return

    new_answer = str(override.get("answer", "")).strip()
    if new_answer == "是":
        node_id = str(node.get("node_id", ""))
        node_method_map = {
            "11.1": "市价单",
            "11.2": "突破单",
            "11.3": "限价单",
            "11.4": "限价单",
        }
        method = node_method_map.get(node_id)
        if method and decision.get("order_type") != "不下单":
            decision["order_type"] = method


def apply_overrides(
    program_nodes: list[dict[str, Any]],
    node_overrides: Any,
    *,
    out: dict[str, Any],
    stage: str,
) -> list[dict[str, Any]]:
    """把模型的 node_overrides 与程序答案对账，返回最终节点列表。

    规则依序：1.非列表全忽略 2.坏元素跳过 3.LOCKED 拒 4.缺 override_reason 拒
    5.安全门往激进方向改拒（_conservativeness_rank）6.§2.3 方向一致性
    7.OVERRIDABLE 接受并记录 trace。程序答案默认权威。"""
    result = [dict(n) for n in program_nodes]
    prog_ids = {n["node_id"] for n in result if isinstance(n, dict) and "node_id" in n}

    if not isinstance(node_overrides, list):
        return result

    node_index = {n["node_id"]: i for i, n in enumerate(result) if isinstance(n, dict) and "node_id" in n}

    seen_overrides: set[str] = set()

    for ov in node_overrides:
        if not isinstance(ov, dict):
            continue
        node_id = str(ov.get("node_id", "")).strip()
        if not node_id:
            continue
        if node_id not in prog_ids:
            continue
        answer = str(ov.get("answer", "")).strip()
        if answer not in TRACE_ANSWERS:
            continue

        if node_id in seen_overrides:
            continue
        seen_overrides.add(node_id)

        # Rule 3: locked node
        if node_id in LOCKED_NODES:
            logger.info(
                "apply_overrides: ignoring override for locked node %s (stage=%s)",
                node_id, stage,
            )
            continue

        # Rule 4: missing override_reason
        override_reason = str(ov.get("override_reason", "") or "").strip()
        if not override_reason:
            continue

        # Rule 5: safety gate direction check
        if node_id in SAFETY_GATE_NODES:
            idx = node_index.get(node_id)
            if idx is not None:
                current_answer = str(result[idx].get("answer", "")).strip()
                current_rank = _conservativeness_rank(node_id, current_answer)
                new_rank = _conservativeness_rank(node_id, answer)
                if new_rank < current_rank:
                    continue

        # Rule 6: §2.3 direction consistency
        if node_id == "2.3":
            branch = str(ov.get("branch", "") or "").strip()
            valid = _validate_dir_override(answer, branch)
            if not valid:
                continue

            idx = node_index.get(node_id)
            if idx is not None:
                write_override_trace(result[idx], ov)
                direction_map = {"bullish": "bullish", "bearish": "bearish", "neutral": "neutral"}
                if branch in direction_map:
                    out["direction"] = direction_map[branch]
            continue

        # Rule 7: accept override for OVERRIDABLE_NODES
        if node_id in OVERRIDABLE_NODES:
            idx = node_index.get(node_id)
            if idx is not None:
                write_override_trace(result[idx], ov)
                if node_id in ("11.1", "11.2", "11.3", "11.4"):
                    _sync_order_type_from_11_override(out, result[idx], ov)
                if node_id == "2.4":
                    _sync_always_in_from_24_override(out, ov)

    return result


# ── 合并（decision_nodes.py:2162-2335，逐字）─────────────────────────────────
def _node_id_sort_key(node_id: str) -> tuple[int, int, str]:
    """'1.1'→(1,1)、'2.3'→(2,3)：让程序节点按章节序落位。"""
    parts = str(node_id or "").split(".", 1)
    try:
        major = int(parts[0])
    except (ValueError, IndexError):
        return (999, 999, node_id)
    if len(parts) == 1:
        return (major, 0, node_id)
    sub = parts[1]
    try:
        return (major, int(sub), node_id)
    except ValueError:
        return (major, 999, node_id)


def merge_program_nodes(
    trace: list[dict[str, Any]],
    program_nodes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """按 node_id 合并程序节点。

    程序权威（默认）：程序结果整体替换模型节点（§1.1/§2.3/§2.4…）。
    AI 优先（AI_PRIMARY_NODES=§1.3/§2.5）：保留模型节点，程序数据以
    【程序参考数据】追加进 reason——保留模型的整体解读，同时把客观信号
    留在审计轨迹里，防止静默翻转结论。新节点按章节序插入。"""
    result = list(trace)
    prog_by_id = {n["node_id"]: n for n in program_nodes if isinstance(n, dict) and "node_id" in n}

    replaced_ids: set[str] = set()
    for i, item in enumerate(result):
        if not isinstance(item, dict):
            continue
        nid = str(item.get("node_id", "")).strip()
        if nid not in prog_by_id:
            continue
        if nid in AI_PRIMARY_NODES:
            prog_node = prog_by_id[nid]
            prog_reason = str(prog_node.get("reason", "") or "").strip()
            prog_bar_range = str(prog_node.get("bar_range", "") or "").strip()
            if prog_reason:
                ai_reason = str(item.get("reason", "") or "").strip()
                supplement = f"【程序参考数据（{prog_bar_range}）：{prog_reason}】"
                if supplement not in ai_reason:
                    result[i] = dict(item)
                    result[i]["reason"] = f"{ai_reason} {supplement}".strip()
        else:
            result[i] = prog_by_id[nid]
        replaced_ids.add(nid)

    new_nodes = [node for nid, node in prog_by_id.items() if nid not in replaced_ids]
    if new_nodes:
        result.extend(new_nodes)
        result.sort(
            key=lambda x: _node_id_sort_key(str(x.get("node_id", "")))
            if isinstance(x, dict) else (999, 999, "")
        )
    return result


def merge_program_nodes_head(
    trace: list[dict[str, Any]],
    program_nodes: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """同 merge_program_nodes，但**新**节点插头部——gate=wait/unknown 时
    AI 的终止节点（answer=否/等待）必须留在末位（校验硬规则）。"""
    result = list(trace)
    prog_by_id = {n["node_id"]: n for n in program_nodes if isinstance(n, dict) and "node_id" in n}
    replaced_ids: set[str] = set()
    for i, item in enumerate(result):
        if not isinstance(item, dict):
            continue
        nid = str(item.get("node_id", "")).strip()
        if nid not in prog_by_id:
            continue
        if nid in AI_PRIMARY_NODES:
            prog_node = prog_by_id[nid]
            prog_reason = str(prog_node.get("reason", "") or "").strip()
            prog_bar_range = str(prog_node.get("bar_range", "") or "").strip()
            if prog_reason:
                ai_reason = str(item.get("reason", "") or "").strip()
                supplement = f"【程序参考数据（{prog_bar_range}）：{prog_reason}】"
                if supplement not in ai_reason:
                    result[i] = dict(item)
                    result[i]["reason"] = f"{ai_reason} {supplement}".strip()
        else:
            result[i] = prog_by_id[nid]
        replaced_ids.add(nid)

    new_nodes = sorted(
        [node for nid, node in prog_by_id.items() if nid not in replaced_ids],
        key=lambda x: _node_id_sort_key(str(x.get("node_id", ""))) if isinstance(x, dict) else (999, 999, ""),
    )

    return new_nodes + result


# ── 引擎编排（decision_nodes.py:2683-2998，逐字）─────────────────────────────
class DecisionNodeEngine:
    """模型返回后就地修改 stage1/stage2 JSON：填程序节点、仲裁 override、合并 trace。"""

    @staticmethod
    def apply_stage1(out: dict[str, Any], frame: Any) -> None:
        """填 §1.1/§1.3/§2.3/§2.4/§2.5，仲裁 override，覆盖 direction，同步 always_in。"""
        out.setdefault("gate_trace", [])

        fill_11 = judge_data_sufficiency(frame)
        fill_13 = judge_market_chaos(frame)
        direction, fill_23 = judge_direction(frame)
        out["direction"] = direction
        fill_24 = judge_always_in(frame)
        fill_25 = judge_momentum_strength(frame, direction=direction)

        node_11 = build_program_trace_node(fill_11)
        node_13 = build_program_trace_node(fill_13)
        node_23 = build_program_trace_node(fill_23)
        node_24 = build_program_trace_node(fill_24)
        node_25 = build_program_trace_node(fill_25)
        # §2.5 是非阻塞门：任何答案（是/中性/否）都不把 gate_result 变成 wait
        node_25["non_blocking"] = True

        program_nodes = [node_11, node_13, node_23, node_24, node_25]

        node_overrides = out.get("node_overrides")
        final_nodes = apply_overrides(
            program_nodes, node_overrides, out=out, stage="stage1")

        # gate=wait/unknown → 程序节点插头部，AI 终止节点（否/等待）留末位
        gate_result = str(out.get("gate_result", "")).lower()
        if gate_result in ("wait", "unknown"):
            out["gate_trace"] = merge_program_nodes_head(out["gate_trace"], final_nodes)
        else:
            out["gate_trace"] = merge_program_nodes(out["gate_trace"], final_nodes)

        # 非 override 路径的 always_in 同步（override 路径已在 apply_overrides 内处理）
        node_24_final = next(
            (n for n in final_nodes if isinstance(n, dict) and str(n.get("node_id", "")) == "2.4"),
            None,
        )
        if node_24_final is not None:
            bar_analysis = out.get("bar_analysis")
            if isinstance(bar_analysis, dict):
                branch_24 = str(node_24_final.get("branch", "") or "").strip()
                answer_24 = str(node_24_final.get("answer", "") or "").strip()
                if branch_24 == "AIL":
                    bar_analysis["always_in"] = "long"
                elif branch_24 == "AIS":
                    bar_analysis["always_in"] = "short"
                elif answer_24 == "否":
                    bar_analysis["always_in"] = "neutral"

        # Step 7: Brooks trend_context（背景 vs 交易方向；pa_trend_context 逐字移植）。
        # 局部导入与 PA 原作同款（decision_nodes.py:2801-2807）——也避免模块级循环依赖。
        try:
            from alphaloom.nodes.pa_trend_context import build_trend_context

            out["trend_context"] = build_trend_context(frame, str(out.get("direction", "neutral")))
        except Exception as exc:  # noqa: BLE001
            logger.warning("build_trend_context failed: %s", exc)

    @staticmethod
    def apply_stage2(
        out: dict[str, Any],
        frame: Any,
        stage1_json: dict[str, Any] | None,
    ) -> None:
        """填 §9.1/§9.2/§9.3/§9.5/§11，仲裁 override，合并 decision_trace。"""
        # 闸门短路合成的阶段二不做程序填充
        if out.get("gate_shortcircuited"):
            return

        out.setdefault("decision_trace", [])

        decision = out.get("decision") or {}
        order_direction = str(decision.get("order_direction", "") or "").strip() or None

        features: dict[int, Any] = {}
        try:
            features = _feature_map(frame)
        except Exception:  # noqa: BLE001
            pass

        sig = _get_signal_seq(out, getattr(frame, "bars", ()))

        # §9.0=否/等待（且非计划型限价）→ §9.1-9.5 跳过，避免注入自相矛盾的程序值
        _dt = out.get("decision_trace") or []
        _node_90 = next(
            (x for x in _dt if isinstance(x, dict) and str(x.get("node_id", "")) == "9.0"),
            None,
        )
        _planned_limit = is_planned_limit_order(out)
        _section9_has_signal = True
        if _node_90 is not None:
            _ans_90 = str(_node_90.get("answer", "") or "").strip()
            if _ans_90 in ("否", "等待") and not _planned_limit:
                _section9_has_signal = False

        fill_91 = judge_signal_bar_closed(sig, frame)
        fill_92 = judge_signal_bar_direction(sig, order_direction, features)
        fill_93 = judge_signal_bar_length(sig, features)
        fill_95 = judge_follow_through(sig, features)

        current_order_type = decision.get("order_type")
        decision_trace = out.get("decision_trace", [])
        sec11_nodes: list[dict] = []
        if current_order_type != "不下单":
            sec11_nodes = route_order_method(stage1_json, decision, decision_trace)

        node_91 = build_program_trace_node(fill_91)
        node_92 = build_program_trace_node(fill_92)
        if fill_92.answer == "不适用":
            node_92["skipped"] = True
        node_93 = build_program_trace_node(fill_93)
        node_95 = build_program_trace_node(fill_95)
        if not _section9_has_signal:
            _skip_reason = "§9.0=否（无有效信号棒），§9.1-9.5不适用，程序跳过。"
            for _node in (node_91, node_92, node_93, node_95):
                _node["skipped"] = True
                _node["answer"] = "不适用"
                _node["reason"] = _skip_reason
        elif _planned_limit:
            _bar_analysis = out.get("bar_analysis")
            _signal_bar = (
                _bar_analysis.get("signal_bar")
                if isinstance(_bar_analysis, dict)
                else None
            )
            _no_signal_bar = (
                not isinstance(_signal_bar, dict) or not _signal_bar.get("bar")
            )
            if _no_signal_bar:
                _skip_reason = (
                    "计划型限价单，尚无已收盘信号棒，"
                    "§9.1-9.3不适用（§9.0 已接受计划型入场）。"
                )
                for _node in (node_91, node_92, node_93):
                    _node["skipped"] = True
                    _node["answer"] = "不适用"
                    _node["reason"] = _skip_reason

        program_nodes = [node_91, node_92, node_93, node_95] + sec11_nodes

        node_overrides = out.get("node_overrides")
        final_nodes = apply_overrides(
            program_nodes, node_overrides, out=out, stage="stage2")

        out["decision_trace"] = merge_program_nodes(
            out.get("decision_trace", []), final_nodes)
