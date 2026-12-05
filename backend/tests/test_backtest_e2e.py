# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_backtest_e2e.py
import json
from pathlib import Path
import alphaloom.nodes  # noqa: F401
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import load_loom_file
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.backtest.runner import run_backtest
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]   # alphaloom 仓库根

def _db(tmp_path, n=600):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    up = gen_candles(n // 2, seed=11, trend=0.002)
    down = gen_candles(n // 2, seed=12, trend=-0.002,
                       start_ts=up[-1]["ts"] + 60_000,
                       start_price=up[-1]["close"])
    db.insert_candles("BTC-USDT-SWAP", "1m", up + down)
    return db

def test_preset_blueprints_compile():
    for name in ("ema_cross.loom", "breakout_scenario.loom"):
        bp = load_loom_file(REPO / "blueprints" / name)
        r = compile_blueprint(bp)
        assert r.ok, (name, [e.to_dict() for e in r.errors])
        assert r.certificate.deterministic_ratio == 1.0

def test_ema_cross_end_to_end(tmp_path):
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m",
                          record_dir=tmp_path)
    assert report.bars == 600
    assert report.summary["num_trades"] >= 1
    assert report.certificate["deterministic_ratio"] == 1.0
    assert Path(report.recording_path).exists()
    assert len(report.equity_curve) == 600
    manifest = report.market_data_manifest
    assert manifest["inst"] == "BTC-USDT-SWAP"
    assert manifest["bar"] == "1m"
    assert manifest["bars"] == 600
    assert manifest["decision_bars"] == 600
    assert len(manifest["sha256"]) == 64


def test_market_data_manifest_changes_when_a_consumed_candle_changes(tmp_path):
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    before = run_backtest(
        bp, db, inst="BTC-USDT-SWAP", bar="1m").market_data_manifest
    first = next(db.iter_candles("BTC-USDT-SWAP", "1m"))
    changed = {**first, "close": first["close"] + 0.0001}
    db.insert_candles("BTC-USDT-SWAP", "1m", [changed])
    after = run_backtest(
        bp, db, inst="BTC-USDT-SWAP", bar="1m").market_data_manifest

    assert before["bars"] == after["bars"] == 600
    assert before["sha256"] != after["sha256"]

def test_breakout_end_to_end(tmp_path):
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "breakout_scenario.loom")
    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m")
    assert report.bars == 600 and "net_pnl" in report.summary

def test_backtest_can_stop_on_bar_boundary(tmp_path):
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    calls = 0

    def should_stop():
        nonlocal calls
        calls += 1
        return calls > 10

    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m",
                          should_stop=should_stop)

    assert report.bars == 10

def test_cli_run_and_compile(tmp_path, capsys):
    from alphaloom.cli import main
    db = _db(tmp_path)  # noqa: F841  路径在 tmp_path/m.sqlite
    rc = main(["compile", str(REPO / "blueprints" / "ema_cross.loom")])
    out = json.loads(capsys.readouterr().out)
    assert rc == 0 and out["ok"] is True and "certificate" in out
    rc2 = main(["run", str(REPO / "blueprints" / "ema_cross.loom"),
                "--db", str(tmp_path / "m.sqlite"),
                "--inst", "BTC-USDT-SWAP", "--bar", "1m"])
    out2 = json.loads(capsys.readouterr().out)
    assert rc2 == 0 and "summary" in out2 and out2["summary"]["num_trades"] >= 1

# --------------------------------------------------------------------------- #
# 收盘强平的结算不变量（审计 51）
#
# 旧实现按**撮合前**的持仓给强平单定量，然后一次 broker.on_bar 把末根决策单和
# 强平单一起在合成结算 bar 上撮了——两单叠加，run 以非零持仓收场。强平存在的
# 唯一理由就是别让期末残仓污染 num_trades/win_rate，它偏偏在自己被写出来针对的
# 那种情形下失效。end_ms=12_120_000（第 203 根）是这套 fixture 上的一个复现窗口
# （全 401 个窗口里有 26 个复现）。
# --------------------------------------------------------------------------- #

_EOD_END_MS = 12_120_000        # 末根同时提交了决策单的窗口（复现窗口之一）

def _net_qty(fills):
    return sum(f["qty"] if f["side"] == "buy" else -f["qty"] for f in fills)

def test_eod_flatten_leaves_no_residual_when_last_bar_also_ordered(tmp_path):
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "breakout_scenario.loom")

    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m", end_ms=_EOD_END_MS)

    assert report.bars == 203
    # (a) 强平后必须真的平了
    assert abs(_net_qty(report.fills)) < 1e-12
    # (b) 数据外只许有那一笔 eod_close：末根决策单被作废，绝不撮进合成结算 bar
    last_ts = _EOD_END_MS
    after = [f for f in report.fills if f["ts"] > last_ts]
    assert len(after) == 1 and after[0]["tag"] == "eod_close"
    assert [f["tag"] for f in report.fills].count("eod_close") == 1
    # (c) 结算 bar 不入权益曲线
    assert len(report.equity_curve) == report.bars
    # (d) 丢弃要自述——静默扔掉一次决策等于隐瞒
    assert report.summary["eod_cancelled_orders"] == 1

def test_eod_flatten_is_flat_across_many_end_dates(tmp_path):
    """不变量而非个案：任意窗口跑完（未熔断）都必须是平的。"""
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "breakout_scenario.loom")

    residual = []
    for idx in range(200, 600, 13):
        report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m",
                              end_ms=idx * 60_000)
        if report.summary["halted"]:
            continue
        if abs(_net_qty(report.fills)) > 1e-12:
            residual.append((idx, _net_qty(report.fills)))
        assert len(report.equity_curve) == report.bars
        assert report.summary["eod_cancelled_orders"] in (0, 1)

    assert residual == []

def test_full_window_still_reports_zero_cancelled_orders(tmp_path):
    """回归锁：整段数据跑完时的既有行为不变（该窗口末根没挂单）。"""
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m")
    assert report.summary["eod_cancelled_orders"] == 0
    assert abs(_net_qty(report.fills)) < 1e-12

def test_empty_window_reports_zero_bars_honestly(tmp_path):
    """空窗口：bars=0 随 report 落库——前端据此才能说"这个窗口没有数据"，
    而不是把 net_pnl 0.00 / 0 笔当成"策略没交易"的结论（审计 52 的诚实半边）。"""
    db = _db(tmp_path)
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    report = run_backtest(bp, db, inst="BTC-USDT-SWAP", bar="1m",
                          start_ms=10 ** 12, end_ms=10 ** 12 + 60_000)
    assert report.bars == 0
    assert report.equity_curve == [] and report.fills == []
    assert report.summary["net_pnl"] == 0.0 and report.summary["num_trades"] == 0
