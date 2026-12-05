# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_market_datasets.py
"""Dataset management endpoints: GET /api/market/datasets (exact stored
datasets inventory) + POST /api/market/delete (exact-dataset delete).

Contract locked here (frontend is built against it):
- /api/market/datasets lists ONLY physically stored (inst, bar) groups —
  no derived/aggregated windows. /api/market/catalog, by contrast, DOES
  synthesize derived windows from a 1m base; a test asserts that difference
  explicitly.
- /api/market/delete removes the exact dataset's rows -> {"deleted": n};
  n == 0 -> 404 "no such dataset: <INST> <bar>". inst/bar validated with the
  same rules as MarketFetchIn (uppercase, [A-Z0-9-], bar in accepted set).

NO network anywhere — datasets are seeded through /api/market/import into a
tmp_path sqlite store.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app

REPO = Path(__file__).resolve().parents[2]

_HOUR_MS = 3_600_000


@pytest.fixture
def client(tmp_path):
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path,
                     blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "user_bp",
                     frontend_dist=tmp_path / "no_dist")
    yield TestClient(app)
    app.state.store.close()


def _rows(n: int, *, start_ts: int = 0, bar_ms: int = 60_000) -> list[dict]:
    return [{"ts": start_ts + i * bar_ms, "open": 1.0 + i, "high": 2.0 + i,
             "low": 0.5 + i, "close": 1.5 + i, "vol": 10.0} for i in range(n)]


def _seed(client, inst: str, bar: str, rows: list[dict]) -> None:
    r = client.post("/api/market/import",
                    json={"inst": inst, "bar": bar, "candles": rows})
    assert r.status_code == 200, r.text


# --------------------------------------------------------------------------- #
# GET /api/market/datasets
# --------------------------------------------------------------------------- #
def test_datasets_empty_store(client):
    r = client.get("/api/market/datasets")
    assert r.status_code == 200, r.text
    assert r.json() == {"datasets": []}


def test_datasets_lists_exact_stored_rows_only_no_derived(client):
    """The inventory shows what is physically in the store — nothing more.

    Contrast locked explicitly: /api/market/catalog synthesizes derived
    windows (5m/1H/... for any inst with a 1m base); /api/market/datasets
    must NOT — it is the delete target list, and you can only delete what
    is actually stored.
    """
    btc_rows = _rows(5)                                   # 1m base
    eth_rows = _rows(3, start_ts=0, bar_ms=_HOUR_MS)      # direct 1H dataset
    _seed(client, "BTC-USDT", "1m", btc_rows)
    _seed(client, "ETH-USDT", "1H", eth_rows)

    datasets = client.get("/api/market/datasets").json()["datasets"]
    assert datasets == [
        {"inst": "BTC-USDT", "bar": "1m", "count": 5,
         "start_ms": btc_rows[0]["ts"], "end_ms": btc_rows[-1]["ts"]},
        {"inst": "ETH-USDT", "bar": "1H", "count": 3,
         "start_ms": eth_rows[0]["ts"], "end_ms": eth_rows[-1]["ts"]},
    ]

    # The catalog DOES offer derived windows for BTC-USDT's 1m base...
    cat = client.get("/api/market/catalog").json()
    btc_cat_bars = {row["bar"] for row in cat if row["inst"] == "BTC-USDT"}
    assert "1H" in btc_cat_bars and "5m" in btc_cat_bars
    # ...but the datasets inventory lists only the exact stored ones.
    assert {(d["inst"], d["bar"]) for d in datasets} == {
        ("BTC-USDT", "1m"), ("ETH-USDT", "1H")}


def test_datasets_orders_bars_by_timeframe_within_inst(client):
    """Within one inst, bars list in timeframe order (the catalog's
    _BAR_ORDER rank), not lexicographically — plain SQL `ORDER BY bar`
    would yield 15m < 1H < 1m, which reads scrambled in the UI. Seeding
    order is deliberately shuffled so insertion order can't fake a pass."""
    _seed(client, "BTC-USDT", "1H", _rows(2, bar_ms=_HOUR_MS))
    _seed(client, "BTC-USDT", "15m", _rows(2, bar_ms=15 * 60_000))
    _seed(client, "BTC-USDT", "1m", _rows(2))

    datasets = client.get("/api/market/datasets").json()["datasets"]
    assert [d["bar"] for d in datasets] == ["1m", "15m", "1H"]


