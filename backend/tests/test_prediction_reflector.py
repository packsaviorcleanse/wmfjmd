# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import alphaloom.nodes  # 触发节点注册
from alphaloom.graph.model import NodeSpec
from alphaloom.nodes.registry import create_instance
from alphaloom.runtime.context import RunContext, SimClock


def _ctx():
    return RunContext(clock=SimClock(), run_id="t")


def _sig(direction, unpredictable=False):
    """带 next_bar_prediction 信封的 Augur 信号（反思节点从 node_trace 读预测）。"""
    return {"side": "hold", "qty": 0.0, "stop": None, "reason": "x",
            "node_trace": {"kind": "pa_two_stage", "validation": None,
                           "payload": {"next_bar_prediction":
                                       {"direction": direction, "unpredictable": unpredictable}}}}


def _candle(ts, close):
    return {"ts": ts, "open": close, "high": close, "low": close, "close": close, "volume": 1}


def _reflector(atr_mult=0.2):
    return create_instance(NodeSpec("r", "prediction_reflector", {"atr_mult": atr_mult}))


def test_first_bar_has_no_verdict():
    # 首根：没有上一根预测可评 → verdict None
    r = _reflector(); ctx = _ctx()
    out = r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(0, 100.0),
                         "ema": 100.0, "atr": 1.0})
    assert out["verdict"] is None


def test_bullish_call_that_rises_past_threshold_is_a_hit():
    # 第 1 根预测 bullish；第 2 根涨 0.5 > 0.2×ATR(1.0)=0.2 → pred_hit
    r = _reflector(); ctx = _ctx()
    r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(0, 100.0), "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("neutral"), "candle": _candle(60, 100.5),
                         "ema": 100.0, "atr": 1.0})
    v = out["verdict"]
    assert v["verdict"] == "pred_hit"
    assert v["pnl"] > 0                       # 有符号位移（ATR 单位）为正
    assert v["trade_key"] == "pred:60"
    assert "bucket" in v and v["lesson"]


def test_bullish_call_that_falls_is_a_miss():
    r = _reflector(); ctx = _ctx()
    r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(0, 100.0), "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("neutral"), "candle": _candle(60, 99.0),
                         "ema": 100.0, "atr": 1.0})
    assert out["verdict"]["verdict"] == "pred_miss"


def test_tiny_move_under_threshold_counts_as_flat():
    # 预测 neutral，第 2 根只动 0.1 < 门槛 0.2 → 实际=flat → neutral↔flat = hit
    r = _reflector(); ctx = _ctx()
    r.on_bar(ctx, {"signal": _sig("neutral"), "candle": _candle(0, 100.0), "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("neutral"), "candle": _candle(60, 100.1),
                         "ema": 100.0, "atr": 1.0})
    assert out["verdict"]["verdict"] == "pred_hit"


def test_unpredictable_prediction_is_not_scored_next_bar():
    # 第 1 根 Augur 弃权（unpredictable）→ 第 2 根不冤枉它，verdict None
    r = _reflector(); ctx = _ctx()
    r.on_bar(ctx, {"signal": _sig(None, unpredictable=True), "candle": _candle(0, 100.0),
                   "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(60, 105.0),
                         "ema": 100.0, "atr": 1.0})
    assert out["verdict"] is None


def test_verdict_uses_prediction_time_bucket_not_evaluation_time():
    # 预测在"平"行情发出（bucket_prev=range），评估棒 ema 陡升——verdict 仍归 range。
    r = _reflector(); ctx = _ctx()
    r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(0, 100.0), "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("neutral"), "candle": _candle(60, 100.5),
                         "ema": 120.0, "atr": 1.0})
    assert out["verdict"]["bucket"] == "range"


def test_missing_prediction_envelope_is_no_op():
    # 预热/preflight 棒的信号无 next_bar_prediction → 不留预测，不产 verdict
    r = _reflector(); ctx = _ctx()
    bare = {"side": "hold", "qty": 0.0, "stop": None, "reason": "warmup",
            "node_trace": {"kind": "pa_two_stage", "validation": None, "payload": {"error": "warmup"}}}
    r.on_bar(ctx, {"signal": bare, "candle": _candle(0, 100.0), "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(60, 105.0),
                         "ema": 100.0, "atr": 1.0})
    assert out["verdict"] is None


def test_verdict_carries_the_scored_prediction_direction():
    # verdict.pred_dir 必须是"被评估的那根"（上一根 pred_prev），不是本根 pred_now。
    # 上一根 bearish、本根 bullish 故意不同：若误用 pred_now，断言会失败。
    r = _reflector(); ctx = _ctx()
    r.on_bar(ctx, {"signal": _sig("bearish"), "candle": _candle(0, 100.0),
                   "ema": 100.0, "atr": 1.0})
    out = r.on_bar(ctx, {"signal": _sig("bullish"), "candle": _candle(60, 99.0),
                         "ema": 100.0, "atr": 1.0})
    assert out["verdict"]["pred_dir"] == "bearish"
