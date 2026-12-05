"""Missing-UI A：live 熔断浮出 + done 帧终态。

PaperBroker.halt()（kill_switch 触发）此前在 live worker 里从不被看：会话表面
running、实际拒单，桌面对熔断毫无感知；done 帧也不带终态，前端只能拿"我按没按
stop"去猜 stopped/completed。这里锁定：

- 熔断棒之后：恰好一条 {"type":"status","status":"halted","reason":...} 状态事件、
  循环与 stop 同路终结、store 落 status="halted"、summary 带 halt_reason；
- done 帧携带 "status"，且与落库终态**同源同值**（halted / stopped / completed
  三条路径逐一断言）。

驱动方式与既有 live 测试同款：FakeLiveFetcher 假行情源、TestClient WS。
kill_switch 用 max_drawdown_pct=0（dd 0 ≥ 0 首根实时棒即熔断——确定性触发，
不用赌合成行情跌得够不够深）。
"""
import json
from pathlib import Path

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from tests.fixtures.synth import gen_candles
from tests.test_live_session import FakeLiveFetcher, _client, _collect, _loom

REPO = Path(__file__).resolve().parents[2]


def _kill_switch_loom():
    """ema_cross + kill_switch(max_drawdown_pct=0)：首根实时棒必熔断。"""
    bp = _loom()
    bp["nodes"].append({"id": "ks", "type": "kill_switch",
                        "params": {"max_drawdown_pct": 0.0}})
    bp["edges"].append({"from": "feed.out", "to": "ks.candle"})
    return bp


def test_live_kill_switch_lands_halted_status_event_row_and_done_frame(tmp_path):
    candles = gen_candles(4, seed=201, trend=0.001, start_price=100)
    client, _transport = _client(tmp_path, candles=candles)
    r = client.post("/api/live", json={
        "blueprint": _kill_switch_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    events = []
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(100):
            ev = ws.receive_json()
            events.append(ev)
            if ev["type"] in ("done", "error"):
                break

    # 熔断状态事件：恰好一条，带 kill switch 的裁决原因
    halted_events = [e for e in events
                     if e["type"] == "status" and e.get("status") == "halted"]
    assert len(halted_events) == 1, [e.get("status") or e["type"] for e in events]
    assert "kill switch" in halted_events[0]["reason"]
    assert halted_events[0]["mode"] == "live"

    # done 帧：带终态 halted（不是靠 report 里翻 summary 猜）
    done = events[-1]
    assert done["type"] == "done", done
    assert done["status"] == "halted"
    assert done["report"]["summary"]["halted"] is True
    assert "kill switch" in done["report"]["summary"]["halt_reason"]

    # store 落终态 halted（词表回测侧早有，live 侧此前从不落）；帧与库同值
    row = client.get(f"/api/runs/{session_id}").json()
    assert row["status"] == "halted"
    assert row["report"]["summary"]["halt_reason"] == \
        done["report"]["summary"]["halt_reason"]
    assert done["status"] == row["status"]

    # 回放溯源（missing-UI A/9）：RecordingLLMClient 有计数器 → replay 键在场；
    # analysis=False 未发生任何 LLM 调用 → 两个差值都是 0（诚实的零，不是缺席）。
    assert done["report"]["summary"]["replay"] == {"cache_hits": 0, "cache_misses": 0}


def test_live_done_frame_status_matches_store_on_stop(tmp_path):
    candles = gen_candles(5, seed=202, trend=0.001, start_price=100)
    client, _transport = _client(tmp_path, candles=candles, batch_size=1,
                                 delay_after_first=0.2)
    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "analysis": False, "ws_wait_ms": 300,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        _collect(ws, "bar")
        ws.send_json({"cmd": "stop"})
        done = _collect(ws, "done")

    assert done["status"] == "stopped"
    row = client.get(f"/api/runs/{session_id}").json()
    assert row["status"] == "stopped"
    assert done["status"] == row["status"]           # 帧与库同源同值


def test_live_done_frame_status_matches_store_on_natural_end(tmp_path):
    candles = gen_candles(2, seed=203, trend=0.001, start_price=100)
    client, _transport = _client(tmp_path, candles=candles)
    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "max_bars": 2,
        "analysis": False, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        done = _collect(ws, "done")

    assert done["status"] == "completed"
    assert done["report"]["bars"] == 2
    row = client.get(f"/api/runs/{session_id}").json()
    assert row["status"] == "completed"
    assert done["status"] == row["status"]
