"""熔断清算语义（owner 裁决 B③）——`halt()` 在熔断棒平仓，两个 surface 同根收束。

修的是什么：`halt()` 旧实现只翻标志位，文档串写"持仓保留现场"，而
- `PaperBroker.on_bar` 的止损分支**不看** `_halted` → 熔断后止损照旧成交、照旧
  记一笔新往返、照旧改现金；
- `backtest/runner.py` 主循环只在 `should_stop`（用户 stop）时 break → 熔断的回测
  跑到数据耗尽；
- 收尾强平被 `and not broker.halted` 跳过 → 熔断 run 是全场唯一以**未实现盯市**
  收尾的 run。
于是"熔断"在回测/live 上是两件不同的事，且熔断 run 的 net_pnl / num_trades 与
其它 run 不同口径。

现在的语义（本文件即其规格）：熔断棒以收盘价市价平掉持仓（tag="halt_close"）、
作废并计数挂单、两个 surface 都在**看见 halted 的那一根**终止、EOD 强平不再需要
熔断特例（熔断后无残仓可平）。
"""
import json
from pathlib import Path

import pytest

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.backtest.runner import run_backtest
from alphaloom.brokers.base import Order
from alphaloom.brokers.paper import PaperBroker
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.eval.fidelity import fidelity_ladder, replay_intents
from alphaloom.graph.model import loads_loom

REPO = Path(__file__).resolve().parents[2]


def _bar(ts, o, h, l, c):
    return {"ts": ts, "open": o, "high": h, "low": l, "close": c, "volume": 1.0}


# --------------------------------------------------------------------------- #
# broker 层：清算腿本身
# --------------------------------------------------------------------------- #
def test_halt_liquidates_open_long_at_the_halt_bar_close():
    """熔断=在熔断棒清算：多头以本根收盘价平掉，记一笔完整往返、tag=halt_close。"""
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=10.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))          # 建仓 10 @100
    b.on_bar(_bar(120_000, 100, 101, 94, 95))          # 本根收盘 95

    b.halt("kill switch: drawdown 5.0% >= 5.0%")

    leg = b.fills[-1]
    assert leg.tag == "halt_close" and leg.side == "sell"
    assert leg.price == 95.0                            # 熔断棒收盘价，不是凭空造价
    assert leg.ts == 120_000                            # 熔断棒自己的 ts
    assert b.position().qty == 0.0                      # 终值已实现，无未平残仓
    s = b.summary()
    assert s["halted"] is True and s["num_trades"] == 1
    assert s["net_pnl"] == pytest.approx(-50.0)         # 10 × (95-100)
    assert s["halt_bar_ts"] == 120_000
    assert s["halt_close_qty"] == pytest.approx(10.0)   # 有符号：+ = 平多
    assert s["halt_cancelled_orders"] == 0


def test_halt_liquidates_open_short_with_a_buy_leg():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="sell", qty=4.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))          # 开空 4 @100
    b.on_bar(_bar(120_000, 100, 106, 99, 105))

    b.halt("kill switch")

    leg = b.fills[-1]
    assert leg.tag == "halt_close" and leg.side == "buy" and leg.price == 105.0
    assert b.position().qty == 0.0
    assert b.summary()["halt_close_qty"] == pytest.approx(-4.0)   # − = 平空


def test_halted_broker_books_no_further_stop_fill():
    """回归锁（本裁决的核心 bug）：熔断后不该再有 tag="stop" 的成交、不该再动
    net_pnl。旧实现里 on_bar 的止损分支不看 `_halted`，熔断后止损照旧成交。"""
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=10.0, stop=90.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))          # 建仓 10 @100，止损 90 就位

    b.halt("kill switch")
    frozen = b.summary()
    b.on_bar(_bar(120_000, 95, 96, 85, 88))            # 这一根会穿过 90（旧实现在此成交）
    b.on_bar(_bar(180_000, 88, 89, 80, 81))

    assert [f.tag for f in b.fills].count("stop") == 0
    after = b.summary()
    assert after["net_pnl"] == frozen["net_pnl"]        # 熔断后 PnL 不再动
    assert after["num_trades"] == frozen["num_trades"]


