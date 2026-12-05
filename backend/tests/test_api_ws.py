# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_api_ws.py
import json
import time
import pytest
from pathlib import Path
from fastapi.testclient import TestClient
import alphaloom.nodes  # noqa: F401
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]

@pytest.fixture()
def client(tmp_path):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(60, seed=5, trend=0.001))
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd")
    return TestClient(app)

def _loom():
    return json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))

def _collect_until(ws, typ, limit=500):
    for _ in range(limit):
        ev = ws.receive_json()
        if ev["type"] == typ:
            return ev
    pytest.fail(f"no {typ} in {limit} events")

def test_ws_streams_bars_and_done(client):
    r = client.post("/api/runs", json={"blueprint": _loom(), "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 0, "ws_wait_ms": 3000})
    run_id = r.json()["run_id"]
    with client.websocket_connect(f"/ws/runs/{run_id}") as ws:
        first = ws.receive_json()
        assert first["type"] in ("status", "bar")
        done = _collect_until(ws, "done")
        assert done["report"]["bars"] == 60
        assert "Infinity" not in json.dumps(done)

def test_ws_breakpoint_pause_resume(client):
    r = client.post("/api/runs", json={"blueprint": _loom(), "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 0,
                                       "breakpoints": ["risk"], "ws_wait_ms": 3000})
    run_id = r.json()["run_id"]
    with client.websocket_connect(f"/ws/runs/{run_id}") as ws:
        paused = _collect_until(ws, "paused")
        assert paused["node_id"] == "risk" and "signal" in paused["inputs"]
        ws.send_json({"cmd": "step"})
        paused2 = _collect_until(ws, "paused")
        assert (paused2["node_id"], paused2["ts"]) != (paused["node_id"], paused["ts"])
        ws.send_json({"cmd": "stop"})
        end = _collect_until(ws, "done")
        assert end["report"]["bars"] < 60

def test_ws_stop_halts_plain_streaming_run(client):
    r = client.post("/api/runs", json={"blueprint": _loom(), "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 5,
                                       "ws_wait_ms": 3000})
    run_id = r.json()["run_id"]
    with client.websocket_connect(f"/ws/runs/{run_id}") as ws:
        first_bar = _collect_until(ws, "bar")
        assert first_bar["idx"] >= 0
        ws.send_json({"cmd": "stop"})
        end = _collect_until(ws, "done")
        assert end["report"]["bars"] < 60

def test_ws_unknown_run_closes(client):
    with pytest.raises(Exception):
        with client.websocket_connect("/ws/runs/nope") as ws:
            ws.receive_json()

def test_ws_survives_non_json_native_values_leaf(client, monkeypatch):
    """Wire-safety regression (final-review Item 1): sanitize() only maps
    inf/nan -> None, so a `values` leaf of an exotic type (numpy scalar,
    Decimal, bytes, set, ...) sails through untouched. Before the fix, the
    WS drain's plain `ws.send_json(ev)` would raise TypeError on such a
    leaf and kill the socket mid-run. Force one into a real run's `values`
    and drive the socket to completion to prove the fallback encoder
    (`ws.send_text(json.dumps(ev, default=repr, ...))`) swallows it."""
    import alphaloom.backtest.runner as runner_mod
    monkeypatch.setattr(runner_mod, "compact_values",
                        lambda latest: {"exotic": {"leaf": {1, 2}}})
    r = client.post("/api/runs", json={"blueprint": _loom(), "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 0, "ws_wait_ms": 3000})
    run_id = r.json()["run_id"]
    with client.websocket_connect(f"/ws/runs/{run_id}") as ws:
        bar = _collect_until(ws, "bar")
        assert bar["values"]["exotic"]["leaf"] == repr({1, 2})   # survives as repr, not a crash
        done = _collect_until(ws, "done")
        assert done["report"]["bars"] == 60                      # full run streamed, socket intact


def test_reconnecting_to_a_finished_run_replays_then_server_hangs_up(client):
    """重连一个已结束的 run：服务端重放完整事件日志后必须**主动关闭**（e0a27c1）。

    ws_run 与 ws_live 各有一份同样的"重放到终态即 close 并 return"守卫，此前只有
    live 那一半有测试——删掉 ws_run 那三行，全套 1216 个测试照样全绿（评审实测），
    而 Backtest Lab 的再挂载路径（listRuns 快照说 running、握手落地前那一根已经
    done）会在双端各留一条永远等不到喂食的空闲连接。

    收线在**子线程**里跑并 join(超时)：守卫缺席时服务端停在 `q.get()`、客户端停在
    receive，直连会把回归变成一次静默挂起（CI 只能靠外部超时杀掉，不是红色失败）。
    """
    import threading
    from starlette.websockets import WebSocketDisconnect

    r = client.post("/api/runs", json={"blueprint": _loom(), "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 0, "ws_wait_ms": 3000})
    run_id = r.json()["run_id"]
    with client.websocket_connect(f"/ws/runs/{run_id}") as ws:
        _collect_until(ws, "done")

    # 第二次 websocket_connect 会覆盖 app.state.loop（TestClient 每连接一个 portal）；
    # 此处 worker 早已结束，覆盖无害，用完即恢复——与 live 侧那条测试同一处理。
    saved_loop = getattr(client.app.state, "loop", None)
    outcome: dict = {}

    def replay():
        try:
            with client.websocket_connect(f"/ws/runs/{run_id}") as ws2:
                seen: list[str] = []
                outcome["seen"] = seen
                try:
                    for _ in range(500):
                        seen.append(ws2.receive_json()["type"])
                except WebSocketDisconnect:
                    outcome["closed"] = True
        except BaseException as exc:       # noqa: BLE001 - 线程里的失败要带回主线程
            outcome["error"] = repr(exc)

    worker = threading.Thread(target=replay, daemon=True)
    worker.start()
    worker.join(timeout=15)   # 纯内存日志重放，绿的时候是毫秒级
    try:
        assert not worker.is_alive(), \
            "server never hung up: /ws/runs replayed the terminal event then parked on q.get()"
        assert "error" not in outcome, outcome.get("error")
        assert outcome.get("closed") is True          # 终态一到就收线，不再空转
        assert "done" in outcome["seen"]              # 重放依然完整
        assert outcome["seen"][-1] == "done"
        assert client.app.state.ws_queues.get(run_id, []) == []   # 队列已清理
    finally:
        client.app.state.loop = saved_loop
