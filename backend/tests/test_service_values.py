# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_service_values.py
import threading, time
from types import SimpleNamespace
from alphaloom.api.service import BreakBridge

def test_paused_event_carries_sanitized_values():
    events = []
    bridge = BreakBridge({"n1"}, events.append)
    t = threading.Thread(
        target=bridge.on_pause,
        args=("n1", SimpleNamespace(ts_close=123), {"a": 1}),
        kwargs={"values": {"ema": {"value": float("nan")}, "feed": {"out": {"close": 1.5}}}},
        daemon=True)
    t.start()
    for _ in range(200):
        if events:
            break
        time.sleep(0.01)
    bridge.command("resume")
    t.join(timeout=2)
    assert events and events[0]["type"] == "paused"
    assert events[0]["values"]["ema"]["value"] is None          # NaN -> null on the wire
    assert events[0]["values"]["feed"]["out"]["close"] == 1.5

def test_paused_event_without_values_still_works():
    events = []
    bridge = BreakBridge({"n1"}, events.append)
    t = threading.Thread(target=bridge.on_pause,
                         args=("n1", SimpleNamespace(ts_close=1), {}), daemon=True)
    t.start()
    for _ in range(200):
        if events:
            break
        time.sleep(0.01)
    bridge.command("resume")
    t.join(timeout=2)
    assert events and events[0]["values"] == {}