def test_halt_is_idempotent_and_books_exactly_one_liquidation_leg():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=3.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))

    b.halt("first verdict")
    b.halt("second verdict")

    assert [f.tag for f in b.fills].count("halt_close") == 1
    assert b.summary()["halt_reason"] == "first verdict"


def test_halt_without_a_position_books_no_leg_and_reports_neutral_keys():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.halt("kill switch")
    s = b.summary()
    assert b.fills == [] and s["num_trades"] == 0
    assert s["halt_close_qty"] == 0.0 and s["halt_cancelled_orders"] == 0
    assert s["halt_bar_ts"] == 0                        # 熔断棒 ts（首根 ts=0）


def test_halt_voids_pending_orders_and_says_how_many():
    """静默扔掉一次决策等于隐瞒（同 eod_cancelled_orders 的诚实要求）。"""
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=1.0))
    b.submit(Order(side="buy", qty=2.0))

    b.halt("kill switch")

    assert b.summary()["halt_cancelled_orders"] == 2
    b.on_bar(_bar(60_000, 100, 101, 99, 100))          # 作废是真的：下一根不补撮
    assert b.fills == [] and b.position().qty == 0.0


def test_summary_reports_neutral_halt_keys_when_never_halted():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    s = b.summary()
    assert s["halted"] is False and s["halt_bar_ts"] is None
    assert s["halt_close_qty"] == 0.0 and s["halt_cancelled_orders"] == 0


# --------------------------------------------------------------------------- #
# 回测循环：同根终止 + EOD 特例消失
# --------------------------------------------------------------------------- #
def _halting_candles():
    """确定性熔断剧本：先跌（喂 EMA）→ 拉升出金叉建多 → 温和回落触发 1% 熔断。

    回落幅度刻意小于 ATR×2 止损距离，故熔断发生时**持仓仍在**——这正是要测的现场
    （止损先打飞就没有清算腿可看了）。
    """
    closes = [100 - 0.4 * i for i in range(30)]
    closes += [88.4 + 1.2 * k for k in range(1, 31)]
    closes += [124.4 - 0.5 * k for k in range(1, 21)]
    out, prev = [], closes[0]
    for i, c in enumerate(closes):
        out.append(_bar(i * 60_000, round(prev, 6), round(max(prev, c) + 0.5, 6),
                        round(min(prev, c) - 0.5, 6), round(c, 6)))
        prev = c
    return out


def _halting_loom(max_dd=0.01):
    bp = json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))
    for n in bp["nodes"]:
        if n["type"] == "kill_switch":
            n["params"]["max_drawdown_pct"] = max_dd
    return bp


def _halting_db(tmp_path, candles):
    db = SQLiteMarketData(tmp_path / "halt.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", candles)
    return db


def test_backtest_stops_at_the_halt_bar_and_ends_flat(tmp_path):
    """回测在熔断那一根收束：bars < 数据棒数、末笔是 halt_close、无 eod_close、
    权益曲线长度 = bars、终值已实现。旧实现跑到数据耗尽（bars == 80）。"""
    candles = _halting_candles()
    db = _halting_db(tmp_path, candles)
    try:
        report = run_backtest(loads_loom(json.dumps(_halting_loom())), db,
                              inst="BTC-USDT-SWAP", bar="1m")
    finally:
        db.close()

    s = report.summary
    assert s["halted"] is True
    assert report.bars < len(candles)                   # 熔断即终止，不跑到数据耗尽
    assert s["halt_bar_ts"] == candles[report.bars - 1]["ts"]
    tags = [f["tag"] for f in report.fills]
    assert tags[-1] == "halt_close" and tags.count("halt_close") == 1
    assert "eod_close" not in tags                      # 无残仓可平 → 不需要特例
    # 终值已实现：净持仓 0，且 net_pnl 就是熔断棒的权益减初始资金
    net_qty = sum((f["qty"] if f["side"] == "buy" else -f["qty"])
                  for f in report.fills)
    assert abs(net_qty) < 1e-12
    assert report.equity_curve[-1][0] == s["halt_bar_ts"]
    assert len(report.equity_curve) == report.bars
    # 清算腿成交价 = 熔断棒收盘价（不是数据末根、不是凭空造价）
    assert report.fills[-1]["price"] == pytest.approx(
        float(candles[report.bars - 1]["close"]))
    assert report.fills[-1]["ts"] == s["halt_bar_ts"]


