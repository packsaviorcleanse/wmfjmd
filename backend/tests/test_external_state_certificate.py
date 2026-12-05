"""成本证书点名外部可变状态节点（owner 裁决 E / 审计 id53 选项 C）。

要修的谎：经验库检索节点声明 `deterministic=True`，`graph/cost.py` 把它数进
`deterministic_ratio`，`eval/scorecard.py` 再把这个比率翻译成"任何人可零成本复算"。
但经验库是一份**跨 run 共享的可变** SQLite：写键含每 run 的平仓序号
（nodes/reflection.py），换个资金量/窗口重跑同一蓝图会插入新行而不是覆盖，
`ORDER BY rowid DESC LIMIT top_k` 于是把别的 run 的教训排到头部——第三次跑
第一次的配置，已经不是第一次那个 run 了。

裁决选的是**条件化断言**而不是改分：
- 不翻 `deterministic=False`（选项 A，那会变成另一个假话——检索没有 LLM 调用可回放）；
- 不把 `deterministic` 做成三态（选项 B，会波及沙箱能力闸门与成本 chip）；
- 加一个正交事实：`CostAnnotation.external_state` → 证书 `external_state_nodes`，
  scorecard 的 determinism note 据此说"给定这份经验库"，分数一字不动。

本文件即该形状的规格锁。
"""
from __future__ import annotations
import json
from pathlib import Path

import pytest

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.eval.scorecard import scorecard
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import load_loom_file, loads_loom
from alphaloom.nodes.registry import REGISTRY

REPO = Path(__file__).resolve().parents[2]


def _bp(nodes, edges):
    return loads_loom(json.dumps({"id": "xs", "name": "xs", "nodes": nodes,
                                  "edges": edges}))


def _retrieve_graph(retrieve_type, node_id="exp"):
    """feed→ema/atr→<retrieve> 的最小合法图（检索输出悬空即可，证书只看节点集）。"""
    return _bp(
        [{"id": "feed", "type": "candle_feed",
          "params": {"inst": "TEST", "bar": "1m"}},
         {"id": "ema", "type": "ema", "params": {"period": 5}},
         {"id": "atr", "type": "atr", "params": {"period": 5}},
         {"id": node_id, "type": retrieve_type, "params": {}}],
        [{"from": "feed.out", "to": "ema.candle"},
         {"from": "feed.out", "to": "atr.candle"},
         {"from": "feed.out", "to": f"{node_id}.candle"},
         {"from": "ema.value", "to": f"{node_id}.ema"},
         {"from": "atr.value", "to": f"{node_id}.atr"}])


# --------------------------------------------------------------------------- #
# 节点声明层：新事实位与 deterministic **正交**
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize("node_type", ["experience_retrieve", "calibration_retrieve"])
def test_experience_retrieve_nodes_declare_external_state(node_type):
    cost = REGISTRY[node_type].cost
    assert cost.external_state is True
    # 裁决明确保留 deterministic（否掉选项 A）：没有 LLM 调用可回放，翻 False 只是
    # 换一个假话，还会连带改掉记录在案的预设 ratio。
    assert cost.deterministic is True
    assert cost.llm_calls_per_bar == 0


def test_write_only_node_is_not_listed_and_says_why():
    """记录在案的边界：`external_state_nodes` 只列**输出**依赖可变状态的节点。
    experience_write 是这份可变性的来源，但它自己的输出（written）不读库——它污染
    的是后续含检索节点的 run，那些 run 的证书会自己点名检索节点。"""
    assert REGISTRY["experience_write"].cost.external_state is False


def test_pure_compute_nodes_declare_no_external_state():
    for t in ("ema", "atr", "cross_signal", "risk_gate", "knowledge_retrieve"):
        assert REGISTRY[t].cost.external_state is False, t


# --------------------------------------------------------------------------- #
# 证书层
# --------------------------------------------------------------------------- #
def test_certificate_names_the_experience_retrieve_node():
    r = compile_blueprint(_retrieve_graph("experience_retrieve", "exp"))
    assert r.ok, [e.to_dict() for e in r.errors]
    c = r.certificate
    assert c.external_state_nodes == ["exp"]
    # 分数口径一字不动（这是选项 C 的全部要点）：检索仍计为确定性节点。
    assert c.deterministic_ratio == 1.0


