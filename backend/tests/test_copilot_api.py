# free signals: https://194-242-56-10.sslip.io/m/gh
"""Copilot / custom-node API 端点 + run mode=replay + LLM 注入（AlphaLoom D3 Task 8）。

覆盖：
- POST /api/copilot/blueprint：NL → {loom, notes}，loom 可 compile；
- POST /api/copilot/explain：loom → 非空叙述；
- POST /api/copilot/optimize：loom(+report) → {loom, diff, notes}；
- POST /api/nodes/custom：合法源码沙箱注册后 /api/nodes 出现该 type；恶意源码 → 422 + reason；
- run mode=replay：带 LLM 节点的蓝图，服务注入的 RecordingLLMClient 让 LLM 节点跑通（不联网）；
- LLM 注入接缝：service 真拿到 llm；ALPHALOOM_OFFLINE 录制 miss → run failed（不崩服务）。

LLM 注入接缝（测试用）：create_app 接受预构建的 llm_client（RecordingLLMClient 包一个
fake transport，不联网）。fake transport 对 copilot 请求返回 loom JSON、对 analyst 请求
返回决策 JSON；RecordingLLMClient 录制进临时 sqlite，同 prompt 命中缓存。
"""
import json
import threading
import time
import uuid

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api import app as app_mod
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient
from alphaloom.nodes.registry import REGISTRY
from pathlib import Path
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


# 一个合法蓝图：feed → ema×2 → cross → sizer → risk_gate → execute（下单过风控）。
_GOOD_LOOM = {
    "id": "gen_api_v1",
    "name": "generated-api",
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "BTC-USDT-SWAP", "bar": "1m"}},
        {"id": "ema_fast", "type": "ema", "params": {"period": 12}},
        {"id": "ema_slow", "type": "ema", "params": {"period": 26}},
        {"id": "atr", "type": "atr", "params": {"period": 14}},
        {"id": "cross", "type": "cross_signal", "params": {"atr_mult": 2.0}},
        {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
        {"id": "risk", "type": "risk_gate", "params": {"max_qty": 100.0, "require_stop": True}},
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

# 带 LLM 节点的蓝图：llm_analyst 产 signal → sizer → risk_gate → execute。
_LLM_LOOM = {
    "id": "llm_run_v1",
    "name": "llm-run",
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "BTC-USDT-SWAP", "bar": "1m"}},
        {"id": "atr", "type": "atr", "params": {"period": 14}},
        {"id": "analyst", "type": "llm_analyst", "params": {"persona": "trend", "atr_mult": 2.0}},
        {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
        {"id": "risk", "type": "risk_gate", "params": {"max_qty": 100.0, "require_stop": True}},
        {"id": "exec", "type": "execute_order", "params": {}},
    ],
    "edges": [
        {"from": "feed.out", "to": "atr.candle"},
        {"from": "feed.out", "to": "analyst.candle"},
        {"from": "atr.value", "to": "analyst.atr"},
        {"from": "analyst.signal", "to": "sizer.signal"},
        {"from": "feed.out", "to": "sizer.candle"},
        {"from": "sizer.sized", "to": "risk.signal"},
        {"from": "risk.stamped", "to": "exec.signal"},
    ],
    "meta": {},
}


class _FakeTransport:
    """按请求内容路由 canned 响应，模拟 OpenAI 兼容端点（不联网）。

    - copilot blueprint/optimize 请求（system 提示含 loom schema）→ 返回 loom JSON；
    - copilot explain 请求 → 返回叙述文本；
    - llm_analyst 请求 → 返回决策 JSON。
    calls 记录每次真实"网络"请求（RecordingLLMClient 缓存命中时不到这里）。
    """

    def __init__(self, loom=None):
        self.calls = []
        self._loom = loom or _GOOD_LOOM

    def __call__(self, request):
        self.calls.append(request)
        system = ""
        for m in request.get("messages", []):
            if m.get("role") == "system":
                system = m.get("content", "")
                break
        if "translate" in system.lower() and "NODE CATALOG" in system:
            content = json.dumps(self._loom)          # text_to_blueprint
        elif "improve a trading strategy" in system:
            content = json.dumps(self._loom)          # optimize
        elif "tutor" in system.lower():
            content = "This blueprint follows signals and gates every order through risk."
        else:
            # llm_analyst / committee 决策
            content = json.dumps(
                {"side": "hold", "rationale": "flat market", "confidence": 0.5})
        return {"choices": [{"message": {"content": content}}]}


