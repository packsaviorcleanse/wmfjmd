"""node_trace 信封（tier-2 ②）：LLM 决策节点的富 trace 统一在 signal.node_trace 下。

形状：``signal["node_trace"] = {"kind": str, "validation": dict|None, "payload": dict}``。

迁移 = **双读，不双写**：新 run 只写 node_trace（旧键 pa_trace/committee_trace/parse
从 signal 上消失）；旧录制不可变、天然带旧键，兼容全在读端（前端 nodeTrace.ts 回退、
ablation veto 扫描双读）。评审依据：pa_trace 经 sizer/risk 浅拷贝已被序列化 6×/棒，
双写会翻倍；顺带让 sizer/risk 的拷贝剥离 trace 键止血下游放大。
"""
import json

import pytest

import alphaloom.nodes  # noqa: F401 触发内置节点注册
from alphaloom.graph.model import NodeSpec
from alphaloom.nodes.registry import create_instance, get_node_def
from alphaloom.runtime.context import RunContext, SimClock
from alphaloom.sandbox.audit import AuditLog


def _ctx(llm=None):
    ctx = RunContext(clock=SimClock(), run_id="t")
    ctx.llm = llm
    ctx.audit = AuditLog()
    return ctx


class _SequencedLLM:
    def __init__(self, contents):
        self._contents = list(contents)
        self.calls = []

    def chat(self, messages, tools=None, temperature=0.2, **params):
        idx = len(self.calls)
        self.calls.append({"messages": messages})
        content = self._contents[min(idx, len(self._contents) - 1)]
        return {"choices": [{"message": {"content": content}}]}


# ---- 注册层声明 ----

def test_nodedefs_declare_trace_kind_and_stages():
    pa = get_node_def("pa_agent")
    assert pa.trace_kind == "pa_two_stage"
    assert pa.stages == ("diagnosis", "decision")
    assert get_node_def("committee").trace_kind == "committee_roles"
    assert get_node_def("llm_analyst").trace_kind == "llm_parse"
    # 非 trace 生产者不声明
    assert get_node_def("position_sizer").trace_kind == ""
    assert get_node_def("risk_gate").trace_kind == ""


def test_api_nodes_exposes_trace_kind(tmp_path):
    """前端解析器按 trace_kind 认权威生产者——注册层声明必须出现在 /api/nodes。"""
    from pathlib import Path
    from fastapi.testclient import TestClient
    from alphaloom.api.app import create_app
    from alphaloom.data.sqlite_source import SQLiteMarketData

    repo = Path(__file__).resolve().parents[2]
    SQLiteMarketData(tmp_path / "demo.sqlite").close()
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=repo / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd")
    rows = TestClient(app).get("/api/nodes").json()
    pa = next(n for n in rows if n["type"] == "pa_agent")
    assert pa["trace_kind"] == "pa_two_stage"
    assert pa["stages"] == ["diagnosis", "decision"]


# ---- committee：带角色标签的信封，旧键消失 ----

_STRAT = {"side": "long", "rationale": "breakout above range", "confidence": 0.8}
_RISK = {"veto": False, "concern": "watch spread", "confidence": 0.7}
_CHAIR = {"side": "long", "rationale": "committee agrees", "confidence": 0.75}
_CANDLE = {"ts": 0, "open": 100, "high": 101, "low": 99, "close": 100, "volume": 1}


def _committee_out(contents, params=None):
    llm = _SequencedLLM(contents)
    node = create_instance(NodeSpec("c", "committee", params or {"atr_mult": 2.0}))
    return node.on_bar(_ctx(llm), {"candle": _CANDLE, "atr": 1.5})["signal"]


def test_committee_emits_labeled_roles_envelope_and_drops_legacy_keys():
    out = _committee_out([json.dumps(_STRAT), json.dumps(_RISK), json.dumps(_CHAIR)])
    assert "committee_trace" not in out and "parse" not in out
    env = out["node_trace"]
    assert env["kind"] == "committee_roles"
    roles = env["payload"]["roles"]
    assert [r["role"] for r in roles] == ["strategist", "risk", "chair"]
    assert roles[0]["side"] == "long" and roles[1]["veto"] is False
    # 干净解析 → validation 存在且 category 为 None（区别于「没校验过」）
    assert env["validation"] == {"category": None, "repairs": []}


