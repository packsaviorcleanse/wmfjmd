"""calibration_retrieve：按当前桶聚合 桶×方向 命中率 → 一条校准文本。"""
import re

import alphaloom.nodes  # noqa: F401
from alphaloom.graph.model import NodeSpec
from alphaloom.memory.experience_store import ExperienceStore
from alphaloom.nodes.registry import create_instance
from alphaloom.runtime.context import RunContext, SimClock


def _seed(db, direction, hits, misses, bucket="trend_up", ts=1):
    s = ExperienceStore(db)
    for i in range(hits):
        s.write(bucket=bucket, trade_key=f"{direction}:h:{i}", config_summary="",
                outcome="pred_hit", pnl=0.0, lesson="x", ts=ts, pred_dir=direction)
    for i in range(misses):
        s.write(bucket=bucket, trade_key=f"{direction}:m:{i}", config_summary="",
                outcome="pred_miss", pnl=0.0, lesson="x", ts=ts, pred_dir=direction)


def _node(db, min_samples=5):
    return create_instance(NodeSpec(
        "c", "calibration_retrieve", {"db_path": str(db), "min_samples": min_samples}))


def _read(node, ema, ts=1_000_000, atr=1.0):
    candle = {"ts": ts, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}
    return node.on_bar(RunContext(clock=SimClock(), run_id="t"),
                       {"candle": candle, "ema": ema, "atr": atr})


def _read_trend_up(node):
    # 第一根 ema_prev=None → 桶=range（丢弃）；第二根 ema 上升 → 桶=trend_up。
    _read(node, ema=100.0, ts=1_000_000)
    return _read(node, ema=101.0, ts=1_000_060)["lessons"][0]


def test_weak_direction_triggers_downweight_advice(tmp_path):
    db = tmp_path / "xp.sqlite"
    _seed(db, "bullish", hits=5, misses=11)        # 5/16 ≈ 31% < 0.40
    text = _read_trend_up(_node(db))
    assert "Calibration @ trend_up" in text
    assert re.search(r"bullish \d+% \(5/16\)", text)
    assert "demand stronger confirmation" in text
    assert "calling bullish here" in text


def test_strong_direction_triggers_trust_advice(tmp_path):
    db = tmp_path / "xp.sqlite"
    _seed(db, "bearish", hits=12, misses=4)        # 12/16 = 75% > 0.60，同在 trend_up 桶
    text = _read_trend_up(_node(db))
    assert "held up" in text and "trust them more" in text


def test_cold_start_when_under_min_samples(tmp_path):
    db = tmp_path / "xp.sqlite"
    _seed(db, "bullish", hits=1, misses=1)         # 只有 2 条 < min_samples=5
    text = _read_trend_up(_node(db, min_samples=5))
    assert "still calibrating (2 next-bar calls" in text


def test_empty_store_is_cold_start_zero(tmp_path):
    text = _read_trend_up(_node(tmp_path / "xp.sqlite"))
    assert "still calibrating (0 next-bar calls" in text


def test_node_passes_candle_ts_as_as_of(tmp_path):
    db = tmp_path / "xp.sqlite"
    _seed(db, "bullish", hits=6, misses=0, ts=99_000)     # 未来教训
    node = _node(db, min_samples=1)
    _read(node, ema=100.0, ts=50_000)                     # ema_prev=None
    out = _read(node, ema=101.0, ts=50_001)               # as_of=50_001 < 99_000
    assert "still calibrating (0 next-bar calls" in out["lessons"][0]


def test_weak_direction_takes_precedence_over_strong(tmp_path):
    # 同桶里既有弱方向(bullish 5/16≈31%<0.40)又有强方向(bearish 12/16=75%>0.60)：
    # 计划规定 weak 优先——建议行只提"提高门槛"，不提"可信"。
    db = tmp_path / "xp.sqlite"
    _seed(db, "bullish", hits=5, misses=11)
    _seed(db, "bearish", hits=12, misses=4)
    advice = _read_trend_up(_node(db)).split("→")[1]
    assert "demand stronger confirmation" in advice
    assert "trust them more" not in advice
    assert "calling bullish here" in advice
