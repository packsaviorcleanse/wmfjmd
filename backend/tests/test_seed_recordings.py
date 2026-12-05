# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""种子录制 + 离线回放验证测试（AlphaLoom D3 Task 11）。

自证 seed_recordings.py 的核心契约，**全程不联网**（fake transport 是纯本地函数）：
  1) record 模式跑演示回测 → llm_calls.sqlite 有若干条 request-hash→response；
  2) 委员会决策**有变化**（策略师 side 非恒定，风控官出现 veto 强制 hold）；
  3) copilot text_to_blueprint 触发编译期自修复（坏图 TYPE_MISMATCH → 修正图）；
  4) 离线回放（offline=True）同一回测**零配额**——cache_hits>0 且 cache_misses==0，
     且 transport 一次都不被调用（换成会炸的哨兵，命中即证明没联网）。

测试用 tmp_path 的独立录制库（不依赖仓库里入库的 data/llm_calls.sqlite），因此
hermetic 可 CI；同时验证了入库那份是同一条代码路径生成的。
"""
from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
from pathlib import Path

import pytest

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.backtest.runner import run_backtest
from alphaloom.copilot import blueprint as _copilot
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import load_loom_file, loads_loom
from alphaloom.llm.recording import RecordingLLMClient, ReplayMissError
from alphaloom.nodes.registry import REGISTRY

# --- 定位仓库根与 scripts/seed_recordings.py（backend/ 的上一级） --------------- #
_REPO_ROOT = Path(__file__).resolve().parents[2]
_SEED_PATH = _REPO_ROOT / "scripts" / "seed_recordings.py"
_DEMO_BLUEPRINT = _REPO_ROOT / "blueprints" / "agent_committee.loom"
_DEMO_MARKET_DB = _REPO_ROOT / "data" / "demo.sqlite"


def _load_seed_module():
    spec = importlib.util.spec_from_file_location("seed_recordings", _SEED_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["seed_recordings"] = mod
    spec.loader.exec_module(mod)
    return mod


seed_mod = _load_seed_module()


# 短窗口：够 warmup + 若干笔交易 + 若干 committee LLM 调用，但测试快。
_INST, _BAR = "BTC-USDT-SWAP", "1m"
_START, _END = 0, 120 * 60_000  # 前 ~120 根 1m bar


def _requires_demo_db():
    if not _DEMO_MARKET_DB.exists():
        pytest.skip(f"demo market db missing: {_DEMO_MARKET_DB} (run ensure_demo_db.py)")


def _record(tmp_db: Path) -> RecordingLLMClient:
    """用 fake transport（不联网）在 tmp_db 上录制一段演示回测。"""
    transport = seed_mod.make_fake_transport()
    client = RecordingLLMClient(transport, tmp_db, model=seed_mod.MODEL, offline=False)
    bp = load_loom_file(_DEMO_BLUEPRINT)
    source = SQLiteMarketData(_DEMO_MARKET_DB)
    run_backtest(bp, source, inst=_INST, bar=_BAR,
                 start_ms=_START, end_ms=_END, llm=client)
    source.close()
    return client


def test_demo_blueprint_compiles():
    """招牌演示蓝图 agent_committee.loom 编译通过（committee→…→risk_gate→execute 类型链成立）。"""
    bp = load_loom_file(_DEMO_BLUEPRINT)
    res = compile_blueprint(bp)
    assert res.ok, [e.to_dict() for e in res.errors]
    types = {n.type for n in bp.nodes}
    # 招牌蓝图确实含全套 LLM 决策 + RAG + 反思节点
    for t in ("committee", "knowledge_retrieve", "require_citations",
              "experience_retrieve", "reflector", "risk_gate", "execute_order"):
        assert t in types, f"demo blueprint missing {t!r}"


def test_record_mode_populates_db(tmp_path):
    """record 模式把若干条 request-hash→response 写进录制库（cache_misses>0）。"""
    _requires_demo_db()
    db = tmp_path / "llm_calls.sqlite"
    client = _record(db)
    assert client.cache_misses > 0
    n = sqlite3.connect(str(db)).execute("SELECT COUNT(*) FROM llm_calls").fetchone()[0]
    assert n > 0
    assert n == client.cache_misses  # 每次 miss 恰好写一行（唯一请求）


def test_committee_decisions_vary_and_veto_fires(tmp_path):
    """录制里委员会决策有变化：策略师 side 非恒定，且风控官出现 veto（代码级强制路径）。"""
    _requires_demo_db()
    db = tmp_path / "llm_calls.sqlite"
    _record(db)
    rows = sqlite3.connect(str(db)).execute(
        "SELECT request_json, response_json FROM llm_calls").fetchall()
    strat_sides, vetoes = set(), 0
    for rq, rs in rows:
        sysc = next((m["content"].lower() for m in json.loads(rq)["messages"]
                     if m["role"] == "system"), "")
        try:
            obj = json.loads(json.loads(rs)["choices"][0]["message"]["content"])
        except (json.JSONDecodeError, KeyError, TypeError):
            continue
        if "committee's strategist" in sysc:
            strat_sides.add(obj.get("side"))
        elif "committee's risk officer" in sysc and obj.get("veto"):
            vetoes += 1
    # 策略师不是恒 long：至少两种不同 side 出现
    assert len(strat_sides) >= 2, f"strategist side not varied: {strat_sides}"
    assert vetoes > 0, "risk officer never vetoed — veto path not exercised in seed"


def test_copilot_self_repair_recorded(tmp_path):
    """copilot text_to_blueprint 录制触发编译期自修复：坏图 TYPE_MISMATCH → 修正图 ok。"""
    db = tmp_path / "llm_calls.sqlite"
    transport = seed_mod.make_fake_transport()
    client = RecordingLLMClient(transport, db, model=seed_mod.MODEL, offline=False)
    out = _copilot.text_to_blueprint(
        "an EMA-cross trend follower routed through the risk gate",
        REGISTRY, client, max_retries=3)
    # 最终图编译通过
    assert compile_blueprint(loads_loom(json.dumps(out["loom"]))).ok
    # 自修复轨迹：第一轮编译失败（TYPE_MISMATCH），第二轮 ok
    joined = " ".join(out["notes"])
    assert "TYPE_MISMATCH" in joined
    assert "compiled OK" in joined


def test_text_to_node_self_repair_recorded(tmp_path):
    """演示 5（T4）：text_to_node 录制触发**沙箱**自修复——首版 import numpy 被
    import_denied 拒 → 第二版纯 python 通过。验证器是安全沙箱，不是编译器。"""
    db = tmp_path / "llm_calls.sqlite"
    transport = seed_mod.make_fake_transport()
    client = RecordingLLMClient(transport, db, model=seed_mod.MODEL, offline=False)

    out = seed_mod._run_node_demo(client)

    assert out["type"] == seed_mod.DEMO_NODE_TYPE
    assert len(out["notes"]) == 2
    assert "import_denied" in out["notes"][0] and "numpy" in out["notes"][0]
    assert "sandbox accepted" in out["notes"][1]
    assert "numpy" not in out["source"] and "statistics" in out["source"]
    # 草稿卫生：录制脚本跑完也不该把节点留在进程级 REGISTRY 里
    assert seed_mod.DEMO_NODE_TYPE not in REGISTRY


def test_text_to_node_offline_replay_is_zero_quota(tmp_path):
    """离线演示自证：录一次，再以 offline=True 重放同一 helper —— 两轮调用全命中，
    哨兵 transport 一次都没被碰（Text-to-Node 的自修复能断网播）。"""
    db = tmp_path / "llm_calls.sqlite"
    seed_mod._run_node_demo(
        RecordingLLMClient(seed_mod.make_fake_transport(), db,
                           model=seed_mod.MODEL, offline=False))

    def _forbidden(_req):
        raise AssertionError("offline replay must not hit the transport (network)")

    replay = RecordingLLMClient(_forbidden, db, model=seed_mod.MODEL, offline=True)
    out = seed_mod._run_node_demo(replay)

    assert out["type"] == seed_mod.DEMO_NODE_TYPE
    assert replay.cache_hits == 2 and replay.cache_misses == 0
    assert seed_mod.DEMO_NODE_TYPE not in REGISTRY


def test_offline_replay_is_zero_quota(tmp_path):
    """核心自证：先 record，再以 offline=True 重放同一回测 → cache_hits>0 且 cache_misses==0，
    且 transport（换成会炸的哨兵）一次都不被调用——证明零配额、没联网、无 ReplayMissError。"""
    _requires_demo_db()
    db = tmp_path / "llm_calls.sqlite"
    _record(db)  # 先录制

    def _forbidden(_req):
        raise AssertionError("offline replay must not hit the transport (network)")

    replay = RecordingLLMClient(_forbidden, db, model=seed_mod.MODEL, offline=True)
    bp = load_loom_file(_DEMO_BLUEPRINT)
    source = SQLiteMarketData(_DEMO_MARKET_DB)
    report = run_backtest(bp, source, inst=_INST, bar=_BAR,
                          start_ms=_START, end_ms=_END, llm=replay)
    source.close()

    assert report.bars > 0
    assert replay.cache_hits > 0, "offline replay produced no cache hits"
    assert replay.cache_misses == 0, "offline replay had cache misses (not zero-quota)"


def test_offline_miss_raises_when_uncached(tmp_path):
    """反证：offline 模式碰到没录过的请求会抛 ReplayMissError（不静默联网）。"""
    db = tmp_path / "llm_calls.sqlite"
    # 空库 + offline：任何 chat 都是 miss
    client = RecordingLLMClient(lambda r: {}, db, model=seed_mod.MODEL, offline=True)
    with pytest.raises(ReplayMissError):
        client.chat([{"role": "user", "content": "never recorded"}])


# --------------------------------------------------------------------------- #
# 非 seed 录制保护守卫：运行前后快照对比，只允许不降。
# --------------------------------------------------------------------------- #
def test_astron_guard_allows_same_or_growing_count():
    """守卫：录制行数不变或增长应放行，不抛异常。"""
    seed_mod._assert_astron_not_decreased(10, 10)   # 不变
    seed_mod._assert_astron_not_decreased(10, 12)   # 增长
    seed_mod._assert_astron_not_decreased(0, 1)        # 从空库开始


def test_astron_guard_blocks_decrease():
    """守卫：非 seed 录制行数下降必须 abort。"""
    with pytest.raises(SystemExit, match="astron-code-latest recordings decreased"):
        seed_mod._assert_astron_not_decreased(123, 100)


def test_seed_preserves_preexisting_astron_rows_of_any_count(tmp_path, monkeypatch):
    """seed() 应原样保留任意数量的既有非 seed 录制。"""
    _requires_demo_db()
    tmp_db = tmp_path / "llm_calls.sqlite"
    conn = sqlite3.connect(str(tmp_db))
    conn.execute(
        "CREATE TABLE IF NOT EXISTS llm_calls ("
        " hash TEXT PRIMARY KEY, request_json TEXT NOT NULL,"
        " response_json TEXT NOT NULL, created_at TEXT NOT NULL)")
    for i in range(7):
        conn.execute(
            "INSERT INTO llm_calls VALUES (?, ?, ?, ?)",
            (f"astron-{i}", json.dumps({"model": "astron-code-latest", "i": i}),
             json.dumps({"choices": []}), "2026-01-01T00:00:00+00:00"))
    conn.commit()
    conn.close()

    monkeypatch.setattr(seed_mod, "RECORD_DB", tmp_db)
    stats = seed_mod.seed(overwrite=True)  # 不应因 astron 行数 != 123 而 abort
    assert stats["model_distribution"].get("astron-code-latest") == 7  # 原样保留

    # 入库产物形态（2026-07-30 评审）：录制客户端对 live 连接设 WAL（见
    # llm/recording.py），curation 必须在 hash 进索引之前把它固化回 rollback ——
    # 否则下一次种子提交进 git 的就是一个 WAL 模式的产物 + 可能的伴生文件。
    assert stats["journal_mode"] == "delete"
    assert stats["journal_header"] == (1, 1)
    assert seed_mod._journal_header(tmp_db) == (1, 1)   # 落盘字节本身
    assert seed_mod._sidecars(tmp_db) == []             # 身边没有 -wal/-shm


def test_finalize_converts_a_wal_store_back_to_rollback(tmp_path):
    """固化器本身：一个真·WAL 库（录制客户端刚写过）→ rollback + 无伴生文件。

    直接驱动 RecordingLLMClient 造出 WAL 现场（这正是 curation 里发生的事），
    比整跑一遍 seed() 快得多，且断言的是同一个函数。
    """
    db = tmp_path / "artifact.sqlite"
    client = RecordingLLMClient(seed_mod.make_fake_transport(), db,
                                model=seed_mod.MODEL, offline=False)
    client.chat([{"role": "user", "content": "make me a row"}])
    assert seed_mod._journal_header(db) == (2, 2)       # 录制期确实是 WAL
    client.close()                                      # 转换需要独占访问

    out = seed_mod.finalize_committed_artifact(db)

    assert out == {"journal_mode": "delete", "header": (1, 1)}
    assert seed_mod._journal_header(db) == (1, 1)
    assert seed_mod._sidecars(db) == []
    # 数据完好：固化只改 journal 形态，不动内容
    assert sqlite3.connect(str(db)).execute(
        "SELECT COUNT(*) FROM llm_calls").fetchone()[0] == 1


def test_finalize_is_idempotent_on_an_already_rollback_store(tmp_path):
    """已经是 rollback 的库再固化一次：无操作、不报错（curation 可重复跑）。"""
    db = tmp_path / "plain.sqlite"
    conn = sqlite3.connect(str(db))
    conn.execute("CREATE TABLE llm_calls (hash TEXT PRIMARY KEY, request_json TEXT,"
                 " response_json TEXT, created_at TEXT)")
    conn.commit()
    conn.close()
    assert seed_mod.finalize_committed_artifact(db) == {
        "journal_mode": "delete", "header": (1, 1)}
    assert seed_mod._sidecars(db) == []