def test_halted_and_clean_runs_report_num_trades_on_the_same_basis(tmp_path):
    """熔断 run 与正常跑完的 run 同口径：两者都以一笔**已实现**的平仓腿收尾
    （halt_close / eod_close），没有哪一类靠未实现盯市充数。"""
    candles = _halting_candles()
    db = _halting_db(tmp_path, candles)
    try:
        halted = run_backtest(loads_loom(json.dumps(_halting_loom())), db,
                              inst="BTC-USDT-SWAP", bar="1m")
        # 同一剧本、熔断阈值高到打不着 → 正常跑完
        clean = run_backtest(loads_loom(json.dumps(_halting_loom(max_dd=0.95))), db,
                             inst="BTC-USDT-SWAP", bar="1m")
    finally:
        db.close()

    assert halted.summary["halted"] is True and clean.summary["halted"] is False
    for rep, closing_tag in ((halted, "halt_close"), (clean, "eod_close")):
        assert rep.fills[-1]["tag"] == closing_tag
        assert rep.summary["num_trades"] >= 1
        net_qty = sum((f["qty"] if f["side"] == "buy" else -f["qty"])
                      for f in rep.fills)
        assert abs(net_qty) < 1e-12, closing_tag


# --------------------------------------------------------------------------- #
# 跨 surface：同一个 halt 停在同一根
# --------------------------------------------------------------------------- #
def test_live_and_backtest_halt_at_the_same_bar(tmp_path):
    """裁决要求的 surface 一致性：同蓝图同行情，live 会话与回测在**同一根**熔断、
    同一根终止，且清算腿同 ts 同价。旧实现里 live 当根就停、回测跑到数据耗尽。"""
    from tests.test_live_session import _client

    candles = _halting_candles()
    loom = _halting_loom()
    client, _transport = _client(tmp_path, candles=candles)
    r = client.post("/api/live", json={
        "blueprint": loom, "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": False, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0, "fetch_limit": 50,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(400):
            ev = ws.receive_json()
            if ev["type"] in ("done", "error"):
                break
    assert ev["type"] == "done", ev
    live_report = ev["report"]
    assert live_report["summary"]["halted"] is True

    db = _halting_db(tmp_path, candles)
    try:
        bt = run_backtest(loads_loom(json.dumps(loom)), db,
                          inst="BTC-USDT-SWAP", bar="1m")
    finally:
        db.close()

    assert live_report["bars"] == bt.bars                       # 同一根终止
    assert live_report["summary"]["halt_bar_ts"] == bt.summary["halt_bar_ts"]
    live_leg, bt_leg = live_report["fills"][-1], bt.fills[-1]
    assert live_leg["tag"] == bt_leg["tag"] == "halt_close"
    assert live_leg["ts"] == bt_leg["ts"]
    assert live_leg["price"] == pytest.approx(bt_leg["price"])
    assert live_report["summary"]["net_pnl"] == pytest.approx(bt.summary["net_pnl"])


# --------------------------------------------------------------------------- #
# 下游：反思闭环不把清算腿读成策略平仓
# --------------------------------------------------------------------------- #
def test_closed_trades_carry_the_closing_orders_tag():
    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=2.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))
    b.halt("kill switch")
    assert [t["tag"] for t in b.closed_trades] == ["halt_close"]


def test_reflector_writes_no_lesson_for_the_halt_liquidation():
    """清算腿不是策略选择的平仓（本节点读的 signal 是本根的信号，而那笔平仓不是它
    下的）。旧行为：kill_switch 在 reflector **之前**跑（招牌 agent_committee 的
    拓扑序即如此），于是熔断棒上的强制清算会被打上"过程/结局四象限"标签、经
    experience_write 落进共享经验库——一条讲决策质量的假教训。"""
    from alphaloom.nodes.registry import create_instance
    from alphaloom.graph.model import NodeSpec
    from alphaloom.runtime.context import RunContext, SimClock

    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    ctx = RunContext(clock=SimClock(), run_id="t", broker=b)
    ref = create_instance(NodeSpec("r", "reflector", {}))
    signal = {"side": "long", "confidence": 0.9, "rationale": "momentum"}

    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=2.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))
    assert ref.on_bar(ctx, {"signal": signal, "ema": 100.0,
                            "atr": 1.0})["verdict"] is None   # 尚无平仓
    b.on_bar(_bar(120_000, 100, 101, 90, 92))
    b.halt("kill switch")

    out = ref.on_bar(ctx, {"signal": signal, "ema": 99.0, "atr": 1.0})
    assert out["verdict"] is None, out
    # 游标照常前进（已消费）：不产 verdict ≠ 永久卡在这一笔上
    assert ref.state["consumed"] == 1