def test_certificate_names_the_calibration_retrieve_node():
    r = compile_blueprint(_retrieve_graph("calibration_retrieve", "calib"))
    assert r.ok, [e.to_dict() for e in r.errors]
    assert r.certificate.external_state_nodes == ["calib"]


def test_certificate_is_empty_list_for_a_store_free_graph():
    """诚实零值优于缺键：没有外部状态就是空列表，不是键缺席（UI 免猜）。"""
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    c = compile_blueprint(bp).certificate
    assert c.external_state_nodes == []
    assert c.deterministic_ratio == 1.0


def test_certificate_field_survives_serialization():
    r = compile_blueprint(_retrieve_graph("experience_retrieve", "exp"))
    d = r.certificate.to_dict()
    assert d["external_state_nodes"] == ["exp"]
    assert json.loads(json.dumps(d))["external_state_nodes"] == ["exp"]


@pytest.mark.parametrize("loom_name,expected", [
    ("augur_reflective_v1.loom", ["exp"]),
    ("augur_reflective_v2.loom", ["calib"]),
    ("agent_committee.loom", ["xp"]),
])
def test_shipped_experience_presets_name_their_store_nodes(loom_name, expected):
    """招牌预设（真正会被排行榜/记分卡打分的那些）必须在证书上自报家门。"""
    bp = load_loom_file(REPO / "blueprints" / loom_name)
    r = compile_blueprint(bp)
    assert r.ok, [e.to_dict() for e in r.errors]
    assert r.certificate.external_state_nodes == expected
    # 写节点不在列（边界见 graph/cost.py）
    assert "xp_write" not in r.certificate.external_state_nodes


# --------------------------------------------------------------------------- #
# scorecard：条件化断言，不是改分
# --------------------------------------------------------------------------- #
def _summary(return_pct=10.0):
    return {"net_pnl": return_pct * 100.0, "return_pct": return_pct,
            "max_drawdown": 0.05, "num_trades": 10, "win_rate": 0.5,
            "profit_factor": 1.5, "halted": False, "halt_reason": ""}


def _report(return_pct=10.0):
    return {"summary": _summary(return_pct),
            "equity_curve": [[0, 10_000.0], [60_000, 10_000.0 + return_pct * 100.0]]}


_CLEAN_CERT = {"llm_calls_per_bar": 0, "daily_token_ceiling": 0,
               "worst_latency_class": "fast", "deterministic_ratio": 1.0,
               "external_state_nodes": []}
_STORE_CERT = dict(_CLEAN_CERT, external_state_nodes=["exp"])


def _store_note(card):
    return [n for n in card.notes if "conditioned on the experience store" in n]


def test_scorecard_conditions_the_determinism_claim_on_the_store():
    card = scorecard(_report(10.0), _report(9.0), cost_cert=_STORE_CERT)
    note = _store_note(card)
    assert len(note) == 1, card.notes
    assert "exp" in note[0]
    # 断言被条件化，而不是被推翻：不许再出现"零成本可复算"的无条件说法
    assert "GIVEN that store" in note[0]
    assert "not independently recomputable at zero cost" in note[0]


def test_scorecard_keeps_the_score_untouched_when_the_store_is_named():
    """选项 C 的硬约束：措辞变、分不变（否则整个 gallery 的排序键要重算）。"""
    clean = scorecard(_report(10.0), _report(9.0), cost_cert=_CLEAN_CERT)
    store = scorecard(_report(10.0), _report(9.0), cost_cert=_STORE_CERT)
    assert store.components["determinism"] == clean.components["determinism"] == 100.0
    assert store.composite == clean.composite


def test_scorecard_says_nothing_extra_for_a_store_free_certificate():
    card = scorecard(_report(10.0), _report(9.0), cost_cert=_CLEAN_CERT)
    assert _store_note(card) == []


def test_scorecard_store_note_coexists_with_the_llm_node_count_note():
    """两条 caveat 是不同的事（一条讲基数是节点计数，一条讲复算的前提），
    经验库 + LLM 的招牌图必须两条都说。"""
    cert = dict(_STORE_CERT, llm_calls_per_bar=2, deterministic_ratio=0.8889)
    card = scorecard(_report(10.0), _report(9.0), cost_cert=cert)
    assert len(_store_note(card)) == 1
    assert len([n for n in card.notes if "determinism component" in n]) == 1
