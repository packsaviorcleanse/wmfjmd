"""min_bars 预热声明（tier-2 ③）：预热期从口口相传变成图上可见的编译期事实。

**唯一语义**（评审 ⟦R:mechanism-②⟧ 收敛三重混杂）：min_bars = 该节点输出达到
「决策级可信」所需棒数——"首个非 None"与"seed 偏差消退"不再混用：
  ema=period（bar 1 起就有值，但 seed 偏差至 period 根才消退——偏差期写在图上）、
  atr/rsi=period+1（首个非 None）、scenario_gate=lookback+1（首个可触发棒）、
  pa_agent=20（BAR_COUNT_THRESHOLD 硬闸门）、cross_signal=2（需要 prev_diff）。

钩子契约：内置节点可声明 classmethod min_bars_for(params)；必须尽量全函数
（答不了返回 None 回退静态值）；编译器包 try/except，异常转 PARAM_INVALID
（/api/compile 不得 500）。沙箱节点只认 @node(min_bars=...) 静态声明、跳过钩子
（沙箱 AST 本就禁 classmethod；镜像成本证书的不信任姿态）。

引擎**不跳过**预热棒（指标要吃棒累积状态）——声明与消费机制，执行留在节点。
"""
import json

import pytest

import alphaloom.nodes  # noqa: F401
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.cost import CostCertificate, resolve_min_bars
from alphaloom.graph.model import loads_loom
from alphaloom.nodes.registry import get_node_def


def _bp(nodes, edges=()):
    return loads_loom(json.dumps({"id": "mb", "name": "mb",
                                  "nodes": nodes, "edges": list(edges)}))


# ---- 逐节点声明（唯一语义：决策级可信） ----

def test_builtin_min_bars_declarations():
    cases = [
        ("ema", {"period": 20}, 20),          # seed 偏差期，非首个非 None
        ("ema", {"period": 5}, 5),
        ("atr", {"period": 14}, 15),          # 首个非 None
        ("rsi", {"period": 14}, 15),
        ("scenario_gate", {"lookback": 20}, 21),   # 首个可触发棒（差一已修）
        ("pa_agent", {}, 20),                 # BAR_COUNT_THRESHOLD 硬闸门
        ("cross_signal", {}, 2),              # 需要 prev_diff
        ("candle_feed", {}, 1),               # 无预热概念 → 静态默认
    ]
    for node_type, params, want in cases:
        got = resolve_min_bars(get_node_def(node_type), params)
        assert got == want, f"{node_type}({params}) → {got}, want {want}"


def test_hook_missing_param_falls_back_to_static():
    # period 缺失：钩子答不了 → None → 静态默认 1（编译不发明 setup 都没有的错误）
    assert resolve_min_bars(get_node_def("ema"), {}) == 1


def test_sandboxed_def_skips_hook_uses_static_declaration():
    """沙箱节点：静态声明可信（源码可见、可评审），钩子一律不跑——
    编译期执行不受信代码是 /api/compile 上的新攻击面，镜像 C1 的不信任姿态。"""
    import dataclasses
    d = get_node_def("ema")
    sandbox_d = dataclasses.replace(d, sandboxed=True)
    # 即便类上有钩子（period=20 会解析成 20），sandboxed=True 也只认静态值
    assert resolve_min_bars(sandbox_d, {"period": 20}) == d.min_bars == 1


# ---- 证书聚合 + 编译器管线 ----

def test_certificate_warmup_bars_is_graph_max():
    bp = _bp([
        {"id": "feed", "type": "candle_feed", "params": {}},
        {"id": "e", "type": "ema", "params": {"period": 20}},
        {"id": "a", "type": "atr", "params": {"period": 14}},
    ], [{"from": "feed.out", "to": "e.candle"},
        {"from": "feed.out", "to": "a.candle"}])
    r = compile_blueprint(bp)
    assert r.ok
    assert r.certificate.warmup_bars == 20        # max(1, 20, 15)
    assert r.certificate.to_dict()["warmup_bars"] == 20


