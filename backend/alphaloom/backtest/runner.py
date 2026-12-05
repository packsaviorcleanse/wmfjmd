# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# backend/alphaloom/backtest/runner.py
from __future__ import annotations
import uuid
from dataclasses import dataclass, field
from pathlib import Path
import alphaloom.nodes  # noqa: F401  触发注册
from alphaloom.brokers.base import Order
from alphaloom.brokers.paper import PaperBroker
from alphaloom.data.source import DataSource, bar_to_ms
from alphaloom.data.provenance import CandleEvidence
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import BlueprintSpec
from alphaloom.graph.types import Stamped
from alphaloom.nodes.registry import create_instance
from alphaloom.nodes.trace import TRACE_KEYS
from alphaloom.runtime.context import RunContext, RunInfo, SimClock
from alphaloom.runtime.engine import Engine
from alphaloom.runtime.events import BarEvent
from alphaloom.runtime.recorder import Recorder
from alphaloom.sandbox.audit import AuditLog

_MAX_VALUE_STR = 200

def _compact(v):
    """Inspector-friendly value: unstamp, drop trace envelopes, truncate long text."""
    if isinstance(v, Stamped):
        v = v.value
    if isinstance(v, str):
        return v[:_MAX_VALUE_STR] + "…" if len(v) > _MAX_VALUE_STR else v
    if isinstance(v, dict):
        return {k: _compact(x) for k, x in v.items() if k not in TRACE_KEYS}
    if isinstance(v, (list, tuple)):
        return [_compact(x) for x in v]
    return v

def compact_values(latest: dict[str, dict]) -> dict[str, dict]:
    """{node_id: {port: raw/stamped}} → compact wire form for the Studio inspector."""
    return {nid: {port: _compact(val) for port, val in outs.items()}
            for nid, outs in latest.items()}

class CompileFailed(Exception):
    def __init__(self, errors):
        self.errors = errors
        super().__init__(f"{len(errors)} compile error(s)")

@dataclass
class BacktestReport:
    run_id: str
    blueprint_id: str
    bars: int
    summary: dict
    certificate: dict
    equity_curve: list = field(default_factory=list)
    fills: list = field(default_factory=list)
    recording_path: str | None = None
    # 资产指纹（编译期磁盘字节的 sha256）——随 report 落库做 provenance
    asset_manifest: dict = field(default_factory=dict)
    market_data_manifest: dict = field(default_factory=dict)
    # 预热短缺（③，仅回测可判定——live 默认开放式无数据集尺寸）：
    # 数据集棒数 < certificate.warmup_bars → 整个 run 都在偏差期/闸门期。
    warmup_warning: bool = False

