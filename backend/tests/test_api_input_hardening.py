# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import json

import pytest
from fastapi.testclient import TestClient

from alphaloom.api.app import create_app


BLUEPRINT = {
    "id": "validation",
    "name": "validation",
    "nodes": [],
    "edges": [],
    "meta": {},
}


@pytest.fixture
def client(tmp_path):
    app = create_app(
        db_path=tmp_path / "market.sqlite",
        runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path / "runs",
        blueprints_dir=tmp_path / "presets",
        user_blueprints_dir=tmp_path / "user",
        frontend_dist=tmp_path / "dist",
    )
    with TestClient(app) as test_client:
        yield test_client


def _run_body(**updates):
    return {
        "blueprint": BLUEPRINT,
        "inst": "BTC-USDT-SWAP",
        "bar": "1m",
        "cash": 10_000.0,
        "fee_rate": 0.0005,
        "slippage_bps": 0.0,
        "mode": "backtest",
        **updates,
    }


@pytest.mark.parametrize("updates", [
    {"cash": 0},
    {"cash": -1},
    {"fee_rate": -0.01},
    {"fee_rate": 0.2},
    {"slippage_bps": -1},
    {"slippage_bps": 1001},
    {"mode": "backtset"},
    {"inst": "../BTC"},
    {"start_ms": 2000, "end_ms": 1000},
    {"slipage_bps": 5},
])
def test_run_rejects_unsafe_or_unknown_values(client, updates):
    response = client.post("/api/runs", json=_run_body(**updates))
    assert response.status_code == 422, response.text


@pytest.mark.parametrize("field", ["cash", "fee_rate", "slippage_bps"])
@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf")])
def test_non_finite_run_numbers_return_clean_422(client, field, value):
    payload = json.dumps(_run_body(**{field: value}), allow_nan=True)
    response = client.post(
        "/api/runs",
        content=payload,
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 422, response.text
    assert "NaN" not in response.text
    assert "Infinity" not in response.text


def test_copilot_rejects_blank_prompt_and_unknown_field(client):
    blank = client.post("/api/copilot/blueprint", json={"nl": "   "})
    typo = client.post(
        "/api/copilot/blueprint", json={"nl": "build a strategy", "lng": "zh"})
    assert blank.status_code == 422
    assert typo.status_code == 422


@pytest.mark.parametrize("params", [
    {"inst": "../BTC", "bar": "1m"},
    {"inst": "BTC-USDT", "bar": "1m", "start": -1},
    {"inst": "BTC-USDT", "bar": "1m", "end": 4_102_444_800_001},
    {"inst": "BTC-USDT", "bar": "1m", "start": 2, "end": 1},
    {"inst": "BTC-USDT", "bar": "1m", "limit": 5001},
])
def test_market_query_rejects_invalid_bounds(client, params):
    response = client.get("/api/market/candles", params=params)
    assert response.status_code == 422, response.text
