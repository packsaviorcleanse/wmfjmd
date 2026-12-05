# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import json
import math
import sqlite3
from pathlib import Path

import pytest

import alphaloom.nodes  # noqa: F401
from alphaloom.backtest.runner import run_backtest
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import NodeSpec, load_loom_file
from alphaloom.nodes.registry import REGISTRY, create_instance, get_node_def
from alphaloom.runtime.context import RunContext, SimClock
from tests.fixtures.synth import gen_candles


REPO = Path(__file__).resolve().parents[2]
BLUEPRINT = REPO / "blueprints" / "evidence_fusion.loom"


def _ctx():
    return RunContext(clock=SimClock(), run_id="research-test")


def _candle(index, close, *, high=None, low=None, volume=10.0):
    return {
        "ts": index * 60_000,
        "open": close,
        "high": close if high is None else high,
        "low": close if low is None else low,
        "close": close,
        "volume": volume,
    }


def test_research_library_adds_meaningful_bilingual_nodes():
    expected = {
        "candle_quality", "rate_of_change", "realized_volatility", "volatility_ratio",
        "rolling_zscore", "donchian_channel", "macd", "adx", "volume_zscore",
        "regime_score", "trend_evidence_signal", "momentum_evidence_signal",
        "breakout_evidence_signal", "signal_consensus", "evidence_quorum",
        "volatility_veto",
    }
    assert expected <= set(REGISTRY)
    for node_type in expected:
        node_def = get_node_def(node_type)
        assert isinstance(node_def.title, dict) and set(node_def.title) >= {"zh", "en"}
        assert isinstance(node_def.description, dict) and set(node_def.description) >= {"zh", "en"}
        assert node_def.cost.deterministic is True


def test_prior_channel_excludes_the_current_candle():
    node = create_instance(NodeSpec("d", "donchian_channel", {"period": 3}))
    ctx = _ctx()
    for index, close in enumerate((10.0, 11.0, 12.0)):
        output = node.on_bar(ctx, {"candle": _candle(index, close, high=close + 0.5, low=close - 0.5)})
        assert output["upper"] is None
    breakout = node.on_bar(ctx, {"candle": _candle(3, 20.0, high=21.0, low=19.0)})
    assert breakout["upper"] == pytest.approx(12.5)
    assert breakout["lower"] == pytest.approx(9.5)


def test_return_volatility_and_macd_warm_up_without_future_data():
    ctx = _ctx()
    roc = create_instance(NodeSpec("roc", "rate_of_change", {"period": 2}))
    volatility = create_instance(NodeSpec("vol", "realized_volatility", {"period": 2}))
    macd = create_instance(NodeSpec("macd", "macd", {"fast": 2, "slow": 3, "signal": 2}))
    roc_values, vol_values, macd_values = [], [], []
    for index, close in enumerate((100.0, 110.0, 121.0, 118.0)):
        candle = _candle(index, close)
        roc_values.append(roc.on_bar(ctx, {"candle": candle})["value"])
        vol_values.append(volatility.on_bar(ctx, {"candle": candle})["value"])
        macd_values.append(macd.on_bar(ctx, {"candle": candle})["histogram"])
    assert roc_values[:2] == [None, None]
    assert roc_values[2] == pytest.approx(0.21)
    assert vol_values[:2] == [None, None]
    assert vol_values[2] == pytest.approx(0.0)
    assert macd_values[:3] == [None, None, None]
    assert math.isfinite(macd_values[3])


def test_consensus_records_every_vote_and_flattens_when_agreement_is_lost():
    node = create_instance(NodeSpec("c", "signal_consensus", {"min_votes": 2}))
    ctx = _ctx()
    long = {"side": "long", "qty": 0.0, "stop": 95.0, "reason": "vote"}
    hold = {"side": "hold", "qty": 0.0, "stop": None, "reason": "wait"}
    first = node.on_bar(ctx, {"trend": long, "momentum": long, "breakout": hold,
                              "regime_score": 0.7})["signal"]
    assert first["side"] == "long"
    assert first["confidence"] == pytest.approx(2 / 3)
    assert first["node_trace"]["payload"]["votes"] == {
        "trend": "long", "momentum": "long", "breakout": "hold"
    }
    unchanged = node.on_bar(ctx, {"trend": long, "momentum": long, "breakout": hold,
                                  "regime_score": 0.7})["signal"]
    assert unchanged["side"] == "hold"
    lost = node.on_bar(ctx, {"trend": hold, "momentum": hold, "breakout": hold,
                             "regime_score": 0.1})["signal"]
    assert lost["side"] == "flat" and lost["reason"] == "evidence consensus lost"


