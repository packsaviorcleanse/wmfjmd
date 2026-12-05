# free signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_market_import.py
"""F-Task 1: OKX historical backfill (okx_backfill.backfill) + the two new
REST endpoints POST /api/market/fetch and POST /api/market/import.

NO live network anywhere in this file: `backfill()` is exercised with an
injected fake `fetch_page`, and the API tests inject a fake pager into
`create_app(market_fetch_page=...)` — the default OKX transport
(`okx_history_fetch_page`) is never invoked.
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.data.okx_backfill import OkxApiError, _parse_okx_payload, backfill
from alphaloom.data.sqlite_source import SQLiteMarketData

REPO = Path(__file__).resolve().parents[2]


# --------------------------------------------------------------------------- #
# Fake pagers (backfill's injection seam) — no network, deterministic.
# --------------------------------------------------------------------------- #
class ListPager:
    """Returns pre-baked pages in order; any call past the last page yields []."""

    def __init__(self, pages: list[list[dict]]):
        self.pages = [list(p) for p in pages]
        self.calls: list[tuple] = []

    def __call__(self, inst, bar, after_ms):
        self.calls.append((inst, bar, after_ms))
        if self.pages:
            return self.pages.pop(0)
        return []


class RepeatingPager:
    """Always returns a full (100-row) page, walking backwards forever —
    for exercising cap enforcement without hand-building huge fixtures."""

    def __init__(self, bar_ms: int = 60_000, start_ts: int = 100_000_000_000):
        self.bar_ms = bar_ms
        self.start_ts = start_ts
        self.calls = 0

    def __call__(self, inst, bar, after_ms):
        self.calls += 1
        top = self.start_ts if after_ms is None else after_ms - self.bar_ms
        return [{"ts": top - i * self.bar_ms, "open": 1.0, "high": 2.0,
                "low": 0.5, "close": 1.5, "volume": 1.0} for i in range(100)]


class EmptyPager:
    def __init__(self):
        self.calls = 0

    def __call__(self, inst, bar, after_ms):
        self.calls += 1
        return []


class RaisingPager:
    def __call__(self, inst, bar, after_ms):
        raise TimeoutError("simulated OKX network failure")


class OkxErrorPager:
    """Simulates the default pager hitting an OKX error envelope (code != "0")
    — mirrors what `okx_history_fetch_page` raises via `_parse_okx_payload`."""

    def __init__(self, code: str, msg: str):
        self.code = code
        self.msg = msg

    def __call__(self, inst, bar, after_ms):
        raise OkxApiError(self.code, self.msg)


def _ascending(n: int, *, start_ts: int = 0, bar_ms: int = 60_000) -> list[dict]:
    return [{"ts": start_ts + i * bar_ms, "open": 1.0 + i, "high": 2.0 + i,
             "low": 0.5 + i, "close": 1.5 + i, "volume": 10.0}
            for i in range(n)]


def _okx_pages(rows_ascending: list[dict], page_size: int = 100) -> list[list[dict]]:
    """OKX returns pages newest-first: reverse then chunk."""
    newest_first = list(reversed(rows_ascending))
    return [newest_first[i:i + page_size] for i in range(0, len(newest_first), page_size)]


# --------------------------------------------------------------------------- #
# backfill() — direct unit tests (store is a real tmp_path sqlite, pager fake)
# --------------------------------------------------------------------------- #
def test_backfill_multi_page_stitches_full_range(tmp_path):
    store = SQLiteMarketData(tmp_path / "d.sqlite")
    rows = _ascending(250)
    pager = ListPager(_okx_pages(rows))  # 100 + 100 + 50
    result = backfill(store, "BTC-USDT", "1m", max_candles=250, fetch_page=pager)
    assert result == {
        "submitted": 250, "inserted": 250, "replaced": 0, "unchanged": 0,
        "start_ms": rows[0]["ts"], "end_ms": rows[-1]["ts"]}
    assert store.bounds("BTC-USDT", "1m") == (rows[0]["ts"], rows[-1]["ts"])
    assert len(pager.calls) == 3
    store.close()


def test_backfill_partial_last_page_stops_pagination(tmp_path):
    store = SQLiteMarketData(tmp_path / "d.sqlite")
    rows = _ascending(140)
    pager = ListPager(_okx_pages(rows))  # 100 + 40 (short => exhausted)
    # Ask for far more than exists — pagination must stop once a short page
    # is seen, not loop forever hoping for more.
    result = backfill(store, "BTC-USDT", "1m", max_candles=500, fetch_page=pager)
    assert result["inserted"] == 140
    assert len(pager.calls) == 2


def test_backfill_cap_enforcement_stops_once_satisfied(tmp_path):
    store = SQLiteMarketData(tmp_path / "d.sqlite")
    pager = RepeatingPager()
    result = backfill(store, "BTC-USDT", "1m", max_candles=50, fetch_page=pager)
    assert result["inserted"] == 50
    assert pager.calls == 1  # first 100-row page already satisfies 50 — no 2nd page


def test_backfill_caps_max_candles_at_10000(tmp_path):
    store = SQLiteMarketData(tmp_path / "d.sqlite")
    pager = RepeatingPager()
    result = backfill(store, "BTC-USDT", "1m", max_candles=999_999, fetch_page=pager)
    assert result["inserted"] == 10_000
    assert pager.calls == 100  # 100 pages * 100 rows == the 10k cap, not more


def test_backfill_empty_result_on_first_page(tmp_path):
    store = SQLiteMarketData(tmp_path / "d.sqlite")
    pager = EmptyPager()
    result = backfill(store, "BTC-USDT", "1m", fetch_page=pager)
    assert result == {
        "submitted": 0, "inserted": 0, "replaced": 0, "unchanged": 0,
        "start_ms": None, "end_ms": None}
    assert pager.calls == 1


def test_backfill_default_pager_used_when_none_given(tmp_path, monkeypatch):
    """Confirms the injection seam actually falls back to the real OKX pager
    name (never invoked here — only its identity is checked) rather than
    silently no-op'ing when `fetch_page` is omitted."""
    import alphaloom.data.okx_backfill as okx_backfill_mod

    calls = []

    def fake_default(inst, bar, after_ms):
        calls.append((inst, bar, after_ms))
        return []

    monkeypatch.setattr(okx_backfill_mod, "okx_history_fetch_page", fake_default)
    store = SQLiteMarketData(tmp_path / "d.sqlite")
    result = okx_backfill_mod.backfill(store, "BTC-USDT", "1m")
    assert result == {
        "submitted": 0, "inserted": 0, "replaced": 0, "unchanged": 0,
        "start_ms": None, "end_ms": None}
    assert calls == [("BTC-USDT", "1m", None)]


