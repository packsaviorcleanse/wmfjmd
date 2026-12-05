# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import json
import threading
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

from alphaloom.api.app import create_app
from alphaloom.api.live import okx_candle_fetcher
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


class FakeLiveFetcher:
    def __init__(self, candles, batch_size=None, delay_after_first=0.0):
        self.candles = list(candles)
        self.batch_size = batch_size
        self.delay_after_first = delay_after_first
        self.calls = 0
        self.limits = []

    def __call__(self, _inst, _bar, since_ts, _limit):
        import time

        self.calls += 1
        self.limits.append(_limit)
        if self.calls > 1 and self.delay_after_first:
            time.sleep(self.delay_after_first)
        rows = [c for c in self.candles if since_ts is None or c["ts"] > since_ts]
        limit = self.batch_size if self.batch_size is not None else _limit
        return rows[:limit]


class FlakyLiveFetcher:
    def __init__(self, candles):
        self.candles = list(candles)
        self.calls = 0

    def __call__(self, _inst, _bar, since_ts, _limit):
        self.calls += 1
        if self.calls == 2:
            raise TimeoutError("temporary OKX timeout")
        rows = [c for c in self.candles if since_ts is None or c["ts"] > since_ts]
        return rows[:1]


class FailingLiveFetcher:
    def __call__(self, _inst, _bar, _since_ts, _limit):
        raise TimeoutError(" ")


class FakeLLMTransport:
    def __init__(self):
        self.calls = []

    def __call__(self, request):
        self.calls.append(request)
        return {"choices": [{"message": {"content": json.dumps({
            "market_state": "trend up",
            "current_gate": "RiskGate observed",
            "risk_reason": "risk output was inspected",
            "suggestion": "keep the blueprint unchanged",
            "confidence": 0.72,
        })}}]}


def _client(tmp_path, *, candles, batch_size=None, delay_after_first=0.0, fetcher=None):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.close()
    transport = FakeLLMTransport()
    llm = RecordingLLMClient(
        transport,
        tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
        model="test-live-model",
        offline=False,
    )
    app = create_app(
        db_path=tmp_path / "demo.sqlite",
        runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path,
        blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "ubp",
        frontend_dist=tmp_path / "nd",
        llm_client=llm,
        live_fetcher=fetcher or FakeLiveFetcher(candles, batch_size=batch_size,
                                                delay_after_first=delay_after_first),
    )
    return TestClient(app), transport


def _loom():
    return json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))


def _collect(ws, typ, limit=100):
    for _ in range(limit):
        ev = ws.receive_json()
        if ev["type"] == typ:
            return ev
    raise AssertionError(f"no {typ} event")


def _collect_status(ws, status, limit=100):
    for _ in range(limit):
        ev = ws.receive_json()
        if ev["type"] == "status" and ev.get("status") == status:
            return ev
        if ev["type"] == "error":
            raise AssertionError(f"unexpected live error: {ev}")
    raise AssertionError(f"no status={status} event")


def test_live_session_streams_incremental_bars_and_records_llm_sidecar(tmp_path):
    candles = gen_candles(2, seed=99, trend=0.001, start_price=100)
    client, transport = _client(tmp_path, candles=candles)

    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "max_bars": 2,
        "analysis": True,
        "ws_wait_ms": 300,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        first_bar = _collect(ws, "bar")
        analysis = _collect(ws, "analysis")
        done = _collect(ws, "done")

    assert first_bar["mode"] == "live"
    assert first_bar["idx"] == 0
    assert first_bar["candle"]["ts"] == candles[0]["ts"]
    assert analysis["prompt_hash"]
    assert analysis["model"] == "test-live-model"
    assert analysis["output"]["market_state"] == "trend up"
    assert done["report"]["bars"] == 2
    assert done["report"]["mode"] == "live"
    assert transport.calls

    rows = client.get(f"/api/live/{session_id}/analysis").json()
    assert len(rows) == 2
    assert rows[0]["prompt_hash"] == analysis["prompt_hash"]
    assert rows[0]["input_summary"]["blueprint"]["id"] == "ema_cross_v1"
    assert "risk_outputs" in rows[0]["input_summary"]

    stored = client.get(
        "/api/market/candles",
        params={"inst": "BTC-USDT-SWAP", "bar": "1m", "limit": 10},
    ).json()
    assert [row["ts"] for row in stored] == [c["ts"] for c in candles]