def test_evidence_quorum_fails_closed_and_writes_authoritative_trace():
    node = create_instance(NodeSpec("q", "evidence_quorum", {"min_confidence": 0.66}))
    ctx = _ctx()
    candidate = {
        "side": "long", "qty": 0.0, "stop": 95.0, "reason": "candidate",
        "confidence": 2 / 3,
        "node_trace": {"kind": "signal_consensus", "validation": None,
                       "payload": {"votes": {"trend": "long", "momentum": "long"}}},
    }
    measurements = {"adx": 30.0, "roc": 0.02, "volatility_ratio": 1.1, "volume_z": 0.5}
    passed = node.on_bar(ctx, {"signal": candidate, "data_valid": True, **measurements})
    assert passed["passed"] is True and passed["signal"]["side"] == "long"
    assert passed["signal"]["node_trace"]["kind"] == "evidence_quorum"
    assert passed["signal"]["node_trace"]["payload"]["consensus"]["votes"]["trend"] == "long"
    invalid = node.on_bar(ctx, {"signal": candidate, "data_valid": False, **measurements})
    assert invalid["passed"] is False and invalid["signal"]["side"] == "flat"


def test_flagship_blueprint_compiles_as_a_deterministic_24_node_graph():
    blueprint = load_loom_file(BLUEPRINT)
    result = compile_blueprint(blueprint)
    assert result.ok, [error.to_dict() for error in result.errors]
    assert len(blueprint.nodes) == 24 and len(blueprint.edges) == 47
    assert result.certificate.deterministic_ratio == 1.0
    assert result.certificate.llm_calls_per_bar == 0
    assert result.certificate.warmup_bars == 97
    assert blueprint.meta["paper_live_only"] is True
    assert blueprint.meta["basis_status"] == "research_hypothesis_not_validated_edge"
    assert len(blueprint.meta["evidence_basis"]) == 4


def test_flagship_blueprint_runs_end_to_end_and_records_replayable_quorum(tmp_path):
    db = SQLiteMarketData(tmp_path / "market.sqlite")
    upward = gen_candles(600, seed=91, trend=0.0015, vol=0.003)
    downward = gen_candles(
        600,
        seed=92,
        trend=-0.0015,
        vol=0.003,
        start_ts=upward[-1]["ts"] + 60_000,
        start_price=upward[-1]["close"],
    )
    db.insert_candles("BTC-USDT-SWAP", "1m", upward + downward)
    report = run_backtest(
        load_loom_file(BLUEPRINT),
        db,
        inst="BTC-USDT-SWAP",
        bar="1m",
        record_dir=tmp_path,
    )
    db.close()

    assert report.bars == 1200
    assert report.summary["num_trades"] >= 1
    assert report.summary["halted"] is False
    assert report.certificate["deterministic_ratio"] == 1.0
    assert report.market_data_manifest["bars"] == 1200

    recording = sqlite3.connect(report.recording_path)
    rows = recording.execute(
        "SELECT outputs_json FROM node_io WHERE run_id=? AND node_id='quorum' ORDER BY event_idx",
        (report.run_id,),
    ).fetchall()
    recording.close()
    assert len(rows) == 1200
    decoded = [json.loads(row[0]) for row in rows]
    trace_rows = [
        row for row in decoded
        if row.get("signal", {}).get("value", {}).get("node_trace", {}).get("kind") == "evidence_quorum"
    ]
    assert len(trace_rows) == 1200
    payload = trace_rows[-1]["signal"]["value"]["node_trace"]["payload"]
    assert set(payload["measurements"]) == {
        "adx", "rate_of_change", "volatility_ratio", "volume_zscore"
    }
