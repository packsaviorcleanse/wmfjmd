# free signals: https://194-242-56-10.sslip.io/m/gh
"""实时会话历史预热播种（2026-07-12 用户裁定的修复 2）。

冷启动的 PA 节点要空等 min_bars 根实时收盘（15m×20 = 5 小时）才够决策级，
期间 UI 只有"数据不足"占位。预热播种在会话启动时抓一窗已收盘历史、以
warmup 棒灌进引擎：确定性节点正常预热，LLM 节点静默积累（零调用），
exec 不提交（历史棒不许产生交易），bars/权益曲线只记实时段。

这里锁的契约：
1. 预热段零 LLM 调用；首根**实时**收盘棒即发起两阶段真分析；
2. 预热棒不计入 report.bars / equity_curve；
3. 预热棒的 pa trace 是诚实的 error="warmup"（不是"模型输出无法解析"）；
4. exec 在 warmup 棒上一律不提交（确定性蓝图的历史信号不落 broker）；
5. 预热抓取失败只降级回冷启动，不杀会话；
6. "warmup": false 显式关闭 → 行为与旧冷启动完全一致（存量测试已锁）。
"""
import json
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient
from tests.fixtures.synth import gen_candles
from tests.test_pa_live_soak import PATransport

REPO = Path(__file__).resolve().parents[2]


def _pa_loom():
    return json.loads(
        (REPO / "blueprints" / "augur.loom").read_text(encoding="utf-8"))


def _ema_loom():
    return json.loads(
        (REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))


class HistoryThenLiveFetcher:
    """首次调用（预热抓取，since_ts=None）只给历史；之后历史+实时都可见。
    模拟真实时序：实时棒在会话启动之后才收盘。"""

    def __init__(self, history, live):
        self.history = list(history)
        self.live = list(live)
        self.calls = 0
        self.limits = []

    def __call__(self, _inst, _bar, since_ts, limit):
        self.calls += 1
        self.limits.append(limit)
        pool = self.history if self.calls == 1 else self.history + self.live
        rows = [c for c in pool if since_ts is None or c["ts"] > since_ts]
        if since_ts is None:
            return rows[-limit:]    # 预热抓取：OKX 语义，最新的 limit 根
        return rows[:limit]         # 增量轮询：逐棒流式（同 FakeLiveFetcher），
                                    # 否则 fetch_limit=1 会跳中间棒、凑不满 max_bars 死等


class FailingWarmupFetcher(HistoryThenLiveFetcher):
    """预热抓取（首次调用）抛异常，之后恢复——OKX 瞬断不该杀会话。"""

    def __call__(self, inst, bar, since_ts, limit):
        if self.calls == 0:
            self.calls += 1
            raise TimeoutError("warmup fetch blip")
        return super().__call__(inst, bar, since_ts, limit)


def _client(tmp_path, fetcher, transport=None):
    SQLiteMarketData(tmp_path / "demo.sqlite").close()
    transport = transport or PATransport()
    llm = RecordingLLMClient(transport, tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
                             model="warmup-model", offline=False)
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd",
                     llm_client=llm, live_fetcher=fetcher)
    return TestClient(app), transport


def _drive(client, session_id, max_events=400):
    """收完整个会话事件流，按类型归拢。"""
    seen = {"bar": [], "warmup": [], "status": [], "node_progress": [], "done": None}
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(max_events):
            ev = ws.receive_json()
            if ev["type"] == "error":
                raise AssertionError(f"live session died: {ev}")
            if ev["type"] in seen and ev["type"] != "done":
                seen[ev["type"]].append(ev)
            if ev["type"] == "done":
                seen["done"] = ev
                break
    assert seen["done"] is not None, "session never completed"
    return seen


