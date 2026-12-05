# free signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_midrun_breakpoints.py
"""Quick-wins B2: a backtest run started with ZERO breakpoints can still be
armed mid-run.

Before: RunService gated the whole pause machinery on `want_break =
bool(params["breakpoints"])` (api/service.py:145,166-167), so a run launched
with an empty set was built with `breakpoints=None`/`on_pause=None` and the
engine had no hook to call (runtime/engine.py:113 needs BOTH the membership hit
and a non-None on_pause). The WS `{"cmd":"breakpoints"}` command routed fine
(api/app.py:1139) and BreakBridge.set_breakpoints mutated its set -- but that set
was only ever read inside an on_pause that could never fire. `step` was inert for
the same reason. Studio honest-disabled the breakpoint dots as a workaround.

After: the hook is always wired for backtest runs, and BreakBridge.wants is the
cheap pre-filter that keeps the always-on path free (see
`test_pause_filter_skips_the_values_snapshot_for_unhit_nodes` -- the real cost of
naive always-arming is NOT the engine's set lookup but the runner's per-call
`compact_values` snapshot).

Preserved: runs that START with breakpoints behave identically (test_runs_store /
test_breakpoint_sync / test_api_ws), and the ablation `_ArmCollector` path
(eval/ablation.py:248-249) passes no filter, so it still sees every node.
"""
import json
import queue
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  triggers builtin node registration
from alphaloom.api.app import create_app
from alphaloom.api.runs_store import RunsStore
from alphaloom.api.service import BreakBridge, RunService
from alphaloom.backtest.runner import run_backtest
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import load_loom_file, loads_loom
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]

_TINY = json.dumps({
    "id": "t_filter", "name": "t", "meta": {},
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "X", "bar": "1m"}},
        {"id": "ema", "type": "ema", "params": {"period": 3}},
    ],
    "edges": [{"from": "feed.out", "to": "ema.candle"}],
})


def _db(tmp_path, n=60):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(n, seed=5, trend=0.001))
    db.close()
    return tmp_path / "m.sqlite"


def _params(**kw):
    p = {"inst": "BTC-USDT-SWAP", "bar": "1m", "cash": 10_000.0,
         "fee_rate": 0.0005, "breakpoints": [], "playback_ms": 30}
    p.update(kw)
    return p


def _service(tmp_path, n=60):
    return RunService(store=RunsStore(tmp_path / "runs.sqlite"),
                      db_path=_db(tmp_path, n=n), record_dir=tmp_path)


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


def _drain_paused(q):
    n = 0
    while not q.empty():
        if q.get()["type"] == "paused":
            n += 1
    return n


# --------------------------------------------------------------------------- #
# BreakBridge.wants -- the cheap gate
# --------------------------------------------------------------------------- #

def test_bridge_wants_is_the_cheap_gate():
    """`wants` must answer exactly what on_pause would decide, without side effects:
    it is consulted per node per bar, so it may never block, push, or allocate."""
    bridge = BreakBridge([], lambda ev: None)
    assert bridge.wants("risk") is False          # zero-breakpoint run: no pause

    bridge.set_breakpoints(["risk"])
    assert bridge.wants("risk") is True
    assert bridge.wants("exec") is False

    bridge.set_breakpoints([])
    bridge.step_mode = True
    assert bridge.wants("anything") is True       # step pauses at the next node

    bridge.command("stop")
    assert bridge.wants("anything") is False      # stopped run never pauses again


# --------------------------------------------------------------------------- #
# Service level: arming a run that started with none
# --------------------------------------------------------------------------- #

def test_run_started_without_breakpoints_arms_mid_run(tmp_path):
    """The headline: launch with [], arm "risk" while bars are streaming,
    get a paused event at that node."""
    svc = _service(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(), sink=events.put)

    _wait_for(events, "bar", 15)                                  # genuinely mid-run
    svc.command(run_id, {"cmd": "breakpoints", "ids": ["risk"]})

    ev = _wait_for(events, "paused", 15)
    assert ev["node_id"] == "risk" and "signal" in ev["inputs"]

    svc.command(run_id, "stop")
    svc.join(run_id, timeout=30)
    assert svc.store.get(run_id)["status"] in ("stopped", "completed")


def test_step_command_pauses_a_run_started_without_breakpoints(tmp_path):
    """`step` was equally inert on zero-breakpoint runs; it must now bite too."""
    svc = _service(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(), sink=events.put)

    _wait_for(events, "bar", 15)
    svc.command(run_id, "step")

    ev = _wait_for(events, "paused", 15)
    assert ev["node_id"] in {"feed", "ema_fast", "ema_slow", "atr",
                             "cross", "sizer", "risk", "exec", "kill"}

    svc.command(run_id, "stop")
    svc.join(run_id, timeout=30)


