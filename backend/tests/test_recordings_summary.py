# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""Missing-UI A/8：GET /api/recordings/summary —— 录制库只读概览。

契约：{total, by_model, db_path_basename}；路径来源封闭（只读**应用自己的**录制
客户端路径，请求不携带任何路径）；库缺席/不可读 → 诚实空概览 {total:0,
by_model:{}}（mode=ro 探测，绝不凭空建库）；响应只回 basename，不泄全路径。

评审 BLOCKING 复现记录：初版为了三个整数把整张 llm_calls 拉进内存
（``SELECT request_json`` + fetchall + 逐行 json.loads）。在真实的
data/llm_calls.sqlite（1.5 GB / 6987 行）上实测 RSS 20.8 MB → 1646.5 MB、
3.3 s 热/7 s 冷，而 Eval 页每次挂载都打一次。更糟的是那几秒的 mode=ro 扫描在
非 WAL 库上持住 SHARED 锁：同一时刻 miss 的实盘调用在 INSERT 时撞 5 s
busy_timeout → OperationalError，**一条已经付过真钱的 LLM 响应就此丢失**。
本文件因此锁三件事：聚合在 SQL 里做（Python 侧不物化行）、录制库是 WAL、
读扫描进行中写者照样提交成功。
"""
import json
import sqlite3
import threading
import tracemalloc
from pathlib import Path

from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient

REPO = Path(__file__).resolve().parents[2]


def _mk_client(tmp_path, llm_client):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.close()
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path,
                     blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp",
                     frontend_dist=tmp_path / "nd",
                     llm_client=llm_client)
    return TestClient(app)


def _transport(_request):
    return {"choices": [{"message": {"content": "ok"}}]}


def test_recordings_summary_counts_by_model(tmp_path):
    """播种：同一录制库上两个不同 model 的客户端各录几条 → 概览逐 model 计数。"""
    seed_db = tmp_path / "llm_seed.sqlite"
    a = RecordingLLMClient(_transport, seed_db, model="model-a", offline=False)
    a.chat([{"role": "user", "content": "one"}])
    a.chat([{"role": "user", "content": "two"}])
    b = RecordingLLMClient(_transport, seed_db, model="model-b", offline=False)
    b.chat([{"role": "user", "content": "one"}])

    client = _mk_client(tmp_path, b)          # 应用自己的客户端指向种子库
    r = client.get("/api/recordings/summary")
    assert r.status_code == 200, r.text
    assert r.json() == {"total": 3,
                        "by_model": {"model-a": 2, "model-b": 1},
                        "db_path_basename": "llm_seed.sqlite"}


def test_recordings_summary_dedupes_identical_requests(tmp_path):
    """同请求二录不增行（INSERT OR REPLACE by hash）——概览如实反映库里真行数。"""
    seed_db = tmp_path / "llm_dedupe.sqlite"
    a = RecordingLLMClient(_transport, seed_db, model="model-a", offline=False)
    a.chat([{"role": "user", "content": "same"}])
    a.chat([{"role": "user", "content": "same"}])   # 第二次命中缓存，不再落库
    client = _mk_client(tmp_path, a)
    assert client.get("/api/recordings/summary").json() == {
        "total": 1, "by_model": {"model-a": 1},
        "db_path_basename": "llm_dedupe.sqlite"}


def test_recordings_summary_buckets_rows_without_a_model_key_as_unknown(tmp_path):
    """混合夹具（含一行没有 model 键、一行 model 为空串）：SQL 聚合的结果必须与
    旧的逐行 Python 逻辑逐字一致——json_extract 返回 NULL/空 → "unknown" 桶，
    如实计数而不是静默丢弃。"""
    seed_db = tmp_path / "llm_mixed.sqlite"
    client_a = RecordingLLMClient(_transport, seed_db, model="model-a", offline=False)
    client_a.chat([{"role": "user", "content": "one"}])
    # 手工插入两条"历史行"：一条没有 model 键、一条 model 是空串
    with sqlite3.connect(seed_db) as conn:
        conn.execute("INSERT INTO llm_calls VALUES (?,?,?,?)",
                     ("h1", json.dumps({"messages": []}), "{}", "2026-01-01T00:00:00"))
        conn.execute("INSERT INTO llm_calls VALUES (?,?,?,?)",
                     ("h2", json.dumps({"model": "", "messages": []}), "{}",
                      "2026-01-01T00:00:00"))
        conn.commit()

    client = _mk_client(tmp_path, client_a)
    body = client.get("/api/recordings/summary").json()
    assert body == {"total": 3, "by_model": {"model-a": 1, "unknown": 2},
                    "db_path_basename": "llm_mixed.sqlite"}
    # 与"老实现"（逐行 json.loads 分桶）逐字一致的独立复算
    with sqlite3.connect(seed_db) as conn:
        rows = conn.execute("SELECT request_json FROM llm_calls").fetchall()
    expected: dict[str, int] = {}
    for (raw,) in rows:
        model = json.loads(raw).get("model")
        key = str(model) if model else "unknown"
        expected[key] = expected.get(key, 0) + 1
    assert body["by_model"] == expected and body["total"] == len(rows)


def test_recordings_summary_does_not_materialize_the_corpus(tmp_path):
    """聚合必须在 SQL 里做：Python 侧峰值内存与语料规模**无关**。

    播 12 行 × 512 KB ≈ 6 MB 的 request_json，测量端点调用期间的 Python 峰值
    分配。旧实现把每一行都变成 Python str（≥ 语料本身大小）；SQL 聚合只落地
    每个 model 一行。阈值取 1.5 MB——比语料小一个数量级，又远高于 HTTP 栈本身
    的开销，不会因环境抖动误报。
    """
    seed_db = tmp_path / "llm_big.sqlite"
    RecordingLLMClient(_transport, seed_db, model="seed", offline=False)  # 建表
    blob = "x" * (512 * 1024)
    with sqlite3.connect(seed_db) as conn:
        for i in range(12):
            conn.execute("INSERT INTO llm_calls VALUES (?,?,?,?)",
                         (f"h{i}", json.dumps({"model": "big-model", "pad": blob}),
                          "{}", "2026-01-01T00:00:00"))
        conn.commit()
    corpus_bytes = seed_db.stat().st_size
    assert corpus_bytes > 5 * 1024 * 1024, corpus_bytes      # 夹具真的够大

    class _Handle:
        offline = True
        model = "big-model"
        db_path = seed_db

    client = _mk_client(tmp_path, _Handle())
    tracemalloc.start()
    try:
        body = client.get("/api/recordings/summary").json()
        _current, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert body["total"] == 12 and body["by_model"] == {"big-model": 12}
    assert peak < 1_500_000, (
        f"endpoint allocated {peak} bytes for a {corpus_bytes}-byte corpus — "
        "it is materializing rows instead of aggregating in SQL")


def _spy_aggregate(monkeypatch):
    """把贵的聚合换成计数包装，返回计数器 list（缓存命中 = 计数不涨）。"""
    from alphaloom.api import app as app_mod

    calls = []
    real = app_mod._aggregate_recordings

    def counted(path):
        calls.append(str(path))
        return real(path)

    monkeypatch.setattr(app_mod, "_aggregate_recordings", counted)
    return calls


def test_recordings_summary_repeat_call_does_not_rerun_the_aggregate(tmp_path,
                                                                     monkeypatch):
    """重复调用走缓存：**不再跑聚合**。

    浏览器实测的故障是首调 7.9 s、紧接着重复调用 5.6 s（零缓存），而 Eval 页每次
    挂载都打一次。这里按"聚合被调了几次"断言（不是墙钟时间——那在 CI 上必然抖）。
    """
    seed_db = tmp_path / "llm_cache.sqlite"
    client_a = RecordingLLMClient(_transport, seed_db, model="model-a", offline=False)
    client_a.chat([{"role": "user", "content": "one"}])
    client = _mk_client(tmp_path, client_a)
    calls = _spy_aggregate(monkeypatch)

    first = client.get("/api/recordings/summary").json()
    assert len(calls) == 1                       # 首调真算
    for _ in range(5):
        assert client.get("/api/recordings/summary").json() == first
    assert len(calls) == 1                       # 后续 5 次全部命中缓存


def test_recordings_summary_reflects_a_newly_recorded_call(tmp_path, monkeypatch):
    """新鲜度不可妥协：刚录进来的调用必须出现在**下一次**响应里。

    WAL 下新提交先落 -wal，主库 mtime 可能纹丝不动——所以钥匙同时看行数与
    -wal 统计。缓存宁可多算一次，也绝不发陈旧数字。
    """
    seed_db = tmp_path / "llm_fresh.sqlite"
    writer = RecordingLLMClient(_transport, seed_db, model="model-a", offline=False)
    writer.chat([{"role": "user", "content": "first"}])
    client = _mk_client(tmp_path, writer)
    calls = _spy_aggregate(monkeypatch)

    before = client.get("/api/recordings/summary").json()
    assert before["total"] == 1 and len(calls) == 1
    assert client.get("/api/recordings/summary").json() == before
    assert len(calls) == 1                       # 没有新录制 → 不重算

    writer.chat([{"role": "user", "content": "second"}])   # 新录制落库

    after = client.get("/api/recordings/summary").json()
    assert after["total"] == 2                   # 立刻可见，没有陈旧计数
    assert after["by_model"] == {"model-a": 2}
    assert len(calls) == 2                       # 钥匙变了 → 重算了一次

    # 换个 model 再录一条：桶也必须跟着更新
    writer_b = RecordingLLMClient(_transport, seed_db, model="model-b", offline=False)
    writer_b.chat([{"role": "user", "content": "third"}])
    latest = client.get("/api/recordings/summary").json()
    assert latest["total"] == 3
    assert latest["by_model"] == {"model-a": 2, "model-b": 1}


def test_recordings_summary_cache_is_keyed_per_database(tmp_path, monkeypatch):
    """两个不同的录制库各有各的缓存条目——不会串味。"""
    db_a = tmp_path / "a.sqlite"
    db_b = tmp_path / "b.sqlite"
    ca = RecordingLLMClient(_transport, db_a, model="m-a", offline=False)
    ca.chat([{"role": "user", "content": "a1"}])
    cb = RecordingLLMClient(_transport, db_b, model="m-b", offline=False)
    cb.chat([{"role": "user", "content": "b1"}])
    cb.chat([{"role": "user", "content": "b2"}])

    client = _mk_client(tmp_path, ca)
    calls = _spy_aggregate(monkeypatch)
    assert client.get("/api/recordings/summary").json()["by_model"] == {"m-a": 1}
    client.app.state.llm = cb                   # 切到另一个库（runtime-mode 会这么干）
    assert client.get("/api/recordings/summary").json()["by_model"] == {"m-b": 2}
    client.app.state.llm = ca
    assert client.get("/api/recordings/summary").json()["by_model"] == {"m-a": 1}
    assert len(calls) == 2                      # 各算一次，回切时命中各自的缓存


def test_recording_client_uses_wal_so_readers_never_block_the_recorder(tmp_path):
    db = tmp_path / "llm_wal.sqlite"
    RecordingLLMClient(_transport, db, model="m", offline=False)
    with sqlite3.connect(db) as probe:
        assert probe.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"


def test_recorder_commits_succeed_while_summary_reads_are_in_flight(tmp_path):
    """并发读写：概览端点被反复调用的同时，录制写入必须条条落库。

    这是"丢掉一条已付费响应"那条故障的回归闸门——非 WAL 库上，长扫描持住的
    SHARED 锁会让 INSERT 撞 busy_timeout 抛 OperationalError。
    """
    seed_db = tmp_path / "llm_concurrent.sqlite"
    writer_client = RecordingLLMClient(_transport, seed_db, model="writer",
                                       offline=False)
    with sqlite3.connect(seed_db) as conn:      # 先垫一点体量，让读端真的要扫
        blob = "y" * (256 * 1024)
        for i in range(8):
            conn.execute("INSERT INTO llm_calls VALUES (?,?,?,?)",
                         (f"pad{i}", json.dumps({"model": "padding", "pad": blob}),
                          "{}", "2026-01-01T00:00:00"))
        conn.commit()

    client = _mk_client(tmp_path, writer_client)
    writes, errors = 40, []
    done = threading.Event()

    def _write():
        try:
            for i in range(writes):
                writer_client.chat([{"role": "user", "content": f"concurrent-{i}"}])
        except Exception as exc:                # noqa: BLE001 - 任何写失败都要现形
            errors.append(exc)
        finally:
            done.set()

    t = threading.Thread(target=_write)
    t.start()
    reads = 0
    while not done.is_set() and reads < 200:
        r = client.get("/api/recordings/summary")
        assert r.status_code == 200, r.text
        reads += 1
    t.join(timeout=60)

    assert not errors, f"recorder lost a paid-for response: {errors[0]!r}"
    assert reads > 0                                    # 读写真的重叠过
    body = client.get("/api/recordings/summary").json()
    assert body["by_model"]["writer"] == writes         # 每一条都落库了
    assert body["by_model"]["padding"] == 8


def test_recordings_summary_absent_db_is_empty(tmp_path):
    """库文件不存在：mode=ro 连接直接失败 → 空概览；绝不凭空建库。"""
    class _NoDbLLM:
        offline = True
        model = "x"

        def __init__(self, path):
            self.db_path = path

    missing = tmp_path / "never_created.sqlite"
    client = _mk_client(tmp_path, _NoDbLLM(missing))
    r = client.get("/api/recordings/summary")
    assert r.status_code == 200, r.text
    assert r.json() == {"total": 0, "by_model": {},
                        "db_path_basename": "never_created.sqlite"}
    assert not missing.exists()               # 探测没有把库凭空建出来
