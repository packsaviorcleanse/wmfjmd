"""保真度阶梯 L0-L3 —— 回测测谎仪（零 LLM 配额）。

把一次回测**已生成的成交序列（Fill 列表）**在四档成交模型下**重新撮合**，
量化"回测在哪一档开始撒谎"。**不重跑 LLM**：决策（哪根 bar 想 long/short/平仓）
不变，只变成交撮合假设，故零配额、纯数值。

四档成交模型（越往下越真实、越悲观）：
- **L0 天真收盘成交**：最乐观——进出场都取"信号 bar 收盘价 vs L1 基准价"中对
  交易者更有利的一侧（无滑点、无时序延迟惩罚）。
- **L1 broker 实际成交**：PaperBroker 撮合结果——按 fill **实际成交价**复现
  （bps=0 时即"信号次 bar 开盘"的 D1 基线；run 带滑点时含其不利调价）。
- **L2 盘中路径代理**：用执行 bar 的 OHLC 路径估更差成交——在 L1 基准价上叠加
  "半个 bar 振幅 (high-low)/2"的**不利偏移**（买更贵、卖更便宜），clamp 到
  执行 bar [low, high]（成交必在观测路径内；病态宽振幅 bar 否则产生负价），再
  施加**不利下限**——取 base 与 clamp 候选中更差者：base（实际成交价）因 run
  滑点越出 [low, high] 时，朴素 clamp 会把 L2 拉回优于 L1 的价、破坏单调；
  base 在带内时下限是 no-op（证明见 _price_for_level）。
- **L3 手续费+滑点加压**：L2 价再叠加 `slippage_bps` 名义额**压力**滑点（永远
  不利）。**故意不 clamp**：滑点=市场冲击可越出 bar 观测成交带，且若 clamp 会在
  最需要加压的病态 bar 上把加压归零——与 L3 目的相反。

**腿级基准价（单一事实来源 = broker 撮合，使 L1 精确复现 broker net_pnl——
含带滑点 run）**：三种腿统一取 **fill 实际成交价**（run 自身 slippage_bps 的
不利调价已嵌入其中）。bps=0 时与按 bar 重建的旧语义**浮点恒等**（常规腿成交
价=次 bar 开盘、eod 腿=末 bar close，PaperBroker (1±0) 恒等乘法回归锁）。
- 常规腿：执行 bar = 信号次 bar（PaperBroker 次 bar 开盘成交语义）。
- **stop 腿**（tag="stop"）：exec bar=触发 bar（PaperBroker 盘中触发、成交价=
  stop±run 滑点，见 paper.py on_bar；若按"次 bar 开盘"定位会系统性乐观）。
  L0 取触发 bar close 与成交价取优（"收盘检查止损"的乐观谎言），L2/L3 在成交
  价上加不利偏移——压力 slippage_bps 独立于 run 滑点，绝不二次计入。
- **eod_close 结算腿**（ts=末根+bar_ms，数据外合成 bar）：归位末根真实 bar，
  signal=exec（结算腿无时序谎言）。bps=0 时成交价=末 bar close → L0=L1；run
  bps>0 时 L0（天真乐观）额外剥掉了 run 滑点——天真收盘成交假设无摩擦——故
  "结算腿 L0=L1"恒等式仅在 bps=0 成立。
- **halt_close 熔断清算腿**（tag="halt_close"，熔断棒收盘价，owner 裁决 B③）：
  与 eod_close **同级的结算腿**，不是策略意图——没有哪根 bar 的策略"想"平这一
  笔，是熔断裁决在**本根**强制清算（见 brokers/paper.py halt()）。故 exec=熔断
  棒自身、signal=exec（无时序谎言）：若按常规腿的"次 bar 开盘"语义定位，L0 会
  拿**前一根**的收盘价与它取优，凭空给一笔没有决策延迟的强制平仓发一份乐观
  折扣。ts 在 candles 内（熔断棒是真实 bar），故走不到 eod 那条"ts 不在
  candles"的分支——必须按 tag 认。

**fee 语义**：四档统一按 fee_rate 每腿收费（对齐 PaperBroker 每笔 fill 收费；若
L1 不收费则对不上 D1 基线）。L3 的"加压"是**额外** slippage_bps，不与 fee 重复。

**单调性契约（测谎仪心脏）**：net_pnl L0 ≥ L1 ≥ L2 ≥ L3。实现保证方式——
每档对每笔成交施加一个**逐档单调非减的不利价格偏移**（相对该腿 L1 基准价）：
L0 偏移 ≤ 0（更优）≤ L1(=0) ≤ L2 ≤ L3（L2 的不利度地板保证 L2 绝不优于基准价——
带 run 滑点的基准价可越出 bar 区间，纯 clamp 会反向改善；L3 在正价上乘性加压，
均保持次序）。未平仓头寸盯市恒用 L1 基准价（各档一致），档位差异只进成交价与
fee。故净利单调下降**按构造成立**，与行情方向无关。若测试发现不单调 → 成交
模型有 bug。

**已知局限（如实披露）**：fills.price 被**信任**为实际成交价（单一事实来源）；
若上游 fills 的价格并非真实撮合价，L1 复现随之失真。stop 腿的识别仍依赖
PaperBroker 的 tag="stop" 约定——基准价已不依赖 tag（都用实际成交价），但不带
该 tag 时 signal bar 定位退化为常规腿语义（L0 取优对象错为前根 close）。
L2 半振幅代理是路径**代理**而非逐笔重建；L3 滑点是名义额线性模型。
**各档 `max_dd` 与同一 run 报告里的 `max_drawdown` 不是同一个量，也不该相等**：
阶梯的权益曲线**每笔成交一个点**（见 _replay_level），PaperBroker.summary() 的
曲线**每根 bar 一个点**。前者是「已实现回撤（成交时点采样）」，后者是逐棒盯市
回撤——两笔成交之间的浮亏在阶梯上根本没有采样点。故 L1 的 max_dd 低于报告的
max_drawdown 是**正常的**，不是 L1 复现失败：L1 精确复现的是 broker 的 net_pnl
与逐回合账本，不是它的采样频率。
"""
from __future__ import annotations
from dataclasses import dataclass, field


