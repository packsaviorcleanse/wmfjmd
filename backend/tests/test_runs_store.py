# free signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_runs_store.py
import json
import queue
import threading
import time
import pytest
import alphaloom.nodes  # noqa: F401
from pathlib import Path
from alphaloom.api.runs_store import RunsStore
from alphaloom.api.service import RunService, BreakBridge
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import load_loom_file
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]

def _db(tmp_path, n=120):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(n, seed=5, trend=0.001))
    return tmp_path / "m.sqlite"

def _params(tmp_path, **kw):
    p = {"inst": "BTC-USDT-SWAP", "bar": "1m", "cash": 10_000.0,
         "fee_rate": 0.0005, "breakpoints": [], "playback_ms": 0}
    p.update(kw)
    return p

def test_store_crud(tmp_path):
    st = RunsStore(tmp_path / "runs.sqlite")
    st.create("r1", "bp", "{}", "{}", 123)
    st.set_status("r1", "completed", report_json='{"ok":1}', recording_path="x.sqlite")
    row = st.get("r1")
    assert row["status"] == "completed" and json.loads(row["report_json"]) == {"ok": 1}
    assert [r["run_id"] for r in st.list()] == ["r1"]
    assert st.get("nope") is None

def test_reconcile_orphans_flips_stuck_running_rows(tmp_path):
    """进程被杀后残留的 running 行必须在下次启动时被回收。

    否则它们永远停在 running（worker 早已不存在），RunPicker 默认选中它们 →
    Evidence/Eval 永远渲染空白（审计 #17/#22 的 UI 表现）。
    """
    path = tmp_path / "runs.sqlite"
    st = RunsStore(path)
    st.create("orphan", "bp", "{}", "{}", 300)
    st.create("done", "bp", "{}", "{}", 200)
    st.set_status("done", "completed", report_json='{"bars":1}')
    st.create("failed", "bp", "{}", "{}", 100)
    st.set_status("failed", "failed", error="boom")
    st.close()

    st2 = RunsStore(path)                      # 模拟进程重启
    n = st2.reconcile_orphans()

    assert n == 1                              # 只回收 running 的那一行
    assert st2.get("orphan")["status"] == "interrupted"
    assert "restart" in (st2.get("orphan")["error"] or "").lower()
    assert st2.get("done")["status"] == "completed"      # 不碰终态
    assert st2.get("failed")["status"] == "failed"
    assert st2.reconcile_orphans() == 0        # 幂等
    st2.close()


def test_create_app_reconciles_orphan_runs_on_startup(tmp_path):
    """create_app 装配时就回收孤儿 run —— 不需要等到某个请求进来。"""
    from alphaloom.api.app import create_app

    runs_db = tmp_path / "runs.sqlite"
    st = RunsStore(runs_db)
    st.create("orphan", "bp", "{}", "{}", 1)
    st.close()

    create_app(db_path=tmp_path / "demo.sqlite", runs_db=runs_db,
               record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
               user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd")

    assert RunsStore(runs_db).get("orphan")["status"] == "interrupted"


def test_service_completes_run(tmp_path):
    db_path = _db(tmp_path)
    svc = RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                     db_path=db_path, record_dir=tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(tmp_path), sink=events.put)
    svc.join(run_id, timeout=30)
    row = svc.store.get(run_id)
    assert row["status"] == "completed"
    report = json.loads(row["report_json"])
    assert report["bars"] == 120 and "summary" in report
    types = set()
    while not events.empty():
        types.add(events.get()["type"])
    assert {"status", "bar", "done"} <= types

def test_service_marks_failed_on_crash(tmp_path):
    db_path = _db(tmp_path)
    svc = RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                     db_path=db_path, record_dir=tmp_path)
    import tests.test_engine  # noqa: F401  注册 te_evil
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    bp.nodes.append(type(bp.nodes[0])("bad", "te_evil", {}))
    run_id = svc.start(bp, _params(tmp_path), sink=lambda e: None)
    svc.join(run_id, timeout=30)
    row = svc.store.get(run_id)
    assert row["status"] == "failed" and "future" in row["error"]

def test_break_bridge_pause_resume(tmp_path):
    db_path = _db(tmp_path, n=30)
    svc = RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                     db_path=db_path, record_dir=tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(tmp_path, breakpoints=["risk"]), sink=events.put)
    ev = _wait_for(events, "paused", 15)
    assert ev["node_id"] == "risk" and "signal" in ev["inputs"]
    svc.command(run_id, "step")            # 放行一次，下一节点即停
    ev2 = _wait_for(events, "paused", 15)
    assert ev2["node_id"] != "risk" or ev2["ts"] != ev["ts"]
    svc.command(run_id, "resume")          # 之后每次 risk 命中仍会停 → 连续 resume 清完
    deadline = time.time() + 30
    while time.time() < deadline:
        if svc.store.get(run_id)["status"] == "completed":
            break
        svc.command(run_id, "resume")
        time.sleep(0.05)
    assert svc.store.get(run_id)["status"] == "completed"

def test_stop_mid_run_lands_stopped_with_report(tmp_path):
    """用户中途 stop 的 run 必须落 'stopped' 而非冒充 'completed'——120 根只跑了
    个位数就和满窗 run 在历史/对比里无法区分是评估口径事故。借断点确定性地
    停在首根 bar（无 sleep 赌运气）：paused 时发 stop → runner 在下一根 bar 前
    should_stop 断路；报告仍须落库（部分窗口的成交序列是真证据）。"""
    db_path = _db(tmp_path)                    # 120 根
    svc = RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                     db_path=db_path, record_dir=tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(tmp_path, breakpoints=["risk"]), sink=events.put)
    _wait_for(events, "paused", 15)            # 确定性 mid-run：首根 bar 停在 risk
    svc.command(run_id, "stop")
    svc.join(run_id, timeout=30)
    row = svc.store.get(run_id)
    assert row["status"] == "stopped"
    report = json.loads(row["report_json"])    # 报告在，阶梯可用（配合 Fix 2）
    assert 0 < report["bars"] < 120
    assert "summary" in report

def test_raising_sink_does_not_kill_run(tmp_path):
    db_path = _db(tmp_path, n=40)
    svc = RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                     db_path=db_path, record_dir=tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    def evil_sink(event):
        raise RuntimeError("ws is gone")
    run_id = svc.start(bp, _params(tmp_path), sink=evil_sink)
    svc.join(run_id, timeout=30)
    row = svc.store.get(run_id)
    assert row["status"] == "completed"          # 推送失败绝不杀回测
    assert run_id not in svc._bridges            # 无 bridge 泄漏

def _wait_for(q, typ, timeout):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            ev = q.get(timeout=0.2)
        except queue.Empty:
            continue
        if ev["type"] == typ:
            return ev
    pytest.fail(f"no {typ} event within {timeout}s")
