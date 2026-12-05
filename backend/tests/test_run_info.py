# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""ctx.run_info 运行元信息（tier-2 ①a）。

权威链：API 请求体 → RunInfo → 节点。消费优先级 **params 显式覆盖 > ctx.run_info
> 兜底**——params 优先是承重的：A/B harness 的字节级 prompt parity 证明与既有
layout 测试全靠显式参数钉住 prompt 字节（设计评审 ⟦R:migration-⑩⟧，用测试锁死）。

沙箱语义：可读（deny-list 读模型自动获得）、不可写（写侧 deny-all，
见 test_node_sandbox.test_restricted_ctx_denies_all_writes）。
"""
import dataclasses
import json
import uuid
from pathlib import Path

import pytest

import alphaloom.nodes  # noqa: F401 触发内置节点注册
from alphaloom.graph.types import PinType
from alphaloom.graph.model import NodeSpec, loads_loom
from alphaloom.nodes.registry import node, create_instance
from alphaloom.runtime.context import RunContext, RunInfo, SimClock
from alphaloom.sandbox.audit import AuditLog

REPO = Path(__file__).resolve().parents[2]

# 探针：把每根棒看到的 ctx.run_info 记进模块级列表（test_engine 的 te_* 惯例）。
_SEEN: list = []


@node(type="ri_probe", category="test", inputs={}, outputs={"v": PinType.SERIES})
class RiProbe:
    def setup(self, params):
        pass

    def on_bar(self, ctx, inputs):
        _SEEN.append(getattr(ctx, "run_info", "MISSING"))
        return {"v": 1.0}


def test_run_info_is_frozen_and_defaults_to_none():
    ri = RunInfo(inst="SOL-USDT-SWAP", bar="5m", mode="backtest")
    with pytest.raises(dataclasses.FrozenInstanceError):
        ri.inst = "FORGED"
    assert RunContext(clock=SimClock(), run_id="t").run_info is None


def test_run_backtest_injects_run_info(tmp_path):
    from alphaloom.backtest.runner import run_backtest
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from tests.fixtures.synth import gen_candles

    _SEEN.clear()
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("ETH-USDT-SWAP", "15m", gen_candles(3, seed=1))
    bp = loads_loom(json.dumps({"id": "ri", "name": "ri",
                                "nodes": [{"id": "p", "type": "ri_probe"}],
                                "edges": []}))
    run_backtest(bp, db, inst="ETH-USDT-SWAP", bar="15m")
    assert len(_SEEN) == 3
    assert all(ri == RunInfo(inst="ETH-USDT-SWAP", bar="15m", mode="backtest")
               for ri in _SEEN)


def test_live_worker_injects_run_info(tmp_path):
    from fastapi.testclient import TestClient
    from alphaloom.api.app import create_app
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from alphaloom.llm.recording import RecordingLLMClient

    _SEEN.clear()
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.close()
    llm = RecordingLLMClient(lambda req: {"choices": [{"message": {"content": "{}"}}]},
                             tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
                             model="t", offline=False)
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd",
                     llm_client=llm,
                     live_fetcher=lambda inst, bar, since, limit: (
                         [{"ts": 60_000, "open": 1, "high": 1, "low": 1,
                           "close": 1, "volume": 1}] if since is None else []))
    client = TestClient(app)
    r = client.post("/api/live", json={
        "blueprint": {"id": "ri", "name": "ri",
                      "nodes": [{"id": "p", "type": "ri_probe"}], "edges": []},
        "inst": "BTC-USDT-SWAP", "bar": "1m", "max_bars": 1, "poll_ms": 250, "warmup": False,
        "analysis": False, "closed_only": False})
    assert r.status_code == 200, r.text
    sid = r.json()["session_id"]
    with client.websocket_connect(f"/ws/live/{sid}") as ws:
        for _ in range(200):
            ev = ws.receive_json()
            # max_bars 触顶的终态是 completed（live.py:438）；done 事件兜底
            if ev.get("type") == "done" or (
                    ev.get("type") == "status"
                    and ev.get("status") in ("completed", "stopped")):
                break
    assert _SEEN, "live worker never stepped the probe"
    assert _SEEN[0] == RunInfo(inst="BTC-USDT-SWAP", bar="1m", mode="live")


# ---- pa_agent 消费：params > run_info > 兜底 ----

_S1_WAIT_JSON = json.dumps({
    "cycle_position": "unknown", "direction": "neutral", "diagnosis_confidence": 20,
    "market_phase": "stable", "detected_patterns": [], "key_signals": [],
    "htf_context": "", "gate_result": "wait",
})


class _CaptureLLM:
    """阶段一即 wait 短路——只为捕获 prompt 字节，1 次调用足够。"""

    def __init__(self):
        self.calls = []

    def chat(self, messages, tools=None, temperature=0.2, **params):
        self.calls.append({"messages": messages})
        return {"choices": [{"message": {"content": _S1_WAIT_JSON}}]}


def _warm_recent(n=19):
    bars = []
    for i in range(n):
        c = 1960.0 + 2 * i
        bars.append({"ts": i, "open": c - 5, "high": c + 1, "low": c - 6,
                     "close": c, "volume": 1.0, "ema": c - 2.0, "atr": 6.0})
    return bars


_CANDLE = {"ts": 19, "open": 2000, "high": 2015, "low": 1995, "close": 2010, "volume": 5}


def _run_pa(params, run_info):
    llm = _CaptureLLM()
    ctx = RunContext(clock=SimClock(), run_id="t", run_info=run_info)
    ctx.llm = llm
    ctx.audit = AuditLog()
    pa = create_instance(NodeSpec("pa", "pa_agent", params))
    pa._recent = _warm_recent()
    pa.on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    return llm.calls[0]["messages"][1]["content"]


def test_pa_agent_falls_back_to_run_info_when_params_absent():
    user = _run_pa({}, RunInfo(inst="BTC-USDT-SWAP", bar="15m", mode="backtest"))
    assert "BTC-USDT-SWAP" in user
    assert "15m" in user
    assert "UNKNOWN" not in user


def test_pa_agent_params_beat_run_info():
    """承重优先级：显式 params 赢过 run_info——A/B harness 与 layout 测试的
    prompt 字节 parity 全靠它。谁改反谁请先读 ab_harness.py:381。"""
    user = _run_pa({"symbol": "SOL-USDT-SWAP", "timeframe": "5m"},
                   RunInfo(inst="BTC-USDT-SWAP", bar="15m", mode="backtest"))
    assert "SOL-USDT-SWAP" in user
    assert "BTC-USDT-SWAP" not in user


def test_pa_agent_defaults_when_neither_present():
    user = _run_pa({}, None)
    assert "UNKNOWN" in user      # 既有兜底语义不变


def test_pa_blueprint_no_longer_pins_symbol_timeframe():
    """①b：pa 蓝图删掉 symbol/timeframe 零权威拷贝——坐标随 run 请求经 RunInfo
    注入。meta.run_defaults 保留（Studio/Live 预填的展示默认 + 回放规范坐标）。"""
    from alphaloom.graph.compiler import compile_blueprint
    from alphaloom.graph.model import load_loom_file

    bp = load_loom_file(REPO / "blueprints" / "augur.loom")
    pa = next(n for n in bp.nodes if n.type == "pa_agent")
    assert "symbol" not in pa.params and "timeframe" not in pa.params
    assert bp.meta["run_defaults"] == {"inst": "SOL-USDT-SWAP", "bar": "5m"}
    assert compile_blueprint(bp).ok


def test_feed_params_run_defaults_mismatch_is_a_compile_warning():
    """①b 权威链一致性：feed params 只是 Studio 展示默认——与 meta.run_defaults
    不一致多半是改了一处忘另一处。WARNING 不挡编译（真坐标来自 API 请求体）。"""
    from alphaloom.graph.compiler import compile_blueprint

    bp = loads_loom(json.dumps({
        "id": "rd", "name": "rd",
        "nodes": [{"id": "feed", "type": "candle_feed",
                   "params": {"inst": "ETH-USDT-SWAP", "bar": "1m"}}],
        "edges": [],
        "meta": {"run_defaults": {"inst": "SOL-USDT-SWAP", "bar": "1m"}}}))
    r = compile_blueprint(bp)
    assert r.ok
    assert any(w.code == "RUN_DEFAULTS_MISMATCH" and "inst" in w.message
               for w in r.warnings)
    assert not any("bar" in w.message for w in r.warnings
                   if w.code == "RUN_DEFAULTS_MISMATCH")   # bar 一致 → 不吠


def test_restricted_ctx_exposes_run_info_read_only():
    from alphaloom.runtime.engine import _RestrictedContext, SandboxEscapeError

    real = RunContext(clock=SimClock(), run_id="t",
                      run_info=RunInfo(inst="X", bar="1m", mode="live"))
    view = _RestrictedContext(real)
    assert view.run_info == RunInfo(inst="X", bar="1m", mode="live")
    with pytest.raises(SandboxEscapeError):
        view.run_info = RunInfo(inst="EVIL", bar="1m", mode="live")