def test_committee_veto_and_parse_fail_paths_keep_envelope():
    veto = dict(_RISK, veto=True, concern="chop")
    out = _committee_out([json.dumps(_STRAT), json.dumps(veto), json.dumps(_CHAIR)])
    assert out["side"] == "hold"
    roles = out["node_trace"]["payload"]["roles"]
    assert [r["role"] for r in roles] == ["strategist", "risk", "chair"]

    out2 = _committee_out([json.dumps(_STRAT), "垃圾不是JSON", json.dumps(_CHAIR)])
    assert out2["side"] == "hold"
    env2 = out2["node_trace"]
    assert [r["role"] for r in env2["payload"]["roles"]] == ["strategist"]
    assert env2["validation"]["category"] == "d"     # 坏 JSON 类别照旧记录


def test_committee_skip_risk_officer_labels_two_roles():
    out = _committee_out([json.dumps(_STRAT), json.dumps(_CHAIR)],
                         params={"atr_mult": 2.0, "skip_risk_officer": True})
    roles = out["node_trace"]["payload"]["roles"]
    assert [r["role"] for r in roles] == ["strategist", "chair"]


# ---- llm_analyst：parse 键 → 信封 ----

def test_llm_analyst_envelope_replaces_parse_key():
    llm = _SequencedLLM(['```json\n{"side": "buy", "rationale": "r", "confidence": 0.5}\n```'])
    node = create_instance(NodeSpec("a", "llm_analyst", {}))
    out = node.on_bar(_ctx(llm), {"candle": _CANDLE, "atr": 1.5})["signal"]
    assert out["side"] == "long"                     # 别名归一照旧
    assert "parse" not in out
    env = out["node_trace"]
    assert env["kind"] == "llm_parse"
    assert "text_normalized" in env["validation"]["repairs"]   # 围栏剥离的既有标签
    assert env["payload"] == {}


# ---- 下游剥离：sizer/risk 的拷贝不背 trace ----

_FAT_SIG = {"side": "long", "qty": 0.0, "stop": 95.0, "reason": "r", "rationale": "r",
            "confidence": 0.5, "citations": [],
            "node_trace": {"kind": "pa_two_stage", "validation": None, "payload": {"x": 1}},
            "pa_trace": {"legacy": True}, "committee_trace": [{"side": "long"}],
            "parse": {"category": None, "repairs": []}}
_TRACE_KEYS = ("node_trace", "pa_trace", "committee_trace", "parse")


def test_sizer_strips_trace_keys_without_mutating_input():
    node = create_instance(NodeSpec("s", "position_sizer", {}))
    ctx = _ctx()
    src = dict(_FAT_SIG)
    out = node.on_bar(ctx, {"signal": src, "candle": _CANDLE})["sized"]
    assert not any(k in out for k in _TRACE_KEYS)
    assert out["side"] == "long" and out["qty"] > 0
    assert all(k in src for k in _TRACE_KEYS)        # 生产者的原 signal 分毫未动


def test_risk_gate_strips_trace_keys_without_mutating_input():
    node = create_instance(NodeSpec("r", "risk_gate", {"max_qty": 10.0}))
    src = dict(_FAT_SIG, qty=1.0)
    out = node.on_bar(_ctx(), {"signal": src})["stamped"]
    assert not any(k in out for k in _TRACE_KEYS)
    assert out["risk"]["checked"] is True
    assert all(k in src for k in _TRACE_KEYS)


