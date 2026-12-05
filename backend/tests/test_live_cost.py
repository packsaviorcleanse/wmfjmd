# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""授权实盘评估的成本估算器（eval/live_cost.py）—— 纯算术，零 IO、零配额。

估算器是"授权握手"的证据面：用户在 Live 模式下点消融/进化，后端**先**用编译证书
算出这一跑要打多少次真 LLM、大概多少输入 token、大概多久，把这份估算随 409
一起交回前端；用户看过再决定授不授权。因此本文件锁定的是**算术与诚实性**：

- 消融只数**有效臂**（full + no_risk_officer）——no_rag 臂的请求与 full 臂逐字
  相同，在同一次跑里必然命中刚写下的录制缓存，不产生新的网络调用（这条事实
  在 ``eval/demo_coords.py`` 与 ``scripts/seed_recordings.py`` 里已被种子录制
  证实）。把它算进钱里就是虚报。
- 进化按**上界**报：每个变异提案可能烧掉 1 + MAX_REPAIR_RETRIES 轮。
- token 只在证书 ``input_estimate_complete`` 时发布；部分覆盖 → None（部分和
  绝不冒充全图总量，与 CostCertificate 同一教义）。
"""
from __future__ import annotations

import json
import math
import pathlib

import pytest

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.eval.live_cost import (
    CALL_SECONDS_CEILING,
    CALL_SECONDS_FLOOR,
    LIVE_EVAL_CALL_CAP,
    UnpriceableLiveEval,
    count_bars,
    estimate_ablation,
    estimate_evolve,
)
from alphaloom.evolve.lab import MAX_REPAIR_RETRIES
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.cost import TOKENS_PER_CHAR
from alphaloom.graph.model import loads_loom

REPO = pathlib.Path(__file__).resolve().parents[2]


# --------------------------------------------------------------------------- #
# 蓝图夹具（编译 → 证书）
# --------------------------------------------------------------------------- #
def _decision_loom(node_id: str, node_type: str, params: dict | None = None) -> dict:
    """feed → atr → <决策节点> → sizer → risk_gate → execute 的最小可编译蓝图。"""
    return {
        "id": f"live_cost_{node_type}", "name": f"live-cost-{node_type}",
        "nodes": [
            {"id": "feed", "type": "candle_feed",
             "params": {"inst": "TEST", "bar": "1m"}},
            {"id": "atr", "type": "atr", "params": {"period": 14}},
            {"id": node_id, "type": node_type, "params": dict(params or {})},
            {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.05}},
            {"id": "risk", "type": "risk_gate",
             "params": {"max_qty": 100000.0, "require_stop": True}},
            {"id": "exec", "type": "execute_order", "params": {}},
        ],
        "edges": [
            {"from": "feed.out", "to": "atr.candle"},
            {"from": "feed.out", "to": f"{node_id}.candle"},
            {"from": "atr.value", "to": f"{node_id}.atr"},
            {"from": f"{node_id}.signal", "to": "sizer.signal"},
            {"from": "feed.out", "to": "sizer.candle"},
            {"from": "sizer.sized", "to": "risk.signal"},
            {"from": "risk.stamped", "to": "exec.signal"},
        ],
        "meta": {},
    }


def _ema_loom() -> dict:
    """确定性蓝图（零 LLM 节点）——进化里唯一的 LLM 消耗只剩变异算子。"""
    return {
        "id": "live_cost_ema", "name": "live-cost-ema",
        "nodes": [
            {"id": "feed", "type": "candle_feed",
             "params": {"inst": "TEST", "bar": "1m"}},
            {"id": "ema_fast", "type": "ema", "params": {"period": 12}},
            {"id": "ema_slow", "type": "ema", "params": {"period": 26}},
            {"id": "atr", "type": "atr", "params": {"period": 14}},
            {"id": "cross", "type": "cross_signal", "params": {"atr_mult": 2.0}},
            {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
            {"id": "risk", "type": "risk_gate",
             "params": {"max_qty": 100.0, "require_stop": True}},
            {"id": "exec", "type": "execute_order", "params": {}},
        ],
        "edges": [
            {"from": "feed.out", "to": "ema_fast.candle"},
            {"from": "feed.out", "to": "ema_slow.candle"},
            {"from": "feed.out", "to": "atr.candle"},
            {"from": "ema_fast.value", "to": "cross.fast"},
            {"from": "ema_slow.value", "to": "cross.slow"},
            {"from": "feed.out", "to": "cross.candle"},
            {"from": "atr.value", "to": "cross.atr"},
            {"from": "cross.signal", "to": "sizer.signal"},
            {"from": "feed.out", "to": "sizer.candle"},
            {"from": "sizer.sized", "to": "risk.signal"},
            {"from": "risk.stamped", "to": "exec.signal"},
        ],
        "meta": {},
    }


def _compile(loom: dict):
    r = compile_blueprint(loads_loom(json.dumps(loom)))
    assert r.ok, [e.to_dict() for e in r.errors]
    return r


@pytest.fixture(scope="module")
def committee_compiled():
    """committee：3 次 LLM 调用/bar，**无** estimate_input_chars_per_bar 钩子
    → 证书 input_estimate_complete=False（诚实的部分覆盖）。"""
    return _compile(_decision_loom("committee", "committee", {"atr_mult": 2.0}))


@pytest.fixture(scope="module")
def analyst_compiled():
    """llm_analyst：1 次调用/bar + 有字符估计钩子 → 证书区间完整（可发布 token）。"""
    return _compile(_decision_loom("analyst", "llm_analyst",
                                   {"persona": "a disciplined analyst"}))


@pytest.fixture(scope="module")
def ema_compiled():
    return _compile(_ema_loom())


# --------------------------------------------------------------------------- #
# 消融估算
# --------------------------------------------------------------------------- #
def test_ablation_counts_only_effective_arms_no_rag_is_cache_shadowed(committee_compiled):
    """三臂请求只按**两臂**计费：no_rag 的 committee 请求与 full 臂逐字相同，
    在同一次实盘跑里必然命中刚刚写下的录制条目 → 零新增网络调用。"""
    est = estimate_ablation(committee_compiled, 50, ("full", "no_risk_officer", "no_rag"))
    assert est["llm_calls"] == 3 * 50 * 2
    # basis 必须说明为什么 no_rag 不计费（否则这个"少算"看起来就像 bug）
    assert "no_rag" in est["basis"]
    assert "cache" in est["basis"].lower()


def test_ablation_two_arm_request_matches_three_arm_request(committee_compiled):
    """没有 RAG 链的蓝图（端点预筛掉 no_rag）与三臂请求估算完全相同。"""
    two = estimate_ablation(committee_compiled, 50, ("full", "no_risk_officer"))
    three = estimate_ablation(committee_compiled, 50, ("full", "no_risk_officer", "no_rag"))
    assert two["llm_calls"] == three["llm_calls"] == 300


def test_ablation_single_arm_is_counted(committee_compiled):
    assert estimate_ablation(committee_compiled, 10, ("full",))["llm_calls"] == 30


def test_ablation_deterministic_blueprint_costs_nothing(ema_compiled):
    est = estimate_ablation(ema_compiled, 400, ("full", "no_risk_officer"))
    assert est["llm_calls"] == 0
    assert est["est_wall_seconds"] == {"floor": 0, "ceiling": 0}


def test_ablation_publishes_token_interval_when_certificate_is_complete(analyst_compiled):
    """证书区间完整 → token 区间 = 每棒字符区间 × 被评估的棒数 × 证书自己的换算比率。"""
    cert = analyst_compiled.certificate
    assert cert.input_estimate_complete is True
    per_bar = cert.est_input_chars_per_bar["analyst"]
    bars, arms = 40, ("full", "no_risk_officer", "no_rag")
    evaluated_bars = bars * 2                      # no_rag 不计
    est = estimate_ablation(analyst_compiled, bars, arms)
    assert est["est_input_tokens"] == {
        "floor": math.floor(per_bar["floor"] * evaluated_bars * TOKENS_PER_CHAR),
        "ceiling": math.ceil(per_bar["ceiling"] * evaluated_bars * TOKENS_PER_CHAR),
    }
    assert est["est_input_tokens"]["floor"] < est["est_input_tokens"]["ceiling"]
    # 换算比率的出处随估算自述（与证书 token_ratio_basis 同源）
    assert "tok/char" in est["basis"]


def test_ablation_tokens_are_none_when_certificate_is_partial(committee_compiled):
    """committee 无字符估计钩子 → 证书 partial → token 诚实地报 None，
    绝不用"部分和"冒充全图总量（CostCertificate 同一教义）。"""
    assert committee_compiled.certificate.input_estimate_complete is False
    est = estimate_ablation(committee_compiled, 50, ("full", "no_risk_officer"))
    assert est["est_input_tokens"] is None
    assert "partial" in est["basis"].lower()


def test_ablation_wall_seconds_is_the_probe_range_times_calls(committee_compiled):
    est = estimate_ablation(committee_compiled, 50, ("full", "no_risk_officer"))
    calls = est["llm_calls"]
    assert est["est_wall_seconds"] == {"floor": calls * CALL_SECONDS_FLOOR,
                                       "ceiling": calls * CALL_SECONDS_CEILING}
    # 延迟区间的实测出处（xfyun 5m 稳定性探针）必须写在 basis 里
    assert "6.6" in est["basis"] and "14.0" in est["basis"]


# --------------------------------------------------------------------------- #
# 进化估算
# --------------------------------------------------------------------------- #
def test_evolve_deterministic_seed_is_mutation_operator_only(ema_compiled):
    """确定性种子：回测零 LLM，唯一消耗是变异算子——按**上界**报
    （每个提案最多 1 + MAX_REPAIR_RETRIES 轮编译自修复）。"""
    est = estimate_evolve(ema_compiled, 60, 60, 2, 2, param_only=True)
    children = 2 * 2
    assert est["llm_calls"] == children * (1 + MAX_REPAIR_RETRIES)
    assert "MAX_REPAIR_RETRIES" in est["basis"]


def test_evolve_llm_seed_adds_the_fitness_backtest_term(committee_compiled):
    """LLM 种子：变异算子 + 适应度回测（种子 1 次 train + 每个孩子 1 次 train +
    冠军 1 次 valid）。"""
    train_bars, valid_bars, pop, gens = 60, 40, 2, 2
    children = pop * gens
    est = estimate_evolve(committee_compiled, train_bars, valid_bars, pop, gens,
                           param_only=True)
    mutation = children * (1 + MAX_REPAIR_RETRIES)
    backtests = 3 * ((1 + children) * train_bars + valid_bars)
    assert est["llm_calls"] == mutation + backtests


def test_evolve_scale_multiplies_the_mutation_term(ema_compiled):
    small = estimate_evolve(ema_compiled, 60, 60, 1, 1, param_only=True)
    big = estimate_evolve(ema_compiled, 60, 60, 4, 3, param_only=True)
    assert big["llm_calls"] == small["llm_calls"] * 12


def test_evolve_never_publishes_tokens_and_says_why(analyst_compiled, ema_compiled):
    """即使种子证书区间完整，进化也不发布 token：变异算子提示词（蓝图 JSON +
    节点目录）没有静态字符估计，任何数字都只是全量的一部分。"""
    for compiled in (analyst_compiled, ema_compiled):
        est = estimate_evolve(compiled, 60, 60, 2, 2, param_only=True)
        assert est["est_input_tokens"] is None
        assert "mutation" in est["basis"].lower()


def test_evolve_wall_seconds_is_the_probe_range_times_calls(ema_compiled):
    est = estimate_evolve(ema_compiled, 60, 60, 2, 2, param_only=True)
    calls = est["llm_calls"]
    assert est["est_wall_seconds"] == {"floor": calls * CALL_SECONDS_FLOOR,
                                       "ceiling": calls * CALL_SECONDS_CEILING}


def test_evolve_structural_mode_is_unpriceable_and_refuses_to_quote(ema_compiled):
    """``param_only=False`` 的"上界"是假的：一条结构 patch 就能往图里加一个
    committee（3 次/bar），此后每一代的每次适应度回测都按新造价烧钱——种子证书
    对孩子毫无约束力。36 次的报价可能变成几千次。定不出价就不报价。"""
    with pytest.raises(UnpriceableLiveEval) as exc:
        estimate_evolve(ema_compiled, 60, 60, 2, 2, param_only=False)
    message = str(exc.value)
    assert "param_only=true" in message           # 说出可用的替代路径
    assert "cannot be bounded" in message


def test_evolve_param_only_ceiling_rests_on_apply_patch_rejecting_structure(ema_compiled):
    """param_only 的上界之所以成立，是因为 apply_patch 拒绝一切结构键——
    节点集合与种子逐位相同，llm_calls_per_bar 对每个孩子都仍然作数。
    这里直接对 apply_patch 取证，免得上界的前提哪天被悄悄改掉。"""
    from alphaloom.evolve.lab import MutationRejected, apply_patch
    seed = loads_loom(json.dumps(_ema_loom()))
    for structural in ({"add_nodes": [{"id": "c", "type": "committee"}]},
                       {"del_nodes": ["cross"]},
                       {"add_edges": [{"from": "feed.out", "to": "cross.candle"}]},
                       {"del_edges": [{"from": "feed.out", "to": "cross.candle"}]}):
        with pytest.raises(MutationRejected):
            apply_patch(seed, {"summary": "x", **structural}, param_only=True)
    # 参数变异照过（上界的另一半：孩子确实还能变，只是变不出新的 LLM 节点）
    child = apply_patch(seed, {"summary": "x", "set_params": {"ema_fast": {"period": 9}}},
                        param_only=True)
    assert {n.type for n in child.nodes} == {n.type for n in seed.nodes}


# --------------------------------------------------------------------------- #
# no_rag 的"免费"是条件，不是定律（经验库回灌通道）
# --------------------------------------------------------------------------- #
def _experience_loop_loom() -> dict:
    """pa_agent + RAG 引用门 + **经验库闭环**：
    pred_ref.verdict → xp_write（落库）、calib 读回 → pa.lessons（进 LLM 提示词）。

    no_rag 手术改变成交 → 改变落库内容 → 改变读回的 lessons → 提示词发散，
    full 臂的录制救不了它。这一臂是要付钱的。
    """
    return {
        "id": "live_cost_xp_loop", "name": "live-cost-xp-loop",
        "nodes": [
            {"id": "feed", "type": "candle_feed",
             "params": {"inst": "TEST", "bar": "1m"}},
            {"id": "ema", "type": "ema", "params": {"period": 20}},
            {"id": "atr", "type": "atr", "params": {"period": 14}},
            {"id": "calib", "type": "calibration_retrieve", "params": {}},
            {"id": "pa", "type": "pa_agent", "params": {"use_experience": True}},
            {"id": "kb", "type": "knowledge_retrieve", "params": {"top_k": 3}},
            {"id": "cite_gate", "type": "require_citations", "params": {}},
            {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
            {"id": "risk", "type": "risk_gate",
             "params": {"max_qty": 100.0, "require_stop": True}},
            {"id": "exec", "type": "execute_order", "params": {}},
            {"id": "pred_ref", "type": "prediction_reflector", "params": {}},
            {"id": "xp_write", "type": "experience_write", "params": {}},
        ],
        "edges": [
            {"from": "feed.out", "to": "ema.candle"},
            {"from": "feed.out", "to": "atr.candle"},
            {"from": "feed.out", "to": "pa.candle"},
            {"from": "ema.value", "to": "pa.ema"},
            {"from": "atr.value", "to": "pa.atr"},
            {"from": "feed.out", "to": "calib.candle"},
            {"from": "ema.value", "to": "calib.ema"},
            {"from": "atr.value", "to": "calib.atr"},
            {"from": "calib.lessons", "to": "pa.lessons"},
            {"from": "feed.out", "to": "kb.candle"},
            {"from": "pa.signal", "to": "cite_gate.signal"},
            {"from": "kb.citations", "to": "cite_gate.citations"},
            {"from": "cite_gate.signal", "to": "sizer.signal"},
            {"from": "feed.out", "to": "sizer.candle"},
            {"from": "sizer.sized", "to": "risk.signal"},
            {"from": "risk.stamped", "to": "exec.signal"},
            {"from": "pa.signal", "to": "pred_ref.signal"},
            {"from": "feed.out", "to": "pred_ref.candle"},
            {"from": "ema.value", "to": "pred_ref.ema"},
            {"from": "atr.value", "to": "pred_ref.atr"},
            {"from": "pred_ref.verdict", "to": "xp_write.verdict"},
        ],
        "meta": {},
    }


def test_shipped_committee_loom_keeps_two_arm_pricing():
    """招牌 agent_committee.loom **确实**含 experience_retrieve + experience_write，
    但 ``xp.lessons`` 没有接出去（committee 无 lessons 引脚）——回路不闭合，
    no_rag 仍逐字同请求 → 仍按两臂计费（与种子录制一致，不得涨价）。"""
    loom = json.loads((REPO / "blueprints" / "agent_committee.loom")
                      .read_text(encoding="utf-8"))
    compiled = _compile(loom)
    est = estimate_ablation(compiled, 50, ("full", "no_risk_officer", "no_rag"))
    assert est["llm_calls"] == 3 * 50 * 2
    assert "not counted" in est["basis"]


def test_no_rag_is_a_paid_arm_when_an_experience_loop_feeds_an_llm_node():
    """经验库回灌闭合（xp_write 落库 + calib 读回 → pa.lessons）→ no_rag 的提示词
    会发散，缓存影子不成立，必须按付费臂计价（否则用户被少报一整臂的钱）。"""
    compiled = _compile(_experience_loop_loom())
    per_bar = compiled.certificate.llm_calls_per_bar
    assert per_bar > 0
    est = estimate_ablation(compiled, 30, ("full", "no_rag"))
    assert est["llm_calls"] == per_bar * 30 * 2          # 两臂都算钱
    assert "IS counted" in est["basis"]
    assert "experience_write" in est["basis"]


def test_experience_write_without_a_read_back_into_an_llm_node_stays_free():
    """只写不读回（或读回的东西没进 LLM 节点）→ 回路不闭合 → 仍是免费臂。
    检测的是**通道是否闭合**，不是"图里有没有出现过这些节点类型"。"""
    loom = _experience_loop_loom()
    loom["edges"] = [e for e in loom["edges"] if e["to"] != "pa.lessons"]
    compiled = _compile(loom)
    est = estimate_ablation(compiled, 30, ("full", "no_rag"))
    assert est["llm_calls"] == compiled.certificate.llm_calls_per_bar * 30 * 1
    assert "not counted" in est["basis"]


# --------------------------------------------------------------------------- #
# 契约形状（前端直接渲染这四个键）
# --------------------------------------------------------------------------- #
def test_estimate_shape_is_the_frontend_contract(committee_compiled, ema_compiled):
    for est in (estimate_ablation(committee_compiled, 50, ("full", "no_risk_officer")),
                estimate_evolve(ema_compiled, 60, 60, 2, 2, param_only=True)):
        assert set(est) == {"llm_calls", "est_input_tokens", "est_wall_seconds", "basis"}
        assert isinstance(est["llm_calls"], int)
        assert set(est["est_wall_seconds"]) == {"floor", "ceiling"}
        assert isinstance(est["basis"], str) and est["basis"]
        assert "Infinity" not in json.dumps(est)


def test_call_cap_is_a_module_constant_with_a_sane_value():
    """上限是模块常量（端点引用它，不散落魔数）。"""
    assert LIVE_EVAL_CALL_CAP == 2000


# --------------------------------------------------------------------------- #
# 棒数计数（估算的另一个输入）——绝不为了计数把整段 candle 拉进内存
# --------------------------------------------------------------------------- #
def test_count_bars_matches_iter_candles_on_the_sqlite_source(tmp_path):
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from tests.fixtures.synth import gen_candles

    src = SQLiteMarketData(tmp_path / "count.sqlite")
    src.insert_candles("TEST", "1m", gen_candles(120, seed=3))
    try:
        for window in ((None, None), (0, 49 * 60_000), (10 * 60_000, None)):
            expected = sum(1 for _ in src.iter_candles("TEST", "1m", *window))
            assert count_bars(src, "TEST", "1m", *window) == expected
        # 聚合派生周期（库里只有 1m）：计数须与聚合迭代器一致
        expected_15m = sum(1 for _ in src.iter_candles("TEST", "15m", None, None))
        assert count_bars(src, "TEST", "15m", None, None) == expected_15m
        # 完全没有的标的 → 0（估算得出"零次调用"，而不是崩）
        assert count_bars(src, "NOPE", "1m", None, None) == 0
    finally:
        src.close()


def test_count_bars_falls_back_to_iteration_for_sources_without_a_fast_count():
    """DataSource 抽象只保证 iter_candles——没有 count_candles 的实现也要能估算。"""
    class _MinimalSource:
        def iter_candles(self, inst, bar, start_ms=None, end_ms=None):
            yield from ({"ts": i} for i in range(7))

    assert count_bars(_MinimalSource(), "TEST", "1m", None, None) == 7