def test_live_session_defaults_to_single_bar_fetches_to_avoid_startup_llm_burst(tmp_path):
    candles = gen_candles(3, seed=105, trend=0.001, start_price=100)
    fetcher = FakeLiveFetcher(candles, delay_after_first=0.5)
    client, transport = _client(tmp_path, candles=[], fetcher=fetcher)

    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "analysis": True,
        "ws_wait_ms": 300,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        first_bar = _collect(ws, "bar")
        first_analysis = _collect(ws, "analysis")
        ws.send_json({"cmd": "stop"})
        done = _collect(ws, "done")

    assert fetcher.limits[0] == 2
    assert first_bar["candle"]["ts"] == candles[0]["ts"]
    assert first_analysis["event_idx"] == 0
    assert len(transport.calls) == 1
    assert done["report"]["bars"] == 1


def test_live_session_waits_for_confirmed_candles_by_default(tmp_path):
    base = gen_candles(2, seed=106, trend=0.001, start_price=100)
    closed = {**base[0], "confirmed": True}
    forming = {**base[1], "confirmed": False}
    fetcher = FakeLiveFetcher([forming, closed])
    client, transport = _client(tmp_path, candles=[], fetcher=fetcher)

    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "max_bars": 1,
        "analysis": True,
        "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        first_bar = _collect(ws, "bar")
        first_analysis = _collect(ws, "analysis")
        done = _collect(ws, "done")

    assert fetcher.limits[0] == 2
    assert first_bar["candle"]["ts"] == closed["ts"]
    assert first_bar["candle"]["confirmed"] is True
    assert first_bar["candle_status"] == "closed"
    assert first_analysis["bar_ts"] == closed["ts"]
    assert len(transport.calls) == 1
    assert done["report"]["bars"] == 1


def test_live_session_can_analyze_forming_candles_when_closed_only_is_disabled(tmp_path):
    base = gen_candles(1, seed=107, trend=0.001, start_price=100)
    forming = {**base[0], "confirmed": False}
    fetcher = FakeLiveFetcher([forming])
    client, _transport = _client(tmp_path, candles=[], fetcher=fetcher)

    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "max_bars": 1,
        "analysis": False,
        "closed_only": False,
        "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        first_bar = _collect(ws, "bar")
        done = _collect(ws, "done")

    assert fetcher.limits[0] == 1
    assert first_bar["candle"]["ts"] == forming["ts"]
    assert first_bar["candle"]["confirmed"] is False
    assert first_bar["candle_status"] == "forming"
    assert done["report"]["bars"] == 1


def test_live_session_can_stop_from_websocket(tmp_path):
    candles = gen_candles(5, seed=100, trend=0.001, start_price=100)
    client, _transport = _client(tmp_path, candles=candles, batch_size=1,
                                 delay_after_first=0.2)
    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "analysis": False,
        "ws_wait_ms": 300,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")
        ws.send_json({"cmd": "stop"})
        done = _collect(ws, "done")

    assert done["report"]["bars"] < 5