# ---------------------------------------------------------------------------
# 下单意图：从 fills 反推——保真度阶梯需要"哪根 bar 想成交、往哪个方向"才能在
# 不同成交模型下重放。每笔 Fill 即一个意图：其 ts 是 L1 语义下的执行 bar，信号
# bar 是紧邻前一根（次 bar 开盘成交语义）。
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class Intent:
    side: str            # "buy" | "sell"
    qty: float
    exec_ts: int         # 执行 bar 的 ts（常规=原 Fill.ts；eod 归位末根真实 bar）
    signal_ts: int       # 信号 bar 的 ts（常规=紧邻前根；stop/eod=exec 自身）
    base_price: float    # 该腿 L1 基准价 = fill 实际成交价（含 run 自身滑点；三种腿统一）
    tag: str = ""


def _fill_field(f, name):
    """兼容 Fill 数据类与 run_backtest 产出的 dict（report.fills 是 f.__dict__）。"""
    return f[name] if isinstance(f, dict) else getattr(f, name)


def replay_intents(fills, candles) -> list[Intent]:
    """从 fills + candles 反推下单意图序列（腿级 L1 基准价见模块 docstring）。

    腿级基准价 = **fill 实际成交价**（三种腿统一；单一事实来源 = broker 撮合，
    含 run 自身滑点）→ L1 精确复现带滑点 run 的 broker net_pnl。bps=0 时与按
    bar 重建浮点恒等（常规腿成交价=执行 bar 开盘、eod 腿=末 bar close）。
    - 常规腿：fill.ts = L1 执行 bar；信号 bar = 紧邻前根（首根无前根则退化为
      exec 自身）。
    - stop 腿（tag="stop"，PaperBroker 约定）：exec = 触发 bar 自身，
      signal=exec（盘中信号）。
    - eod_close 结算腿（ts 不在 candles：末根+bar_ms 合成 bar）：归位末根真实
      bar，signal=exec（无时序谎言）。
    - halt_close 熔断清算腿（tag="halt_close"，B③）：与 eod_close 同级的结算腿，
      exec=熔断棒自身、signal=exec（无时序谎言，绝不当策略意图打折）。
    fills 可为 Fill 对象或 dict（run_backtest 的 report.fills）。
    """
    ts_list = [int(c["ts"]) for c in candles]
    ts_index = {t: i for i, t in enumerate(ts_list)}
    intents: list[Intent] = []
    for f in fills:
        raw_ts = int(_fill_field(f, "ts"))
        tag = _fill_field(f, "tag")
        # 腿级基准价 = fill 实际成交价（三种腿统一；含 run 自身滑点）。bps=0 时与
        # 按 bar 重建浮点恒等：常规腿成交价=执行 bar 开盘、eod 腿=末 bar close。
        base = float(_fill_field(f, "price"))
        if raw_ts not in ts_index:
            # eod_close 收盘强平：数据外合成 bar → 归位末根真实 bar。
            exec_ts = ts_list[-1] if ts_list else raw_ts
            signal_ts = exec_ts               # 结算腿无时序谎言（bps=0 时 L0=L1）
        elif tag == "halt_close":
            # 熔断清算腿（B③）：与上面的 eod 结算腿**同一档待遇**，只是它的 ts 是
            # 真实 bar（熔断棒），所以进不了上面那条分支、必须按 tag 认。exec=熔断
            # 棒自身、signal=exec：这不是任何一根 bar 的策略意图，而是熔断裁决在本
            # 根强制清算，没有"次 bar 开盘"的时序谎言可揭。**刻意与 stop 分开写**：
            # 两者当前的落点相同，但理由不同（stop 是盘中触发的策略保护单，halt_close
            # 是制度性结算腿）——将来动 stop 腿的定位不该悄悄改掉熔断腿的语义。
            exec_ts = raw_ts
            signal_ts = exec_ts
        elif tag == "stop":
            # 盘中止损：exec = 触发 bar 自身，不按次 bar 开盘重放。
            exec_ts = raw_ts
            signal_ts = exec_ts               # 盘中信号：L0 用触发 bar close 与成交价取优
        else:
            exec_ts = raw_ts
            i = ts_index[exec_ts]
            signal_ts = ts_list[i - 1] if i > 0 else exec_ts
        intents.append(Intent(side=_fill_field(f, "side"),
                              qty=float(_fill_field(f, "qty")),
                              exec_ts=exec_ts, signal_ts=signal_ts,
                              base_price=base, tag=tag))
    return intents