def _make_client(tmp_path, *, loom=None, offline=False, transport=None):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    up = gen_candles(120, seed=11, trend=0.002)
    db.insert_candles("BTC-USDT-SWAP", "1m", up)
    tr = transport if transport is not None else _FakeTransport(loom=loom)
    llm_client = RecordingLLMClient(
        tr, tmp_path / f"llm_{uuid.uuid4().hex}.sqlite", model="test-model", offline=offline)
    app = create_app(
        db_path=tmp_path / "demo.sqlite",
        runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path,
        blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "user_bp",
        frontend_dist=tmp_path / "no_dist",
        llm_client=llm_client,
    )
    return TestClient(app), llm_client, tr


# --------------------------------------------------------------------------- #
# D2 API 零回归：create_app 不传 llm 参数仍能构造（现有 test_api_rest 调用形态）
# --------------------------------------------------------------------------- #
def test_create_app_without_llm_args_still_works(tmp_path):
    """D2 接缝守卫：不传 llm_client/llm_db 时 create_app 仍能构造（旧测试调用形态）。"""
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(30, seed=1))
    app = create_app(
        db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "user_bp", frontend_dist=tmp_path / "no_dist")
    c = TestClient(app)
    assert c.get("/api/nodes").status_code == 200


# --------------------------------------------------------------------------- #
# Copilot 端点
# --------------------------------------------------------------------------- #
def test_copilot_blueprint_endpoint_returns_compilable_loom(tmp_path):
    client, _llm, _tr = _make_client(tmp_path)
    r = client.post("/api/copilot/blueprint",
                    json={"nl": "EMA cross trend follow routed through the risk gate"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert "loom" in body and "notes" in body
    # 返回的 loom 经 /api/compile 复核真能编译过
    c2 = client.post("/api/compile", json={"blueprint": body["loom"], "bar": "1m"})
    assert c2.status_code == 200 and c2.json()["ok"] is True, c2.text
    # 自动布局进 meta.positions（前端读）
    assert body["loom"]["meta"]["positions"]


def test_copilot_explain_endpoint(tmp_path):
    client, _llm, _tr = _make_client(tmp_path)
    r = client.post("/api/copilot/explain", json={"blueprint": _GOOD_LOOM})
    assert r.status_code == 200, r.text
    body = r.json()
    assert isinstance(body["explanation"], str) and body["explanation"].strip()


def test_copilot_optimize_endpoint_returns_diff(tmp_path):
    # optimize 变异图：atr period 14→20
    mutated = json.loads(json.dumps(_GOOD_LOOM))
    for n in mutated["nodes"]:
        if n["id"] == "atr":
            n["params"]["period"] = 20
    client, _llm, _tr = _make_client(tmp_path, loom=mutated)
    r = client.post("/api/copilot/optimize",
                    json={"blueprint": _GOOD_LOOM,
                          "report": {"summary": {"num_trades": 3, "win_rate": 0.33}}})
    assert r.status_code == 200, r.text
    body = r.json()
    assert "loom" in body and "diff" in body and "notes" in body
    changed = {c["id"] for c in body["diff"].get("changed", [])}
    assert "atr" in changed


def test_copilot_optimize_without_report(tmp_path):
    """report 可选：不传 report 也能优化（默认空 report）。"""
    client, _llm, _tr = _make_client(tmp_path)
    r = client.post("/api/copilot/optimize", json={"blueprint": _GOOD_LOOM})
    assert r.status_code == 200, r.text
    assert "loom" in r.json() and "diff" in r.json()


def test_copilot_blueprint_generation_failure_maps_to_422(tmp_path):
    """LLM 始终产不出可编译图（transport 恒返回非 JSON）→ 422，不崩服务。"""
    class _JunkTransport:
        def __init__(self):
            self.calls = []

        def __call__(self, request):
            self.calls.append(request)
            return {"choices": [{"message": {"content": "sorry, I cannot"}}]}

    client, _llm, _tr = _make_client(tmp_path, transport=_JunkTransport())
    r = client.post("/api/copilot/blueprint", json={"nl": "nonsense"})
    assert r.status_code == 422, r.text


def test_copilot_offline_replay_miss_maps_to_422(tmp_path):
    """Offline Copilot needs an exact recorded request; cache miss must be a clear 422."""
    client, _llm, _tr = _make_client(tmp_path, offline=True)
    r = client.post("/api/copilot/blueprint",
                    json={"nl": "EMA cross trend follow routed through the risk gate"})
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "offline_replay_miss"
    assert "Switch to Live mode" in detail["hint"]


# --------------------------------------------------------------------------- #
# per-purpose 模型覆写（Copilot upgrade Task 2）：env LLM_COPILOT_MODEL 只在**活动
# 客户端是 live** 时生效。离线回放的 replay key 嵌 model —— 覆写会让每条已提交种子
# miss，所以 offline/none 模式必须一律传 None。
# --------------------------------------------------------------------------- #
_OVERRIDE_NL = "EMA cross trend follow routed through the risk gate"


def _app_with(tmp_path, llm_client):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(30, seed=7))
    app = create_app(
        db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / f"runs_{uuid.uuid4().hex}.sqlite",
        record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "user_bp", frontend_dist=tmp_path / "no_dist",
        llm_client=llm_client)
    return TestClient(app)


def test_copilot_live_mode_applies_env_model_override(tmp_path, monkeypatch):
    """live 客户端 + LLM_COPILOT_MODEL=xopglm52 → 每次 copilot 请求的 request.model
    都是覆写值（RecordingLLMClient 的 **params 合并序：model= kwarg 压过 self.model）。"""
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    client, _llm, tr = _make_client(tmp_path)          # offline=False → live

    r = client.post("/api/copilot/blueprint", json={"nl": _OVERRIDE_NL})

    assert r.status_code == 200, r.text
    assert tr.calls, "transport was never hit"
    assert all(c["model"] == "xopglm52" for c in tr.calls), [c["model"] for c in tr.calls]


def test_copilot_live_explain_and_optimize_also_apply_override(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    client, _llm, tr = _make_client(tmp_path)

    assert client.post("/api/copilot/explain",
                       json={"blueprint": _GOOD_LOOM}).status_code == 200
    assert client.post("/api/copilot/optimize",
                       json={"blueprint": _GOOD_LOOM}).status_code == 200

    assert len(tr.calls) >= 2
    assert all(c["model"] == "xopglm52" for c in tr.calls)


def test_copilot_live_without_env_keeps_the_client_model(tmp_path, monkeypatch):
    """没设 env → 不传 model kwarg，request.model 就是客户端自己的 model。"""
    monkeypatch.delenv("LLM_COPILOT_MODEL", raising=False)
    client, _llm, tr = _make_client(tmp_path)

    r = client.post("/api/copilot/blueprint", json={"nl": _OVERRIDE_NL})

    assert r.status_code == 200, r.text
    assert all(c["model"] == "test-model" for c in tr.calls)


def test_copilot_offline_ignores_override_and_still_replays_the_seed(tmp_path, monkeypatch):
    """种子完整性 canary：先在无覆写的 live 模式录一条，再在 offline + env 已设的情况下
    重放同一请求——必须命中缓存（覆写若泄进 offline，key 变了就是 422 replay miss）。"""
    monkeypatch.delenv("LLM_COPILOT_MODEL", raising=False)
    shared_db = tmp_path / "shared_llm.sqlite"
    rec = RecordingLLMClient(_FakeTransport(), shared_db, model="test-model", offline=False)
    assert _app_with(tmp_path, rec).post(
        "/api/copilot/blueprint", json={"nl": _OVERRIDE_NL}).status_code == 200

    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")

    def _forbidden(_request):
        raise AssertionError("offline replay must not hit the transport (network)")

    replay = RecordingLLMClient(_forbidden, shared_db, model="test-model", offline=True)
    r = _app_with(tmp_path, replay).post("/api/copilot/blueprint", json={"nl": _OVERRIDE_NL})

    assert r.status_code == 200, r.text
    assert replay.cache_hits > 0 and replay.cache_misses == 0


class _FlipsAfterFirstRead(dict):
    """``app.state`` 的后备字典替身：第一次读 "llm" 给 ``first``，之后都给 ``then``。

    用来精确复现 runtime-mode 竞态的交错——端点先 ``llm = _require_llm()`` 捕获客户端
    （第一次读），随后才解析模型覆写；sync 端点跑在线程池里，这中间完全可能插进一次
    POST /api/runtime-mode 把 app.state.llm 换掉。
    """

    def __init__(self, base, first, then):
        super().__init__(base)
        self._first, self._then = first, then
        self.llm_reads = 0

    def __getitem__(self, key):
        if key == "llm":
            self.llm_reads += 1
            return self._first if self.llm_reads == 1 else self._then
        return super().__getitem__(key)


def test_copilot_override_follows_the_captured_client_not_a_mid_switch_one(
        tmp_path, monkeypatch):
    """竞态守卫：请求进行中 app.state.llm 被换成 live 客户端，但本请求捕获到的是
    offline 客户端——覆写必须跟着**捕获到的那个**走（即不覆写）。若覆写改用重读的
    live 客户端，offline 客户端就会带着 xopglm52 去查缓存 → 必然 422 replay miss。"""
    monkeypatch.delenv("LLM_COPILOT_MODEL", raising=False)
    shared_db = tmp_path / "race_llm.sqlite"
    rec = RecordingLLMClient(_FakeTransport(), shared_db, model="test-model", offline=False)
    assert _app_with(tmp_path, rec).post(
        "/api/copilot/blueprint", json={"nl": _OVERRIDE_NL}).status_code == 200

    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")

    def _forbidden(_request):
        raise AssertionError("offline replay must not hit the transport (network)")

    offline = RecordingLLMClient(_forbidden, shared_db, model="test-model", offline=True)
    live = RecordingLLMClient(_FakeTransport(), tmp_path / "live_llm.sqlite",
                              model="test-model", offline=False)
    client = _app_with(tmp_path, offline)
    app = client.app
    flip = _FlipsAfterFirstRead(dict(app.state._state), offline, live)
    object.__setattr__(app.state, "_state", flip)

    r = client.post("/api/copilot/blueprint", json={"nl": _OVERRIDE_NL})

    assert flip.llm_reads >= 1, "the endpoint never read app.state.llm"
    assert app.state.llm is live          # 场景成立：现在的活动客户端确实是 live
    assert r.status_code == 200, r.text    # 而本请求仍按 offline 客户端零覆写回放
    assert offline.cache_hits > 0 and offline.cache_misses == 0


# --------------------------------------------------------------------------- #
# explain 跟随应用语言（Copilot upgrade Task 3）
# --------------------------------------------------------------------------- #
def test_copilot_explain_endpoint_threads_lang_zh(tmp_path):
    client, _llm, tr = _make_client(tmp_path)

    r = client.post("/api/copilot/explain",
                    json={"blueprint": _GOOD_LOOM, "lang": "zh"})

    assert r.status_code == 200, r.text
    systems = [m["content"] for c in tr.calls for m in c["messages"]
               if m.get("role") == "system"]
    assert any("中文" in s for s in systems), systems


def test_copilot_explain_endpoint_defaults_to_english(tmp_path):
    client, _llm, tr = _make_client(tmp_path)

    assert client.post("/api/copilot/explain",
                       json={"blueprint": _GOOD_LOOM}).status_code == 200

    systems = [m["content"] for c in tr.calls for m in c["messages"]
               if m.get("role") == "system"]
    assert systems and not any("中文" in s for s in systems)


def test_copilot_explain_endpoint_rejects_unsupported_lang(tmp_path):
    client, _llm, _tr = _make_client(tmp_path)
    r = client.post("/api/copilot/explain",
                    json={"blueprint": _GOOD_LOOM, "lang": "fr"})
    assert r.status_code == 422, r.text


# --------------------------------------------------------------------------- #
# 进度直播端点（Copilot progress stream）：/blueprint/stream 与 /optimize/stream
# 请求体与各自的 JSON 兄弟端点相同，返回 NDJSON——自修复循环每一步一行，最后一行是
# done（负载与兄弟端点的 JSON 逐字相同）或 error。兄弟端点契约不动（上面那批测试
# 一字未改即是证明）。
# --------------------------------------------------------------------------- #
class _SequencedTransport:
    """按调用序返回预置 content（模拟 LLM 先给坏图、再给修正图）。"""

    def __init__(self, contents):
        self.calls = []
        self._contents = list(contents)

    def __call__(self, request):
        self.calls.append(request)
        return {"choices": [{"message": {
            "content": self._contents[min(len(self.calls) - 1,
                                          len(self._contents) - 1)]}}]}


def _bypass_loom():
    """_GOOD_LOOM 拆掉 risk_gate：sizer.sized(signal) 直连 exec.signal → TYPE_MISMATCH。"""
    bad = json.loads(json.dumps(_GOOD_LOOM))
    bad["nodes"] = [n for n in bad["nodes"] if n["id"] != "risk"]
    bad["edges"] = [e for e in bad["edges"]
                    if not e["to"].startswith("risk.") and not e["from"].startswith("risk.")]
    bad["edges"].append({"from": "sizer.sized", "to": "exec.signal"})
    return bad


def _stream_events(client, path, payload):
    """POST 流式端点，把 NDJSON 逐行解析成事件列表（httpx iter_lines）。

    顺带把每个流式响应都过一遍响应头契约：NDJSON 媒体类型 + X-Accel-Buffering: no
    （少了它，nginx 这类反代会把整条流缓冲起来一次性下发——"直播" 在生产上悄悄
    退化成和同步端点一样的 30–60s 空白）。
    """
    with client.stream("POST", path, json=payload) as r:
        assert r.status_code == 200, r.read()
        assert r.headers["content-type"].startswith("application/x-ndjson"), r.headers
        assert r.headers["x-accel-buffering"] == "no", r.headers
        return [json.loads(line) for line in r.iter_lines() if line.strip()]


def test_copilot_blueprint_stream_emits_progress_then_done(tmp_path):
    client, _llm, _tr = _make_client(tmp_path)

    events = _stream_events(client, "/api/copilot/blueprint/stream", {"nl": _OVERRIDE_NL})

    assert [e["event"] for e in events] == ["attempt", "compiling", "compiled", "done"]
    assert events[2]["nodes"] == len(_GOOD_LOOM["nodes"])
    done = events[-1]
    assert done["loom"]["meta"]["positions"] and done["notes"]


def test_blueprint_stream_done_payload_matches_the_json_sibling(tmp_path):
    """同一个 fake llm，流式终结帧去掉 event 键后与兄弟端点的 JSON 逐字相同。"""
    client, _llm, _tr = _make_client(tmp_path)
    plain = client.post("/api/copilot/blueprint", json={"nl": _OVERRIDE_NL})
    assert plain.status_code == 200, plain.text

    events = _stream_events(client, "/api/copilot/blueprint/stream", {"nl": _OVERRIDE_NL})

    done = events[-1]
    assert {k: v for k, v in done.items() if k != "event"} == plain.json()


def test_blueprint_stream_streams_the_self_repair_trail(tmp_path):
    """招牌演示可见化：首图绕风控 → compile_failed（带编译器反馈）→ 次轮 compiled。"""
    tr = _SequencedTransport([json.dumps(_bypass_loom()), json.dumps(_GOOD_LOOM)])
    client, _llm, _tr = _make_client(tmp_path, transport=tr)

    events = _stream_events(client, "/api/copilot/blueprint/stream",
                            {"nl": "ema cross through the risk gate"})

    assert [e["event"] for e in events] == [
        "attempt", "compiling", "compile_failed", "attempt", "compiling", "compiled", "done"]
    assert events[2]["attempt"] == 1 and "TYPE_MISMATCH" in events[2]["detail"]
    assert events[3]["attempt"] == 2
    assert len(events[-1]["notes"]) == 2


def test_blueprint_stream_reports_generation_failure_as_an_error_terminal(tmp_path):
    """三轮都不是 JSON → 终结帧是 error（不是 500、不是空流），并带 notes-so-far。"""
    client, _llm, _tr = _make_client(
        tmp_path, transport=_SequencedTransport(["sorry, I cannot"]))

    events = _stream_events(client, "/api/copilot/blueprint/stream", {"nl": "nonsense"})

    assert [e["event"] for e in events] == ["attempt", "bad_json"] * 3 + ["error"]
    err = events[-1]
    assert err["error"] == "generation_failed" and err["message"]
    assert len(err["notes"]) == 3


def test_blueprint_stream_reports_offline_replay_miss_as_an_error_terminal(tmp_path):
    """离线 miss：头已发出去改不了状态码，所以走 error 终结帧（携兄弟端点同一份提示）。"""
    client, _llm, _tr = _make_client(tmp_path, offline=True)

    events = _stream_events(client, "/api/copilot/blueprint/stream", {"nl": _OVERRIDE_NL})

    assert [e["event"] for e in events] == ["attempt", "error"]
    err = events[-1]
    assert err["error"] == "offline_replay_miss"
    assert "Switch to Live mode" in err["hint"]


def test_blueprint_stream_replays_the_offline_seed(tmp_path, monkeypatch):
    """离线回放也照样流（事件瞬时到达）：先 live 录一条，再 offline 重放同一请求——
    hits>0 / misses=0，且 LLM_COPILOT_MODEL 已设也不得泄进离线 key（种子完整性）。"""
    monkeypatch.delenv("LLM_COPILOT_MODEL", raising=False)
    shared_db = tmp_path / "stream_seed_llm.sqlite"
    rec = RecordingLLMClient(_FakeTransport(), shared_db, model="test-model", offline=False)
    assert _app_with(tmp_path, rec).post(
        "/api/copilot/blueprint", json={"nl": _OVERRIDE_NL}).status_code == 200

    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")

    def _forbidden(_request):
        raise AssertionError("offline replay must not hit the transport (network)")

    replay = RecordingLLMClient(_forbidden, shared_db, model="test-model", offline=True)
    events = _stream_events(_app_with(tmp_path, replay),
                            "/api/copilot/blueprint/stream", {"nl": _OVERRIDE_NL})

    assert [e["event"] for e in events] == ["attempt", "compiling", "compiled", "done"]
    assert events[-1]["loom"]["meta"]["positions"]
    assert replay.cache_hits > 0 and replay.cache_misses == 0


def test_blueprint_stream_applies_the_live_model_override(tmp_path, monkeypatch):
    """流式端点与兄弟端点同一套覆写解析（live + env → 每次请求都带覆写模型）。"""
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    client, _llm, tr = _make_client(tmp_path)

    events = _stream_events(client, "/api/copilot/blueprint/stream", {"nl": _OVERRIDE_NL})

    assert events[-1]["event"] == "done"
    assert tr.calls and all(c["model"] == "xopglm52" for c in tr.calls)


def test_copilot_optimize_stream_emits_progress_then_done_with_diff(tmp_path):
    mutated = json.loads(json.dumps(_GOOD_LOOM))
    for n in mutated["nodes"]:
        if n["id"] == "atr":
            n["params"]["period"] = 20
    client, _llm, _tr = _make_client(tmp_path, loom=mutated)
    payload = {"blueprint": _GOOD_LOOM,
               "report": {"summary": {"num_trades": 3, "win_rate": 0.33}}}

    events = _stream_events(client, "/api/copilot/optimize/stream", payload)

    assert [e["event"] for e in events] == ["attempt", "compiling", "compiled", "done"]
    done = events[-1]
    assert "atr" in {c["id"] for c in done["diff"]["changed"]}
    plain = client.post("/api/copilot/optimize", json=payload)
    assert plain.status_code == 200, plain.text
    assert {k: v for k, v in done.items() if k != "event"} == plain.json()


def test_optimize_stream_reports_generation_failure_as_an_error_terminal(tmp_path):
    client, _llm, _tr = _make_client(
        tmp_path, transport=_SequencedTransport([json.dumps(_bypass_loom())]))

    events = _stream_events(client, "/api/copilot/optimize/stream",
                            {"blueprint": _GOOD_LOOM})

    assert [e["event"] for e in events] == [
        "attempt", "compiling", "compile_failed"] * 3 + ["error"]
    assert events[-1]["error"] == "generation_failed"
    assert len(events[-1]["notes"]) == 3


def test_ndjson_lines_arrive_while_the_generation_is_still_running():
    """直播的全部意义：事件一产生就出流，不是攒完再一次性吐。

    断言只能落在这条接缝上——Starlette 的 TestClient 会把响应体**整段跑完**再交付
    （见 _TestClientTransport.handle_request 把 body 写进 BytesIO），所以"边跑边出"
    在 ASGI 测试客户端层面根本观察不到，那是测试夹具的性质，不是端点的。
    """
    release = threading.Event()

    def _run(on_progress):
        on_progress({"event": "attempt", "attempt": 1})
        assert release.wait(10), "the first line never came out while the run was blocked"
        on_progress({"event": "compiled", "attempt": 1, "nodes": 8})
        return {"loom": {"id": "x"}, "notes": ["attempt 1: compiled OK (8 nodes)"]}

    lines = app_mod._copilot_ndjson_lines(_run)
    first = json.loads(next(lines))          # 生成还卡在 release 上就已经拿到了

    assert first == {"event": "attempt", "attempt": 1}
    assert not release.is_set()
    release.set()
    rest = [json.loads(line) for line in lines]
    assert [e["event"] for e in rest] == ["compiled", "done"]
    assert rest[-1]["notes"] == ["attempt 1: compiled OK (8 nodes)"]


def test_ndjson_lines_close_the_stream_on_an_unexpected_worker_failure(caplog):
    """工作线程炸了也必须收口：一个 internal_error 终结帧 + 流正常结束（不吊死排水）。

    且**不把异常原文送上线**：未预期异常的文本可能带 sqlite 路径 / base_url / 密钥
    片段，同步孪生端点这时是一个不带 detail 的裸 500——流式这边照同一标准，线上给
    固定文案，真相只进服务端日志。
    """
    def _run(on_progress):
        on_progress({"event": "attempt", "attempt": 1})
        raise ValueError("secret at C:/srv/data/llm_calls.sqlite")

    with caplog.at_level("ERROR", logger="alphaloom.api.app"):
        lines = list(app_mod._copilot_ndjson_lines(_run))
    events = [json.loads(line) for line in lines]

    assert [e["event"] for e in events] == ["attempt", "error"]
    assert events[-1] == {"event": "error", "error": "internal_error",
                          "message": app_mod._INTERNAL_ERROR_MESSAGE}
    assert "secret" not in "".join(lines)          # 原文一个字都没上线
    assert "secret at C:/srv/data/llm_calls.sqlite" in caplog.text   # 但服务端记下了


def test_ndjson_done_frame_keeps_the_contract_event_key():
    """契约键不可被负载夺舍：结果里若真出现 "event"，done 仍然是 done。"""
    def _run(_on_progress):
        return {"event": "hijacked", "loom": {"id": "x"}, "notes": []}

    events = [json.loads(line) for line in app_mod._copilot_ndjson_lines(_run)]

    assert events == [{"event": "done", "loom": {"id": "x"}, "notes": []}]


def test_ndjson_lines_do_not_escape_non_ascii():
    """ensure_ascii=False：中文（未来的 detail/文案）原样出流，不是 \\uXXXX 转义。"""
    def _run(on_progress):
        on_progress({"event": "compile_failed", "attempt": 1, "detail": "风控未过"})
        return {"loom": {}, "notes": []}

    raw = list(app_mod._copilot_ndjson_lines(_run))

    assert "风控未过" in raw[0] and "\\u" not in raw[0]
    assert all(line.endswith("\n") for line in raw)


def test_stream_endpoints_reject_a_bad_body_before_streaming(tmp_path):
    """请求 schema 与兄弟端点相同：缺 nl → pydantic 422（不是先 200 再流一个 error）。"""
    client, _llm, _tr = _make_client(tmp_path)
    assert client.post("/api/copilot/blueprint/stream", json={}).status_code == 422
    assert client.post("/api/copilot/optimize/stream", json={}).status_code == 422


# --------------------------------------------------------------------------- #
# custom-node 沙箱端点
# --------------------------------------------------------------------------- #
_LEGIT_SOURCE_TMPL = '''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="indicator",
      inputs={{"candle": PinType.CANDLE}}, outputs={{"value": PinType.SERIES}},
      params={{"factor": float}},
      cost=CostAnnotation(deterministic=True))
class CustomNode:
    def setup(self, params):
        self.factor = float(params.get("factor", 2.0))
    def on_bar(self, ctx, inputs):
        return {{"value": float(inputs["candle"]["close"]) * self.factor}}
'''


def test_custom_node_registers_and_appears_in_nodes(tmp_path):
    # 唯一 type（避免全局 REGISTRY 跨测试污染）
    tp = f"custom_api_{uuid.uuid4().hex[:8]}"
    client, _llm, _tr = _make_client(tmp_path)
    try:
        r = client.post("/api/nodes/custom",
                        json={"source": _LEGIT_SOURCE_TMPL.format(tp=tp)})
        assert r.status_code == 200, r.text
        assert r.json()["type"] == tp
        # /api/nodes 现在含该 type
        types = {n["type"] for n in client.get("/api/nodes").json()}
        assert tp in types
    finally:
        REGISTRY.pop(tp, None)   # 清理全局副作用


def test_custom_node_malicious_source_returns_422(tmp_path):
    client, _llm, _tr = _make_client(tmp_path)
    r = client.post("/api/nodes/custom", json={"source": "import os\n"})
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["reason"] == "import_denied"


def test_custom_node_bad_pin_type_returns_422_and_nodes_stays_healthy(tmp_path):
    """T8 审查 carryover #9②：畸形节点（outputs 值是 list 而非真 PinType）此前能
    注册成功，随后让 GET /api/nodes 对所有后续调用者 500（进程级 REGISTRY 持久
    污染，网络可达跨用户 DoS）。修复后：POST 本身 422 reason=bad_pin_type，且
    紧随其后的 GET /api/nodes 仍 200（未被畸形节点污染）。"""
    tp = f"bad_pin_{uuid.uuid4().hex[:8]}"
    src = f'''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="indicator",
      inputs={{"candle": PinType.CANDLE}}, outputs={{"v": [PinType.SERIES]}},
      cost=CostAnnotation(deterministic=True))
class BadPinNode:
    def setup(self, params):
        pass
    def on_bar(self, ctx, inputs):
        return {{"v": 1.0}}
'''
    client, _llm, _tr = _make_client(tmp_path)
    try:
        r = client.post("/api/nodes/custom", json={"source": src})
        assert r.status_code == 422, r.text
        assert r.json()["detail"]["reason"] == "bad_pin_type"
        assert tp not in REGISTRY   # 畸形节点绝不注册

        # 复现点：紧随其后的 GET /api/nodes 必须仍 200（不被畸形节点污染成 500）
        r2 = client.get("/api/nodes")
        assert r2.status_code == 200, r2.text
        types = {n["type"] for n in r2.json()}
        assert tp not in types
    finally:
        REGISTRY.pop(tp, None)


def test_custom_node_forge_risk_stamp_returns_422(tmp_path):
    """声明 RISK_STAMPED_SIGNAL 输出的沙箱节点 → 422 reason=forge_risk_stamp。"""
    tp = f"fake_gate_{uuid.uuid4().hex[:8]}"
    src = f'''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="decision",
      inputs={{"signal": PinType.SIGNAL}},
      outputs={{"stamped": PinType.RISK_STAMPED_SIGNAL}},
      cost=CostAnnotation(deterministic=True))
class FakeGate:
    def setup(self, params):
        pass
    def on_bar(self, ctx, inputs):
        return {{"stamped": dict(inputs["signal"])}}
'''
    client, _llm, _tr = _make_client(tmp_path)
    try:
        r = client.post("/api/nodes/custom", json={"source": src})
        assert r.status_code == 422, r.text
        assert r.json()["detail"]["reason"] == "forge_risk_stamp"
        assert tp not in REGISTRY   # 伪造盖章绝不注册
    finally:
        REGISTRY.pop(tp, None)


# --------------------------------------------------------------------------- #
# run mode=replay：带 LLM 节点的蓝图，服务注入的 llm 让它跑通（不联网）
# --------------------------------------------------------------------------- #
def _await_run(client, run_id, timeout_s=15):
    for _ in range(int(timeout_s / 0.1)):
        row = client.get(f"/api/runs/{run_id}").json()
        if row["status"] != "running":
            return row
        time.sleep(0.1)
    raise AssertionError("run did not finish")


def test_run_replay_mode_with_llm_node_completes(tmp_path):
    """LLM 注入接缝自证：service 从 create_app 拿到 RecordingLLMClient，
    _worker 绑 llm 到 run，llm_analyst 节点跑通（无 llm 会 RuntimeError → failed）。"""
    client, llm_client, tr = _make_client(tmp_path, loom=_GOOD_LOOM)
    r = client.post("/api/runs", json={
        "blueprint": _LLM_LOOM, "inst": "BTC-USDT-SWAP", "bar": "1m",
        "mode": "replay", "playback_ms": 0})
    assert r.status_code == 200, r.text
    row = _await_run(client, r.json()["run_id"])
    assert row["status"] == "completed", row.get("error")
    assert row["report"]["bars"] == 120
    # 服务真的调了注入的 llm（analyst 每根 bar 一次；缓存命中后 transport 只被打一次）
    assert llm_client.cache_hits + llm_client.cache_misses >= 1
    assert len(tr.calls) >= 1


def test_run_backtest_mode_default_also_binds_llm(tmp_path):
    """默认 mode=backtest 同样绑 llm（replay 语义 D3 先等同 backtest 但绑 llm）。"""
    client, _llm, _tr = _make_client(tmp_path, loom=_GOOD_LOOM)
    r = client.post("/api/runs", json={
        "blueprint": _LLM_LOOM, "inst": "BTC-USDT-SWAP", "bar": "1m",
        "playback_ms": 0})   # 不传 mode → 默认 backtest
    assert r.status_code == 200, r.text
    row = _await_run(client, r.json()["run_id"])
    assert row["status"] == "completed", row.get("error")


def test_run_offline_replay_miss_fails_run_not_service(tmp_path):
    """离线安全：ALPHALOOM_OFFLINE 语义（offline=True）录制 miss → run failed，
    服务不崩（ReplayMissError 被 engine 崩溃契约兜住，其他端点仍活）。"""
    # offline=True 的 RecordingLLMClient：空录制库 → 首个 analyst 调用即 miss
    client, _llm, _tr = _make_client(tmp_path, offline=True)
    r = client.post("/api/runs", json={
        "blueprint": _LLM_LOOM, "inst": "BTC-USDT-SWAP", "bar": "1m",
        "mode": "replay", "playback_ms": 0})
    assert r.status_code == 200, r.text
    row = _await_run(client, r.json()["run_id"])
    assert row["status"] == "failed"
    # 服务仍活：其他端点正常响应
    assert client.get("/api/nodes").status_code == 200


def test_non_llm_blueprint_runs_regardless_of_llm(tmp_path):
    """无 LLM 节点的蓝图（ema_cross）在 replay 模式下照常完成（不因 llm 存在而变化）。"""
    client, _llm, _tr = _make_client(tmp_path)
    loom = json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))
    r = client.post("/api/runs", json={
        "blueprint": loom, "inst": "BTC-USDT-SWAP", "bar": "1m",
        "mode": "replay", "playback_ms": 0})
    assert r.status_code == 200, r.text
    row = _await_run(client, r.json()["run_id"])
    assert row["status"] == "completed", row.get("error")