def run_backtest(bp: BlueprintSpec, source: DataSource, *, inst: str, bar: str,
                 start_ms: int | None = None, end_ms: int | None = None,
                 initial_cash: float = 10_000.0, fee_rate: float = 0.0005,
                 slippage_bps: float = 0.0,
                 record_dir=None, run_id: str | None = None, breakpoints=None,
                 on_pause=None, pause_filter=None,
                 on_bar=None, llm=None, should_stop=None) -> BacktestReport:
    """时序契约：每根 bar 先 broker.on_bar（撮合上一根挂单/止损）再 engine.step（本根决策）
    —— 次 bar 开盘成交语义的另一半（见 PaperBroker.on_bar）。

    D2 扩展（全部默认 None 时与 D1 行为完全一致）：
    - run_id：外部指定 run id（默认沿用 uuid）
    - breakpoints="all"：Engine 以 set(compiled.order) 为断点构造并挂 on_pause（桥内过滤）
    - on_bar：每根 bar 处理后回调，payload 含本 bar 新增 fills 切片；payload 现含
      "values"——本 bar 各节点最新输出的紧凑形式 {node_id: {port: value}}
      （已 unstamp、剥离 trace 信封、长字符串截断，见 compact_values）
    - on_pause：传入的回调须接受 values= 关键字参数——本函数用 wrapped_pause 包一层，
      在 Engine 原生的 3-arg 回调之外补上 values=compact_values(latest_outputs) 后再转发
    - pause_filter：可选的 (node_id) -> bool 廉价前置判定。返回 False 就地返回，
      **不构造 values 快照、不转发 on_pause**。默认 None = 不过滤（老行为逐字保留，
      ablation 的 _ArmCollector 依赖"每节点每棒都收到"）。
      为什么需要它（B2 的成本要害）：Engine 那边确实只是一次 set 成员检查
      （runtime/engine.py: ``if node_id in self.breakpoints and self.on_pause``），
      但**这里**的 wrapped_pause 每次都要 compact_values(latest_outputs) —— 对全部
      节点输出做一次 unstamp/剥 trace/截断的重建。断点钩子改为常挂后，没有前置
      判定就等于把每棒一次的 O(nodes) 快照变成每棒 nodes 次，即 O(nodes²)/棒。
      实测（ema_cross 9 节点 × 2000 棒 = 18000 node-step，取 5 次最小值）：
        无钩子（旧的 0 断点路径）      43.0 ms
        常挂 + pause_filter           45.5 ms   +2.5 ms  (+5.9%,  +0.14 µs/node-step)
        常挂但不过滤（天真做法）      154.5 ms  +111.5 ms (+260%, +6.19 µs/node-step)
      即：不加过滤会让纯计算回测循环慢 3.6 倍；加了过滤只剩 set 查 + 一次
      Python 调用。RunService 恒开 recorder（每 node-step 一次 sqlite 落库），
      那条真实路径上同一测量是 206.7 ms → 210.0 ms，即 +1.6%。
    """
    bar_ms = bar_to_ms(bar)
    compiled = compile_blueprint(bp, bars_per_day=86_400_000 // bar_ms)
    if not compiled.ok:
        raise CompileFailed(compiled.errors)
    run_id = run_id or uuid.uuid4().hex[:12]
    broker = PaperBroker(initial_cash=initial_cash, fee_rate=fee_rate,
                         slippage_bps=slippage_bps)
    recorder = None
    rec_path = None
    if record_dir is not None:
        rec_path = str(Path(record_dir) / f"run_{run_id}.sqlite")
        recorder = Recorder(rec_path)
    ctx = RunContext(clock=SimClock(), run_id=run_id, broker=broker, recorder=recorder,
                     run_info=RunInfo(inst=inst, bar=bar, mode="backtest"))
    ctx.llm = llm          # 默认 None → D1/D2 路径完全不变（LLM 节点缺席时无副作用）
    ctx.audit = AuditLog()
    instances = {nid: create_instance(spec) for nid, spec in compiled.nodes.items()}
    # Inspector snapshot (sub-project B): capture each node's latest outputs the
    # way live.py does, compacted for the wire (unstamp/trace-strip/truncate).
    latest_outputs: dict[str, dict] = {}
    wrapped_pause = None
    if on_pause is not None:
        def wrapped_pause(node_id, ev, inputs):
            # 未命中的节点在快照之前就返回——常挂钩子的开销全靠这一行（见 docstring）
            if pause_filter is not None and not pause_filter(node_id):
                return
            # mid-wave by design: earlier-in-topo nodes already show this bar
            try:
                snap = compact_values(latest_outputs)
            except Exception:
                snap = {}
            on_pause(node_id, ev, inputs, values=snap)
    engine = Engine(compiled, instances, ctx,
                    breakpoints=set(compiled.order) if breakpoints == "all" else set(),
                    on_pause=wrapped_pause)
    engine.after_node = lambda node_id, outputs: latest_outputs.__setitem__(node_id, outputs)
    bars = 0
    candle_evidence = CandleEvidence(
        inst=inst, bar=bar,
        requested_start_ms=start_ms, requested_end_ms=end_ms)
    fills_seen = 0
    last_candle = None
    dropped = 0
    try:
        for candle in source.iter_candles(inst, bar, start_ms, end_ms):
            if should_stop is not None and should_stop():
                break
            candle_evidence.add(candle)
            broker.on_bar(candle)              # 先撮合上一根的挂单/止损并 mark
            engine.step(BarEvent(candle, bar_ms))
            last_candle = candle
            bars += 1
            if on_bar is not None:
                on_bar({"idx": bars - 1, "ts": candle["ts"], "close": candle["close"],
                        "equity": broker.equity(), "active": compiled.order,
                        "values": compact_values(latest_outputs),
                        "fills": [f.__dict__ for f in broker.fills[fills_seen:]]})
            fills_seen = len(broker.fills)
            # 熔断即终止（owner 裁决 B③）：halt() 已在**这一根**以收盘价平掉持仓
            # （tag="halt_close"），所以这一根的 broker.equity() 就是终值——继续迭代
            # 等于给一个已经熔断的组合接着记账。（"终值"指 broker.equity()／net_pnl，
            # **不是** equity_curve 的末点：那一点是结算前的盯市值，口径见
            # PaperBroker.on_bar 末尾的裁决注释。）
            # 检查放在 on_bar 回调之后：清算腿必须先随本
            # 根的 fills 切片播给 UI，再 break。与 live worker 逐字同规则（见
            # api/live.py 的 `if broker.halted:` 分支）——同一个 halt 在两个
            # surface 上停在同一根，此前回测跑到数据耗尽、live 当根就停。
            if broker.halted:
                break
        # 末根决策挂单作废：成交语义是"次 bar 开盘"（见 PaperBroker.on_bar 契约），
        # 而数据耗尽后没有下一根真实 bar。不先作废的话，它会和下面的 eod_close 一起
        # 在合成结算 bar 上成交——强平按**撮合前**的持仓定量，两单叠加反而留下残仓
        # （审计 51）。持仓为 0 时旧代码整块跳过、挂单本就被丢弃；这一行只是把同一
        # 条规则显式化，并让丢弃可被 summary 自述。绝不把它撮进结算 bar：那等于让
        # 策略单在任何真实 bar 都没产生过的价上成交，凭空多出一次往返和一笔手续费。
        dropped = broker.cancel_pending()
        # 收盘强平（回测惯例）：数据耗尽后残仓以最后收盘价结算成一笔完整回合，
        # 否则持仓到期末的策略 num_trades/win_rate 全部失真（Task 12 实测发现，sanctioned）
        #
        # 熔断特例已取消（B③）：此前这里带 `and not broker.halted`——熔断的 run 是
        # 全场唯一以未实现盯市收尾的 run。现在 halt() 自己在熔断棒清算，熔断后持仓
        # 恒为 0，本块的 `abs(qty) > 1e-12` 前提自然不成立（不是靠状态特例跳过，
        # 而是没有残仓可平）。故熔断 run 与其他 run 的 num_trades/win_rate 同口径。
        if last_candle is not None and abs(broker.position().qty) > 1e-12:
            px = float(last_candle["close"])
            qty = broker.position().qty
            broker.submit(Order(side="sell" if qty > 0 else "buy", qty=abs(qty), tag="eod_close"))
            broker.on_bar({"ts": int(last_candle["ts"]) + bar_ms, "open": px, "high": px,
                           "low": px, "close": px, "volume": 0.0})
            # 结算 bar 不入权益曲线（长度=数据根数）。留下的末点仍是**结算前**的
            # 盯市值——曲线的口径见 PaperBroker.on_bar 末尾那段裁决注释：熔断与 EOD
            # 同一口径，含结算的数字是 summary.net_pnl，不是曲线末点。
            del broker.equity_curve[bars:]
            # 强平后必然平：结算 on_bar 不改熔断态，且熔断态下 submit 会拒单——真跑到
            # 这里且仍有残仓只有一种可能：熔断棒的 close ≤ 0（病态数据，halt() 因此
            # 造不出清算腿）。那时宁可炸也不能报一个自称已平的未平报告。
            assert abs(broker.position().qty) < 1e-12, "EOD flatten left a residual position"
    finally:
        if recorder:
            recorder.close()
    summary = broker.summary()
    summary["slippage_bps"] = slippage_bps    # 报告自述成交假设（D-Task 1）
    # 报告自述"末根决策被丢弃了几单"（审计 51）——静默丢弃等于隐瞒一次决策。
    summary["eod_cancelled_orders"] = dropped
    return BacktestReport(
        run_id=run_id, blueprint_id=bp.id, bars=bars,
        summary=summary, certificate=compiled.certificate.to_dict(),
        equity_curve=broker.equity_curve,
        fills=[f.__dict__ for f in broker.fills],
        recording_path=rec_path,
        asset_manifest=dict(compiled.asset_manifest),
        market_data_manifest=candle_evidence.manifest(),
        warmup_warning=bars < compiled.certificate.warmup_bars)