# ---------------------------------------------------------------------------
# 逐档成交定价
# ---------------------------------------------------------------------------
_LEVELS = ("L0", "L1", "L2", "L3")


def _adverse_sign(side: str) -> float:
    """不利方向：买入价格越高越差(+1)，卖出价格越低越差(-1)。"""
    return 1.0 if side == "buy" else -1.0


def _price_for_level(level: str, intent: Intent, by_ts: dict,
                     slippage_bps: float) -> float:
    """给定档位算某笔意图的成交价。所有偏移相对该腿 L1 基准价单调施加。"""
    exec_bar = by_ts[intent.exec_ts]
    base = intent.base_price                # 腿级 L1 基准价（常规/stop/eod 见 replay_intents）
    s = _adverse_sign(intent.side)          # +1 买 / -1 卖
    lo, hi = float(exec_bar["low"]), float(exec_bar["high"])
    half_range = max(0.0, (hi - lo) / 2.0)

    if level == "L1":
        return base
    if level == "L0":
        # 最乐观：信号 bar 收盘 vs L1 基准价，取对交易者更有利一侧。
        sig_bar = by_ts.get(intent.signal_ts)
        sig_close = float(sig_bar["close"]) if sig_bar is not None else base
        # 买入取更低价，卖出取更高价 → 相对 base 的偏移 ≤ 0（不利量 ≤ L1）。
        return min(base, sig_close) if intent.side == "buy" else max(base, sig_close)
    # L2：盘中路径代理——半振幅不利偏移后 clamp 到执行 bar [low, high]
    #（成交必在观测路径内；病态宽振幅 bar 否则产生负价并破坏 L3≥L2 单调），
    # 再施加**不利下限**：取 base 与 clamp 候选中对交易者更差者。base 是实际
    # 成交价（含 run 滑点），可能越出 [lo, hi]——朴素 clamp 会把 L2 拉回**优于**
    # L1 的价，破坏 L1≥L2 单调。无行为变化证明：base ∈ [lo, hi] 时（一切 bps=0
    # 情形），买方 base+half_range ≥ base ≥ lo → 候选 = min(base+half_range, hi)
    # ≥ base，下限不生效；卖方对称——floor 是严格的 no-op。
    cand = min(max(base + s * half_range, lo), hi)
    l2 = max(base, cand) if intent.side == "buy" else min(base, cand)
    if level == "L2":
        return l2
    # L3：clamp 后的 L2 价 + 额外 slippage_bps 名义额滑点（永远不利，故意不 clamp：
    # 滑点=市场冲击可越出观测成交带；clamp L3 会在病态 bar 上把加压归零）。
    return l2 * (1.0 + s * slippage_bps / 10_000.0)


