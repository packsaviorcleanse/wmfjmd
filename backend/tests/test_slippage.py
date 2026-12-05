# free signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_slippage.py
"""D-Task 1: slippage-aware fills — buy fills up, sell fills down, bps=0 is a
byte-identical regression lock, and the report summary self-describes the
fill assumption it ran under."""
import json
import time
import alphaloom.nodes  # noqa: F401  触发内置节点注册
from fastapi.testclient import TestClient
from alphaloom.api.app import create_app
from alphaloom.backtest.runner import run_backtest
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import loads_loom
from tests.fixtures.synth import gen_candles

# ema_cross-style minimal loom (same node graph as blueprints/ema_cross.loom,
# minus the kill_switch sidecar which isn't needed to produce fills) —
# deterministic long entry on the up-trend half, cross-down reversal on the
# down-trend half, so both a buy fill and a sell fill are guaranteed.
_BP = json.dumps({
    "id": "t_slip", "name": "t_slip", "meta": {},
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "X", "bar": "1m"}},
        {"id": "ema_fast", "type": "ema", "params": {"period": 12}},
        {"id": "ema_slow", "type": "ema", "params": {"period": 26}},
        {"id": "atr", "type": "atr", "params": {"period": 14}},
        {"id": "cross", "type": "cross_signal", "params": {"atr_mult": 2}},
        {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
        {"id": "risk", "type": "risk_gate", "params": {"max_qty": 100, "require_stop": True}},
        {"id": "exec", "type": "execute_order", "params": {}},
    ],
    "edges": [
        {"from": "feed.out", "to": "ema_fast.candle"},
        {"from": "feed.out", "to": "ema_slow.candle"},
        {"from": "feed.out", "to": "atr.candle"},
        {"from": "ema_fast.value", "to": "cross.fast"},
        {"from": "ema_slow.value", "to": "cross.slow"},
        {"from": "feed.out", "to": "cross.candle"},
        {"from": "atr.value", "to": "cross.atr"},
        {"from": "cross.signal", "to": "sizer.signal"},
        {"from": "feed.out", "to": "sizer.candle"},
        {"from": "sizer.sized", "to": "risk.signal"},
        {"from": "risk.stamped", "to": "exec.signal"},
    ],
})

def _source(tmp_path):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    up = gen_candles(300, seed=11, trend=0.002)
    down = gen_candles(300, seed=12, trend=-0.002,
                       start_ts=up[-1]["ts"] + 60_000, start_price=up[-1]["close"])
    db.insert_candles("X", "1m", up + down)
    return db

def _run(tmp_path, **kw):
    return run_backtest(loads_loom(_BP), _source(tmp_path), inst="X", bar="1m", **kw)

def test_buy_fill_price_shifts_up_with_slippage(tmp_path):
    ctrl = _run(tmp_path, slippage_bps=0.0)
    buy_ctrl = next(f for f in ctrl.fills if f["side"] == "buy")
    slipped = _run(tmp_path, slippage_bps=5)
    buy_slip = next(f for f in slipped.fills
                    if f["side"] == "buy" and f["ts"] == buy_ctrl["ts"])
    assert buy_slip["price"] == buy_ctrl["price"] * (1 + 5 / 1e4)

def test_sell_fill_price_shifts_down_with_slippage(tmp_path):
    ctrl = _run(tmp_path, slippage_bps=0.0)
    sell_ctrl = next(f for f in ctrl.fills if f["side"] == "sell")
    slipped = _run(tmp_path, slippage_bps=5)
    sell_slip = next(f for f in slipped.fills
                     if f["side"] == "sell" and f["ts"] == sell_ctrl["ts"])
    assert sell_slip["price"] == sell_ctrl["price"] * (1 - 5 / 1e4)

def test_slippage_bps_zero_is_byte_identical_to_control(tmp_path):
    # Regression lock: not passing slippage_bps at all (today's callers) must
    # produce the exact same fills as explicitly passing 0.0 (new default).
    control = _run(tmp_path)
    explicit_zero = _run(tmp_path, slippage_bps=0.0)
    assert len(control.fills) > 0          # sanity — a fill actually occurred
    assert control.fills == explicit_zero.fills

def test_summary_stamps_slippage_bps(tmp_path):
    report = _run(tmp_path, slippage_bps=5)
    assert report.summary["slippage_bps"] == 5


def test_slippage_bps_survives_http_boundary(tmp_path):
    # Regression lock for the RunIn schema boundary: slippage_bps used to reach
    # PaperBroker via params.get("slippage_bps", 0) but was never declared on the
    # request model, so pydantic's default extra="ignore" silently dropped it
    # before it ever reached run_backtest (fixed in commit 00dfa9f). This drives
    # a real POST /api/runs through create_app/TestClient — same fixture shape
    # as test_blueprint_versioning.py — so a future re-regression fails loudly
    # at the HTTP boundary, not just at the run_backtest() call site above.
    db_path = tmp_path / "demo.sqlite"
    market = SQLiteMarketData(db_path)
    up = gen_candles(300, seed=11, trend=0.002)
    down = gen_candles(300, seed=12, trend=-0.002,
                       start_ts=up[-1]["ts"] + 60_000, start_price=up[-1]["close"])
    market.insert_candles("X", "1m", up + down)
    market.close()

    app = create_app(db_path=db_path, runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=tmp_path / "no_presets",
                     user_blueprints_dir=tmp_path / "user_blueprints",
                     frontend_dist=tmp_path / "no_dist")
    try:
        client = TestClient(app)
        body = {
            "blueprint": json.loads(_BP),
            "inst": "X",
            "bar": "1m",
            "cash": 10_000.0,
            "fee_rate": 0.0005,
            "playback_ms": 0,
            "ws_wait_ms": 0,
            "breakpoints": [],
            "mode": "backtest",
            "slippage_bps": 5,
        }
        r = client.post("/api/runs", json=body)
        assert r.status_code == 200, r.text
        run_id = r.json()["run_id"]

        row = None
        for _ in range(200):        # bounded poll — background worker thread
            got = client.get(f"/api/runs/{run_id}")
            assert got.status_code == 200, got.text
            row = got.json()
            if row["status"] in ("completed", "halted", "failed"):
                break
            time.sleep(0.05)
        assert row is not None and row["status"] == "completed", row

        assert row["report"]["summary"]["slippage_bps"] == 5
    finally:
        app.state.store.close()