def test_pa_first_live_bar_is_decision_grade_after_warmup_seeding(tmp_path):
    # 充足历史（>节点 context_bars=100）：证明播种深度取的是 pa 节点自己的
    # context_bars(100)，不是侧栏 LiveParams.context_bars(30)——否则首根实时棒
    # 的 stage1 prompt 只有 31 行历史、与充分预热的回测不一致（评审确认）。
    history = gen_candles(130, seed=910, trend=0.001, start_price=100)
    live = gen_candles(131, seed=910, trend=0.001, start_price=100)[-1:]
    fetcher = HistoryThenLiveFetcher(history, live)
    client, transport = _client(tmp_path, fetcher)

    r = client.post("/api/live", json={
        "blueprint": _pa_loom(), "inst": "SOL-USDT-SWAP", "bar": "15m",
        "poll_ms": 250, "max_bars": 1, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]
    seen = _drive(client, session_id)

    # 预热事件：播种到 pa 节点的 context_bars(100)，而非侧栏 30
    assert len(seen["warmup"]) == 1
    warmup_ev = seen["warmup"][0]
    assert warmup_ev["bars"] == 100
    assert len(warmup_ev["candles"]) == 100
    assert warmup_ev["to_ts"] == history[-1]["ts"]
    warmup_status = next(s for s in seen["status"] if s["status"] == "warmup")
    assert warmup_status["target_bars"] == 100
    assert "capped_from" not in warmup_status        # 100 == OKX 上限，未截断

    # 预热段零 LLM 调用；首根实时收盘棒即完整两阶段
    assert transport.stage1 == 1
    assert transport.stage2 == 1
    assert [ev["stage"] for ev in seen["node_progress"]] == ["diagnosis", "decision"]

    # 预热棒不计入实时进度：bars / 权益曲线只有实时段
    report = seen["done"]["report"]
    assert report["bars"] == 1
    assert len(report["equity_curve"]) == 1
    assert len(seen["bar"]) == 1
    assert seen["bar"][0]["candle"]["ts"] == live[0]["ts"]

    # 预热棒的 pa trace 必须诚实：error="warmup"，非"解析失败"话术
    rows = client.get(f"/api/runs/{session_id}/trace", params={"limit": 2000}).json()
    pa_rows = [row for row in rows if row["node_id"] == "pa"]
    assert len(pa_rows) == 101          # 100 warmup + 1 live
    warm_payload = pa_rows[0]["outputs"]["signal"]["value"]["node_trace"]["payload"]
    assert warm_payload["error"] == "warmup"
    assert warm_payload["warmup"]["bars_required"] == 20
    assert "未调用模型" in warm_payload["decision"]["reasoning"]
    live_payload = pa_rows[-1]["outputs"]["signal"]["value"]["node_trace"]["payload"]
    assert live_payload.get("error") is None
    assert live_payload["diagnosis"]["cycle_position"] == "normal_channel"


def test_deterministic_blueprint_counts_only_live_bars_after_warmup(tmp_path):
    history = gen_candles(60, seed=911, trend=0.002, start_price=100)
    live = gen_candles(62, seed=911, trend=0.002, start_price=100)[-2:]
    fetcher = HistoryThenLiveFetcher(history, live)
    client, _transport = _client(tmp_path, fetcher)

    r = client.post("/api/live", json={
        "blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "max_bars": 2, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    seen = _drive(client, r.json()["session_id"])

    warmup_ev = seen["warmup"][0]
    assert warmup_ev["bars"] >= 30                  # max(证书 warmup_bars, 30)
    report = seen["done"]["report"]
    assert report["bars"] == 2                      # 预热棒不算
    assert len(report["equity_curve"]) == 2
    # 预热棒的信号不许落 broker：历史段即使有合法交叉信号也零成交
    # （exec 的 warmup 闸门单测在下面；这里锁集成面——首根实时棒开盘
    #  没有凭空出现的历史挂单成交）
    for fill in report["fills"]:
        assert fill["ts"] >= live[0]["ts"]


def test_warmup_fetch_failure_degrades_to_cold_start(tmp_path):
    # 预热抓取失败后 last_ts 仍是 None，实时首轮以"最新窗"语义起步——
    # 假抓取器的有限列表只保证最新一根可达，max_bars=1 即证明会话没死。
    live = gen_candles(3, seed=912, trend=0.001, start_price=100)
    fetcher = FailingWarmupFetcher([], live)
    client, _transport = _client(tmp_path, fetcher)

    r = client.post("/api/live", json={
        "blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "max_bars": 1, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    seen = _drive(client, r.json()["session_id"])

    statuses = [s["status"] for s in seen["status"]]
    assert "warmup_fetch_failed" in statuses        # 如实播报
    assert seen["warmup"] == []                     # 没播出去任何预热棒
    assert seen["done"]["report"]["bars"] == 1      # 会话照常活着跑完


def test_graph_seed_depth_takes_the_deepest_node_context_not_the_sidebar_window():
    from alphaloom.api.live import _graph_seed_depth

    class _Cert:
        def __init__(self, wb): self.warmup_bars = wb

    class _PaLike:      # pa_agent：setup 后 self.context_bars 已归一
        context_bars = 100

    class _CommitteeLike:
        context_window = 48

    class _Deterministic:   # ema/atr：无上下文窗口属性，靠证书 warmup_bars
        pass

    # pa 节点 100 盖过侧栏 floor=30 与证书 20
    assert _graph_seed_depth({"pa": _PaLike()}, _Cert(20), floor=30) == 100
    # committee 的 context_window 同样被采纳
    assert _graph_seed_depth({"c": _CommitteeLike()}, _Cert(20), floor=30) == 48
    # 纯确定性图：无窗口属性 → 证书 warmup_bars（如 ema period=150）承重
    assert _graph_seed_depth({"e": _Deterministic()}, _Cert(150), floor=30) == 150
    # 侧栏 floor 是下限：深度都低于 floor 时用 floor
    assert _graph_seed_depth({"e": _Deterministic()}, _Cert(10), floor=30) == 30


def test_warmup_status_reports_cap_when_needed_exceeds_okx_limit(tmp_path):
    """节点 context_bars=400 > OKX 单次 100：warmup_n 截到 100，且状态事件
    带 capped_from=400 诚实播报缺口（评审 important #6）。"""
    history = gen_candles(120, seed=915, trend=0.001, start_price=100)
    live = gen_candles(121, seed=915, trend=0.001, start_price=100)[-1:]
    fetcher = HistoryThenLiveFetcher(history, live)
    client, _t = _client(tmp_path, fetcher)

    loom = _pa_loom()
    for n in loom["nodes"]:
        if n.get("type") == "pa_agent":
            n.setdefault("params", {})["context_bars"] = 400   # 归一上限
    r = client.post("/api/live", json={
        "blueprint": loom, "inst": "SOL-USDT-SWAP", "bar": "15m",
        "poll_ms": 250, "max_bars": 1, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0,
    })
    assert r.status_code == 200, r.text
    seen = _drive(client, r.json()["session_id"])
    warmup_status = next(s for s in seen["status"] if s["status"] == "warmup")
    assert warmup_status["target_bars"] == 100
    assert warmup_status["capped_from"] == 400
    assert seen["warmup"][0]["bars"] == 100         # 真只播种了 100


def test_warmup_event_reports_only_the_stepped_prefix_when_stopped_midway():
    """stop 落在播种循环中途：warmup 事件只能宣称实际步进入引擎的前缀，
    绝不带上从未 engine.step/入库的 K 线（评审确认的 minor bug）。"""
    import threading
    from alphaloom.api.live import LiveParams, _step_warmup_window

    class _FakeEngine:
        """步进第 trip 根时置位 stop——模拟 stop 落在循环中途。"""
        def __init__(self, stop, trip):
            self.stop, self.trip, self.steps = stop, trip, 0
        def step(self, ev):
            self.steps += 1
            if self.steps >= self.trip:
                self.stop.set()

    class _FakeSource:
        def __init__(self):
            self.inserted = []
        def insert_candles(self, inst, bar, candles):
            self.inserted.extend(candles)

    window = [{"ts": i * 60_000, "open": 1, "high": 2, "low": 0.5,
               "close": 1.5, "volume": 3} for i in range(10)]
    stop = threading.Event()
    engine = _FakeEngine(stop, trip=3)          # 第 3 步置位 → 第 4 次迭代 break
    source = _FakeSource()
    params = LiveParams(inst="X", bar="1m", context_bars=30)
    recent: list[dict] = []
    seeded, last_ts = _step_warmup_window(
        engine, source, params, 60_000, window, stop, set(), recent)

    assert len(seeded) == 3                      # 只有步进过的 3 根
    assert engine.steps == 3
    assert len(source.inserted) == 3             # 入库数与步进数一致
    assert last_ts == window[2]["ts"]
    assert [c["ts"] for c in seeded] == [c["ts"] for c in window[:3]]

    # k=0 极端：stop 在循环前就置位 → 零播种、无事件可播
    stop2 = threading.Event(); stop2.set()
    seeded0, last0 = _step_warmup_window(
        _FakeEngine(stop2, trip=1), _FakeSource(), params, 60_000, window,
        stop2, set(), [])
    assert seeded0 == [] and last0 is None


def test_pa_warmup_bar_does_not_require_a_bound_llm():
    """预热棒不发起任何模型调用，故 ctx.llm=None 时也不该抛——与 committee/
    llm_analyst 的 warmup 优先契约对齐（评审确认的排序不一致）。"""
    from alphaloom.graph.model import NodeSpec
    from alphaloom.nodes.registry import create_instance
    from alphaloom.runtime.context import RunContext, SimClock
    from alphaloom.runtime.events import BarEvent

    node = create_instance(NodeSpec("pa", "pa_agent", {"context_bars": 30}))
    ctx = RunContext(clock=SimClock(), run_id="warm")
    ctx.llm = None                               # 未绑定 LLM
    candle = {"ts": 0, "open": 100, "high": 101, "low": 99, "close": 100, "volume": 5}
    ctx.current_event = BarEvent(candle, 60_000, warmup=True)

    sig = node.on_bar(ctx, {"candle": candle, "ema": 100.0, "atr": 1.0})["signal"]
    assert sig["side"] == "hold"
    payload = sig["node_trace"]["payload"]
    assert payload["error"] == "warmup"          # 静默积累，未崩

    # 对照：非预热棒 + llm=None 仍必须抛（真实运行需要 LLM，锁 test_pa_agent）
    ctx.current_event = BarEvent(candle, 60_000)
    with pytest.raises(RuntimeError, match="no LLM client bound"):
        node.on_bar(ctx, {"candle": candle, "ema": 100.0, "atr": 1.0})


def test_execute_order_node_never_submits_on_warmup_bars():
    """exec 的预热闸门单测：warmup 棒上即使拿到带盖章的交易信号也不提交。"""
    from alphaloom.nodes.execution import ExecuteOrderNode
    from alphaloom.runtime.events import BarEvent

    class _Broker:
        halted = False

        def __init__(self):
            self.submitted = []

        def position(self):
            class P:
                qty = 0.0
            return P()

        def submit(self, order):
            self.submitted.append(order)
            return True

    class _Ctx:
        pass

    node = ExecuteOrderNode()
    node.setup({})
    ctx = _Ctx()
    ctx.broker = _Broker()
    candle = {"ts": 0, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1}
    sig = {"side": "long", "qty": 2.0, "stop": 0.9, "reason": "test"}

    ctx.current_event = BarEvent(candle, 60_000, warmup=True)
    assert node.on_bar(ctx, {"signal": dict(sig)}) == {"submitted": False}
    assert ctx.broker.submitted == []

    ctx.current_event = BarEvent(candle, 60_000)     # 实时棒照常提交
    assert node.on_bar(ctx, {"signal": dict(sig)})["submitted"] is True
    assert len(ctx.broker.submitted) == 1


def test_pa_preflight_payload_carries_honest_progress(tmp_path):
    """预热关闭时的冷启动 preflight：payload 带 bars_seen/bars_required，
    reasoning 不再谎称"模型输出无法解析"（修复 3 的数据面）。
    注：warmup=False 时首轮 poll 的 since_ts 也是 None（最新窗语义），
    假抓取器的有限列表只保证最新一根可达——max_bars=1 足以锁住契约。"""
    live = gen_candles(2, seed=913, trend=0.001, start_price=100)
    fetcher = HistoryThenLiveFetcher(live, [])       # 首次调用即给最新一根
    client, transport = _client(tmp_path, fetcher)

    r = client.post("/api/live", json={
        "blueprint": _pa_loom(), "inst": "SOL-USDT-SWAP", "bar": "15m",
        "poll_ms": 250, "max_bars": 1, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0, "warmup": False,
    })
    assert r.status_code == 200, r.text
    seen = _drive(client, r.json()["session_id"])
    assert seen["done"]["report"]["bars"] == 1
    assert seen["warmup"] == []                      # 显式关闭：零播种
    assert transport.stage1 == 0                     # 不足 20 根，一次都没调

    rows = client.get(f"/api/runs/{r.json()['session_id']}/trace",
                      params={"limit": 2000}).json()
    pa_rows = [row for row in rows if row["node_id"] == "pa"]
    payload = pa_rows[-1]["outputs"]["signal"]["value"]["node_trace"]["payload"]
    assert payload["error"] == "preflight"
    assert payload["preflight"]["failed_check"] == "bar_count_lt_20"
    assert payload["preflight"]["bars_seen"] == 1
    assert payload["preflight"]["bars_required"] == 20
    assert "未调用模型" in payload["decision"]["reasoning"]
    assert "无法解析" not in payload["decision"]["reasoning"]