def test_require_citations_strips_trace_keys():
    """终审补漏：cite_gate 是透传门——不剥的话 committee 蓝图里信封仍被
    cite_gate.in/out + 下游重复录制 ~5×/棒。"""
    node = create_instance(NodeSpec("cg", "require_citations", {}))
    src = dict(_FAT_SIG, citations=["kb.md#1"], qty=1.0)
    out = node.on_bar(_ctx(), {"signal": src, "citations": None})["signal"]
    assert not any(k in out for k in _TRACE_KEYS)
    assert out["side"] == "long"                     # 有引用 → 照常放行
    assert all(k in src for k in _TRACE_KEYS)        # 原件未动


def test_live_sidecar_summary_strips_trace_inside_stamp_wrapper():
    """终审抓的空转：latest_outputs 的端口值是 _unstamp 的 {as_of, value} 包装，
    trace 在 value 里面——对包装层剥离一个键都碰不到。修后侧栏摘要必须无 trace。"""
    import json as _json
    from alphaloom.api.live import _analysis_input_summary
    from alphaloom.brokers.paper import PaperBroker
    from alphaloom.graph.model import loads_loom

    bp = loads_loom(_json.dumps({"id": "s", "name": "s",
                                 "nodes": [{"id": "pa", "type": "pa_agent"}],
                                 "edges": []}))
    latest = {"pa": {"signal": {"as_of": 1, "value": dict(_FAT_SIG)}}}
    summary = _analysis_input_summary(
        candle={"ts": 1, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1},
        recent=[], bp=bp, compiled_order=["pa"], latest_outputs=latest,
        broker=PaperBroker(initial_cash=100.0, fee_rate=0.0))
    blob = _json.dumps(summary, ensure_ascii=False, default=str)
    assert not any(k in blob for k in _TRACE_KEYS)
    assert '"side": "long"' in blob                  # 决策面保留


def test_committee_role_label_survives_model_role_key():
    """终审 minor：模型回复自带 "role" 键不得顶掉权威角色标签（标签后写恒胜）。"""
    strat = dict(_STRAT, role="assistant")
    out = _committee_out([json.dumps(strat), json.dumps(_RISK), json.dumps(_CHAIR)])
    roles = out["node_trace"]["payload"]["roles"]
    assert roles[0]["role"] == "strategist"


# ---- ablation veto 扫描：双读（信封优先，旧键回退） ----

def test_ablation_collector_counts_vetoes_from_envelope_and_legacy():
    from alphaloom.eval.ablation import _ArmCollector

    class _Ev:
        ts_open = 42

    c = _ArmCollector()
    # 新形状：node_trace.payload.roles 里 veto=True
    c.on_pause("sizer", _Ev(), {"signal": {
        "side": "hold",
        "node_trace": {"kind": "committee_roles", "validation": None,
                       "payload": {"roles": [
                           {"role": "strategist", "side": "long"},
                           {"role": "risk", "veto": True, "concern": "x"},
                       ]}}}})
    assert c.veto_bars == {42}

    class _Ev2:
        ts_open = 43

    # 旧录制形状：committee_trace 平铺 list
    c.on_pause("sizer", _Ev2(), {"signal": {
        "side": "hold", "committee_trace": [{"side": "long"}, {"veto": True}]}})
    assert c.veto_bars == {42, 43}


# ---- live progress 边界：扁平透传 + log-and-forward ----

def test_progress_event_passes_unknown_keys_flat_and_never_raises():
    from alphaloom.api.live import _progress_event

    ev = _progress_event({"node_id": "pa", "stage": "decision", "ts": 1,
                          "short_circuited": True})
    assert ev["type"] == "node_progress" and ev["mode"] == "live"
    assert ev["node_id"] == "pa" and ev["stage"] == "decision"
    assert ev["short_circuited"] is True             # 未声明键顶层透传

    # 缺必填键：log-and-forward，绝不 raise（raise 会被 _safe_sink 吞掉 → 桌面冻结）
    bad = _progress_event({"stage": "decision"})
    assert bad["type"] == "node_progress"
    assert "node_id" in bad["malformed"] and "ts" in bad["malformed"]

    ugly = _progress_event("not-a-dict")             # 非 dict 也要活着转发
    assert ugly["type"] == "node_progress" and ugly.get("malformed")
