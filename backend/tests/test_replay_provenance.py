"""Missing-UI A/9：逐 run 回放归因（每个 run 报告**它自己的** LLM 命中/未中）。

评审 BLOCKING 复现记录（本文件的存在理由）：初版用 RecordingLLMClient 的
**进程级累计**计数器做 start/end 快照差。整个进程共用一个客户端句柄，于是两个
并发 run 各真调 138 次时，两边都报 276（正好 2×）；4 路并发报 4×（max_active_runs
就是 4）；实盘会话会把它几小时窗口内所有回测/消融/Copilot 的调用一并吞进自己的
徽章。徽章文案说的是"这个 run 的 LLM 调用"——那就是在说谎。旧测试全绿只因为
它们严格串行。

现在的设计（llm/recording.py "逐 run 回放归因"）：``chat()`` 在命中/未中处就地
给**当前上下文的 tally** 记一笔；每个 worker 线程在 run 开始时绑一个自己的
tally。线程各有独立的 contextvar 上下文，所以 run A 的调用进不了 run B 的账，
与交错方式无关。

本文件锁定：并发两 run 各报各的真值（带"确实重叠过"的自证）、实盘会话与回测
并发时零串账、串行语义照旧、无计数器的客户端整键缺席。
"""
import json
import threading
import time
from pathlib import Path

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.runs_store import RunsStore
from alphaloom.api.service import RunService
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import load_loom_file, loads_loom
from alphaloom.llm.recording import RecordingLLMClient
from tests.test_api_eval import OfflineCommitteeLLM, _committee_loom, _crash_candles

REPO = Path(__file__).resolve().parents[2]


class ConcurrencyProbeClient(RecordingLLMClient):
    """真 RecordingLLMClient + 两件测试用观测：每次 chat 慢一点（让并发真的重叠），
    并记录**观测到的最大同时在途调用数**——没有这个自证，"两个 run 各报各的"
    可能只是因为它们其实没同时跑。"""

    def __init__(self, *a, call_delay=0.001, **kw):
        super().__init__(*a, **kw)
        self._call_delay = call_delay
        self._probe_lock = threading.Lock()
        self.in_flight = 0
        self.max_in_flight = 0

    def chat(self, *a, **kw):
        with self._probe_lock:
            self.in_flight += 1
            self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            time.sleep(self._call_delay)
            return super().chat(*a, **kw)
        finally:
            with self._probe_lock:
                self.in_flight -= 1


def _market_db(tmp_path):
    db_path = tmp_path / "m.sqlite"
    if not db_path.exists():
        db = SQLiteMarketData(db_path)
        db.insert_candles("TEST", "1m", _crash_candles())
        db.close()
    return db_path


def _run(svc, store, bp):
    run_id = svc.start(bp, {"inst": "TEST", "bar": "1m", "playback_ms": 0},
                       sink=lambda e: None)
    svc.join(run_id, timeout=180)
    row = store.get(run_id)
    assert row["status"] == "completed", row["error"]
    return json.loads(row["report_json"])


def _forbidden_transport(_request):
    raise AssertionError("offline replay must not hit the transport (network)")


def _generic_transport(_request):
    return {"choices": [{"message": {"content": json.dumps(
        {"side": "hold", "rationale": "sidecar", "confidence": 0.5,
         "market_state": "flat", "current_gate": "ok", "risk_reason": "none",
         "suggestion": "hold"})}}]}


def _seed_recordings(tmp_path, bp, db_path):
    """先用 live 客户端跑一遍把全部委员会调用录进库。

    返回 ``(库路径, 单跑总调用数)``。总数 = hits + misses，**不是** misses：
    同一跑内不同 bar 会产生逐字相同的提示词（横盘段的市场摘要一样），第二次起
    就地命中缓存——所以录制那一遍的 misses 只是"去重后的条目数"，而一次完整
    回放跑出来的 hits 是"这个 run 一共调了多少次"。后者才是逐 run 归因的真值。
    """
    rec_db = tmp_path / "llm_rec.sqlite"
    brain = OfflineCommitteeLLM()
    live = RecordingLLMClient(
        lambda req: brain.chat(req["messages"],
                               temperature=req.get("temperature", 0.2)),
        rec_db, model="test-model", offline=False)
    store = RunsStore(tmp_path / "seed_runs.sqlite")
    svc = RunService(store=store, db_path=db_path, record_dir=tmp_path, llm=live)
    rep = _run(svc, store, bp)
    store.close()
    replay = rep["summary"]["replay"]
    assert replay["cache_misses"] > 0            # 真的录进去了
    return rec_db, replay["cache_hits"] + replay["cache_misses"]


