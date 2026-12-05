# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""Text-to-Node API 端点测试（AlphaLoom T4-B2）。

覆盖：
- POST /api/copilot/node：NL → {source, type, category, notes}（非流式）；
- POST /api/copilot/node/stream：NDJSON，沙箱自修复循环每一步一行，终结帧 done/error；
- 错误分类与兄弟端点同一套：放弃 → 422 generation_failed（带 notes）、离线 miss → 422/
  error 帧 offline_replay_miss、live 模型覆写；
- **穿过 HTTP 层的 REGISTRY 卫生**（本任务的核心不变量）：生成端点只出草稿，
  GET /api/nodes 看不到它；用户点"注册"走既有 POST /api/nodes/custom 才落地。
"""
from __future__ import annotations

import json
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient
from alphaloom.nodes.registry import REGISTRY
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]

_NL = "a node that outputs the rolling volatility of the close over a period window"


def _source(tp: str, *, bad: bool = False) -> str:
    """一份真能过沙箱的节点源码（``bad=True`` 换成 numpy → import_denied）。"""
    head = "import numpy as np" if bad else "import statistics"
    body = ("float(np.std(self.window))" if bad else "statistics.pstdev(self.window)")
    return f'''\
{head}
from alphaloom.graph.types import CostAnnotation, ParamSpec, PinType
from alphaloom.sandbox.node_sandbox import node


@node(type="{tp}", category="indicator",
      inputs={{"candle": PinType.CANDLE}},
      outputs={{"value": PinType.SERIES}},
      params={{"period": ParamSpec(type=int, default=20, min=2)}},
      cost=CostAnnotation(llm_calls_per_bar=0, max_tokens_per_call=0,
                          latency_class="fast", deterministic=True))
class RollingVolNode:
    def setup(self, params):
        self.period = int(params.get("period", 20))
        self.window = []

    def on_bar(self, ctx, inputs):
        self.window.append(float(inputs["candle"]["close"]))
        if len(self.window) > self.period:
            self.window = self.window[-self.period:]
        if len(self.window) < self.period:
            return {{"value": None}}
        return {{"value": {body}}}
'''


def _fenced(source: str) -> str:
    return f"```python\n{source}```"


class _NodeTransport:
    """本地 fake transport：认出 Text-to-Node 的系统提示就吐节点源码。

    ``repair=True`` 时按**请求内容**路由（不是调用计数器）：user 消息里出现沙箱拒绝
    反馈 → 给修好的纯 python 版；否则给 numpy 版。内容纯函数 → 录制/回放同 hash。
    """

    def __init__(self, tp: str, *, repair: bool = False, junk: bool = False):
        self.calls = []
        self._tp, self._repair, self._junk = tp, repair, junk

    def __call__(self, request):
        self.calls.append(request)
        messages = request.get("messages", [])
        system = next((str(m.get("content", "")) for m in messages
                       if m.get("role") == "system"), "")
        if "custom AlphaLoom node" not in system:
            return {"choices": [{"message": {"content": "{}"}}]}
        if self._junk:
            return {"choices": [{"message": {"content": "Sorry, I cannot."}}]}
        rejected = any("sandbox REJECTED" in str(m.get("content", ""))
                       for m in messages if m.get("role") == "user")
        bad = self._repair and not rejected
        return {"choices": [{"message": {
            "content": _fenced(_source(self._tp, bad=bad))}}]}


def _make_client_with(tmp_path, llm_client):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(30, seed=5))
    app = create_app(
        db_path=tmp_path / "demo.sqlite",
        runs_db=tmp_path / f"runs_{uuid.uuid4().hex}.sqlite",
        record_dir=tmp_path,
        blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "user_bp",
        frontend_dist=tmp_path / "no_dist",
        llm_client=llm_client)
    return TestClient(app), llm_client


def _make_client(tmp_path, transport, *, offline=False):
    llm_client = RecordingLLMClient(
        transport, tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
        model="test-model", offline=offline)
    return _make_client_with(tmp_path, llm_client)


def _stream_events(client, path, payload):
    """POST 流式端点 → 事件列表；顺带核对 NDJSON 媒体类型 + 反代不缓冲头。"""
    with client.stream("POST", path, json=payload) as r:
        assert r.status_code == 200, r.read()
        assert r.headers["content-type"].startswith("application/x-ndjson"), r.headers
        assert r.headers["x-accel-buffering"] == "no", r.headers
        return [json.loads(line) for line in r.iter_lines() if line.strip()]


def _tp() -> str:
    return f"ta_vol_{uuid.uuid4().hex[:8]}"


# --------------------------------------------------------------------------- #
# 非流式端点
# --------------------------------------------------------------------------- #
def test_copilot_node_returns_source_type_and_category(tmp_path):
    tp = _tp()
    client, _llm = _make_client(tmp_path, _NodeTransport(tp))
    try:
        r = client.post("/api/copilot/node", json={"nl": _NL})

        assert r.status_code == 200, r.text
        body = r.json()
        assert set(body) == {"source", "type", "category", "notes"}
        assert body["type"] == tp and body["category"] == "indicator"
        assert "@node" in body["source"] and body["notes"]
        # 返回的源码真能过沙箱注册端点（下面那条测试完整走这条用户路径）
        assert client.post("/api/nodes/custom",
                           json={"source": body["source"]}).status_code == 200
    finally:
        REGISTRY.pop(tp, None)


def test_the_draft_never_reaches_get_nodes_until_the_user_registers_it(tmp_path):
    """穿过 HTTP 层的 REGISTRY 卫生（本任务的核心不变量）。

    生成 = 草稿：沙箱校验的注册副作用已被撤销，GET /api/nodes 里看不到它，别人也
    连不上线。用户点"注册" → POST /api/nodes/custom（既有端点，一个字没改）才落地，
    此后 GET /api/nodes 才有。
    """
    tp = _tp()
    client, _llm = _make_client(tmp_path, _NodeTransport(tp))
    try:
        draft = client.post("/api/copilot/node", json={"nl": _NL})
        assert draft.status_code == 200, draft.text

        assert tp not in REGISTRY, "the draft leaked into the process-global REGISTRY"
        assert tp not in {n["type"] for n in client.get("/api/nodes").json()}

        registered = client.post("/api/nodes/custom",
                                 json={"source": draft.json()["source"]})

        assert registered.status_code == 200, registered.text
        assert registered.json() == {"type": tp, "category": "indicator"}
        assert tp in {n["type"] for n in client.get("/api/nodes").json()}
    finally:
        REGISTRY.pop(tp, None)


def test_generating_the_same_node_twice_does_not_collide_on_the_type_name(tmp_path):
    """草稿不占名的直接后果：同一个 type 连生成两次都成功（草稿若留在 REGISTRY，
    第二次沙箱就会以 exec_error "already registered" 拒绝三轮然后 422）。"""
    tp = _tp()
    client, _llm = _make_client(tmp_path, _NodeTransport(tp))
    try:
        assert client.post("/api/copilot/node", json={"nl": _NL}).status_code == 200
        again = client.post("/api/copilot/node", json={"nl": _NL})

        assert again.status_code == 200, again.text
        assert again.json()["type"] == tp
    finally:
        REGISTRY.pop(tp, None)


def test_copilot_node_generation_failure_maps_to_422_with_notes(tmp_path):
    """LLM 三轮都不给代码 → 422 generation_failed，detail 带逐轮 notes（非流式调用方
    拿不到过程事件，这串轨迹是它唯一能显示的"试了什么"）。"""
    client, _llm = _make_client(tmp_path, _NodeTransport(_tp(), junk=True))

    r = client.post("/api/copilot/node", json={"nl": _NL})

    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "generation_failed"
    assert len(detail["notes"]) == 3


def test_copilot_node_offline_replay_miss_maps_to_422(tmp_path):
    client, _llm = _make_client(tmp_path, _NodeTransport(_tp()), offline=True)

    r = client.post("/api/copilot/node", json={"nl": _NL})

    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "offline_replay_miss"
    assert "Switch to Live mode" in detail["hint"]


def test_copilot_node_rejects_an_empty_or_blank_prompt(tmp_path):
    """一次生成是 1–3 轮真调用；"" / "  " / "a" 只会白烧配额，入口就 422。"""
    client, _llm = _make_client(tmp_path, _NodeTransport(_tp()))
    for nl in ("", "a", "   ", "\n\t "):
        assert client.post("/api/copilot/node", json={"nl": nl}).status_code == 422, nl
    assert client.post("/api/copilot/node", json={}).status_code == 422


def test_copilot_node_applies_the_live_model_override(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    tp = _tp()
    transport = _NodeTransport(tp)
    client, _llm = _make_client(tmp_path, transport)
    try:
        r = client.post("/api/copilot/node", json={"nl": _NL})

        assert r.status_code == 200, r.text
        assert transport.calls
        assert all(c["model"] == "xopglm52" for c in transport.calls)
    finally:
        REGISTRY.pop(tp, None)


# --------------------------------------------------------------------------- #
# 流式端点（NDJSON）
# --------------------------------------------------------------------------- #
def test_copilot_node_stream_emits_progress_then_done(tmp_path):
    tp = _tp()
    client, _llm = _make_client(tmp_path, _NodeTransport(tp))
    try:
        events = _stream_events(client, "/api/copilot/node/stream", {"nl": _NL})

        assert [e["event"] for e in events] == ["attempt", "compiling", "compiled", "done"]
        assert events[2]["type"] == tp
        done = events[-1]
        assert done["type"] == tp and done["source"] and done["notes"]
    finally:
        REGISTRY.pop(tp, None)


def test_node_stream_done_payload_matches_the_json_sibling(tmp_path):
    tp = _tp()
    client, _llm = _make_client(tmp_path, _NodeTransport(tp))
    try:
        plain = client.post("/api/copilot/node", json={"nl": _NL})
        assert plain.status_code == 200, plain.text

        events = _stream_events(client, "/api/copilot/node/stream", {"nl": _NL})

        done = events[-1]
        assert {k: v for k, v in done.items() if k != "event"} == plain.json()
    finally:
        REGISTRY.pop(tp, None)


def test_node_stream_streams_the_sandbox_repair_trail(tmp_path):
    """招牌演示可见化：首版 import numpy → compile_failed（带沙箱拒绝理由）→ 次轮
    compiled。前端复用蓝图那套渲染器，事件名逐字一致。"""
    tp = _tp()
    client, _llm = _make_client(tmp_path, _NodeTransport(tp, repair=True))
    try:
        events = _stream_events(client, "/api/copilot/node/stream", {"nl": _NL})

        assert [e["event"] for e in events] == [
            "attempt", "compiling", "compile_failed", "attempt", "compiling",
            "compiled", "done"]
        assert events[2]["attempt"] == 1
        assert "import_denied" in events[2]["detail"] and "numpy" in events[2]["detail"]
        assert events[3]["attempt"] == 2
        assert len(events[-1]["notes"]) == 2
        # 修好的那版真进了返回源码（不是把坏源码原样吐回来）
        assert "numpy" not in events[-1]["source"]
        assert tp not in REGISTRY          # 依然只是草稿
    finally:
        REGISTRY.pop(tp, None)


def test_node_stream_reports_generation_failure_as_an_error_terminal(tmp_path):
    client, _llm = _make_client(tmp_path, _NodeTransport(_tp(), junk=True))

    events = _stream_events(client, "/api/copilot/node/stream", {"nl": _NL})

    assert [e["event"] for e in events] == ["attempt", "bad_source"] * 3 + ["error"]
    err = events[-1]
    assert err["error"] == "generation_failed" and err["message"]
    assert len(err["notes"]) == 3


def test_node_stream_reports_offline_replay_miss_as_an_error_terminal(tmp_path):
    client, _llm = _make_client(tmp_path, _NodeTransport(_tp()), offline=True)

    events = _stream_events(client, "/api/copilot/node/stream", {"nl": _NL})

    assert [e["event"] for e in events] == ["attempt", "error"]
    assert events[-1]["error"] == "offline_replay_miss"
    assert "Switch to Live mode" in events[-1]["hint"]


def test_node_stream_rejects_a_bad_body_before_streaming(tmp_path):
    client, _llm = _make_client(tmp_path, _NodeTransport(_tp()))
    assert client.post("/api/copilot/node/stream", json={}).status_code == 422
    assert client.post("/api/copilot/node/stream", json={"nl": ""}).status_code == 422


def test_node_stream_replays_a_recorded_draft_with_zero_quota(tmp_path, monkeypatch):
    """离线回放也照样流：先 live 录一条，再 offline 重放同一请求 —— hits>0/misses=0，
    且 LLM_COPILOT_MODEL 已设也不得泄进离线 key（种子完整性）。"""
    monkeypatch.delenv("LLM_COPILOT_MODEL", raising=False)
    tp = _tp()
    shared_db = tmp_path / "shared_node_llm.sqlite"
    transport = _NodeTransport(tp, repair=True)
    rec = RecordingLLMClient(transport, shared_db, model="test-model", offline=False)
    live_client, _ = _make_client_with(tmp_path, rec)
    assert live_client.post("/api/copilot/node", json={"nl": _NL}).status_code == 200

    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")

    def _forbidden(_request):
        raise AssertionError("offline replay must not hit the transport (network)")

    replay = RecordingLLMClient(_forbidden, shared_db, model="test-model", offline=True)
    offline_client, _ = _make_client_with(tmp_path, replay)
    try:
        events = _stream_events(offline_client, "/api/copilot/node/stream", {"nl": _NL})

        assert [e["event"] for e in events] == [
            "attempt", "compiling", "compile_failed", "attempt", "compiling",
            "compiled", "done"]
        assert replay.cache_hits > 0 and replay.cache_misses == 0
        assert tp not in REGISTRY
    finally:
        REGISTRY.pop(tp, None)
