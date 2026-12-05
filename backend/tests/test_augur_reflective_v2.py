"""Augur·Reflective_v2：桶×方向校准蓝图——编译接线 + 可证伪 e2e。

可证伪性（spec 要求）：v2 的核心是把 pred_dir 从 reflector→write→列→aggregate
贯通。若接断，pred_dir 全 NULL → aggregate 各方向 n=0 → 永久冷启动。e2e 因此
断言"跑完后库里某桶方向统计 n>0"——接断即失败，不会被冷启动文本蒙混过关。"""
import re
import uuid
from pathlib import Path

import alphaloom.nodes  # noqa: F401
from alphaloom.backtest.runner import run_backtest
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import loads_loom
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.data.source import bar_to_ms
from alphaloom.llm.recording import RecordingLLMClient
from alphaloom.memory.experience_store import ExperienceStore
from alphaloom.nodes.rag_nodes import _format_calibration
from tests.test_pa_live_soak import PATransport
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]
_DIRS = ("bullish", "bearish", "neutral")
_BUCKETS = ("trend_up", "trend_down", "range")


def _loom():
    return loads_loom((REPO / "blueprints" / "augur_reflective_v2.loom").read_text(encoding="utf-8"))


def test_v2_compiles_and_swaps_retrieval_for_calibration():
    bp = _loom()
    assert bp.id == "augur_reflective_v2"
    assert "v2" in bp.name
    types = {n.id: n.type for n in bp.nodes}
    assert types.get("calib") == "calibration_retrieve"     # 读取侧已换成校准
    assert "experience_retrieve" not in types.values()      # 旧读取侧已移除
    assert types.get("pred_ref") == "prediction_reflector"  # 写库侧不变
    assert types.get("xp_write") == "experience_write"
    pa = next(n for n in bp.nodes if n.id == "pa")
    assert pa.params.get("use_experience") is True
    calib = next(n for n in bp.nodes if n.id == "calib")
    xpw = next(n for n in bp.nodes if n.id == "xp_write")
    assert calib.params.get("db_path") == xpw.params.get("db_path")   # 同库
    r = compile_blueprint(bp, bars_per_day=86_400_000 // bar_to_ms("15m"))
    assert r.ok, [e.to_dict() for e in r.errors]
    edges = {(b.src_node, b.src_port, dst_node, b.dst_port)
             for dst_node, binds in r.bindings.items() for b in binds}
    assert ("calib", "lessons", "pa", "lessons") in edges
    assert ("pred_ref", "verdict", "xp_write", "verdict") in edges


def test_v2_e2e_populates_direction_stats_falsifiable(tmp_path):
    bp = _loom()
    xp_db = str(tmp_path / "v2_xp.sqlite")
    for n in bp.nodes:                       # 隔离到 tmp（不污染 data/）
        if n.id in ("calib", "xp_write"):
            n.params["db_path"] = xp_db

    src = SQLiteMarketData(tmp_path / "demo.sqlite")
    candles = gen_candles(60, seed=777, trend=0.0015, start_price=100)
    src.insert_candles("SOL-USDT-SWAP", "15m", candles)
    llm = RecordingLLMClient(PATransport(), tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
                             model="v2-model", offline=False)

    rep = run_backtest(bp, src, inst="SOL-USDT-SWAP", bar="15m",
                       initial_cash=10_000.0, fee_rate=0.0005, llm=llm)
    assert rep.bars == 60

    # 可证伪核心：pred_dir 真贯通 → 某桶某方向 n>0。接断→全 NULL→全 0→此断言失败。
    store = ExperienceStore(xp_db)
    as_of = candles[-1]["ts"] + 1
    total = sum(store.aggregate(bucket=b, as_of=as_of)[d]["n"]
                for b in _BUCKETS for d in _DIRS)
    assert total > 0, "pred_dir 没贯通到库——方向统计全空（会静默退化为永久冷启动）"

    # 文本路径：被填充的桶格式化出的是 enough-history（含 N% (h/n)），非冷启动。
    for b in _BUCKETS:
        agg = store.aggregate(bucket=b, as_of=as_of)
        if sum(agg[d]["n"] for d in _DIRS) >= 1:
            text = _format_calibration(b, agg, min_samples=1)
            assert re.search(r"\d+% \(\d+/\d+\)", text)
            break
    else:
        assert False, "没有任何桶被填充方向统计"
