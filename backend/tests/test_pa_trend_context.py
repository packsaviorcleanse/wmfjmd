"""Brooks 趋势上下文（1:1 移植 PA_Agent trend_context.py）。

三窗口结构：长程背景 K{n}-K41（磁力位参考，不否决近期）、近期结构 K40-K1
（交易主方向）、即时惯性 K8-K1（尖峰检测）。产出 trend_context dict 写进
阶段一 JSON（apply_stage1 第 7 步，出厂即开），两个下游：
  - 策略路由：近端尖峰 + 方向一致 + cp≠spike → 追加尖峰策略文件（router.py:101-106）
  - 阶段二：conflict=True 时注入「新旧趋势冲突指导」块（prompt_assembler.py:1628-1648）

程序预填充提示块（含 node_overrides 邀请）在 PA 出厂状态从未注入
（analysis_mode 字段在 settings 里不存在，永远走 "original" 默认）——
我们镜像为 pa_agent 的 analysis_mode 参数，默认 original。
"""
from alphaloom.nodes.pa_decision_nodes import frame_from_recent
from alphaloom.nodes.pa_trend_context import (
    build_trend_context,
    compute_background_direction,
    detect_recent_spike,
    render_three_window_summary,
)


def _bar(o, h, l, c, ema=None, atr=None):
    return {"ts": 0, "open": o, "high": h, "low": l, "close": c,
            "volume": 1.0, "ema": ema, "atr": atr}


def _flat(c=100.0, n=1):
    return [_bar(c + 0.4, c + 1.0, c - 1.0, c, ema=c, atr=2.0) for _ in range(n)]


def _bull_steep(start, n, step=5.0):
    """陡峭上行棒（重叠 <0.35，趋势棒形态）——最老在前。"""
    out = []
    for i in range(n):
        c = start + step * i
        out.append(_bar(c - 5, c + 1, c - 6, c, ema=c - 2.0, atr=5.0))
    return out


# ── 长程背景方向（K{n}-K41）─────────────────────────────────────────────────
def test_background_neutral_when_history_too_short():
    # n ≤ 48（40+8）：背景窗口不足 → neutral（不猜）
    assert compute_background_direction(frame_from_recent(_bull_steep(100, 48))) == "neutral"


def test_background_direction_reads_bars_older_than_recent_window():
    # 最老 40 根陡峭上行（成为 K41+ 背景），最近 40 根横盘 → 背景 bullish
    recent = _bull_steep(100, 40) + _flat(300, 40)
    assert compute_background_direction(frame_from_recent(recent)) == "bullish"
    # 反向：老棒陡跌 → 背景 bearish
    bear_old = [_bar(c + 5, c + 6, c - 1, c, ema=c + 2.0, atr=5.0)
                for c in (500 - 5 * i for i in range(40))]
    assert compute_background_direction(frame_from_recent(bear_old + _flat(300, 40))) == "bearish"


# ── 即时尖峰检测（K8-K1）────────────────────────────────────────────────────
def test_recent_spike_detects_steep_low_overlap_run():
    recent = _flat(100, 20) + _bull_steep(100, 10)
    assert detect_recent_spike(frame_from_recent(recent)) == "bullish"


def test_recent_spike_none_on_flat_or_overlapping_bars():
    assert detect_recent_spike(frame_from_recent(_flat(100, 30))) is None


# ── trend_context 组装 ───────────────────────────────────────────────────────
def test_build_trend_context_relationship_states():
    frame = frame_from_recent(_flat(100, 30))          # 背景 neutral
    tc = build_trend_context(frame, "bullish")
    assert tc["trading_direction"] == "bullish"
    assert tc["background_direction"] == "neutral"
    assert tc["relationship"] == "neutral_background"
    assert tc["conflict"] is False
    assert "顺近期" in tc["with_trend_rule"]

    # 背景 bullish + 交易方向 bearish → conflict
    conflicted = frame_from_recent(_bull_steep(100, 40) + _flat(400, 40))
    tc = build_trend_context(conflicted, "bearish")
    assert tc["conflict"] is True
    assert tc["relationship"] == "conflict"

    # 同向 → aligned
    tc = build_trend_context(conflicted, "bullish")
    assert tc["relationship"] == "aligned"


def test_render_three_window_summary_lists_all_windows():
    frame = frame_from_recent(_flat(100, 30))
    text = render_three_window_summary(frame, build_trend_context(frame, "neutral"))
    assert "程序三窗口结构摘要" in text
    assert "长程背景" in text and "近期结构" in text and "即时惯性" in text
    assert "node 2.2" in text