# ---------------------------------------------------------------------------
# 逐档重放撮合：按意图顺序推进有符号持仓，平仓时结算一笔往返 pnl。
# fee 在 L0/L1/L2 用 fee_rate，L3 额外滑点已并入成交价（不重复计）。
# ---------------------------------------------------------------------------
def _replay_level(level: str, intents: list[Intent], by_ts: dict, *,
                  initial_cash: float, fee_rate: float,
                  slippage_bps: float) -> "LevelResult":
    cash = initial_cash
    pos_qty = 0.0            # 有符号：+多 -空
    avg_price = 0.0
    entry_fee_acc = 0.0
    round_trips: list[float] = []
    equity_curve: list[float] = [initial_cash]
    mark = 0.0              # 持仓 mark 价：始终用 L1 基准价（实际成交价，无档位不利偏移）

    for it in intents:
        price = _price_for_level(level, it, by_ts, slippage_bps)
        # mark 用腿级 L1 基准价（各档一致）——档位差异只体现在成交价(price)与 fee 上，
        # 不污染未平仓头寸的盯市，否则未平仓的进场滑点会反向抬高盯市、破坏单调性。
        mark = it.base_price
        fee = it.qty * price * fee_rate
        signed = it.qty if it.side == "buy" else -it.qty
        closing = (pos_qty > 0 > signed) or (pos_qty < 0 < signed)
        crossed = closing and abs(signed) > abs(pos_qty)
        new_qty = pos_qty + signed

        if closing:
            # 进场费按**平掉的比例**分摊、余数结转——与 PaperBroker._fill 逐行同式。
            # 旧写法在任何平仓腿上一次性 `net = pnl - fee - entry_fee_acc` 并清零，
            # 于是部分减仓把整笔进场费记在这一回合、下一回合零成本，反手腿则把整条
            # 新腿的开仓费也算进被平回合。net 现金总额（cash 行）两种写法一致，故
            # net_pnl 与 L0≥L1≥L2≥L3 单调不受影响——变的只是费用在回合之间的归属，
            # 而 L1 自称复现的正是 broker 的**逐回合**账本，不只是它的现金总额（审计 55）。
            closed_qty = min(abs(pos_qty), abs(signed))
            close_fee = fee * (closed_qty / abs(signed)) if signed else 0.0
            open_fee = fee - close_fee
            entry_fee_closed = (
                entry_fee_acc * (closed_qty / abs(pos_qty)) if pos_qty else 0.0
            )
            entry_fee_remaining = max(0.0, entry_fee_acc - entry_fee_closed)
            pnl = (price - avg_price) * closed_qty * (1 if pos_qty > 0 else -1)
            net = pnl - close_fee - entry_fee_closed
            round_trips.append(net)
            if crossed:
                entry_fee_acc = open_fee          # 反手：新腿只背它自己那半张费
            elif abs(new_qty) < 1e-12:
                entry_fee_acc = 0.0
            else:
                entry_fee_acc = entry_fee_remaining
        else:
            entry_fee_acc += fee

        if not closing and (pos_qty == 0 or abs(new_qty) > abs(pos_qty)):
            total = avg_price * abs(pos_qty) + price * abs(signed)
            avg_price = total / (abs(pos_qty) + abs(signed))
        if crossed:
            avg_price = price
        if abs(new_qty) < 1e-12:
            new_qty = 0.0
            avg_price = 0.0
        pos_qty = new_qty
        cash -= signed * price + fee
        equity_curve.append(cash + pos_qty * mark)

    net_pnl = (cash + pos_qty * mark) - initial_cash
    return LevelResult(
        level=level,
        net_pnl=round(net_pnl, 8),
        max_dd=round(_max_drawdown(equity_curve), 6),
        num_trades=len(round_trips),
        profit_factor=_profit_factor(round_trips),
        round_trips=tuple(round_trips),
    )