# --------------------------------------------------------------------------- #
# _parse_okx_payload() — pure wire-envelope parsing (previously untested path)
# --------------------------------------------------------------------------- #
def _okx_wire_rows(n: int, *, start_ts: int = 1_700_000_000_000,
                   bar_ms: int = 60_000) -> list[list[str]]:
    """OKX wire shape: newest-first string arrays
    [ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm]."""
    return [[str(start_ts + i * bar_ms), "1.0", "2.0", "0.5", "1.5", "10.0",
             "x", "y", "1"] for i in reversed(range(n))]


def test_parse_okx_payload_success_envelope():
    payload = {"code": "0", "msg": "", "data": _okx_wire_rows(3)}
    candles = _parse_okx_payload(payload)
    assert len(candles) == 3
    # Newest-first order preserved; string array mapped to the store's shape.
    assert candles[0] == {"ts": 1_700_000_000_000 + 2 * 60_000, "open": 1.0,
                          "high": 2.0, "low": 0.5, "close": 1.5, "volume": 10.0}


def test_parse_okx_payload_missing_code_key_tolerated():
    # No `code` at all → treated as success, data still parsed.
    candles = _parse_okx_payload({"data": _okx_wire_rows(2)})
    assert len(candles) == 2


def test_parse_okx_payload_skips_short_rows():
    payload = {"code": "0", "data": [["123", "1.0"]]}   # < 6 fields → dropped
    assert _parse_okx_payload(payload) == []


def test_parse_okx_payload_51001_raises_typed_error():
    payload = {"code": "51001", "msg": "Instrument ID doesn't exist.", "data": []}
    with pytest.raises(OkxApiError) as ei:
        _parse_okx_payload(payload)
    assert ei.value.code == "51001"
    assert "Instrument ID doesn't exist" in ei.value.msg


def test_parse_okx_payload_other_error_code_raises_typed_error():
    payload = {"code": "50011", "msg": "Too Many Requests", "data": []}
    with pytest.raises(OkxApiError) as ei:
        _parse_okx_payload(payload)
    assert ei.value.code == "50011"
    assert ei.value.msg == "Too Many Requests"


# --------------------------------------------------------------------------- #
# API fixtures
# --------------------------------------------------------------------------- #
@pytest.fixture
def make_client(tmp_path):
    apps = []

    def _make(*, market_fetch_page=None):
        app = create_app(db_path=tmp_path / "demo.sqlite",
                         runs_db=tmp_path / "runs.sqlite",
                         record_dir=tmp_path,
                         blueprints_dir=REPO / "blueprints",
                         user_blueprints_dir=tmp_path / "user_bp",
                         frontend_dist=tmp_path / "no_dist",
                         market_fetch_page=market_fetch_page)
        apps.append(app)
        return TestClient(app)

    yield _make
    for app in apps:
        app.state.store.close()


