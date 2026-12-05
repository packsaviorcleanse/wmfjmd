# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""程序权威层（移植 PA_Agent decision_nodes.py 核心子集）。

PA 的决策树不全由模型回答：十几个节点的答案由**确定性代码**计算，模型只能在
受控通道（node_overrides）内、且**不得往激进方向**推翻。四块机制：

  1. PRE-AI 闸门 check_preflight_data：K线<20根/坏OHLC/指标全NaN → 一个 token 都不花。
  2. 程序填充：阶段一 §1.1/§1.3/§2.3/§2.4/§2.5，阶段二 §9.1/§9.2/§9.3/§9.5/§11.x。
  3. route_order_method：周期位置 → 下单方式，程序直接覆盖模型的 order_type。
  4. 仲裁：LOCKED 不可改；SAFETY_GATE 冲突取保守（_conservativeness_rank）；
     AI_PRIMARY（§1.3/§2.5）保留模型原文、程序数据以【程序参考数据】追加。

全部逐字对照 decision_nodes.py（行号见各函数 docstring）。
输入适配：frame_from_recent 把 pa_agent 的 self._recent（最老在前的 dict 列表）
转成 PA 的 frame 形状（bars 最新在前、带 seq 属性、指标序列对齐）。
"""
import pytest

from alphaloom.nodes.pa_decision_nodes import (
    DecisionNodeEngine,
    NodeFill,
    apply_overrides,
    build_program_trace_node,
    check_preflight_data,
    frame_from_recent,
    judge_always_in,
    judge_data_sufficiency,
    judge_direction,
    judge_follow_through,
    judge_market_chaos,
    judge_momentum_strength,
    judge_signal_bar_closed,
    judge_signal_bar_direction,
    judge_signal_bar_length,
    merge_program_nodes,
    merge_program_nodes_head,
    route_order_method,
)
from alphaloom.nodes.pa_features import compute_kline_geometry_features


def _bar(o, h, l, c, ema=None, atr=None):
    return {"ts": 0, "open": o, "high": h, "low": l, "close": c,
            "volume": 1.0, "ema": ema, "atr": atr}


def _bull_recent(n=25):
    """单边上行窗口（最老在前）：全是多头趋势棒，EMA 稳步上倾。"""
    out = []
    for i in range(n):
        c = 100.0 + 2 * i
        out.append(_bar(c - 5, c + 1, c - 6, c, ema=c - 2.0, atr=5.0))
    return out


def _bear_recent(n=25):
    out = []
    for i in range(n):
        c = 200.0 - 2 * i
        out.append(_bar(c + 5, c + 6, c - 1, c, ema=c + 2.0, atr=5.0))
    return out


def _flat_recent(n=25):
    """十字星横盘：无趋势棒、EMA 水平、K 线完全重叠。"""
    return [_bar(100.4, 101.0, 99.0, 100.0, ema=100.0, atr=2.0) for _ in range(n)]


def _features(newest_first_bars):
    return {f.seq: f for f in compute_kline_geometry_features(newest_first_bars)}


# ── PRE-AI 闸门（decision_nodes.py:157-363）──────────────────────────────────
def test_preflight_rejects_empty_window():
    pf = check_preflight_data(frame_from_recent([]))
    assert not pf.ok
    assert pf.failed_check == "bars_empty_or_bad_ohlc"


def test_preflight_rejects_fewer_than_20_bars():
    pf = check_preflight_data(frame_from_recent(_bull_recent(19)))
    assert not pf.ok
    assert pf.failed_check == "bar_count_lt_20"
    assert "19" in pf.reason and "20" in pf.reason


def test_preflight_rejects_high_below_low():
    bad = _bull_recent(20)
    bad[5] = _bar(100, 90, 110, 100, ema=100.0, atr=5.0)   # high < low
    pf = check_preflight_data(frame_from_recent(bad))
    assert not pf.ok
    assert pf.failed_check == "bars_empty_or_bad_ohlc"


def test_preflight_rejects_nan_ohlc():
    bad = _bull_recent(20)
    bad[3] = _bar(100, float("nan"), 90, 95, ema=100.0, atr=5.0)
    pf = check_preflight_data(frame_from_recent(bad))
    assert not pf.ok
    assert pf.failed_check == "bars_empty_or_bad_ohlc"


def test_preflight_rejects_all_nan_indicators():
    cold = [_bar(100, 101, 99, 100) for _ in range(20)]     # ema/atr 全缺
    pf = check_preflight_data(frame_from_recent(cold))
    assert not pf.ok
    assert pf.failed_check == "indicators_all_nan"


def test_preflight_passes_healthy_window():
    pf = check_preflight_data(frame_from_recent(_bull_recent(20)))
    assert pf.ok and pf.failed_check is None


# ── 阶段一程序节点 ────────────────────────────────────────────────────────────
def test_judge_data_sufficiency_always_yes_with_count():
    fill = judge_data_sufficiency(frame_from_recent(_bull_recent(25)))
    assert fill.node_id == "1.1" and fill.answer == "是"
    assert "25" in fill.reason
    assert fill.bar_range == "K25-K1"


def test_judge_market_chaos_always_no_with_signal_counts():
    """§1.3 程序恒答否（extreme_tr 需模型综合判断，不设硬性程序门槛）；
    客观混乱信号 x/3 写进 reason 供模型参考。"""
    fill = judge_market_chaos(frame_from_recent(_flat_recent(25)))
    assert fill.node_id == "1.3" and fill.answer == "否"
    assert "3/3" in fill.reason            # 平EMA+高重叠+无方向 → 三项全触发
    assert "node_overrides" in fill.reason  # 提示模型可控覆盖

    trending = judge_market_chaos(frame_from_recent(_bull_recent(25)))
    assert trending.answer == "否"
    assert "3/3" not in trending.reason


def test_judge_direction_five_signal_vote():
    d, fill = judge_direction(frame_from_recent(_bull_recent(25)))
    assert d == "bullish" and fill.answer == "是" and fill.branch == "bullish"
    d, fill = judge_direction(frame_from_recent(_bear_recent(25)))
    assert d == "bearish" and fill.branch == "bearish"
    d, fill = judge_direction(frame_from_recent(_flat_recent(25)))
    assert d == "neutral" and fill.answer == "中性" and fill.branch == "neutral"
    assert "五信号投票" in fill.reason


def test_judge_always_in_dual_window():
    fill = judge_always_in(frame_from_recent(_bull_recent(25)))
    assert fill.node_id == "2.4" and fill.answer == "是" and fill.branch == "AIL"
    fill = judge_always_in(frame_from_recent(_bear_recent(25)))
    assert fill.branch == "AIS"
    fill = judge_always_in(frame_from_recent(_flat_recent(25)))
    assert fill.answer == "否" and fill.branch is None


def test_judge_momentum_strength_three_signals():
    strong = judge_momentum_strength(frame_from_recent(_bull_recent(25)),
                                     direction="bullish")
    assert strong.node_id == "2.5" and strong.answer == "是"

    # 十字星横盘 + 方向中性：只有"回撤浅"一项成立 → 中性，branch=broad_channel
    mid = judge_momentum_strength(frame_from_recent(_flat_recent(25)),
                                  direction="neutral")
    assert mid.answer == "中性" and mid.branch == "broad_channel"

    # 大幅震荡 + 高重叠 + 中性方向：三项全不成立 → 否（但 §2.5 否不触发 gate=wait）
    zigzag = [_bar(100, 131, 99, 100 if i % 2 == 0 else 130, ema=115.0, atr=2.0)
              for i in range(25)]
    weak = judge_momentum_strength(frame_from_recent(zigzag), direction="neutral")
    assert weak.answer == "否"
    assert "不触发gate=wait" in weak.reason


def test_momentum_neutral_direction_never_earns_trend_bar_point():
    """direction=neutral 时 M1 永不 strong——程序自己都说方向中性，
    8 根里 3:2 的占比是噪音不是惯性。"""
    fill = judge_momentum_strength(frame_from_recent(_bull_recent(25)),
                                   direction="neutral")
    assert "中性方向无占优" in fill.reason


# ── 阶段二程序节点（§9.x）────────────────────────────────────────────────────
def test_judge_9_1_signal_bar_always_closed():
    fill = judge_signal_bar_closed(1, None)
    assert fill.node_id == "9.1" and fill.answer == "是" and fill.bar_range == "K1"


def test_judge_9_2_direction_consistency():
    feats = _features([_bar(1, 10, 0, 9)])                  # K1 = trend_bull
    assert judge_signal_bar_direction(1, "做多", feats).answer == "是"
    assert judge_signal_bar_direction(1, "做空", feats).answer == "否"
    na = judge_signal_bar_direction(1, None, feats)
    assert na.answer == "不适用" and na.bar_range == "不适用"


def test_judge_9_2_outside_bar_is_weak_no():
    feats = _features([_bar(10, 21, -1, 20), _bar(5, 20, 0, 6)])   # outside_bull
    fill = judge_signal_bar_direction(1, "做多", feats)
    assert fill.answer == "否"
    assert "外包棒" in fill.reason


def test_judge_9_3_overlong_signal_bar():
    assert judge_signal_bar_length(1, _features([_bar(1, 11, 1, 10, atr=5.0)])).answer == "否"   # 2.0 不>2.0
    assert judge_signal_bar_length(1, _features([_bar(1, 11, 1, 10, atr=4.0)])).answer == "是"   # 2.5
    assert judge_signal_bar_length(1, _features([_bar(1, 11, 1, 10)])).answer == "是"            # 无ATR保守


def test_judge_9_5_follow_through_mapping():
    pending = judge_follow_through(1, _features([_bar(1, 10, 0, 9)]))
    assert pending.answer == "等待" and pending.bar_range == "K1"
    yes = judge_follow_through(2, _features([_bar(9, 13, 8, 12), _bar(1, 10, 0, 9)]))
    assert yes.answer == "是" and yes.bar_range == "K2-K1"


# ── §11 下单方式路由（decision_nodes.py:1789-2098）───────────────────────────
def _trade_decision(order_type="突破单", **over):
    d = {"order_direction": "做多", "order_type": order_type,
         "entry_price": 101.0, "take_profit_price": 105.0, "stop_loss_price": 99.0,
         "entry_basis_bar": None, "entry_basis_extreme": None, "entry_rule": None}
    d.update(over)
    return d


_T103_YES = [{"node_id": "10.3", "answer": "是", "reason": "RR 达标"}]


def test_route_trading_range_overwrites_breakout_to_limit():
    """trading_range → 限价单：模型给突破单但无锚点，程序改写 order_type 并注入 §11.3=是。"""
    decision = _trade_decision("突破单")
    nodes = route_order_method({"cycle_position": "trading_range"}, decision, list(_T103_YES))
    assert decision["order_type"] == "限价单"
    final = nodes[-1]
    assert final["node_id"] == "11.3" and final["answer"] == "是"
    assert "cycle_position=trading_range→限价单" in final["reason"]


def test_route_preserves_model_limit_when_equation_passed():
    decision = _trade_decision("限价单")
    route_order_method({"cycle_position": "normal_channel"}, decision, list(_T103_YES))
    assert decision["order_type"] == "限价单"        # §10.3=是 + 三价齐 → 保留模型选择


def test_route_breakout_without_basis_falls_back_to_limit():
    decision = _trade_decision("突破单")
    nodes = route_order_method({"cycle_position": "micro_channel"}, decision, list(_T103_YES))
    assert decision["order_type"] == "限价单"
    assert "无有效 entry_basis_bar/extreme" in nodes[-1]["reason"]


def test_route_breakout_with_basis_is_preserved():
    decision = _trade_decision("突破单", entry_basis_bar="K1", entry_basis_extreme="high")
    route_order_method({"cycle_position": "normal_channel"}, decision, list(_T103_YES))
    assert decision["order_type"] == "突破单"


def test_route_safety_shortcircuits_return_no_nodes():
    for trace in (
        [{"node_id": "10.3", "answer": "否", "reason": "方程不过"}],
        [{"node_id": "14.2", "answer": "是", "reason": "逆势追单，触犯清单"}],
    ):
        decision = _trade_decision("突破单")
        assert route_order_method({"cycle_position": "trading_range"}, decision, trace) == []
        assert decision["order_type"] == "突破单"     # 短路路径不写回


def test_route_spike_branch_always_returns_empty():
    """原作控制流细节：cycle=spike 且默认市价单时**无论如何** return []——
    永不注入 §11、永不覆盖 order_type（易漏，故锁死）。"""
    decision = _trade_decision("市价单")
    assert route_order_method({"cycle_position": "spike"}, decision, list(_T103_YES)) == []
    assert decision["order_type"] == "市价单"


def test_route_no_trade_cycles_return_empty():
    for cycle in ("extreme_tr", "unknown"):
        decision = _trade_decision("突破单")
        assert route_order_method({"cycle_position": cycle}, decision, list(_T103_YES)) == []


# ── 仲裁（apply_overrides，decision_nodes.py:2341-2569）──────────────────────
def _prog(node_id, answer, branch=None):
    return build_program_trace_node(
        NodeFill(node_id=node_id, answer=answer, reason="程序判定", bar_range="K1",
                 branch=branch))


def test_override_rejected_for_locked_node():
    out = {}
    nodes = apply_overrides([_prog("1.1", "是")],
                            [{"node_id": "1.1", "answer": "否", "override_reason": "x"}],
                            out=out, stage="stage1")
    assert nodes[0]["answer"] == "是"
    assert "overridden_by_ai" not in nodes[0]


def test_override_rejected_without_reason():
    nodes = apply_overrides([_prog("9.3", "是")],
                            [{"node_id": "9.3", "answer": "否", "override_reason": ""}],
                            out={}, stage="stage2")
    assert nodes[0]["answer"] == "是"


def test_override_rejected_when_less_conservative_on_safety_gate():
    """§10.3 程序答否（rank 5）→ 模型想改成是（rank 3）= 往激进方向 → 拒。"""
    nodes = apply_overrides([_prog("10.3", "否")],
                            [{"node_id": "10.3", "answer": "是", "override_reason": "我觉得能过"}],
                            out={}, stage="stage2")
    assert nodes[0]["answer"] == "否"


def test_override_accepted_for_overridable_node_keeps_program_answer():
    nodes = apply_overrides([_prog("9.3", "是")],
                            [{"node_id": "9.3", "answer": "否",
                              "override_reason": "信号棒虽长但为突破棒，可用资金管理止损"}],
                            out={}, stage="stage2")
    assert nodes[0]["answer"] == "否"
    assert nodes[0]["program_answer"] == "是"
    assert nodes[0]["overridden_by_ai"] is True


def test_override_2_3_requires_answer_branch_consistency_and_syncs_direction():
    out = {}
    nodes = apply_overrides([_prog("2.3", "中性", branch="neutral")],
                            [{"node_id": "2.3", "answer": "是", "branch": "neutral",
                              "override_reason": "x"}],
                            out=out, stage="stage1")
    assert nodes[0]["answer"] == "中性"               # 是+neutral 不一致 → 拒

    out = {}
    nodes = apply_overrides([_prog("2.3", "中性", branch="neutral")],
                            [{"node_id": "2.3", "answer": "是", "branch": "bullish",
                              "override_reason": "近端结构已转多"}],
                            out=out, stage="stage1")
    assert nodes[0]["answer"] == "是" and nodes[0]["branch"] == "bullish"
    assert out["direction"] == "bullish"              # 接受时同步 direction


# ── 合并（merge_program_nodes[_head]，decision_nodes.py:2183-2335）───────────
def test_merge_program_authoritative_replaces_ai_node():
    trace = [{"node_id": "2.3", "answer": "是", "reason": "模型的看法", "bar_range": "K8-K1"}]
    merged = merge_program_nodes(trace, [_prog("2.3", "中性", branch="neutral")])
    assert merged[0]["answer"] == "中性"
    assert merged[0]["reason"] == "程序判定"


def test_merge_ai_primary_appends_reference_block():
    trace = [{"node_id": "2.5", "answer": "是", "reason": "模型的整体解读", "bar_range": "K8-K1"}]
    merged = merge_program_nodes(trace, [_prog("2.5", "否")])
    assert merged[0]["answer"] == "是"                 # 模型答案保留
    assert "模型的整体解读" in merged[0]["reason"]
    assert "【程序参考数据（K1）：程序判定】" in merged[0]["reason"]


def test_merge_inserts_new_nodes_in_chapter_order():
    merged = merge_program_nodes([], [_prog("2.3", "中性"), _prog("1.1", "是")])
    assert [n["node_id"] for n in merged] == ["1.1", "2.3"]


def test_merge_head_keeps_ai_terminal_node_last():
    """gate=wait 时程序节点插头部——AI 的终止节点（answer=否/等待）必须留在末位。"""
    trace = [{"node_id": "1.2", "answer": "否", "reason": "无法识别周期", "bar_range": "K8-K1"}]
    merged = merge_program_nodes_head(trace, [_prog("1.1", "是"), _prog("2.4", "否")])
    assert merged[-1]["node_id"] == "1.2"
    assert [n["node_id"] for n in merged[:-1]] == ["1.1", "2.4"]


# ── 引擎编排 ─────────────────────────────────────────────────────────────────
def test_apply_stage1_fills_nodes_and_direction():
    out = {"gate_result": "proceed", "gate_trace": [], "direction": "bearish",
           "bar_analysis": {}}
    DecisionNodeEngine.apply_stage1(out, frame_from_recent(_bull_recent(25)))
    assert out["direction"] == "bullish"               # 程序覆盖模型的方向
    ids = [n["node_id"] for n in out["gate_trace"]]
    assert ids == ["1.1", "1.3", "2.3", "2.4", "2.5"]
    node_25 = out["gate_trace"][-1]
    assert node_25["non_blocking"] is True             # §2.5 否 ≠ gate=wait
    assert out["bar_analysis"]["always_in"] == "long"  # §2.4 AIL 同步


def test_apply_stage1_wait_head_merge_preserves_terminal():
    out = {"gate_result": "wait",
           "gate_trace": [{"node_id": "1.2", "answer": "否", "reason": "unknown 周期",
                           "bar_range": "K8-K1", "question": "q", "skipped": False}]}
    DecisionNodeEngine.apply_stage1(out, frame_from_recent(_flat_recent(25)))
    assert out["gate_trace"][-1]["node_id"] == "1.2"   # 终止节点仍在末位


def test_apply_stage2_shortcircuited_is_noop():
    out = {"gate_shortcircuited": True}
    DecisionNodeEngine.apply_stage2(out, frame_from_recent(_bull_recent(25)), {})
    assert "decision_trace" not in out


def test_apply_stage2_injects_program_nodes_and_routes_order():
    out = {"decision": _trade_decision("突破单", entry_basis_bar="K1",
                                       entry_basis_extreme="high"),
           "decision_trace": [dict(n) for n in _T103_YES],
           "bar_analysis": {"signal_bar": {"bar": "K1", "quality": "strong"}}}
    DecisionNodeEngine.apply_stage2(out, frame_from_recent(_bull_recent(25)),
                                    {"cycle_position": "normal_channel"})
    ids = {n["node_id"] for n in out["decision_trace"]}
    assert {"9.1", "9.2", "9.3", "9.5", "11.2"} <= ids
    assert out["decision"]["order_type"] == "突破单"   # 有锚点+10.3是 → 保留


def test_apply_stage2_skips_section9_when_no_signal_bar():
    out = {"decision": _trade_decision("不下单", order_direction=None, entry_price=None,
                                       take_profit_price=None, stop_loss_price=None),
           "decision_trace": [{"node_id": "9.0", "answer": "否", "reason": "无信号棒"}],
           "bar_analysis": {}}
    DecisionNodeEngine.apply_stage2(out, frame_from_recent(_bull_recent(25)), {})
    node_91 = next(n for n in out["decision_trace"] if n["node_id"] == "9.1")
    assert node_91["skipped"] is True and node_91["answer"] == "不适用"


def test_build_program_trace_node_reads_question_from_tree():
    node = build_program_trace_node(
        NodeFill(node_id="1.1", answer="是", reason="r", bar_range="K1"))
    assert node["question"] != "1.1"                    # 从 二元决策.txt 标题解析
    assert "数据" in node["question"]
    assert node["skipped"] is False