def test_live_trace_is_readable_while_the_session_is_still_running(tmp_path):
    """The desk polls /api/runs/{id}/trace every bar to render node evidence (PA cards).

    `recording_path` used to be written to the runs row only when the session *ended*,
    so the trace endpoint 404'd for the entire live run and the frontend's
    `.catch(() => {})` swallowed it — the PA analysis panel could never appear while
    you were watching. The recording exists from the first bar; the row must say so.
    """
    candles = gen_candles(6, seed=141, trend=0.001, start_price=100)
    client, _t = _client(tmp_path, candles=candles, batch_size=1, delay_after_first=0.2)
    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "analysis": False, "closed_only": False, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")                       # one bar is on disk now
        trace = client.get(f"/api/runs/{session_id}/trace", params={"limit": 50})
        client.post(f"/api/live/{session_id}/stop")
        _collect(ws, "done")

    assert trace.status_code == 200, trace.text   # not "run or recording not found"
    rows = trace.json()
    assert len(rows) >= 1
    assert {row["node_id"] for row in rows} & {"feed", "risk", "exec"}


def test_live_event_log_keeps_the_tail_not_the_head():
    """刷新续跑靠事件日志重放重建桌面：超上限时必须丢**最旧**、留最新，
    否则长跑会话重连会停在会话开头（丢最新的旧实现）。"""
    from alphaloom.api.app import _append_capped

    log: list = []
    for i in range(250):
        _append_capped(log, {"i": i}, cap=100, slack=20)
    assert len(log) <= 120                      # 上限 + slack
    assert log[-1] == {"i": 249}                # 最新一条留着
    assert log[0]["i"] >= 130                   # 最旧的被裁掉，保留的是尾部
    assert [e["i"] for e in log] == list(range(log[0]["i"], 250))  # 连续尾段


def test_live_prune_keeps_a_registered_thread_until_it_has_started(tmp_path):
    from alphaloom.api.live import LiveService, LiveSessionState
    from alphaloom.api.runs_store import RunsStore

    store = RunsStore(tmp_path / "prune-runs.sqlite")
    service = LiveService(
        store=store,
        db_path=tmp_path / "market.sqlite",
        record_dir=tmp_path,
        candle_fetcher=lambda *_args: [],
    )
    thread = threading.Thread(target=lambda: None)
    service._sessions["registered"] = LiveSessionState(
        session_id="registered", thread=thread)

    service._prune()

    assert "registered" in service._sessions
    store.close()


def test_running_session_keeps_a_replayable_event_log(tmp_path):
    """刷新后重连靠 app.state.live_event_log 重放重建桌面（ws_live 连上即
    `for ev in live_event_log: send`）。这里断言那份**数据源**被正确填充：
    从第一根 bar 起就在，重连方据此重建，而不是拿到空白。

    （不开第二个 WS 直接断言日志——TestClient 每次 websocket_connect 起独立
    event loop，双连接会踩 app.state.loop 覆盖；真环境单 loop 无此问题，重连
    重放已在浏览器端到端验证。）
    """
    candles = gen_candles(3, seed=222, trend=0.001, start_price=100)
    client, _t = _client(tmp_path, candles=candles, batch_size=1, delay_after_first=0.15)
    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "max_bars": 2, "warmup": False, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")
        _collect(ws, "done")

    log = client.app.state.live_event_log.get(session_id, [])
    types = [e["type"] for e in log]
    assert "bar" in types                        # 有可重放的 bar
    bar_events = [e for e in log if e["type"] == "bar"]
    assert bar_events[0]["idx"] == 0             # 从头留着——重连能重建整段
    assert "done" in types                       # 终态也在日志里


