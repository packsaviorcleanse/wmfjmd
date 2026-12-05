# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_blueprint_versioning.py
import glob
import json
import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app

REPO = Path(__file__).resolve().parents[2]
_ROOT = os.path.join(os.path.dirname(__file__), "..", "..", "blueprints")
_FILES = sorted(glob.glob(os.path.join(_ROOT, "*.loom")))


@pytest.mark.parametrize("path", _FILES, ids=[os.path.basename(p) for p in _FILES])
def test_every_preset_declares_schema_version_1(path):
    raw = json.loads(open(path, encoding="utf-8").read())
    assert raw.get("schema_version") == 1


@pytest.fixture
def app(tmp_path):
    # user_blueprints_dir=tmp_path (not a subdir): lets the save-test assert
    # directly against tmp_path / "<slug>.loom", matching the brief's contract.
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path,
                     blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path,
                     frontend_dist=tmp_path / "no_dist")
    yield app
    # Close the store to release database connections (mirrors
    # test_api_nodes_schema.py's teardown).
    app.state.store.close()


def test_save_stamps_versionless_blueprint(app, tmp_path):
    client = TestClient(app)
    body = {"blueprint": {"id": "port_probe", "name": "p", "nodes": [], "edges": [], "meta": {}}}
    r = client.post("/api/blueprints", json=body)
    assert r.status_code == 200, r.text
    written = json.loads((tmp_path / "port_probe.loom").read_text(encoding="utf-8"))
    assert written["schema_version"] == 1


def test_compile_surfaces_too_new_version(app):
    client = TestClient(app)
    loom = {"schema_version": 2, "id": "v2", "name": "v2", "nodes": [], "edges": [], "meta": {}}
    r = client.post("/api/compile", json={"blueprint": loom, "bar": "1m"})
    body = r.json()
    assert body["ok"] is False
    joined = json.dumps(body["errors"])
    assert "schema_version" in joined