# --------------------------------------------------------------------------- #
# POST /api/market/delete
# --------------------------------------------------------------------------- #
def test_delete_removes_rows_and_derived_catalog_windows(client):
    _seed(client, "BTC-USDT", "1m", _rows(5))

    # Before: catalog offers derived windows synthesized from the 1m base.
    cat_before = client.get("/api/market/catalog").json()
    assert any(row["inst"] == "BTC-USDT" and row["bar"] == "1H"
               for row in cat_before)

    r = client.post("/api/market/delete", json={"inst": "BTC-USDT", "bar": "1m"})
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": 5}

    # Inventory is empty; derived catalog windows vanished with the 1m base.
    assert client.get("/api/market/datasets").json() == {"datasets": []}
    cat_after = client.get("/api/market/catalog").json()
    assert not any(row["inst"] == "BTC-USDT" for row in cat_after)


def test_delete_only_targets_exact_dataset(client):
    _seed(client, "BTC-USDT", "1m", _rows(5))
    _seed(client, "BTC-USDT", "1H", _rows(3, bar_ms=_HOUR_MS))

    r = client.post("/api/market/delete", json={"inst": "BTC-USDT", "bar": "1H"})
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": 3}

    datasets = client.get("/api/market/datasets").json()["datasets"]
    assert datasets == [
        {"inst": "BTC-USDT", "bar": "1m", "count": 5,
         "start_ms": 0, "end_ms": 4 * 60_000},
    ]


def test_delete_missing_dataset_404_names_it(client):
    r = client.post("/api/market/delete", json={"inst": "BTC-USDT", "bar": "1m"})
    assert r.status_code == 404, r.text
    assert r.json()["detail"] == "no such dataset: BTC-USDT 1m"


def test_delete_second_time_is_404(client):
    _seed(client, "BTC-USDT", "1m", _rows(2))
    assert client.post("/api/market/delete",
                       json={"inst": "BTC-USDT", "bar": "1m"}).status_code == 200
    r = client.post("/api/market/delete", json={"inst": "BTC-USDT", "bar": "1m"})
    assert r.status_code == 404, r.text
    assert r.json()["detail"] == "no such dataset: BTC-USDT 1m"


def test_delete_lowercase_inst_is_uppercased(client):
    _seed(client, "DOGE-USDT-SWAP", "1m", _rows(4))
    r = client.post("/api/market/delete",
                    json={"inst": "doge-usdt-swap", "bar": "1m"})
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": 4}
    assert client.get("/api/market/datasets").json() == {"datasets": []}


def test_delete_missing_bar_field_is_422_field_required(client):
    """Safety property lock: MarketDeleteIn deliberately has NO "1m" default
    on `bar` (a body that forgot it must never silently delete the 1m base).
    A regression re-adding a default would sail through every other test —
    this one fails it. Also locks the response shape: a pydantic validation
    error renders as the standard FastAPI detail array, with an entry naming
    `bar` as required."""
    _seed(client, "BTC-USDT", "1m", _rows(2))
    r = client.post("/api/market/delete", json={"inst": "BTC-USDT"})
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert isinstance(detail, list)
    assert any(err["loc"][-1] == "bar" and "required" in err["msg"].lower()
               for err in detail), detail
    # And the dataset is untouched.
    assert client.get("/api/market/datasets").json()["datasets"][0]["count"] == 2


def test_delete_rejects_bad_bar(client):
    r = client.post("/api/market/delete", json={"inst": "BTC-USDT", "bar": "7x"})
    assert r.status_code == 422, r.text
    assert "bar must be one of" in r.json()["detail"]


def test_delete_rejects_invalid_inst_chars(client):
    r = client.post("/api/market/delete", json={"inst": "btc usdt", "bar": "1m"})
    assert r.status_code == 422, r.text
