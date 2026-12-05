import json
import sqlite3

from fastapi.testclient import TestClient

from alphaloom.api.app import create_app


BLUEPRINT = {"id": "bp", "name": "bp", "nodes": [], "edges": [], "meta": {}}


def _app(tmp_path):
    return create_app(
        db_path=tmp_path / "market.sqlite",
        runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path / "records",
        blueprints_dir=tmp_path / "presets",
        user_blueprints_dir=tmp_path / "user",
        frontend_dist=tmp_path / "dist",
    )


def _row(app, run_id, recording, *, mode="backtest", status="completed"):
    app.state.store.create(
        run_id, "bp", json.dumps(BLUEPRINT), json.dumps({"mode": mode}), 1)
    app.state.store.set_status(
        run_id, status, report_json=json.dumps({"run_id": run_id}),
        recording_path=str(recording))


def test_missing_trace_recording_returns_404_without_creating_file(tmp_path):
    app = _app(tmp_path)
    missing = tmp_path / "records" / "missing.sqlite"
    _row(app, "trace-missing", missing)

    with TestClient(app) as client:
        response = client.get("/api/runs/trace-missing/trace")

    assert response.status_code == 404
    assert not missing.exists()


def test_missing_live_analysis_returns_404_without_creating_file(tmp_path):
    app = _app(tmp_path)
    missing = tmp_path / "records" / "missing-live.sqlite"
    _row(app, "live-missing", missing, mode="live")

    with TestClient(app) as client:
        response = client.get("/api/live/live-missing/analysis")

    assert response.status_code == 404
    assert not missing.exists()


def test_evidence_export_is_self_contained_when_source_uses_wal(tmp_path):
    app = _app(tmp_path)
    records = tmp_path / "records"
    records.mkdir(exist_ok=True)
    recording = records / "wal-evidence.sqlite"
    writer = sqlite3.connect(recording)
    writer.execute("PRAGMA journal_mode=WAL")
    writer.execute("PRAGMA wal_autocheckpoint=0")
    writer.execute("CREATE TABLE proof (value TEXT)")
    writer.execute("INSERT INTO proof VALUES ('portable')")
    writer.commit()
    assert (records / "wal-evidence.sqlite-wal").exists()
    _row(app, "portable", recording)

    try:
        with TestClient(app) as client:
            response = client.get("/api/runs/portable/evidence")
        assert response.status_code == 200, response.text
        assert response.headers["content-type"].startswith(
            "application/vnd.sqlite3")
        exported = tmp_path / "exported.sqlite"
        exported.write_bytes(response.content)
        with sqlite3.connect(exported) as db:
            assert db.execute("SELECT value FROM proof").fetchone()[0] == "portable"
        assert not (tmp_path / "exported.sqlite-wal").exists()
    finally:
        writer.close()


def test_evidence_export_rejects_running_snapshot(tmp_path):
    app = _app(tmp_path)
    records = tmp_path / "records"
    records.mkdir(exist_ok=True)
    recording = records / "active.sqlite"
    with sqlite3.connect(recording) as db:
        db.execute("CREATE TABLE proof (value TEXT)")
    _row(app, "active", recording, status="running")

    with TestClient(app) as client:
        response = client.get("/api/runs/active/evidence")

    assert response.status_code == 409
    assert response.json()["detail"]["error"] == "evidence_incomplete"
