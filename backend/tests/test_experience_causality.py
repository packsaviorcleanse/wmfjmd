# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""经验库因果性：as-of 过滤（复核抓到的未来函数）。

修复前：ExperienceStore 无时间列、retrieve 无时间界，写入与检索共享
data/experience.sqlite——先跑一轮带 experience_write 的会话再回测同一时间窗，
1 月的棒能读到 3 月交易蒸馏的教训。原作结构上不可能（它的回测从不调 AI），
我们的 Studio 回测跑全图，会。这违反 AlphaLoom 自己的因果论。

修复：experience 表加 ts 列（写入时盖当前棒的时钟戳）；retrieve 接受 as_of，
只返回 ts ≤ as_of 的教训。旧库无 ts 的行走祖父条款（视为无时间、仍可见）——
新写入全部带戳，往后因果成立；此让步在台账有记。
"""
import sqlite3

import alphaloom.nodes  # noqa: F401
from alphaloom.graph.model import NodeSpec
from alphaloom.memory.experience_store import ExperienceStore
from alphaloom.nodes.registry import create_instance
from alphaloom.runtime.context import RunContext, SimClock


def _write(store, key, lesson, ts=None, bucket="range"):
    store.write(bucket=bucket, trade_key=key, config_summary="",
                outcome="win", pnl=1.0, lesson=lesson, ts=ts)


# ── 存储层 ───────────────────────────────────────────────────────────────────
def test_store_retrieve_filters_by_as_of(tmp_path):
    store = ExperienceStore(tmp_path / "exp.sqlite")
    _write(store, "t1", "早教训", ts=1_000)
    _write(store, "t2", "晚教训", ts=3_000)

    early = [r["lesson"] for r in store.retrieve(bucket="range", top_k=5, as_of=2_000)]
    assert early == ["早教训"]
    assert len(store.retrieve(bucket="range", top_k=5, as_of=3_000)) == 2


def test_store_without_as_of_keeps_legacy_behavior(tmp_path):
    store = ExperienceStore(tmp_path / "exp.sqlite")
    _write(store, "t1", "a", ts=1_000)
    _write(store, "t2", "b", ts=3_000)
    assert len(store.retrieve(bucket="range", top_k=5)) == 2


def test_store_migrates_legacy_schema_and_grandfathers_null_ts(tmp_path):
    """旧库（无 ts 列）→ 打开即迁移；旧行 ts=NULL 走祖父条款（as_of 下仍可见）。"""
    db = tmp_path / "old.sqlite"
    conn = sqlite3.connect(db)
    conn.execute(
        """CREATE TABLE experience (
               bucket TEXT NOT NULL, trade_key TEXT NOT NULL,
               config_summary TEXT NOT NULL, outcome TEXT NOT NULL,
               pnl REAL NOT NULL, lesson TEXT NOT NULL,
               PRIMARY KEY (bucket, trade_key))""")
    conn.execute("INSERT INTO experience VALUES ('range','k0','','win',1.0,'旧教训')")
    conn.commit()
    conn.close()

    store = ExperienceStore(db)                     # 迁移：补 ts 列
    _write(store, "k1", "新教训", ts=5_000)

    lessons = [r["lesson"] for r in store.retrieve(bucket="range", top_k=5, as_of=100)]
    assert "旧教训" in lessons                      # NULL ts 祖父条款
    assert "新教训" not in lessons                  # 新写入服从因果


# ── 节点层 ───────────────────────────────────────────────────────────────────
def _ctx(ts=0):
    ctx = RunContext(clock=SimClock(), run_id="t")
    if ts:
        ctx.clock.advance(ts)
    return ctx


def test_retrieve_node_passes_candle_ts_as_as_of(tmp_path):
    db = str(tmp_path / "exp.sqlite")
    _write(ExperienceStore(db), "future", "未来的教训", ts=99_000)
    node = create_instance(NodeSpec("exp", "experience_retrieve", {"db_path": db}))

    candle = {"ts": 50_000, "open": 1, "high": 2, "low": 0, "close": 1, "volume": 1}
    out = node.on_bar(_ctx(), {"candle": candle, "ema": None, "atr": None})
    assert out["lessons"] == []                     # 教训产生于本棒之后 → 不可见

    later = {**candle, "ts": 100_000}
    out = node.on_bar(_ctx(), {"candle": later, "ema": None, "atr": None})
    assert out["lessons"] == ["未来的教训"]


def test_write_node_stamps_the_clock_ts(tmp_path):
    db = str(tmp_path / "exp.sqlite")
    node = create_instance(NodeSpec("w", "experience_write", {"db_path": db}))
    node.on_bar(_ctx(ts=42_000), {"verdict": {
        "bucket": "range", "trade_key": "k", "verdict": "win",
        "pnl": 1.0, "lesson": "教训"}})

    store = ExperienceStore(db)
    assert store.retrieve(bucket="range", top_k=5, as_of=42_000)
    assert store.retrieve(bucket="range", top_k=5, as_of=41_999) == []