def test_empty_breakpoints_command_never_pauses(tmp_path):
    """Always-armed must not mean always-pausing: an empty set is still a no-op."""
    svc = _service(tmp_path, n=40)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(playback_ms=5), sink=events.put)

    _wait_for(events, "bar", 15)
    svc.command(run_id, {"cmd": "breakpoints", "ids": []})

    svc.join(run_id, timeout=30)
    assert svc.store.get(run_id)["status"] == "completed"
    assert _drain_paused(events) == 0


def test_zero_breakpoint_run_completes_untouched(tmp_path):
    """Regression: wiring the hook unconditionally must not change a plain run --
    same bar count, same terminal status, zero paused events, no bridge leak."""
    svc = _service(tmp_path, n=40)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    events = queue.Queue()
    run_id = svc.start(bp, _params(playback_ms=0), sink=events.put)
    svc.join(run_id, timeout=30)

    row = svc.store.get(run_id)
    assert row["status"] == "completed"
    assert json.loads(row["report_json"])["bars"] == 40
    assert _drain_paused(events) == 0
    assert run_id not in svc._bridges


# --------------------------------------------------------------------------- #
# WS level: the full product path (Studio's live-sync command)
# --------------------------------------------------------------------------- #

@pytest.fixture()
def client(tmp_path):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(60, seed=5, trend=0.001))
    db.close()
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd")
    return TestClient(app)


def _collect_until(ws, typ, limit=500):
    for _ in range(limit):
        ev = ws.receive_json()
        if ev["type"] == typ:
            return ev
        if ev["type"] in ("done", "error"):
            # 服务端在 done/error 后 break 出推送循环——再 receive 就是永久阻塞。
            pytest.fail(f"run ended ({ev['type']}) before any {typ} event")
    pytest.fail(f"no {typ} in {limit} events")


def test_ws_arms_breakpoints_on_a_run_launched_without_any(client):
    loom = json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))
    r = client.post("/api/runs", json={"blueprint": loom, "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 20,
                                       "ws_wait_ms": 3000})        # no "breakpoints" key
    run_id = r.json()["run_id"]
    with client.websocket_connect(f"/ws/runs/{run_id}") as ws:
        ws.send_json({"cmd": "breakpoints", "ids": ["risk"]})       # live arming
        paused = _collect_until(ws, "paused")
        assert paused["node_id"] == "risk"
        ws.send_json({"cmd": "stop"})
        _collect_until(ws, "done")


# --------------------------------------------------------------------------- #
# Cost: the pre-filter, not the engine lookup, is what makes always-on free
# --------------------------------------------------------------------------- #

def test_pause_filter_skips_the_values_snapshot_for_unhit_nodes(tmp_path, monkeypatch):
    """The engine's own check is one set membership (runtime/engine.py:113), but the
    runner wraps on_pause to attach `values=compact_values(latest_outputs)` -- a full
    rebuild of every node's outputs. Naively always-arming would pay that O(nodes)
    snapshot once PER NODE PER BAR (O(nodes^2)/bar). With the filter, an unhit node
    costs a set lookup and nothing else: compact_values is called exactly once per
    bar, from on_bar, exactly as an unarmed run does."""
    import alphaloom.backtest.runner as runner_mod

    calls = []
    real = runner_mod.compact_values
    monkeypatch.setattr(runner_mod, "compact_values",
                        lambda latest: (calls.append(1), real(latest))[1])

    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(10, seed=1))
    report = run_backtest(loads_loom(_TINY), db, inst="X", bar="1m",
                          breakpoints="all", on_pause=lambda *a, **k: None,
                          pause_filter=lambda node_id: False,
                          on_bar=lambda payload: None)
    assert report.bars == 10
    assert len(calls) == 10          # once per bar -- NOT 10 bars x 2 nodes


def test_run_backtest_without_a_pause_filter_forwards_every_node(tmp_path):
    """Ablation's _ArmCollector (eval/ablation.py:248-249) passes on_pause with no
    filter and relies on seeing every node's inputs every bar. Default None must
    therefore keep the pre-fix behaviour byte for byte."""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(3, seed=1))
    seen = []
    run_backtest(loads_loom(_TINY), db, inst="X", bar="1m",
                 breakpoints="all", on_pause=lambda nid, ev, inp, values=None: seen.append(nid))
    assert seen == ["feed", "ema"] * 3