# =========================================================================== #
# 并发归因（BLOCKING 修复的验收测试）
# =========================================================================== #
def test_two_concurrent_runs_each_report_their_own_counts(tmp_path):
    """两个并发 run 共用一个客户端，各报**各自的**真实次数（不是 2×）。"""
    db_path = _market_db(tmp_path)
    store = RunsStore(tmp_path / "runs.sqlite")
    bp = loads_loom(json.dumps(_committee_loom()))
    rec_db, per_run_calls = _seed_recordings(tmp_path, bp, db_path)
    assert per_run_calls > 0                      # 单跑基准（一个 run 的真实调用数）

    probe = ConcurrencyProbeClient(_forbidden_transport, rec_db,
                                   model="test-model", offline=True)
    svc = RunService(store=store, db_path=db_path, record_dir=tmp_path, llm=probe)
    reports = {}

    def _go(tag):
        reports[tag] = _run(svc, store, bp)

    threads = [threading.Thread(target=_go, args=(t,)) for t in ("a", "b")]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=300)
    assert set(reports) == {"a", "b"}

    # 自证：两个 run 真的同时在途过（否则本测试证明不了任何并发性质）
    assert probe.max_in_flight >= 2, "runs never overlapped; test proves nothing"
    # 各报各的真值——旧的快照差实现在这里给两个 2×per_run_calls
    for tag, rep in reports.items():
        assert rep["summary"]["replay"] == {
            "cache_hits": per_run_calls, "cache_misses": 0}, tag
    # 进程级累计值仍是两个 run 的总和（它本来就是累计的，保留不变）
    assert probe.cache_hits == 2 * per_run_calls
    store.close()


def test_live_session_and_backtest_concurrently_do_not_cross_attribute(tmp_path):
    """实盘会话跑着的同时跑一个回测：两边各归各的账，零串账。

    评审点名的最坏情形（实盘会话一开几小时，期间用户照常跑回测/消融）。构造成
    两边的调用**性质相反**，串账一眼可见：回测全是缓存命中（0 miss），实盘侧栏
    提示词全新、全是 miss（0 hit）。旧的快照差实现会让两边都报两者之和。
    """
    from fastapi.testclient import TestClient

    from alphaloom.api.app import create_app
    from tests.fixtures.synth import gen_candles
    from tests.test_live_session import FakeLiveFetcher

    db_path = _market_db(tmp_path)
    bp = loads_loom(json.dumps(_committee_loom()))
    rec_db, per_run_calls = _seed_recordings(tmp_path, bp, db_path)

    # offline=False：命中缓存就读缓存，未命中才打 transport——回测命中、实盘 miss。
    probe = ConcurrencyProbeClient(_generic_transport, rec_db,
                                   model="test-model", offline=False)
    # 实盘会话用**独立的行情库**（它每棒 insert_candles；与回测共库只会引入
    # 与本测试无关的 sqlite 争锁噪声）。共享的是**同一个 LLM 客户端**——那才是
    # 本测试的被测对象。
    live_app = create_app(db_path=tmp_path / "live_market.sqlite",
                          runs_db=tmp_path / "live_runs.sqlite",
                          record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                          user_blueprints_dir=tmp_path / "ubp",
                          frontend_dist=tmp_path / "nd", llm_client=probe,
                          live_fetcher=FakeLiveFetcher(
                              gen_candles(3, seed=301, trend=0.001, start_price=100),
                              batch_size=1, delay_after_first=0.35))
    client = TestClient(live_app)
    ema = json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))
    started = client.post("/api/live", json={
        "blueprint": ema, "inst": "LIVEX", "bar": "1m", "poll_ms": 250,
        "warmup": False, "max_bars": 3, "analysis": True,
        "closed_only": False, "ws_wait_ms": 0})
    assert started.status_code == 200, started.text
    session_id = started.json()["session_id"]

    # 实盘会话在途期间跑回测（同一个 probe 客户端）
    bt_store = RunsStore(tmp_path / "bt_runs.sqlite")
    bt_svc = RunService(store=bt_store, db_path=db_path, record_dir=tmp_path,
                        llm=probe)
    bt_report = _run(bt_svc, bt_store, bp)
    bt_done_at = time.monotonic()

    for _ in range(600):
        live_row = client.get(f"/api/runs/{session_id}").json()
        if live_row["status"] != "running":
            break
        time.sleep(0.1)
    live_done_at = time.monotonic()
    assert live_row["status"] in ("completed", "stopped"), live_row.get("error")

    # 重叠自证：回测整个跑完时实盘会话**还在跑**（两段窗口真的交叠）
    assert bt_done_at < live_done_at

    # 回测：全部命中缓存，且**没有**吞下实盘侧栏的 miss
    assert bt_report["summary"]["replay"] == {
        "cache_hits": per_run_calls, "cache_misses": 0}
    # 实盘：只有自己侧栏的 miss，**没有**吞下回测那一百多次命中
    live_replay = live_row["report"]["summary"]["replay"]
    assert live_replay["cache_hits"] == 0
    assert live_replay["cache_misses"] > 0
    assert live_replay["cache_misses"] < per_run_calls
    bt_store.close()


