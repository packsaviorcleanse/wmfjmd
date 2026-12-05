"""经验库 v2：按 预测方向 聚合命中率（aggregate）+ pred_dir 列贯通。"""
import sqlite3

import alphaloom.nodes  # noqa: F401  触发节点注册
from alphaloom.graph.model import NodeSpec
from alphaloom.memory.experience_store import ExperienceStore
from alphaloom.nodes.registry import create_instance
from alphaloom.runtime.context import RunContext, SimClock


def _w(store, key, pred_dir, outcome, ts=None, bucket="trend_up"):
    store.write(bucket=bucket, trade_key=key, config_summary="",
                outcome=outcome, pnl=0.0, lesson="x", ts=ts, pred_dir=pred_dir)


def test_aggregate_counts_hits_and_rate_per_direction(tmp_path):
    s = ExperienceStore(tmp_path / "xp.sqlite")
    _w(s, "k1", "bullish", "pred_hit")
    _w(s, "k2", "bullish", "pred_miss")
    _w(s, "k3", "bullish", "pred_miss")
    _w(s, "k4", "bearish", "pred_hit")
    agg = s.aggregate(bucket="trend_up")
    assert agg["bullish"] == {"n": 3, "hits": 1, "rate": 1 / 3}
    assert agg["bearish"] == {"n": 1, "hits": 1, "rate": 1.0}
    assert agg["neutral"] == {"n": 0, "hits": 0, "rate": 0.0}


def test_aggregate_as_of_excludes_future_verdicts(tmp_path):
    s = ExperienceStore(tmp_path / "xp.sqlite")
    _w(s, "early", "bullish", "pred_hit", ts=1_000)
    _w(s, "late", "bullish", "pred_miss", ts=3_000)
    agg = s.aggregate(bucket="trend_up", as_of=2_000)
    assert agg["bullish"] == {"n": 1, "hits": 1, "rate": 1.0}   # 只看到 early


def test_aggregate_grandfathers_null_pred_dir(tmp_path):
    s = ExperienceStore(tmp_path / "xp.sqlite")
    _w(s, "k1", "bullish", "pred_hit")
    _w(s, "old", None, "pred_hit")                 # 旧库/committee 行：无方向
    agg = s.aggregate(bucket="trend_up")
    assert agg["bullish"]["n"] == 1
    assert sum(agg[d]["n"] for d in ("bullish", "bearish", "neutral")) == 1


def test_write_pred_dir_roundtrips_and_migrates_legacy_db(tmp_path):
    db = tmp_path / "old.sqlite"
    conn = sqlite3.connect(db)
    conn.execute(
        """CREATE TABLE experience (
               bucket TEXT NOT NULL, trade_key TEXT NOT NULL,
               config_summary TEXT NOT NULL, outcome TEXT NOT NULL,
               pnl REAL NOT NULL, lesson TEXT NOT NULL,
               PRIMARY KEY (bucket, trade_key))""")
    conn.execute("INSERT INTO experience VALUES ('trend_up','k0','','pred_hit',0.0,'x')")
    conn.commit()
    conn.close()

    s = ExperienceStore(db)                        # 迁移：补 ts + pred_dir 列
    _w(s, "k1", "bearish", "pred_hit")
    agg = s.aggregate(bucket="trend_up")
    assert agg["bearish"]["n"] == 1                # 新写入带方向
    assert agg["bullish"]["n"] == 0               # 旧行 pred_dir=NULL 不计入


def _wctx(ts=0):
    ctx = RunContext(clock=SimClock(), run_id="t")
    if ts:
        ctx.clock.advance(ts)
    return ctx


def test_write_node_persists_pred_dir_to_store(tmp_path):
    # 贯通证据：write 节点收 verdict.pred_dir → 库里 aggregate 能按该方向统计到。
    db = str(tmp_path / "xp.sqlite")
    node = create_instance(NodeSpec("w", "experience_write", {"db_path": db}))
    node.on_bar(_wctx(ts=10), {"verdict": {
        "bucket": "trend_up", "trade_key": "pred:60", "verdict": "pred_hit",
        "pred_dir": "bullish", "pnl": 0.5, "lesson": "x"}})
    agg = ExperienceStore(db).aggregate(bucket="trend_up")
    assert agg["bullish"] == {"n": 1, "hits": 1, "rate": 1.0}


def test_write_node_without_pred_dir_stays_backward_compatible(tmp_path):
    # committee 的 ReflectorNode verdict 无 pred_dir → 存 NULL，不计入方向，不崩。
    db = str(tmp_path / "xp.sqlite")
    node = create_instance(NodeSpec("w", "experience_write", {"db_path": db}))
    node.on_bar(_wctx(ts=10), {"verdict": {
        "bucket": "trend_up", "trade_key": "t:1", "verdict": "win",
        "pnl": 1.0, "lesson": "y"}})               # 无 pred_dir 键
    agg = ExperienceStore(db).aggregate(bucket="trend_up")
    assert sum(agg[d]["n"] for d in ("bullish", "bearish", "neutral")) == 0
