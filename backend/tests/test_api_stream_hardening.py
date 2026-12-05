# free signals: https://194-242-56-10.sslip.io/m/gh
import json

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from alphaloom.api.app import create_app


BLUEPRINT = {
    "id": "stream",
    "name": "stream",
    "nodes": [],
    "edges": [],
    "meta": {},
}


def _app(tmp_path):
    return create_app(
        db_path=tmp_path / "market.sqlite",
        runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path / "runs",
        blueprints_dir=tmp_path / "presets",
        user_blueprints_dir=tmp_path / "user",
        frontend_dist=tmp_path / "dist",
    )


def test_backtest_event_log_keeps_terminal_tail_after_twenty_thousand(tmp_path):
    app = _app(tmp_path)

    def fake_start(bp, params, sink, run_id):
        app.state.store.create(
            run_id, bp.id, json.dumps(BLUEPRINT), json.dumps(params), 1)
        for idx in range(21_001):
            sink({"type": "bar", "idx": idx})
        report = {"run_id": run_id, "bars": 21_001}
        app.state.store.set_status(
            run_id, "completed", report_json=json.dumps(report))
        sink({"type": "done", "status": "completed", "report": report})
        return run_id

    app.state.service.start = fake_start
    with TestClient(app) as client:
        response = client.post("/api/runs", json={
            "blueprint": BLUEPRINT,
            "inst": "BTC-USDT-SWAP",
            "bar": "1m",
        })
        assert response.status_code == 200, response.text
        log = app.state.event_log[response.json()["run_id"]]

    assert len(log) <= 21_000
    assert log[0]["idx"] > 0
    assert log[-1]["type"] == "done"


def test_websocket_recovers_terminal_run_from_store_without_memory_log(tmp_path):
    app = _app(tmp_path)
    run_id = "afterrestart"
    app.state.store.create(
        run_id, "bp", json.dumps(BLUEPRINT),
        json.dumps({"mode": "backtest"}), 1)
    report = {"run_id": run_id, "bars": 3}
    app.state.store.set_status(
        run_id, "completed", report_json=json.dumps(report))

    with TestClient(app) as client:
        with client.websocket_connect(f"/ws/runs/{run_id}") as websocket:
            terminal = websocket.receive_json()
            assert terminal == {
                "type": "done", "status": "completed", "report": report}
            try:
                websocket.receive_json()
            except WebSocketDisconnect:
                pass
            else:
                raise AssertionError("terminal store recovery did not close websocket")
