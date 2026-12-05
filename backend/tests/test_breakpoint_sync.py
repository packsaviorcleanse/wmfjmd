# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_breakpoint_sync.py
"""Fix 3: 断点集合在运行中可活体调整（此前 BreakBridge.user_breakpoints 在 run 开始时
就固定死，中途摘掉一个断点只对"下一次 run"生效，本次仍会在旧断点处卡住）。"""
import queue
import threading
import time
from types import SimpleNamespace

import pytest
from pathlib import Path
from alphaloom.api.runs_store import RunsStore
from alphaloom.api.service import BreakBridge, RunService
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import load_loom_file
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


def _db(tmp_path, n=30):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(n, seed=5, trend=0.001))
    return tmp_path / "m.sqlite"


def _params(tmp_path, **kw):
    p = {"inst": "BTC-USDT-SWAP", "bar": "1m", "cash": 10_000.0,
         "fee_rate": 0.0005, "breakpoints": [], "playback_ms": 0}
    p.update(kw)
    return p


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


# —— BreakBridge.set_breakpoints：单元级 ——

def test_set_breakpoints_empty_skips_pause_without_blocking():
    """清空断点后，原断点节点的 on_pause 立即返回——不进 _gate.wait()，不发 paused 事件。"""
    events = []
    bridge = BreakBridge({"n1"}, events.append)
    bridge.set_breakpoints([])
    t = threading.Thread(target=bridge.on_pause,
                         args=("n1", SimpleNamespace(ts_close=1), {}), daemon=True)
    t.start()
    t.join(timeout=1)
    assert not t.is_alive()          # 没有卡在 _gate.wait()
    assert events == []              # 也没有发出 paused


def test_set_breakpoints_can_add_a_new_pause_point():
    """反向：活体加入断点后，之前不在断点集合里的节点也能被拦下来。"""
    events = []
    bridge = BreakBridge(set(), events.append)
    bridge.set_breakpoints(["n2"])
    t = threading.Thread(target=bridge.on_pause,
                         args=("n2", SimpleNamespace(ts_close=7), {}), daemon=True)
    t.start()
    for _ in range(200):
        if events:
            break
        time.sleep(0.01)
    bridge.command("resume")
    t.join(timeout=2)
    assert events and events[0]["type"] == "paused" and events[0]["node_id"] == "n2"


# —— RunService.command：dict 路由 ——

def test_run_service_command_dict_routes_to_set_breakpoints():
    class StubBridge:
        def __init__(self):
            self.ids = None
            self.string_cmds = []

        def set_breakpoints(self, ids):
            self.ids = set(ids)

        def command(self, cmd):
            self.string_cmds.append(cmd)

    svc = RunService(store=None, db_path=None, record_dir=None)
    stub = StubBridge()
    svc._bridges["run1"] = stub

    svc.command("run1", {"cmd": "breakpoints", "ids": ["a", "b"]})
    assert stub.ids == {"a", "b"}
    assert stub.string_cmds == []            # dict 形态不落到 bridge.command

    svc.command("run1", "resume")
    assert stub.string_cmds == ["resume"]    # 字符串形态行为不变


def test_run_service_command_unknown_run_id_is_a_noop():
    svc = RunService(store=None, db_path=None, record_dir=None)
    svc.command("nope", {"cmd": "breakpoints", "ids": ["a"]})   # 不应抛异常
    svc.command("nope", "resume")


# —— 端到端：真实回测 + WS 命令路径 ——

def test_live_breakpoint_removal_stops_further_pauses(tmp_path):
    db_path = _db(tmp_path, n=30)
    svc = RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                     db_path=db_path, record_dir=tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(tmp_path, breakpoints=["risk"]), sink=events.put)
    ev = _wait_for(events, "paused", 15)
    assert ev["node_id"] == "risk"

    svc.command(run_id, {"cmd": "breakpoints", "ids": []})   # 活体清空——不必等下一次 run
    svc.command(run_id, "resume")
    svc.join(run_id, timeout=30)

    assert svc.store.get(run_id)["status"] == "completed"
    paused_count = 0
    while not events.empty():
        if events.get()["type"] == "paused":
            paused_count += 1
    assert paused_count == 0   # 清空后本次运行再未在 risk 处停过