def _max_drawdown(equity: list[float]) -> float:
    peak, mdd = equity[0], 0.0
    for v in equity:
        peak = max(peak, v)
        if peak > 0:
            mdd = max(mdd, (peak - v) / peak)
    return mdd


def _profit_factor(round_trips: list[float]) -> float:
    wins = sum(x for x in round_trips if x > 0)
    losses = -sum(x for x in round_trips if x < 0)
    if losses > 0:
        return round(wins / losses, 4)
    return float("inf") if wins > 0 else 0.0


# ---------------------------------------------------------------------------
# 报告结构
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class LevelResult:
    level: str
    net_pnl: float
    max_dd: float
    num_trades: int
    profit_factor: float
    # 该档重放的逐回合净额。**故意不进 to_dict()** —— 线上 schema 一字未变；
    # 它在这里是为了让「L1 复现的是 broker 的**逐回合账本**、不只是它的现金总额」
    # 这条断言能被直接检验，而不是靠 net_pnl 相等去反推（审计 55）。
    round_trips: tuple[float, ...] = field(default_factory=tuple, compare=False,
                                           repr=False)

    def to_dict(self) -> dict:
        pf = self.profit_factor
        return {
            "level": self.level,
            "net_pnl": self.net_pnl,
            "max_dd": self.max_dd,
            "num_trades": self.num_trades,
            "profit_factor": (None if pf == float("inf") else pf),
        }


@dataclass(frozen=True)
class LadderReport:
    levels: list[LevelResult] = field(default_factory=list)
    optimism_gap: float = 0.0   # L0.net_pnl - L3.net_pnl（≥0；越大回测越乐观）

    def to_dict(self) -> dict:
        return {
            "levels": [lv.to_dict() for lv in self.levels],
            "optimism_gap": self.optimism_gap,
        }


def fidelity_ladder(fills, candles, *, initial_cash: float = 10_000.0,
                    fee_rate: float = 0.0005,
                    slippage_bps: float = 5.0) -> LadderReport:
    """把 fills 在四档成交模型下重放，产出各档 {level, net_pnl, max_dd,
    num_trades, profit_factor} 与 optimism_gap = L0_net_pnl - L3_net_pnl。

    ``slippage_bps`` 是 L3 的**压力**滑点，独立于（且叠加于）run 自身滑点——
    后者已嵌入 fills 成交价。纯数值、零 LLM、零网络。单调性 L0 ≥ L1 ≥ L2 ≥ L3
    按构造成立。
    """
    by_ts = {int(c["ts"]): c for c in candles}
    intents = replay_intents(fills, candles)
    levels = [
        _replay_level(lv, intents, by_ts, initial_cash=initial_cash,
                      fee_rate=fee_rate, slippage_bps=slippage_bps)
        for lv in _LEVELS
    ]
    by = {lv.level: lv for lv in levels}
    gap = round(by["L0"].net_pnl - by["L3"].net_pnl, 8)
    return LadderReport(levels=levels, optimism_gap=gap)