def test_bad_param_becomes_param_invalid_not_500():
    bp = _bp([{"id": "feed", "type": "candle_feed", "params": {}},
              {"id": "e", "type": "ema", "params": {"period": "abc"}}],
             [{"from": "feed.out", "to": "e.candle"}])
    r = compile_blueprint(bp)                     # 不许抛——结构化编译错误
    assert not r.ok
    assert any(e.code == "PARAM_INVALID" and e.node_id == "e" for e in r.errors)


def test_window_param_below_min_bars_is_warning_not_error():
    """历史陷阱（context_bars<20 自砖）编译期显形：WARNING，不挡编译——
    节点 setup 的 clamp 保留为第二道防线。"""
    bp = _bp([
        {"id": "feed", "type": "candle_feed", "params": {}},
        {"id": "e", "type": "ema", "params": {"period": 20}},
        {"id": "a", "type": "atr", "params": {"period": 14}},
        {"id": "pa", "type": "pa_agent", "params": {"context_bars": 5}},
    ], [{"from": "feed.out", "to": "e.candle"},
        {"from": "feed.out", "to": "a.candle"},
        {"from": "feed.out", "to": "pa.candle"},
        {"from": "e.value", "to": "pa.ema"},
        {"from": "a.value", "to": "pa.atr"}])
    r = compile_blueprint(bp)
    assert r.ok
    assert any("context_bars" in w.message and w.node_id == "pa" for w in r.warnings)


def test_certificate_stays_positional_compatible():
    # 旧调用点按位置构造 4 字段——新字段必须带默认值
    cert = CostCertificate(2, 1000, "llm", 0.5)
    assert cert.warmup_bars == 0
    assert cert.to_dict()["warmup_bars"] == 0


# ---- 消费方：回测报告 warmup_warning（仅回测可判定；live 开放式无数据集尺寸） ----

def test_backtest_report_flags_warmup_shortfall(tmp_path):
    from alphaloom.backtest.runner import run_backtest
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from tests.fixtures.synth import gen_candles

    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(10, seed=3))
    bp = _bp([
        {"id": "feed", "type": "candle_feed", "params": {}},
        {"id": "e", "type": "ema", "params": {"period": 20}},
    ], [{"from": "feed.out", "to": "e.candle"}])
    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m")
    assert report.bars == 10
    assert report.warmup_warning is True          # 10 根 < warmup 20：全程偏差期

    db.insert_candles("BTC-USDT-SWAP", "1m",
                      gen_candles(30, seed=4, start_ts=10 * 60_000))
    report2 = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m")
    assert report2.warmup_warning is False


# ---- /api/compile：warnings 透出、hook 失败不 500 ----

def test_compile_endpoint_surfaces_warnings_and_param_invalid(tmp_path):
    from pathlib import Path
    from fastapi.testclient import TestClient
    from alphaloom.api.app import create_app
    from alphaloom.data.sqlite_source import SQLiteMarketData

    repo = Path(__file__).resolve().parents[2]
    SQLiteMarketData(tmp_path / "demo.sqlite").close()
    app = create_app(db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path, blueprints_dir=repo / "blueprints",
                     user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd")
    client = TestClient(app)

    bad = {"id": "x", "name": "x",
           "nodes": [{"id": "feed", "type": "candle_feed", "params": {}},
                     {"id": "e", "type": "ema", "params": {"period": "abc"}}],
           "edges": [{"from": "feed.out", "to": "e.candle"}]}
    r = client.post("/api/compile", json={"blueprint": bad})
    assert r.status_code == 200                   # 结构化错误，不是 500
    assert r.json()["ok"] is False
    assert any(e["code"] == "PARAM_INVALID" for e in r.json()["errors"])

    ok_bp = {"id": "y", "name": "y",
             "nodes": [{"id": "feed", "type": "candle_feed", "params": {}},
                       {"id": "e", "type": "ema", "params": {"period": 20}}],
             "edges": [{"from": "feed.out", "to": "e.candle"}]}
    r2 = client.post("/api/compile", json={"blueprint": ok_bp})
    body = r2.json()
    assert body["ok"] is True
    assert body["certificate"]["warmup_bars"] == 20
    assert body["warnings"] == []
