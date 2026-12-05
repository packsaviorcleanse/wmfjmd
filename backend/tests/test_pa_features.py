# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""K 线几何特征表（移植 PA_Agent kline_features.py）。

PA 在把 K 线交给模型之前，先用**纯函数**算出每根棒的确定性几何事实，渲染成第二张表，
并在 prompt 里规定：`bar_type` 以该表为准，模型不得重新推断（prompt_assembler.py:250）。
没有这张表，阶段一等于让 LLM 用肉眼在数字表格里数形态。

所有函数只往回看（更老的 bar），不读未来 —— 与 AlphaLoom 的因果类型系统兼容。
输入顺序与 PA 一致：**bars[0] 是最新的已收盘 K 线（seq=1）**，bars[-1] 最老。
"""
import pytest

from alphaloom.nodes.pa_features import (
    compute_kline_geometry_features,
    render_kline_feature_table,
)


def bar(o, h, l, c, ema=None, atr=None):
    return {"open": o, "high": h, "low": l, "close": c, "ema": ema, "atr": atr}


def feats(bars):
    return compute_kline_geometry_features(bars)


# ── seq / 顺序 ────────────────────────────────────────────────────────────────
def test_seq_numbers_newest_first_starting_at_one():
    f = feats([bar(1, 2, 0, 1.5), bar(1, 2, 0, 1.5), bar(1, 2, 0, 1.5)])
    assert [x.seq for x in f] == [1, 2, 3]


# ── bar_type 分类（_classify_bar）─────────────────────────────────────────────
def test_inside_bar_is_classified_before_body_shape():
    # 当前棒完全落在前棒范围内 → inside（优先于 doji/trend 判定）
    f = feats([bar(10, 11, 9, 10.9), bar(5, 20, 0, 6)])
    assert f[0].bar_type == "inside"


def test_outside_bar_takes_direction_from_close_vs_open():
    bull = feats([bar(10, 21, -1, 20), bar(5, 20, 0, 6)])
    bear = feats([bar(20, 21, -1, 10), bar(5, 20, 0, 6)])
    assert bull[0].bar_type == "outside_bull"
    assert bear[0].bar_type == "outside_bear"


def test_doji_when_body_is_a_quarter_of_the_range_or_less():
    # range 10, body 2 -> body_ratio 0.2 <= 0.25
    f = feats([bar(4, 10, 0, 6)])
    assert f[0].bar_type == "doji"


def test_trend_bull_needs_up_close_in_the_top_third():
    # range 10, body 8 (0.8), close_position 0.9
    f = feats([bar(1, 10, 0, 9)])
    assert f[0].bar_type == "trend_bull"


def test_trend_bear_needs_down_close_in_the_bottom_third():
    f = feats([bar(9, 10, 0, 1)])
    assert f[0].bar_type == "trend_bear"


def test_flat_bar_has_no_range_and_no_ratios():
    f = feats([bar(5, 5, 5, 5)])
    assert f[0].bar_type == "flat"
    assert f[0].body_ratio is None and f[0].close_position is None


def test_up_close_but_weak_position_is_other_not_trend_bull():
    # up close, big body, but close only mid-range -> "other"
    f = feats([bar(1, 10, 0, 5.5)])
    assert f[0].bar_type == "other"


# ── 比例 ─────────────────────────────────────────────────────────────────────
def test_body_wick_and_close_position_ratios():
    f = feats([bar(2, 10, 0, 8)])[0]
    assert f.body_ratio == pytest.approx(0.6)          # |8-2| / 10
    assert f.upper_wick_ratio == pytest.approx(0.2)    # (10-8) / 10
    assert f.lower_wick_ratio == pytest.approx(0.2)    # (2-0) / 10
    assert f.close_position == pytest.approx(0.8)      # (8-0) / 10


def test_range_over_atr_is_none_without_a_warm_atr():
    assert feats([bar(1, 11, 1, 10)])[0].range_atr_ratio is None
    assert feats([bar(1, 11, 1, 10, atr=5.0)])[0].range_atr_ratio == pytest.approx(2.0)


def test_ema_relation_above_below_touch_and_unknown():
    assert feats([bar(1, 2, 0, 1.5)])[0].ema_relation == "unknown"       # ATR/EMA 未预热
    assert feats([bar(1, 2, 0, 1.5, ema=1.0)])[0].ema_relation == "above"
    assert feats([bar(1, 2, 0, 1.5, ema=2.0)])[0].ema_relation == "below"
    assert feats([bar(1, 2, 0, 1.5, ema=1.5)])[0].ema_relation == "touch"


def test_overlap_with_previous_bar():
    # cur 5..15, prev 0..10 -> overlap 5..10 = 5, union 0..15 = 15
    f = feats([bar(6, 15, 5, 14), bar(1, 10, 0, 9)])[0]
    assert f.overlap_prev_ratio == pytest.approx(5 / 15, abs=1e-3)


def test_overlap_is_none_for_the_oldest_bar():
    assert feats([bar(1, 2, 0, 1.5)])[0].overlap_prev_ratio is None


# ── 多棒形态 ─────────────────────────────────────────────────────────────────
def test_ii_and_iii_inside_sequences():
    outer = bar(0, 100, 0, 50)
    b1, b2, b3 = bar(10, 30, 20, 25), bar(10, 40, 10, 25), bar(10, 50, 5, 25)
    assert feats([b1, b2, b3, outer])[0].inside_sequence == "iii"
    assert feats([b1, b2, outer])[0].inside_sequence == "ii"
    assert feats([bar(0, 100, 0, 50), outer])[0].inside_sequence == "none"


def test_ioi_pattern_inside_outside_inside_reading_oldest_to_newest():
    # newest-first: bar(inside prev) , prev(outside prev2) , prev2(inside prev3) , prev3
    prev3 = bar(10, 60, 10, 30)
    prev2 = bar(20, 50, 20, 30)      # inside prev3
    prev = bar(15, 70, 5, 30)        # outside prev2
    cur = bar(20, 60, 10, 30)        # inside prev
    assert feats([cur, prev, prev2, prev3])[0].ioi_pattern is True
    assert feats([cur, prev, prev2])[0].ioi_pattern is False


def test_micro_double_bottom_and_top_use_an_atr_tolerance():
    # equal lows within atr*0.02 -> MDB
    f = feats([bar(5, 12, 3.0, 10, atr=10.0), bar(4, 11, 3.1, 9)])[0]
    assert f.micro_double == "MDB"
    # equal highs -> MDT
    g = feats([bar(5, 12.0, 2, 6, atr=10.0), bar(4, 12.1, 1, 5)])[0]
    assert g.micro_double == "MDT"
    # no atr -> zero tolerance -> nothing matches
    assert feats([bar(5, 12, 3.0, 10), bar(4, 11, 3.1, 9)])[0].micro_double == "none"


def test_gap_bar_is_relative_to_the_ema():
    assert feats([bar(11, 13, 10, 12, ema=9)])[0].gap_bar == "bull_gap"   # low > ema
    assert feats([bar(6, 8, 5, 7, ema=9)])[0].gap_bar == "bear_gap"       # high < ema
    assert feats([bar(8, 11, 7, 9, ema=9)])[0].gap_bar == "none"          # straddles


def test_ema_gap_count_walks_backwards_while_the_side_holds():
    bars = [
        bar(11, 13, 10, 12, ema=9),   # bull_gap
        bar(11, 13, 10, 12, ema=9),   # bull_gap
        bar(8, 11, 7, 9, ema=9),      # none -> stops
        bar(11, 13, 10, 12, ema=9),
    ]
    assert feats(bars)[0].ema_gap_count == 2
    assert feats(bars)[2].ema_gap_count == 0


def test_breakout_of_the_previous_five_bar_range():
    flat = [bar(5, 10, 0, 6) for _ in range(5)]
    assert feats([bar(6, 11, 1, 10)] + flat)[0].breakout_prev == "up"
    assert feats([bar(6, 9, -1, 2)] + flat)[0].breakout_prev == "down"
    assert feats([bar(6, 11, -1, 5)] + flat)[0].breakout_prev == "both"
    assert feats([bar(6, 9, 1, 7)] + flat)[0].breakout_prev == "none"
    assert feats([bar(6, 11, 1, 10)])[0].breakout_prev == "none"   # 无更老的棒


def test_follow_through_is_pending_for_the_newest_bar():
    assert feats([bar(1, 10, 0, 9), bar(1, 10, 0, 9)])[0].follow_through_1_2 == "pending"


def test_follow_through_yes_when_a_newer_bar_closes_beyond_the_signal_close():
    #   idx0 (newest) closes 12 > idx1's close 9  -> idx1 has follow-through
    f = feats([bar(9, 13, 8, 12), bar(1, 10, 0, 9)])
    assert f[1].follow_through_1_2 == "yes"


def test_follow_through_failed_when_a_newer_bar_closes_back_through_the_open():
    # bull signal bar opens 1; newer bar closes 0.5 < 1 -> failed
    f = feats([bar(2, 3, 0, 0.5), bar(1, 10, 0, 9)])
    assert f[1].follow_through_1_2 == "failed"


# ── 渲染 ─────────────────────────────────────────────────────────────────────
def test_render_table_has_the_header_and_the_indicator_note():
    table = render_kline_feature_table([bar(1, 10, 0, 9, ema=5, atr=4)])
    assert "序号" in table and "实体比" in table and "近5突破" in table and "后续" in table
    assert "几何特征" in table
    assert "EMA20/ATR14 由程序" in table          # _KLINE_INDICATOR_NOTE
    assert "trend_bull" in table                   # the authoritative bar_type


def test_render_table_formats_missing_values_as_na():
    assert "N/A" in render_kline_feature_table([bar(5, 5, 5, 5)])


def test_features_never_look_at_bars_newer_than_the_window():
    """因果性：所有多棒判定只索引 idx 及更老（idx+1..），或窗口内更新的已收盘棒。

    窗口内不存在未来数据——最新的一根就是当前 bar，所以整表都是因果安全的。
    这里锁死"计算不会因为附加更老的历史而改变最新一根的结论"这一性质。
    """
    window = [bar(9, 13, 8, 12, ema=5, atr=4), bar(1, 10, 0, 9, ema=5, atr=4)]
    older = [bar(2, 3, 1, 2, ema=5, atr=4) for _ in range(10)]
    assert feats(window)[0] == feats(window + older)[0]