def test_reflector_still_reflects_a_real_strategy_close():
    """回归锁：策略自己的平仓照旧反思（本裁决只排除制度性结算腿）。"""
    from alphaloom.nodes.registry import create_instance
    from alphaloom.graph.model import NodeSpec
    from alphaloom.runtime.context import RunContext, SimClock

    b = PaperBroker(initial_cash=10_000.0, fee_rate=0.0)
    ctx = RunContext(clock=SimClock(), run_id="t", broker=b)
    ref = create_instance(NodeSpec("r", "reflector", {}))
    signal = {"side": "long", "confidence": 0.9, "rationale": "momentum"}

    b.on_bar(_bar(0, 100, 101, 99, 100))
    b.submit(Order(side="buy", qty=2.0))
    b.on_bar(_bar(60_000, 100, 101, 99, 100))
    b.submit(Order(side="sell", qty=2.0))            # 策略自己平（无 tag）
    b.on_bar(_bar(120_000, 110, 111, 109, 110))

    out = ref.on_bar(ctx, {"signal": signal, "ema": 105.0, "atr": 1.0})
    assert out["verdict"] is not None
    assert out["verdict"]["verdict"] == "reasonable_and_right"


# --------------------------------------------------------------------------- #
# 下游：保真度阶梯不把清算腿读成策略意图
# --------------------------------------------------------------------------- #
def _halted_report(tmp_path):
    candles = _halting_candles()
    db = _halting_db(tmp_path, candles)
    try:
        report = run_backtest(loads_loom(json.dumps(_halting_loom())), db,
                              inst="BTC-USDT-SWAP", bar="1m")
    finally:
        db.close()
    assert report.summary["halted"] is True
    return report, candles[:report.bars]


def test_fidelity_reads_halt_close_as_a_settlement_leg(tmp_path):
    """清算腿无时序谎言：signal bar = exec bar（同 eod_close 腿的待遇）。
    按常规腿读会把 signal 定位到**前一根**，于是 L0 拿前根收盘价与成交价取优——
    给一笔强制平仓发一份它没资格拿的乐观折扣。"""
    report, candles = _halted_report(tmp_path)
    intents = replay_intents(report.fills, candles)
    halt = [i for i in intents if i.tag == "halt_close"]
    assert len(halt) == 1
    assert halt[0].signal_ts == halt[0].exec_ts
    assert halt[0].exec_ts == report.summary["halt_bar_ts"]


def test_fidelity_l0_gives_the_halt_leg_no_optimism_discount(tmp_path):
    """同一批成交，剥掉 tag（= 按策略腿读）→ L0 净利被抬高。带 tag 的口径才是
    诚实的那个：制度性清算腿不该在最乐观档拿到折扣。"""
    report, candles = _halted_report(tmp_path)
    tagged = fidelity_ladder(report.fills, candles).to_dict()
    untagged_fills = [dict(f, tag="") for f in report.fills]
    untagged = fidelity_ladder(untagged_fills, candles).to_dict()

    def _l0(board):
        return next(lv["net_pnl"] for lv in board["levels"] if lv["level"] == "L0")

    assert _l0(tagged) < _l0(untagged)
    # L1 复现 broker 账本的既有契约不受影响（基准价恒取 fill 实际成交价）
    l1 = next(lv for lv in tagged["levels"] if lv["level"] == "L1")
    assert l1["net_pnl"] == pytest.approx(report.summary["net_pnl"], abs=1e-6)
    pnl = {lv["level"]: lv["net_pnl"] for lv in tagged["levels"]}
    assert pnl["L0"] >= pnl["L1"] >= pnl["L2"] >= pnl["L3"] - 1e-6


