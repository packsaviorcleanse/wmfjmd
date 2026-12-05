# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_runs_cap.py
"""E-Task 1: RunService's `max_active_runs` cap -> HTTP 429 on POST /api/runs.

Investigation: backend/alphaloom/api/app.py's `run_start` handler already
wraps `service.start(...)` in `except RuntimeError as exc: raise
HTTPException(429, str(exc))`, catching RunService's cap RuntimeError
("too many active runs; wait for one to finish",
backend/alphaloom/api/service.py `RunService.start`). That wrap predates
this task (git blame: commit de2a94b1, 2026-07-07) -- the plan's "likely
unhandled -> 500" hedge doesn't hold for the current code, so no app.py
change is needed here. This file is the regression test the plan calls
for, locking the 429 boundary in.

Hitting the cap deterministically: `create_app` doesn't expose
`max_active_runs` (it's fixed at `RunService(..., max_active_runs=4)`
inside `create_app`). RunService.start reads `self.max_active_runs` fresh
on every call (no caching), so shrinking `app.state.service.max_active_runs`
after construction is the least-invasive way to hit the cap without racing
real background threads via playback_ms.
"""
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture()
def app(tmp_path):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(60, seed=5, trend=0.001))
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd")
    yield app
    app.state.store.close()


def _loom():
    return json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))


def _run_body(**overrides):
    body = {"blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "playback_ms": 0, "ws_wait_ms": 0}
    body.update(overrides)
    return body


def _wait_for_completion(client, run_id):
    """Bounded poll for the background worker thread to finish (same pattern
    as test_slippage.py's HTTP-boundary test) -- avoids a fixture-teardown
    race where app.state.store.close() runs while the worker thread is
    still mid-write, which throws a noisy (harmless but confusing)
    sqlite3.ProgrammingError on a closed database from a background thread."""
    row = None
    for _ in range(200):
        got = client.get(f"/api/runs/{run_id}")
        assert got.status_code == 200, got.text
        row = got.json()
        if row["status"] in ("completed", "halted", "failed"):
            break
        time.sleep(0.05)
    assert row is not None and row["status"] == "completed", row


def test_post_runs_succeeds_under_the_cap(app):
    """Baseline: a normal POST at the default cap (4) still works (200 + run_id)."""
    client = TestClient(app)
    r = client.post("/api/runs", json=_run_body())
    assert r.status_code == 200, r.text
    run_id = r.json()["run_id"]
    assert run_id
    _wait_for_completion(client, run_id)


def test_post_runs_beyond_cap_returns_429_not_500(app):
    client = TestClient(app)
    app.state.service.max_active_runs = 0   # shrink cap post-construction (see module docstring)
    r = client.post("/api/runs", json=_run_body())
    assert r.status_code == 429, r.text
    assert "too many active runs" in r.json()["detail"]


def test_post_runs_recovers_once_cap_is_raised_back(app):
    """Not a stuck-forever rejection: raising the cap back lets new runs start."""
    client = TestClient(app)
    app.state.service.max_active_runs = 0
    r = client.post("/api/runs", json=_run_body())
    assert r.status_code == 429, r.text

    app.state.service.max_active_runs = 4
    r2 = client.post("/api/runs", json=_run_body())
    assert r2.status_code == 200, r2.text
    run_id = r2.json()["run_id"]
    assert run_id
    _wait_for_completion(client, run_id)
