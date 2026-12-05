# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_bar_values.py
import json
from alphaloom.backtest.runner import run_backtest
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import loads_loom
from tests.fixtures.synth import gen_candles

_BP = json.dumps({
    "id": "t_values", "name": "t", "meta": {},
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "X", "bar": "1m"}},
        {"id": "ema", "type": "ema", "params": {"period": 3}},
    ],
    "edges": [{"from": "feed.out", "to": "ema.candle"}],
})

def _source(tmp_path, n=10):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(n, seed=1))
    return db

def test_every_bar_payload_carries_compact_values(tmp_path):
    payloads = []
    run_backtest(loads_loom(_BP), _source(tmp_path), inst="X", bar="1m",
                 on_bar=payloads.append)
    assert len(payloads) == 10
    for p in payloads:
        assert set(p["values"]) == {"feed", "ema"}
    # unstamped, real values: feed's candle close matches the bar payload close
    assert payloads[3]["values"]["feed"]["out"]["close"] == payloads[3]["close"]
    assert isinstance(payloads[9]["values"]["ema"]["value"], float)

def test_pause_receives_midwave_values(tmp_path):
    paused = []
    def fake_pause(node_id, ev, inputs, values=None):
        paused.append((node_id, values))
    run_backtest(loads_loom(_BP), _source(tmp_path, n=3), inst="X", bar="1m",
                 breakpoints="all", on_pause=fake_pause)
    # first pause of the run is at the first node in topo order, BEFORE it ran:
    first_node, first_values = paused[0]
    assert first_node == "feed" and first_values == {}
    # pause at ema on bar 0: feed already ran this bar, ema itself has not
    at_ema = next((n, v) for n, v in paused if n == "ema")
    assert "feed" in at_ema[1] and "ema" not in at_ema[1]

def test_no_on_bar_no_pause_still_works(tmp_path):
    report = run_backtest(loads_loom(_BP), _source(tmp_path), inst="X", bar="1m")
    assert report.bars == 10
