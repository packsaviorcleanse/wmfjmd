# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_run_label.py
"""D-Task 2: run label + honest status (backend).

Covers:
- store-level: set_label persists, survives store close+reopen, unknown
  run_id returns False, legacy (pre-label) runs.sqlite migrates in-place
  (mirrors memory/experience_store.py's `_ensure_schema` migration tests).
- endpoint-level: POST /api/runs/{id}/label sets it (200 {"ok": true}),
  GET /api/runs list reflects it, unknown id -> 404, >120 chars -> 422.
- verification (not a new behavior): GET /api/runs/{id} report already
  surfaces summary.halt_reason for halted runs -- it comes from
  PaperBroker.summary() (backend/alphaloom/brokers/paper.py) threaded
  through RunService.run() (backend/alphaloom/api/service.py, payload =
  {"summary": sanitize(report.summary), ...}) into report_json; run_get()
  in app.py returns out["report"] = sanitize(json.loads(row["report_json"]))
  verbatim, so halt_reason needs no special-casing.
"""
import json
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.api.runs_store import RunsStore

REPO = Path(__file__).resolve().parents[2]


# ---------------------------------------------------------------------------
# Store-level tests
# ---------------------------------------------------------------------------

def test_set_label_persists_and_list_shows_it(tmp_path):
    st = RunsStore(tmp_path / "runs.sqlite")
    st.create("r1", "bp", "{}", "{}", 123)
    assert st.set_label("r1", "baseline run") is True
    rows = st.list()
    assert len(rows) == 1 and rows[0]["run_id"] == "r1"
    assert rows[0]["label"] == "baseline run"
    st.close()


def test_set_label_unknown_run_id_returns_false(tmp_path):
    st = RunsStore(tmp_path / "runs.sqlite")
    assert st.set_label("nope", "x") is False
    st.close()


def test_label_survives_store_close_and_reopen(tmp_path):
    path = tmp_path / "runs.sqlite"
    st = RunsStore(path)
    st.create("r1", "bp", "{}", "{}", 123)
    st.set_label("r1", "my labeled run")
    st.close()

    st2 = RunsStore(path)             # 模拟进程重启：重开同一个 db 文件
    rows = st2.list()
    assert len(rows) == 1
    assert rows[0]["label"] == "my labeled run"
    assert st2.get("r1")["label"] == "my labeled run"
    st2.close()


def test_migrates_legacy_runs_table_without_label_column(tmp_path):
    """旧库（无 label 列，D1 之前建的表）→ 打开即迁移，不炸。"""
    db = tmp_path / "old_runs.sqlite"
    conn = sqlite3.connect(db)
    conn.execute(
        "CREATE TABLE runs ("
        " run_id TEXT PRIMARY KEY, blueprint_id TEXT, blueprint_json TEXT,"
        " params_json TEXT, status TEXT, report_json TEXT, error TEXT,"
        " recording_path TEXT, created_ms INTEGER)")
    conn.execute(
        "INSERT INTO runs VALUES ('legacy1','bp','{}','{}','completed',NULL,NULL,NULL,100)")
    conn.commit()
    conn.close()

    st = RunsStore(db)                # 迁移：补 label 列
    rows = st.list()
    assert len(rows) == 1 and rows[0]["run_id"] == "legacy1"
    assert rows[0]["label"] is None   # 旧行没有 label，走 NULL

    assert st.set_label("legacy1", "renamed after migration") is True
    assert st.get("legacy1")["label"] == "renamed after migration"
    st.close()


# ---------------------------------------------------------------------------
# Endpoint-level tests
# ---------------------------------------------------------------------------

@pytest.fixture
def app(tmp_path):
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path,
                     blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path,
                     frontend_dist=tmp_path / "no_dist")
    yield app
    app.state.store.close()


def test_endpoint_sets_label_and_list_reflects_it(app):
    client = TestClient(app)
    app.state.store.create("r1", "bp", "{}", "{}", 1)

    r = client.post("/api/runs/r1/label", json={"label": "sweep #3"})
    assert r.status_code == 200, r.text
    assert r.json() == {"ok": True}

    listed = client.get("/api/runs").json()
    assert len(listed) == 1
    assert listed[0]["run_id"] == "r1"
    assert listed[0]["label"] == "sweep #3"


def test_endpoint_unknown_run_id_returns_404(app):
    client = TestClient(app)
    r = client.post("/api/runs/does-not-exist/label", json={"label": "x"})
    assert r.status_code == 404


def test_endpoint_label_over_120_chars_returns_422(app):
    client = TestClient(app)
    app.state.store.create("r1", "bp", "{}", "{}", 1)
    r = client.post("/api/runs/r1/label", json={"label": "x" * 121})
    assert r.status_code == 422
    # label unchanged (rejected before hitting the store)
    assert client.get("/api/runs").json()[0]["label"] is None


def test_endpoint_label_at_120_chars_is_accepted(app):
    client = TestClient(app)
    app.state.store.create("r1", "bp", "{}", "{}", 1)
    r = client.post("/api/runs/r1/label", json={"label": "x" * 120})
    assert r.status_code == 200, r.text


# ---------------------------------------------------------------------------
# Verification (not new behavior): halt_reason already surfaces via report_json
# ---------------------------------------------------------------------------

def test_get_run_report_exposes_halt_reason_for_halted_runs(app):
    client = TestClient(app)
    store = app.state.store
    store.create("halted1", "bp", "{}", "{}", 1)
    payload = {"run_id": "halted1", "blueprint_id": "bp", "bars": 5,
               "summary": {"halted": True, "halt_reason": "max drawdown breached"},
               "certificate": {}, "equity_curve": [], "fills": [],
               "warmup_warning": None, "asset_manifest": {}}
    store.set_status("halted1", "halted", report_json=json.dumps(payload))

    r = client.get("/api/runs/halted1")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "halted"
    assert body["report"]["summary"]["halt_reason"] == "max drawdown breached"