# --------------------------------------------------------------------------- #
# POST /api/market/fetch
# --------------------------------------------------------------------------- #
def test_market_fetch_endpoint_inserts_and_reflects_in_catalog(make_client):
    rows = _ascending(120)
    pager = ListPager(_okx_pages(rows))
    client = make_client(market_fetch_page=pager)
    r = client.post("/api/market/fetch",
                    json={"inst": "btc-usdt", "bar": "1m", "max_candles": 120})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body == {
        "submitted": 120, "inserted": 120, "replaced": 0, "unchanged": 0,
        "start_ms": rows[0]["ts"], "end_ms": rows[-1]["ts"]}

    cat = client.get("/api/market/catalog").json()
    # inst normalized to uppercase — must be found under BTC-USDT, not btc-usdt.
    row = next(x for x in cat if x["inst"] == "BTC-USDT" and x["bar"] == "1m")
    assert row["count"] == 120
    assert row["start_ms"] == rows[0]["ts"] and row["end_ms"] == rows[-1]["ts"]


def test_market_fetch_rejects_invalid_inst_chars(make_client):
    client = make_client(market_fetch_page=ListPager([]))
    r = client.post("/api/market/fetch", json={"inst": "btc/usdt", "bar": "1m"})
    assert r.status_code == 422, r.text


def test_market_fetch_rejects_bad_bar(make_client):
    client = make_client(market_fetch_page=ListPager([]))
    r = client.post("/api/market/fetch", json={"inst": "BTC-USDT", "bar": "7x"})
    assert r.status_code == 422, r.text
    assert "bar must be one of" in r.json()["detail"]


def test_market_fetch_rejects_max_candles_out_of_range(make_client):
    client = make_client(market_fetch_page=ListPager([]))
    r = client.post("/api/market/fetch",
                    json={"inst": "BTC-USDT", "bar": "1m", "max_candles": 0})
    assert r.status_code == 422, r.text
    r = client.post("/api/market/fetch",
                    json={"inst": "BTC-USDT", "bar": "1m", "max_candles": 10_001})
    assert r.status_code == 422, r.text


def test_market_fetch_network_error_surfaces_as_502(make_client):
    client = make_client(market_fetch_page=RaisingPager())
    r = client.post("/api/market/fetch", json={"inst": "BTC-USDT", "bar": "1m"})
    assert r.status_code == 502, r.text
    assert "OKX fetch failed" in r.json()["detail"]


def test_market_fetch_unknown_instrument_surfaces_okx_message_as_422(make_client):
    """Live repro: a typo'd inst that passes the [A-Z0-9-] charset check gets an
    OKX 51001 error envelope — that must be an honest 422 naming the inst, not
    a green `{inserted: 0}` fake success."""
    client = make_client(
        market_fetch_page=OkxErrorPager("51001", "Instrument ID doesn't exist."))
    r = client.post("/api/market/fetch",
                    json={"inst": "NOT-A-REAL-COIN", "bar": "1m"})
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert "Instrument ID doesn't exist" in detail
    assert "NOT-A-REAL-COIN" in detail


def test_market_fetch_other_okx_error_code_surfaces_as_502(make_client):
    client = make_client(market_fetch_page=OkxErrorPager("50011", "Too Many Requests"))
    r = client.post("/api/market/fetch", json={"inst": "BTC-USDT", "bar": "1m"})
    assert r.status_code == 502, r.text
    detail = r.json()["detail"]
    assert "50011" in detail
    assert "Too Many Requests" in detail


# --------------------------------------------------------------------------- #
# POST /api/market/import
# --------------------------------------------------------------------------- #
def _import_rows(n: int, *, start_ts: int = 0, bar_ms: int = 60_000) -> list[dict]:
    return [{"ts": start_ts + i * bar_ms, "open": 1.0 + i, "high": 2.0 + i,
             "low": 0.5 + i, "close": 1.5 + i, "vol": 10.0} for i in range(n)]


def test_market_import_success_reflects_in_catalog(make_client):
    client = make_client()
    rows = _import_rows(5, bar_ms=5 * 60_000)
    r = client.post("/api/market/import",
                    json={"inst": "eth-usdt", "bar": "5m", "candles": rows})
    assert r.status_code == 200, r.text
    assert r.json() == {
        "submitted": 5, "inserted": 5, "replaced": 0, "unchanged": 0}

    cat = client.get("/api/market/catalog").json()
    row = next(x for x in cat if x["inst"] == "ETH-USDT" and x["bar"] == "5m")
    assert row["count"] == 5
    assert row["start_ms"] == rows[0]["ts"] and row["end_ms"] == rows[-1]["ts"]


