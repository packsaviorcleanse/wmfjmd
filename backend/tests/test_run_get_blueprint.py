# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_run_get_blueprint.py
"""Quick-wins B1: GET /api/runs/{id} exposes the run's FROZEN blueprint.

`runs.blueprint_json` has always been persisted (api/runs_store.py:22,29-36)
but run_get whitelisted it out (api/app.py:653-666), so exact reproduction of a
historical run was impossible through any API: the only blueprint a client could
reach was the *current* one behind blueprint_id, which Studio edits mutate.

Contract asserted here:
- run_get carries an additive `blueprint` key = parsed blueprint_json;
- legacy rows (blueprint_json NULL) and garbage rows (unparseable JSON) return
  `blueprint: null` -- never a 500;
- the /api/runs LIST response does NOT carry it (payload bloat: one loom per row).
"""
import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  triggers builtin node registration
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture()
def app(tmp_path):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(60, seed=5, trend=0.001))
    db.close()
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path,
                     blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp",
                     frontend_dist=tmp_path / "no_dist")
    yield app
    app.state.store.close()


def _loom():
    return json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))


def test_run_get_returns_the_parsed_frozen_blueprint(app):
    client = TestClient(app)
    frozen = {"schema_version": 1, "id": "bp", "name": "frozen",
              "nodes": [{"id": "ema", "type": "ema", "params": {"period": 12}}],
              "edges": [], "meta": {}}
    app.state.store.create("r1", "bp", json.dumps(frozen), "{}", 1)

    body = client.get("/api/runs/r1").json()
    assert body["blueprint"] == frozen
    # the params whitelist is untouched -- purely additive
    assert body["run_id"] == "r1" and body["blueprint_id"] == "bp"


def test_run_get_blueprint_is_null_for_legacy_rows(app):
    """Rows written before the column was populated: null, not a KeyError/500."""
    client = TestClient(app)
    app.state.store.create("legacy", "bp", None, "{}", 1)

    r = client.get("/api/runs/legacy")
    assert r.status_code == 200, r.text
    assert r.json()["blueprint"] is None          # key present, value null


def test_run_get_blueprint_is_null_for_malformed_json_not_500(app):
    """Garbage in the column must degrade to null -- a corrupt row must not make
    the whole run unreadable (status/report are still the useful part)."""
    client = TestClient(app)
    app.state.store.create("garbage", "bp", "{not: json,,", '{"inst": "BTC-USDT-SWAP"}', 1)

    r = client.get("/api/runs/garbage")
    assert r.status_code == 200, r.text
    assert r.json()["blueprint"] is None
    assert r.json()["params"] == {"inst": "BTC-USDT-SWAP"}   # rest of the row still served


def test_run_get_blueprint_json_is_not_a_dict_returns_null(app):
    """A scalar/array in the column is parseable JSON but not a loom -> null."""
    client = TestClient(app)
    app.state.store.create("scalar", "bp", "42", "{}", 1)
    assert client.get("/api/runs/scalar").json()["blueprint"] is None


def test_run_get_blueprint_is_wire_safe(app):
    """Non-finite floats in a stored loom must not emit bare NaN/Infinity
    (same strict-JSON invariant the report path already holds)."""
    client = TestClient(app)
    app.state.store.create("nanbp", "bp",
                           '{"id": "bp", "nodes": [], "meta": {"x": NaN}}', "{}", 1)
    r = client.get("/api/runs/nanbp")
    assert r.status_code == 200, r.text
    assert "NaN" not in r.text and "Infinity" not in r.text
    assert r.json()["blueprint"]["meta"]["x"] is None


def test_runs_list_does_not_carry_the_blueprint(app):
    """Payload bloat guard: the rail lists every run; one loom per row is not free."""
    client = TestClient(app)
    app.state.store.create("r1", "bp", json.dumps({"id": "bp", "nodes": []}), "{}", 1)

    rows = client.get("/api/runs").json()
    assert len(rows) == 1
    assert "blueprint" not in rows[0] and "blueprint_json" not in rows[0]


def test_real_run_round_trips_its_blueprint_for_exact_rerun(app):
    """End-to-end: what POST /api/runs froze is what GET /api/runs/{id} hands back,
    node-for-node -- that is what makes an exact rerun possible after Studio edits."""
    client = TestClient(app)
    loom = _loom()
    run_id = client.post("/api/runs", json={"blueprint": loom, "inst": "BTC-USDT-SWAP",
                                            "bar": "1m", "playback_ms": 0}).json()["run_id"]
    for _ in range(100):
        body = client.get(f"/api/runs/{run_id}").json()
        if body["status"] != "running":
            break
        time.sleep(0.1)
    assert body["status"] == "completed"

    got = body["blueprint"]
    assert got is not None
    assert got["id"] == loom["id"]
    assert [(n["id"], n["type"], n["params"]) for n in got["nodes"]] \
        == [(n["id"], n["type"], n["params"]) for n in loom["nodes"]]
    assert len(got["edges"]) == len(loom["edges"])
