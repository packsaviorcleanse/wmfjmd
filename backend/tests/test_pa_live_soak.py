# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""Long-run soak: the real PA blueprint driven through the real live-session machinery.

A live PA agent is meant to sit on the Agent Desk for hours. Real 5m bars make that
untestable in CI, so we drive the same code path with a scripted LLM and an instant
candle fetcher, and assert the properties that actually decide whether a long run
survives: the two-stage chain holds every bar, progress reaches the browser, orders
only reach the broker through the RiskGate, and the session shuts down clean.
"""
import json
import uuid
from pathlib import Path

from fastapi.testclient import TestClient

from alphaloom.api.app import create_app
from alphaloom.api.runs_store import RunsStore
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]

BARS = 120  # ~10 hours of 5m bars, or two days of 1H bars


def _loom():
    return json.loads(
        (REPO / "blueprints" / "augur.loom").read_text(encoding="utf-8"))


class SoakFetcher:
    """Hands out the candle window one bar at a time, then goes quiet."""

    def __init__(self, candles):
        self.candles = list(candles)
        self.calls = 0

    def __call__(self, _inst, _bar, since_ts, _limit):
        self.calls += 1
        rows = [c for c in self.candles if since_ts is None or c["ts"] > since_ts]
        return rows[:1]


class PATransport:
    """Scripted two-stage PA model. Distinguishes the stages by the stage-2 user
    opener (`阶段二 API 任务模式`，装配器独有) — NOT by "阶段二", which also appears
    inside the stage-1 diagnosis framework that is embedded in the stage-1 prompt."""

    def __init__(self):
        self.stage1 = 0
        self.stage2 = 0
        self.max_prompt_chars = 0

    def __call__(self, request):
        messages = request["messages"]
        user = "".join(m["content"] for m in messages if m["role"] == "user")
        self.max_prompt_chars = max(
            self.max_prompt_chars, sum(len(m["content"]) for m in messages))
        if "阶段二 API 任务模式" in user:
            self.stage2 += 1
            # alternate: order, then stand down — exercises both seal and no-order paths
            if self.stage2 % 2 == 1:
                payload = {
                    "decision": {
                        "order_direction": "做多", "order_type": "突破单",
                        "entry_price": 101.0, "take_profit_price": 108.0,
                        "stop_loss_price": 98.0, "reasoning": "顺势通道回调突破",
                        "trade_confidence": 70, "estimated_win_rate": 55,
                    },
                    "terminal": {"node_id": "11.2", "outcome": "trade", "label": "长"},
                    "next_bar_prediction": {"direction": "bullish", "unpredictable": False,
                                            "probabilities": {"bullish": 55, "bearish": 30, "neutral": 15},
                                            "reasoning": "跟随强", "features_used": ["stage1_diagnosis"]},
                    "next_cycle_prediction": {"cycle": "normal_channel", "direction": "bullish",
                                              "unpredictable": False, "probabilities": {},
                                              "reasoning": "延续", "features_used": ["stage1_diagnosis"]},
                }
            else:
                payload = {
                    "decision": {
                        "order_direction": None, "order_type": "不下单",
                        "entry_price": None, "take_profit_price": None,
                        "stop_loss_price": None, "reasoning": "区间中部无合格入场",
                        "trade_confidence": 30, "estimated_win_rate": None,
                    },
                    "terminal": {"node_id": "6.3", "outcome": "wait", "label": "观望"},
                    "next_bar_prediction": {"direction": "neutral", "unpredictable": False,
                                            "probabilities": {"bullish": 33, "bearish": 33, "neutral": 34},
                                            "reasoning": "无方向", "features_used": ["stage1_diagnosis"]},
                    "next_cycle_prediction": {"cycle": "trading_range", "direction": "neutral",
                                              "unpredictable": False, "probabilities": {},
                                              "reasoning": "区间", "features_used": ["stage1_diagnosis"]},
                }
        else:
            self.stage1 += 1
            payload = {
                "cycle_position": "normal_channel", "direction": "bullish",
                "diagnosis_confidence": 75, "market_phase": "stable",
                "detected_patterns": [], "key_signals": ["higher high"],
                "htf_context": "up channel", "entry_setup": "buy pullback",
                "gate_result": "proceed",
            }
        return {"choices": [{"message": {"content": json.dumps(payload, ensure_ascii=False)}}]}


def _client(tmp_path, fetcher):
    SQLiteMarketData(tmp_path / "demo.sqlite").close()
    transport = PATransport()
    llm = RecordingLLMClient(transport, tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
                             model="soak-model", offline=False)
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd",
                     llm_client=llm, live_fetcher=fetcher)
    return TestClient(app), transport


def test_pa_blueprint_survives_a_long_live_run_on_the_agent_desk(tmp_path):
    candles = gen_candles(BARS, seed=777, trend=0.0015, start_price=100)
    fetcher = SoakFetcher(candles)
    client, transport = _client(tmp_path, fetcher)

    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "SOL-USDT-SWAP", "bar": "5m",
        "poll_ms": 250, "warmup": False, "max_bars": BARS,
        "analysis": False,        # pa_agent narrates itself; the sidecar is redundant
        "closed_only": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    bars, progress, done = 0, [], None
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(BARS * 12):
            ev = ws.receive_json()
            if ev["type"] == "bar":
                bars += 1
            elif ev["type"] == "node_progress":
                progress.append(ev["stage"])
            elif ev["type"] == "error":
                raise AssertionError(f"live session died mid-run: {ev}")
            elif ev["type"] == "done":
                done = ev
                break

    assert done is not None, "session never completed"
    assert bars == BARS

    # PRE-AI 闸门：前 19 根预热棒零 LLM 调用（bars≥20 才分析）；
    # 其后两阶段链条在每一根棒上都完整走通
    warmup = 19
    assert transport.stage1 == BARS - warmup
    assert transport.stage2 == BARS - warmup
    assert progress == ["diagnosis", "decision"] * (BARS - warmup)

    # a real PA prompt is enormous; make sure we are actually exercising that shape
    assert transport.max_prompt_chars > 40_000

    report = done["report"]
    assert report["bars"] == BARS
    assert report["mode"] == "live"
    # honest certificate: two LLM calls per bar, and the graph is not deterministic
    assert report["certificate"]["llm_calls_per_bar"] == 2
    assert report["certificate"]["deterministic_ratio"] < 1.0

    # orders were placed, and every fill went through the RiskGate -> execute path
    assert report["summary"]["num_trades"] >= 1
    assert len(report["fills"]) >= 1
    assert len(report["equity_curve"]) == BARS

    # the session shut down clean: no orphan row, no live thread left behind
    row = RunsStore(tmp_path / "runs.sqlite").get(session_id)
    assert row["status"] in ("completed", "stopped")
    assert client.get(f"/api/live/{session_id}/analysis").status_code == 200


def test_pa_live_session_stops_promptly_mid_run(tmp_path):
    """The desk's Stop button must end a PA session even though each bar blocks on LLM."""
    candles = gen_candles(BARS, seed=778, trend=0.001, start_price=100)
    client, _t = _client(tmp_path, SoakFetcher(candles))
    r = client.post("/api/live", json={
        "blueprint": _loom(), "inst": "SOL-USDT-SWAP", "bar": "5m",
        "poll_ms": 250, "warmup": False, "analysis": False, "closed_only": False, "ws_wait_ms": 0,
    })
    session_id = r.json()["session_id"]

    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(40):                      # let it get properly under way
            if ws.receive_json()["type"] == "bar":
                break
        stop = client.post(f"/api/live/{session_id}/stop")
        done = None
        for _ in range(400):
            ev = ws.receive_json()
            if ev["type"] == "done":
                done = ev
                break

    assert stop.status_code == 200
    assert done is not None
    assert done["report"]["bars"] < BARS       # it did not run to completion