def test_market_import_reports_replaced_and_unchanged_rows(make_client):
    client = make_client()
    rows = _import_rows(3)
    first = client.post(
        "/api/market/import",
        json={"inst": "BTC-USDT", "bar": "1m", "candles": rows})
    assert first.status_code == 200

    changed = [dict(row) for row in rows]
    changed[1]["close"] = changed[1]["close"] + 0.25
    second = client.post(
        "/api/market/import",
        json={"inst": "BTC-USDT", "bar": "1m", "candles": changed})

    assert second.status_code == 200, second.text
    assert second.json() == {
        "submitted": 3, "inserted": 0, "replaced": 1, "unchanged": 2}


def test_market_import_rejects_impossible_ohlc_and_off_grid_timestamp(make_client):
    client = make_client()
    impossible = _import_rows(1)
    impossible[0]["open"] = impossible[0]["high"] + 1
    off_grid = _import_rows(1)
    off_grid[0]["ts"] = 1

    bad_ohlc = client.post(
        "/api/market/import",
        json={"inst": "BTC-USDT", "bar": "1m", "candles": impossible})
    bad_grid = client.post(
        "/api/market/import",
        json={"inst": "BTC-USDT", "bar": "1m", "candles": off_grid})

    assert bad_ohlc.status_code == 422
    assert "open must be within" in bad_ohlc.text
    assert bad_grid.status_code == 422
    assert "candle grid" in bad_grid.text


def test_market_import_rejects_empty_candles(make_client):
    client = make_client()
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "1m", "candles": []})
    assert r.status_code == 422, r.text


def test_market_import_rejects_over_100k_rows(make_client):
    client = make_client()
    rows = _import_rows(100_001)
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "1m", "candles": rows})
    assert r.status_code == 422, r.text


def test_market_import_rejects_non_increasing_ts_naming_first_bad_row(make_client):
    client = make_client()
    rows = _import_rows(5)
    rows[2]["ts"] = rows[1]["ts"]  # row index 2 collides with row 1 — first violation
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "1m", "candles": rows})
    assert r.status_code == 422, r.text
    assert "row 2" in r.json()["detail"]


def test_market_import_rejects_non_positive_price_naming_first_bad_row(make_client):
    client = make_client()
    rows = _import_rows(5)
    rows[3]["open"] = -1.0  # row index 3
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "1m", "candles": rows})
    assert r.status_code == 422, r.text
    assert "row 3" in r.json()["detail"]


def test_market_import_rejects_non_finite_price(make_client):
    # httpx's own json= encoder refuses to emit NaN at all (allow_nan=False),
    # so the request itself needs a hand-encoded body (stdlib json.dumps
    # permits NaN with allow_nan=True, and the server parses it back with the
    # stdlib default, which also accepts it) rather than httpx's stricter
    # json= convenience param. The *response*, however, is a plain string
    # detail (see MarketCandleRow's docstring on why) so it renders fine.
    client = make_client()
    rows = _import_rows(4)
    rows[1]["close"] = math.nan
    payload = json.dumps({"inst": "BTC-USDT", "bar": "1m", "candles": rows}, allow_nan=True)
    r = client.post("/api/market/import", content=payload,
                    headers={"content-type": "application/json"})
    assert r.status_code == 422, r.text
    assert "row 1" in r.json()["detail"]
    assert "close" in r.json()["detail"]


def test_market_import_rejects_high_below_low(make_client):
    client = make_client()
    rows = _import_rows(3)
    rows[1]["high"] = 0.1
    rows[1]["low"] = 5.0
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "1m", "candles": rows})
    assert r.status_code == 422, r.text
    assert "row 1" in r.json()["detail"]


def test_market_import_rejects_bad_inst(make_client):
    client = make_client()
    rows = _import_rows(2)
    r = client.post("/api/market/import",
                    json={"inst": "btc usdt", "bar": "1m", "candles": rows})
    assert r.status_code == 422, r.text


def test_market_import_rejects_bad_bar(make_client):
    client = make_client()
    rows = _import_rows(2)
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "7x", "candles": rows})
    assert r.status_code == 422, r.text
    assert "bar must be one of" in r.json()["detail"]


def test_market_import_vol_optional_defaults_to_zero(make_client):
    client = make_client()
    rows = [{"ts": 0, "open": 1.0, "high": 2.0, "low": 0.5, "close": 1.5}]
    r = client.post("/api/market/import",
                    json={"inst": "BTC-USDT", "bar": "1m", "candles": rows})
    assert r.status_code == 200, r.text
    got = client.get("/api/market/candles",
                     params={"inst": "BTC-USDT", "bar": "1m"}).json()
    assert got[0]["volume"] == 0.0