# =========================================================================== #
# 串行语义（原有契约不变）
# =========================================================================== #
def test_offline_replayed_run_reports_hits_and_zero_misses(tmp_path):
    db_path = _market_db(tmp_path)
    store = RunsStore(tmp_path / "runs.sqlite")
    bp = loads_loom(json.dumps(_committee_loom()))
    rec_db = tmp_path / "llm_serial.sqlite"
    brain = OfflineCommitteeLLM()
    live = RecordingLLMClient(
        lambda req: brain.chat(req["messages"],
                               temperature=req.get("temperature", 0.2)),
        rec_db, model="test-model", offline=False)
    svc = RunService(store=store, db_path=db_path, record_dir=tmp_path, llm=live)

    # 第一跑（live 录制）：真的打了 transport → misses 记在本 run 账上
    rep1 = _run(svc, store, bp)
    assert rep1["summary"]["replay"]["cache_misses"] > 0
    assert rep1["summary"]["replay"]["cache_misses"] == live.cache_misses

    # 第二跑（offline 回放，同坐标）：全命中缓存、零 miss
    replay_client = RecordingLLMClient(_forbidden_transport, rec_db,
                                       model="test-model", offline=True)
    svc.set_llm(replay_client)
    rep2 = _run(svc, store, bp)
    assert rep2["summary"]["replay"]["cache_hits"] > 0
    assert rep2["summary"]["replay"]["cache_misses"] == 0

    # 同客户端再跑一次：**本 run 的账**与上一跑相同（累计值翻倍、逐 run 值不翻）
    rep3 = _run(svc, store, bp)
    assert rep3["summary"]["replay"] == rep2["summary"]["replay"]
    assert replay_client.cache_hits == 2 * rep2["summary"]["replay"]["cache_hits"]
    store.close()


def test_client_without_counters_yields_no_replay_key(tmp_path):
    """纯剧本 fake（无 cache_hits/cache_misses 属性）→ replay 键整个缺席。
    tally 对它恒为 0/0——报上去就是报一个从未测量过的数字。"""
    db_path = _market_db(tmp_path)
    store = RunsStore(tmp_path / "runs.sqlite")
    svc = RunService(store=store, db_path=db_path, record_dir=tmp_path,
                     llm=OfflineCommitteeLLM())
    rep = _run(svc, store, loads_loom(json.dumps(_committee_loom())))
    assert "replay" not in rep["summary"]
    store.close()


def test_llm_none_deterministic_run_has_no_replay_key(tmp_path):
    """llm=None 的确定性回测：同样不得虚报 replay 键。"""
    db_path = _market_db(tmp_path)
    store = RunsStore(tmp_path / "runs.sqlite")
    svc = RunService(store=store, db_path=db_path, record_dir=tmp_path, llm=None)
    rep = _run(svc, store, load_loom_file(REPO / "blueprints" / "ema_cross.loom"))
    assert "replay" not in rep["summary"]
    store.close()
