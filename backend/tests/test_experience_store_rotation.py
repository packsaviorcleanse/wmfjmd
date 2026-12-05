# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""经验库连接层：db 文件被外部轮换（重命名/删除）后仍可用（跟进 #2）。

``_connect()`` 是深思熟虑的设计：每次调用开一条短命连接并显式关闭（节点从不显式
close()，长命连接会泄漏句柄——Windows 上还会锁住 db 文件破坏测试 teardown）。但
``_init_db()`` 过去只在 ``__init__`` 里跑一次；用户把 db 文件外部重命名/删除（例如
把实验产物存成 .bak）后，下一次 ``_connect()`` 开出的连接看到的是一个全新/不存在的
文件——SQLite 会静默创建一个空文件，随后任何查询都会以 ``no such table: experience``
报死（这正是 run b70a0981bdbc 的死因）。

修复：把建表 + 索引 + ts/pred_dir 列迁移的 DDL 收进一个共享实现（``_ensure_schema``），
每次 ``_connect()`` 开出新连接都跑一遍（CREATE TABLE IF NOT EXISTS 全程幂等、够
便宜）；``_init_db`` 复用同一实现，不再重复 SQL 语句。
"""
import os

from alphaloom.memory.experience_store import ExperienceStore


def test_store_survives_external_db_rotation(tmp_path):
    db = tmp_path / "xp.sqlite"
    store = ExperienceStore(db)
    store.write(bucket="trend_up", trade_key="k1", config_summary="",
                outcome="win", pnl=1.0, lesson="第一条教训")
    assert store.retrieve(bucket="trend_up", top_k=5)

    # 外部轮换：把库文件挪成 .bak（模拟用户手工保存实验现场），db_path 原地空缺。
    rotated = tmp_path / "xp.sqlite.bak"
    os.replace(db, rotated)
    assert not db.exists()

    # 同一个 store 实例（不重建 ExperienceStore——复现 __init__ 里 _init_db 只跑
    # 一次、之后全靠每次调用新开的 _connect() 的真实场景）。修复前这里会因为
    # "no such table: experience" 直接炸掉。
    assert store.retrieve(bucket="trend_up", top_k=5) == []
    agg = store.aggregate(bucket="trend_up")
    assert agg["bullish"] == {"n": 0, "hits": 0, "rate": 0.0}
    store.write(bucket="trend_up", trade_key="k2", config_summary="",
                outcome="win", pnl=1.0, lesson="轮换后新教训")
    rows = store.retrieve(bucket="trend_up", top_k=5)
    assert [r["lesson"] for r in rows] == ["轮换后新教训"]

    # 原路径下的文件被自动重建（新 schema，空数据 + k2）；.bak 保留旧数据不受影响。
    assert db.exists()
    assert rotated.exists()


def test_store_survives_db_file_deleted_outright(tmp_path):
    """比重命名更激进：db 文件被直接删除（不留 .bak）——下一次调用仍应能建库。"""
    db = tmp_path / "xp2.sqlite"
    store = ExperienceStore(db)
    store.write(bucket="range", trade_key="k1", config_summary="",
                outcome="win", pnl=1.0, lesson="将被删除")
    os.remove(db)
    assert not db.exists()

    assert store.retrieve(bucket="range", top_k=5) == []
    store.write(bucket="range", trade_key="k2", config_summary="",
                outcome="win", pnl=1.0, lesson="删除后重建")
    rows = store.retrieve(bucket="range", top_k=5)
    assert [r["lesson"] for r in rows] == ["删除后重建"]