def test_live_session_stop_is_prompt_during_poll_sleep(tmp_path):
    """Stop must interrupt the between-poll wait, not lag a full poll_ms interval.

    Regression guard for the audit finding that the worker used time.sleep(poll_ms)
    (uninterruptible) instead of stop.wait(timeout=poll_ms): with a large poll_ms and
    no new candles, a stop sent mid-wait should end the session near-instantly.
    """
    import time

    candles = gen_candles(1, seed=108, trend=0.001, start_price=100)
    fetcher = FakeLiveFetcher(candles)  # 1 candle, then empty forever -> worker sleeps
    client, _transport = _client(tmp_path, candles=[], fetcher=fetcher)
    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 4000, "warmup": False,
        "analysis": False,
        "closed_only": False,
        "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")          # only candle processed; worker now enters poll wait
        time.sleep(0.1)              # ensure the worker is inside the wait
        started = time.monotonic()
        ws.send_json({"cmd": "stop"})
        done = _collect(ws, "done")
        elapsed = time.monotonic() - started

    assert elapsed < 2.0, f"stop took {elapsed:.2f}s; it must interrupt the {4}s poll wait"
    assert done["report"]["bars"] == 1


def test_live_session_streams_node_progress_while_a_slow_node_thinks(tmp_path):
    """A slow node's stage announcements must reach the browser over the WS.

    pa_agent blocks ~30s per bar inside engine.step (two ~28k-token LLM calls). Without
    forwarding ctx.progress the desk would sit frozen for that whole window.
    """
    from alphaloom.graph.types import CostAnnotation, PinType
    from alphaloom.nodes.registry import REGISTRY, node

    if "slow_probe" not in REGISTRY:
        @node(type="slow_probe", category="decision",
              inputs={"candle": PinType.CANDLE}, outputs={"signal": PinType.SIGNAL},
              cost=CostAnnotation())
        class _SlowProbe:
            def setup(self, params):
                pass

            def on_bar(self, ctx, inputs):
                p = getattr(ctx, "progress", None)
                if p:
                    p({"node_id": "probe", "stage": "diagnosis", "ts": int(inputs["candle"]["ts"])})
                    p({"node_id": "probe", "stage": "decision", "ts": int(inputs["candle"]["ts"])})
                return {"signal": {"side": "hold", "qty": 0.0, "stop": None, "reason": "probe"}}

    bp = _loom()
    bp["nodes"].append({"id": "probe", "type": "slow_probe", "params": {}})
    bp["edges"].append({"from": "feed.out", "to": "probe.candle"})

    candles = gen_candles(1, seed=140, trend=0.001, start_price=100)
    client, _t = _client(tmp_path, candles=candles)
    r = client.post("/api/live", json={
        "blueprint": bp, "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "max_bars": 1, "analysis": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    stages = []
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(60):
            ev = ws.receive_json()
            if ev["type"] == "node_progress":
                stages.append(ev["stage"])
            if ev["type"] == "done":
                break

    assert stages == ["diagnosis", "decision"]


def test_live_session_retries_transient_fetch_errors(tmp_path):
    candles = gen_candles(2, seed=101, trend=0.001, start_price=100)
    fetcher = FlakyLiveFetcher(candles)
    client, _transport = _client(tmp_path, candles=candles, fetcher=fetcher)
    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "max_bars": 2,
        "analysis": False,
        "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")
        retrying = _collect_status(ws, "retrying")
        done = _collect(ws, "done")

    assert retrying["attempt"] == 1
    assert "temporary OKX timeout" in retrying["message"]
    assert done["report"]["bars"] == 2
    assert fetcher.calls >= 3


def test_live_session_can_stop_from_rest_endpoint(tmp_path):
    candles = gen_candles(5, seed=102, trend=0.001, start_price=100)
    client, _transport = _client(tmp_path, candles=candles, batch_size=1,
                                 delay_after_first=0.2)
    r = client.post("/api/live", json={
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "poll_ms": 250, "warmup": False,
        "analysis": False,
        "ws_wait_ms": 300,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")
        stop = client.post(f"/api/live/{session_id}/stop")
        done = _collect(ws, "done")

    assert stop.status_code == 200
    assert stop.json()["status"] == "stopping"
    assert done["report"]["bars"] < 5


def test_live_start_rejects_backtest_window_fields(tmp_path):
    candles = gen_candles(1, seed=103, trend=0.001, start_price=100)
    client, _transport = _client(tmp_path, candles=candles)
    body = {
        "blueprint": _loom(),
        "inst": "BTC-USDT-SWAP",
        "bar": "5m",
        "poll_ms": 250, "warmup": False,
        "max_bars": 1,
        "analysis": False,
        "start_ms": 0,
        "end_ms": 300_000,
        "playback_ms": 0,
        "mode": "backtest",
    }

    r = client.post("/api/live", json=body)

    assert r.status_code == 422
    assert "start_ms" in r.text
    assert "playback_ms" in r.text
    assert "mode" in r.text


def test_live_preview_candles_is_read_only_and_does_not_start_session(tmp_path):
    candles = gen_candles(3, seed=104, trend=0.001, start_price=100)
    fetcher = FakeLiveFetcher(candles)
    client, _transport = _client(tmp_path, candles=[], fetcher=fetcher)

    r = client.get(
        "/api/live/preview-candles",
        params={"inst": "SOL-USDT-SWAP", "bar": "5m", "limit": 2},
    )

    assert r.status_code == 200, r.text
    rows = r.json()
    assert [row["ts"] for row in rows] == [c["ts"] for c in candles[:2]]
    assert fetcher.calls == 1

    stored = client.get(
        "/api/market/candles",
        params={"inst": "SOL-USDT-SWAP", "bar": "5m", "limit": 10},
    ).json()
    assert stored == []
    assert client.get("/api/runs").json() == []


def test_live_preview_excludes_forming_candle_by_default(tmp_path):
    candles = gen_candles(2, seed=105, trend=0.001, start_price=100)
    closed = {**candles[0], "confirmed": True}
    forming = {**candles[1], "confirmed": False}
    fetcher = FakeLiveFetcher([closed, forming])
    client, _transport = _client(tmp_path, candles=[], fetcher=fetcher)

    default = client.get(
        "/api/live/preview-candles",
        params={"inst": "SOL-USDT-SWAP", "bar": "5m", "limit": 2},
    )
    including_forming = client.get(
        "/api/live/preview-candles",
        params={"inst": "SOL-USDT-SWAP", "bar": "5m", "limit": 2,
                "closed_only": False},
    )

    assert default.status_code == 200
    assert default.json() == [closed]
    assert including_forming.status_code == 200
    assert including_forming.json() == [closed, forming]
    assert client.get(
        "/api/market/candles",
        params={"inst": "SOL-USDT-SWAP", "bar": "5m", "limit": 10},
    ).json() == []


def test_live_preview_candles_reports_fetch_errors(tmp_path):
    client, _transport = _client(tmp_path, candles=[], fetcher=FailingLiveFetcher())

    r = client.get(
        "/api/live/preview-candles",
        params={"inst": "SOL-USDT-SWAP", "bar": "5m", "limit": 2},
    )

    assert r.status_code == 502
    assert "OKX preview fetch failed" in r.text
    assert "TimeoutError" in r.text


def test_okx_fetcher_sends_json_headers(monkeypatch):
    captured = {}

    class Response:
        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def read(self):
            return json.dumps({
                "data": [["1000", "1", "2", "0.5", "1.5", "42", "0", "0", "1"]]
            }).encode("utf-8")

    def fake_urlopen(request, timeout):
        captured["request"] = request
        captured["timeout"] = timeout
        return Response()

    monkeypatch.setattr("alphaloom.api.live.urlopen", fake_urlopen)

    rows = okx_candle_fetcher("SOL-USDT-SWAP", "1m", since_ts=None, limit=1)

    assert rows == [{"ts": 1000, "open": 1.0, "high": 2.0, "low": 0.5,
                     "close": 1.5, "volume": 42.0, "confirmed": True}]
    assert captured["request"].get_header("User-agent").startswith("AlphaLoom/")
    assert captured["request"].get_header("Accept") == "application/json"
    assert captured["timeout"] == 10


def test_reconnecting_to_a_finished_session_replays_then_server_hangs_up(tmp_path):
    """重连一个已结束的会话：服务端重放完整事件日志后必须**主动关闭**。

    旧实现的终态 break 只长在队列分支上，重放循环不看事件内容——重放完 done 就
    掉进 `while True` 等一个永远不会有人喂的队列，双端各挂一条空闲连接直到标签页
    关闭（audit LOW，泄漏无回收）。

    （第二次 websocket_connect 会覆盖 app.state.loop——正是既有测试避开双连接的
    原因；此处 worker 早已结束，覆盖无害，且用完即恢复。）
    """
    import pytest
    from starlette.websockets import WebSocketDisconnect

    candles = gen_candles(3, seed=222, trend=0.001, start_price=100)
    client, _t = _client(tmp_path, candles=candles, batch_size=1, delay_after_first=0.15)
    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "max_bars": 2, "warmup": False, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "done")

    saved_loop = getattr(client.app.state, "loop", None)
    try:
        seen: list[str] = []
        with client.websocket_connect(f"/ws/live/{session_id}") as ws2:
            with pytest.raises(WebSocketDisconnect):
                for _ in range(200):
                    seen.append(ws2.receive_json()["type"])
        assert "done" in seen                    # 重放依然完整——客户端照旧能重建桌面
        assert seen[-1] == "done"                # 终态一到就收线，不再空转
        # 连接队列已清理（finally 仍然跑到）
        assert client.app.state.live_ws_queues.get(session_id, []) == []
    finally:
        client.app.state.loop = saved_loop


def test_live_report_self_discloses_its_slippage_assumption(tmp_path):
    """实盘 paper 会话按无滑点撮合——报告必须**说出来**（审计 59）。

    live run 与回测 run 落同一张 runs 表、按 blueprint_id 同框勾选对比，而对比表
    在键缺席时整行隐掉（"不臆造 0"）。于是唯一能说明"这两次 run 用了不同成交模型"
    的那一行，恰好在最需要它的地方消失。键在场、值为真，对比表才读作 "15 | 0"。"""
    candles = gen_candles(2, seed=99, trend=0.001, start_price=100)
    client, _ = _client(tmp_path, candles=candles)

    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "max_bars": 2, "ws_wait_ms": 300,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        done = _collect(ws, "done")

    # done 帧
    assert "slippage_bps" in done["report"]["summary"]
    assert done["report"]["summary"]["slippage_bps"] == 0.0
    # 落库的那份（对比表真正读的就是它）
    stored = client.get(f"/api/runs/{session_id}").json()
    assert stored["report"]["summary"]["slippage_bps"] == 0.0


# --------------------------------------------------------------------------- #
# 实时证据缺口自陈（审计 A / 评审 BLOCKING 2）
#
# okx_candle_fetcher 只要"最新 limit 根"、没有回补游标，worker 又用 `> last_ts`
# 过滤，故任何长过一根 bar 的停顿（重试阶梯最长 5/10/20/30/30s，pa_agent 一次
# on_bar 实测 ~30s）之后，停顿期间收盘的那几根就**永久**丢失。此前桌面对此
# 毫无感知：权益曲线连续、bars 计数照涨，而它底下的证据是断的。
# 契约见 api/live.py 的 _gap_fields：gap_before / gap_from_ts / gap_to_ts，
# 挂在**恢复后的第一根** bar 上，无缺口时三个键全部缺席。
# --------------------------------------------------------------------------- #


class ScriptedLiveFetcher:
    """按调用序号逐批投喂：精确编排"停顿后跳棒"与"预热窗 → 首根实时棒"接缝。"""

    def __init__(self, batches):
        self.batches = [list(b) for b in batches]
        self.calls = 0

    def __call__(self, _inst, _bar, _since_ts, _limit):
        i = self.calls
        self.calls += 1
        return list(self.batches[i]) if i < len(self.batches) else []


_GAP_KEYS = ("gap_before", "gap_from_ts", "gap_to_ts")


def _collect_bars(ws, limit=400):
    bars = []
    for _ in range(limit):
        ev = ws.receive_json()
        if ev["type"] == "bar":
            bars.append(ev)
        elif ev["type"] == "done":
            return bars
        elif ev["type"] == "error":
            raise AssertionError(f"unexpected live error: {ev}")
    raise AssertionError("no done event")


def test_live_bar_after_a_skipped_span_discloses_the_gap(tmp_path):
    """跳棒的投喂：恢复后的那一根、且只有那一根，带 gap_before/from/to。"""
    candles = gen_candles(6, seed=77, trend=0.001, start_price=100)   # ts 0..300000
    fetcher = ScriptedLiveFetcher([[candles[0]], [candles[3]], [candles[4]]])
    client, _ = _client(tmp_path, candles=candles, fetcher=fetcher)

    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "analysis": False, "closed_only": False,
        "max_bars": 3, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        bars = _collect_bars(ws)

    assert [b["ts"] for b in bars] == [candles[0]["ts"], candles[3]["ts"],
                                       candles[4]["ts"]]
    disclosed = [b for b in bars if "gap_before" in b]
    assert len(disclosed) == 1                       # 恰好一次，挂在恢复后的那根上
    assert disclosed[0]["ts"] == candles[3]["ts"]
    assert disclosed[0]["gap_before"] == 2           # 跳过 candles[1]/[2]
    assert disclosed[0]["gap_from_ts"] == candles[1]["ts"]   # 第一根缺失 bar（含）
    assert disclosed[0]["gap_to_ts"] == candles[2]["ts"]     # 最后一根缺失 bar（含）
    # 其余棒一个键都不带（无缺口 = 键缺席，不是恒在的 0）
    for other in (bars[0], bars[2]):
        assert not any(k in other for k in _GAP_KEYS)


def test_live_continuous_feed_discloses_no_gap(tmp_path):
    """连续投喂 → 一根都不带缺口字段（不臆造洞）。"""
    candles = gen_candles(3, seed=78, trend=0.001, start_price=100)
    client, _ = _client(tmp_path, candles=candles, batch_size=1)

    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "analysis": False, "closed_only": False,
        "max_bars": 3, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        bars = _collect_bars(ws)

    assert len(bars) == 3
    for bar in bars:
        assert not any(k in bar for k in _GAP_KEYS)


def test_warmup_seeding_is_never_reported_as_a_live_gap(tmp_path):
    """播种窗末根 → 首根实时棒的接缝不是缺口：预热棒不驱动 broker、不入权益
    曲线、不计 bars，故它之前不存在"实时证据的洞"。缺口锚点只认实时段。"""
    candles = gen_candles(8, seed=79, trend=0.001, start_price=100)   # ts 0..420000
    fetcher = ScriptedLiveFetcher([
        [candles[0], candles[1]],   # 预热抓取：播到 ts=60000
        [candles[5]],               # 首根实时棒 ts=300000（相隔 4 根，但不是缺口）
        [candles[7]],               # 第二根实时棒 ts=420000（相隔 2 根 → 真缺口）
    ])
    client, _ = _client(tmp_path, candles=candles, fetcher=fetcher)

    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": True, "analysis": False, "closed_only": False,
        "max_bars": 2, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        bars = _collect_bars(ws)

    assert [b["ts"] for b in bars] == [candles[5]["ts"], candles[7]["ts"]]
    assert not any(k in bars[0] for k in _GAP_KEYS)   # 首根实时棒：接缝不是洞
    assert bars[1]["gap_before"] == 1                 # 实时段内的真缺口照常自陈
    assert bars[1]["gap_from_ts"] == candles[6]["ts"]
    assert bars[1]["gap_to_ts"] == candles[6]["ts"]
