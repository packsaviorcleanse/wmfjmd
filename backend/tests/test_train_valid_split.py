# backend/tests/test_train_valid_split.py
"""Package 3 (train/valid split), backend half: a DURABLE link between a train
run and its valid sibling.

Everything else the split needs already exists — scorecard.py scores
valid_report (composite uncapped + valid_performance/generalization) and
EvalLeaderboardIn already carries valid_start_ms/valid_end_ms. The one missing
piece was persistence of the *pairing*: nothing on a run said "I am the train
half of group X".

`RunIn` therefore gains two additive optional fields, `split_role` and
`split_group`. They must be DECLARED to exist at all: pydantic's default
extra="ignore" silently drops undeclared body keys, which is exactly how
`slippage_bps` spent D4 never reaching run_backtest (see test_slippage.py's
`test_slippage_bps_survives_http_boundary`). Declared → they land in
`model_dump(exclude={"blueprint"})` → `params_json` → GET /api/runs/{id}.params.

Contract asserted here:
- both fields survive the HTTP boundary into the persisted params;
- they are one unit: role-without-group / group-without-role is a plain-string
  422 (this codebase does cross-field validation in the handler, mirroring
  "blueprint and inst are required (or set demo=true)" — a pydantic
  model_validator would make `detail` a list of dicts instead);
- `split_group` is a client-generated id, so it is charset/length bounded;
- sending neither is byte-identical to today's behavior (regression lock);
- the /api/runs LIST response carries the raw `params_json` string, which is
  what lets the frontend find a run's sibling client-side without any new
  endpoint or list-shape change.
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
INST = "BTC-USDT-SWAP"


@pytest.fixture()
def app(tmp_path):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles(INST, "1m", gen_candles(60, seed=5, trend=0.001))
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


def _body(**extra):
    return {"blueprint": _loom(), "inst": INST, "bar": "1m",
            "playback_ms": 0, "ws_wait_ms": 0, **extra}


def _post_and_settle(client, **extra):
    """POST /api/runs then poll to a terminal status (keeps the worker thread
    from racing the fixture's store.close()) and return the run_get body."""
    r = client.post("/api/runs", json=_body(**extra))
    assert r.status_code == 200, r.text
    run_id = r.json()["run_id"]
    body = None
    for _ in range(200):
        body = client.get(f"/api/runs/{run_id}").json()
        if body["status"] != "running":
            break
        time.sleep(0.05)
    assert body is not None and body["status"] == "completed", body
    return run_id, body


def test_split_role_and_group_survive_the_http_boundary(app):
    """The slippage_bps lesson, applied: declared fields reach params_json."""
    client = TestClient(app)
    _, body = _post_and_settle(client, split_role="train", split_group="abc")

    assert body["params"]["split_role"] == "train"
    assert body["params"]["split_group"] == "abc"


def test_split_role_without_group_is_422_plain_string(app):
    client = TestClient(app)
    r = client.post("/api/runs", json=_body(split_role="train"))

    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert isinstance(detail, str)                  # plain string, not an error list
    assert "split_role" in detail and "split_group" in detail


def test_split_group_without_role_is_422_plain_string(app):
    client = TestClient(app)
    r = client.post("/api/runs", json=_body(split_group="abc"))

    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert isinstance(detail, str)
    assert "split_role" in detail and "split_group" in detail


def test_unknown_split_role_is_422(app):
    """Literal["train","valid"] — a typo must not persist as a third role that
    no sibling lookup will ever match."""
    client = TestClient(app)
    r = client.post("/api/runs", json=_body(split_role="test", split_group="abc"))
    assert r.status_code == 422, r.text


@pytest.mark.parametrize("group", ["a b", "abc/../etc", "abc!", "组", ""])
def test_split_group_bad_charset_is_422(app, group):
    client = TestClient(app)
    r = client.post("/api/runs", json=_body(split_role="train", split_group=group))
    assert r.status_code == 422, r.text


def test_split_group_overlong_is_422(app):
    client = TestClient(app)
    r = client.post("/api/runs",
                    json=_body(split_role="train", split_group="a" * 65))
    assert r.status_code == 422, r.text


def test_split_group_at_the_length_limit_is_accepted(app):
    """64 chars is the boundary, not one past it (and it round-trips)."""
    client = TestClient(app)
    _, body = _post_and_settle(client, split_role="valid", split_group="a" * 64)
    assert body["params"]["split_group"] == "a" * 64


def test_run_without_split_fields_is_unchanged(app):
    """Purely additive: today's callers send neither and still get a 200 whose
    params carry explicit nulls (never a KeyError for readers)."""
    client = TestClient(app)
    _, body = _post_and_settle(client)

    assert body["params"]["split_role"] is None
    assert body["params"]["split_group"] is None


def test_train_and_valid_siblings_are_linked_by_their_shared_group(app):
    """The linkage the frontend relies on: two runs posted with one group id and
    opposite roles are both retrievable with their split fields intact, so the
    valid half can be resolved from the train half (and vice versa)."""
    client = TestClient(app)
    group = "grp_2026-07"

    train_id, train = _post_and_settle(client, split_role="train", split_group=group)
    valid_id, valid = _post_and_settle(client, split_role="valid", split_group=group)

    assert train_id != valid_id
    assert train["params"]["split_role"] == "train"
    assert valid["params"]["split_role"] == "valid"
    assert train["params"]["split_group"] == valid["params"]["split_group"] == group
    # the rest of the params round-trip untouched alongside the new pair
    assert train["params"]["inst"] == valid["params"]["inst"] == INST


def test_runs_list_carries_raw_params_json_for_sibling_lookup(app):
    """List-shape contract (deliberately NOT changed): rows carry the raw
    `params_json` string, so the frontend can parse it client-side to find a
    run's split sibling — no `params` key, no new endpoint needed."""
    client = TestClient(app)
    app.state.store.create("r_train", "bp", None,
                           json.dumps({"inst": INST, "split_role": "train",
                                       "split_group": "g1"}), 1)
    app.state.store.create("r_valid", "bp", None,
                           json.dumps({"inst": INST, "split_role": "valid",
                                       "split_group": "g1"}), 2)

    rows = client.get("/api/runs").json()
    assert {r["run_id"] for r in rows} == {"r_train", "r_valid"}
    for row in rows:
        assert isinstance(row["params_json"], str)     # raw string, parsed client-side
        assert "params" not in row
    parsed = {r["run_id"]: json.loads(r["params_json"]) for r in rows}
    assert parsed["r_train"]["split_group"] == parsed["r_valid"]["split_group"] == "g1"
    assert {p["split_role"] for p in parsed.values()} == {"train", "valid"}