# --------------------------------------------------------------------------- #
# 预热棒上的熔断（评审：两个循环的 halted 检查必须一致）
# --------------------------------------------------------------------------- #
def test_live_halt_on_a_warmup_bar_is_honoured_before_any_live_bar(tmp_path):
    """kill_switch 没有 is_warmup 闸门，max_drawdown_pct=0（schema 允许 min=0）
    在**第一根预热棒**就翻上 halted。此前只有主循环看 broker.halted：会话把整个
    播种窗灌完、宣称 "running"、再多步一整根实时棒（LLM 图上就是一整个决策窗口
    的付费调用，而 broker 早已在拒单）才终结。现在两处逐字同构——一见熔断即播
    halted、停在那里。"""
    from tests.test_live_session import _client

    candles = _halting_candles()
    client, _transport = _client(tmp_path, candles=candles)
    r = client.post("/api/live", json={
        "blueprint": _halting_loom(max_dd=0.0), "inst": "BTC-USDT-SWAP", "bar": "1m",
        "poll_ms": 250, "warmup": True, "analysis": False,
        "closed_only": False, "ws_wait_ms": 0, "fetch_limit": 50,
    })
    assert r.status_code == 200, r.text
    session_id = r.json()["session_id"]

    events = []
    with client.websocket_connect(f"/ws/live/{session_id}") as ws:
        for _ in range(400):
            ev = ws.receive_json()
            events.append(ev)
            if ev["type"] in ("done", "error"):
                break
    assert events[-1]["type"] == "done", events[-1]

    statuses = [e.get("status") for e in events if e["type"] == "status"]
    assert "halted" in statuses                       # 熔断确实上了线（此前一次也没有）
    assert "running" not in statuses                  # 不许在已熔断之后宣称"运行中"
    assert [e for e in events if e["type"] == "bar"] == []   # 一根实时棒都没多步
    warmups = [e for e in events if e["type"] == "warmup"]
    assert warmups and warmups[0]["bars"] == 1        # 播种循环也在熔断那根就收手
    halted_ev = next(e for e in events if e.get("status") == "halted")
    assert "kill switch" in halted_ev["reason"]

    assert events[-1]["status"] == "halted"
    report = events[-1]["report"]
    assert report["bars"] == 0 and report["summary"]["halted"] is True
    assert client.get(f"/api/runs/{session_id}").json()["status"] == "halted"


def test_equity_curve_is_a_pre_settlement_series_for_halt_as_for_eod(tmp_path):
    """权益曲线的口径裁决（评审 NOTE）：它是**结算前**的逐根盯市序列，每根数据 bar
    恰好一点——熔断与 EOD 同一口径。

    于是 `equity_curve[-1][1] - initial_cash != summary.net_pnl`，差额恰是那条结算腿
    的费用（含滑点）。这不是 bug、也不是 B③ 引进的新不一致：正常跑完的 run 早就
    如此（eod_close 同样在曲线末点之后成交），B③ 只是让熔断 run 也**有**一条已实现
    的结算腿。本测试把它钉成规格，防止有人"改写熔断棒那一点"去抹平差额——那会让
    熔断 run 的曲线含结算、正常 run 的不含，重新造出跨 run 不同口径。
    """
    candles = _halting_candles()
    db = _halting_db(tmp_path, candles)
    try:
        halted = run_backtest(loads_loom(json.dumps(_halting_loom())), db,
                              inst="BTC-USDT-SWAP", bar="1m")
        clean = run_backtest(loads_loom(json.dumps(_halting_loom(max_dd=0.95))), db,
                             inst="BTC-USDT-SWAP", bar="1m")
    finally:
        db.close()

    assert halted.summary["halted"] is True and clean.summary["halted"] is False
    for rep, closing_tag in ((halted, "halt_close"), (clean, "eod_close")):
        leg = rep.fills[-1]
        assert leg["tag"] == closing_tag
        assert len(rep.equity_curve) == rep.bars          # 每根数据 bar 恰好一点
        gap = (rep.equity_curve[-1][1] - 10_000.0) - rep.summary["net_pnl"]
        assert gap == pytest.approx(leg["fee"], abs=1e-6), closing_tag
        assert gap > 0, closing_tag                       # 曲线末点确实"更乐观"
