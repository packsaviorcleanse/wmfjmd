# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
# backend/alphaloom/runtime/engine.py
from __future__ import annotations
import weakref
from alphaloom.graph.types import Stamped
from alphaloom.graph.compiler import CompileResult
from alphaloom.runtime.context import RunContext, check_stamped
from alphaloom.runtime.events import BarEvent

class EngineDead(RuntimeError):
    """引擎已崩溃（毒化契约 Carryover 14①）：实例必须弃用。"""


class SandboxEscapeError(RuntimeError):
    """沙箱节点试图访问被剥夺的 ctx 能力——配额/证书/证据信任缺口拦截。

    沙箱自定义节点可谎报 cost 证书 llm_calls_per_bar=0 却在 on_bar 里偷调
    ctx.llm.chat 刷爆真实配额（C1 红队 PoC）。根治：运行期给沙箱节点一个剥离
    这些能力的受限 ctx 视图（名单见 ``_SANDBOX_DENIED_CTX_ATTRS``），任何一项
    的访问即抛此错——"沙箱节点声称确定性"由此成为真确定性（沙箱不能偷烧钱、
    不能伪造风控盖章、也不能往证据库里写一行不是自己干的事）。
    """


# 沙箱节点被剥夺访问的 ctx 能力。判据统一是"这个属性交出的是一个**能力**或一个
# **可写存储**吗"——只读纯计算所需的标量（run_id / halted / run_info）照常委托。
#   llm            —— 真实配额；沙箱可谎报 llm_calls_per_bar=0 却偷调（C1 红队）。
#   audit          —— 能改审计留痕（provenance）。
#   broker         —— 下单/熔断等副作用。
#   progress       —— 一条通向所有观察者浏览器的推送通道，不受信节点不得往里灌事件。
#   recorder       —— **写**进 node_io 证据库。record(run_id, idx, ts, node_id, …) 把
#                     node_id 当普通入参、无调用方校验，故沙箱节点可伪造一行署名
#                     "risk_gate" 的 trace（GET /api/runs/{id}/trace 原样端出去、
#                     PA 证据卡片照样渲染）——正是 node_sandbox 已经明令禁止声明
#                     RISK_STAMPED_SIGNAL 要防的那次盖章伪造，只是换成直写审计行。
#                     拒绝它不误伤任何合法节点：全仓只有 engine 自己用 self.ctx 记录。
#   current_event  —— BarEvent 是 frozen 的，但 .candle 是**同一个可变 dict**：
#                     runner 把它绑成 last_candle、EOD 结算读它的 close，故
#                     `ctx.current_event.candle["close"] = 1e5` 能凭空改掉结算价、
#                     伪造 net_pnl（AST 允许非下划线属性的下标赋值）。内置 feed
#                     早已 dict(ev.candle) 防同波污染，唯 runner 手里那份原件没防。
#                     合法沙箱节点从绑定拿 candle，不需要这条路。
_SANDBOX_DENIED_CTX_ATTRS = frozenset({
    "llm", "audit", "broker", "progress", "recorder", "current_event"})

# ``clock`` **不在**上面的拒绝名单里——它是合法纯计算真正要读的东西（"现在几点"），
# 拒了会误伤。但真 SimClock 是个**可变把手**：``ctx.clock.now = 0`` /
# ``ctx.clock.advance(<天量>)`` 直接改写引擎的当前时刻，而 ``check_stamped`` 正是
# 拿 ``ctx.clock.now`` 当基准判"有没有读未来"——沙箱节点把钟推到未来，本波次里它
# 自己和**其后所有节点**的未来数据就全部合法通过（产品头号承诺"图不得感知未来"当场
# 失效）；把钟按回过去更毒：引擎给受信节点的输出自动盖 ``Stamped(v, clock.now)``，
# 随后同一个 ``check_stamped`` 会以**受信节点的 node_id** 抛 CausalityError——沙箱
# 节点因此能让引擎指名道姓地冤枉一个内置节点。
# 故 clock 走**只读视图**（``_ReadOnlyClock``）而非拒绝：读得到、改不动、也拿不回真
# 对象。受信节点仍拿真 clock（engine 自己 advance 它），字节不变。
_SANDBOX_CLOCK_READABLE = frozenset({"now"})

# 受限视图 → 真 ctx 的映射存**类外的模块级 WeakKeyDictionary**（不在实例对象图上）。
# 这样真 ctx 在受限视图的对象图上根本不可达：``view.__dict__`` 为空、``view._ctx``
# 不存在（AttributeError 且已被沙箱 AST 单下划线拒绝双保险）——I1 红队"经私有 slot
# 反向取回真 ctx"的逃逸从对象图层面被彻底切断（防未来新增 slot 再犯）。弱引用键
# 使受限视图被回收时映射项自动清理，无泄漏。
_CTX_BACKING: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()

# 只读时钟视图 → 真 SimClock 的映射，同样存类外（理由同 _CTX_BACKING：真对象不在
# 视图的对象图上，``roclock.__dict__`` 为空、无任何指回真钟的 slot）。
_CLOCK_BACKING: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()
# 受限 ctx → 它那份只读时钟视图（懒构造后复用，使 ``ctx.clock is ctx.clock``）。
# 键是受限视图、值不指回键，故 WeakKeyDictionary 不形成自持环，可正常回收。
_CLOCK_VIEWS: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()

# 只读视图肯交出的值类型：不可变标量。若来日 SimClock 长出一个可变字段（dict/list）
# 或一个方法而有人把它加进白名单，直接交出去就等于把可变把手/绑定方法（其 ``__self__``
# 就是真钟）递给沙箱——故按类型再兜一道，白名单写错也不至于漏。
_IMMUTABLE_SCALARS = (bool, int, float, str, bytes, type(None))


class _ReadOnlyClock:
    """沙箱节点看到的 ``ctx.clock``：只读视图，真 SimClock 不在其对象图上。

    读面 = ``_SANDBOX_CLOCK_READABLE``（当下就 ``now``），fail-closed：名单外的属性
    一律抛 SandboxEscapeError——包括 ``advance``，故推进器连"取到再调"都不成立。
    写侧（含 ``del``）deny-all：``ctx.clock.now = 0`` 抛错而非静默改钟。

    不伪装成 SimClock（不改 ``__class__``、不代理未知属性、不自定义 ``__eq__``）：
    伪装只会让沙箱经 ``type(view)`` / 绑定方法的 ``__self__`` 之类的路子摸回真钟，
    而全仓没有任何地方对 ``ctx.clock`` 做 isinstance/identity 判断（引擎推进与
    check_stamped 都走 ``self.ctx.clock``，即受信节点手里的那只真钟）。
    """

    # 与 _RestrictedContext 同款：无 __slots__、实例 __dict__ 保持空、无非 dunder
    # 类属性——沙箱代码在这个对象上除了 `now` 什么都摸不到。
    def __init__(self, clock) -> None:
        _CLOCK_BACKING[self] = clock

    def __getattr__(self, name):
        if name not in _SANDBOX_CLOCK_READABLE:
            raise SandboxEscapeError(
                f"sandboxed node may not access ctx.clock.{name}: sandbox nodes get a "
                f"read-only clock view (readable: {sorted(_SANDBOX_CLOCK_READABLE)}). "
                "Advancing or rewinding the run clock would disarm the causality gate "
                "(check_stamped) that enforces 'graphs must not perceive the future'.")
        clock = _CLOCK_BACKING.get(self)
        if clock is None:
            raise AttributeError(name)
        value = getattr(clock, name)
        if not isinstance(value, _IMMUTABLE_SCALARS):
            raise SandboxEscapeError(
                f"sandboxed node may not access ctx.clock.{name}: it hands out a "
                "mutable handle on the real clock, not a read-only scalar")
        return value

    def __setattr__(self, name, value):
        raise SandboxEscapeError(
            f"sandboxed node may not set ctx.clock.{name}: the run clock is read-only "
            "from sandbox nodes (writing it would disarm the causality gate — pushing "
            "the clock forward legalises future reads, pushing it back makes the engine "
            "blame a trusted node by name for the sandbox node's forgery)")

    def __delattr__(self, name):
        raise SandboxEscapeError(
            f"sandboxed node may not delete ctx.clock.{name}: the run clock is "
            "read-only from sandbox nodes")


def _sandbox_clock_view(view: "_RestrictedContext", ctx: RunContext) -> _ReadOnlyClock:
    """取（或懒建）``view`` 那份只读时钟视图。

    模块级函数而非方法：``_RestrictedContext`` 上任何非 dunder 属性都会被 ``__getattr__``
    绕开、成为沙箱代码可见的表面，故那个类的表面保持为零。
    缓存按真钟校验新鲜度——真 ctx 的 clock 槽位若被换过（现无人这么干），视图跟着换，
    绝不把一只作废的钟继续端给沙箱。
    """
    real = ctx.clock
    cached = _CLOCK_VIEWS.get(view)
    if cached is not None and _CLOCK_BACKING.get(cached) is real:
        return cached
    fresh = _ReadOnlyClock(real)
    _CLOCK_VIEWS[view] = fresh
    return fresh


class _RestrictedContext:
    """沙箱节点专用 ctx 视图：``_SANDBOX_DENIED_CTX_ATTRS`` 里的属性一读即抛
    SandboxEscapeError，其余委托真 ctx（合法纯计算所需的只读标量照常可用）。

    那个 frozenset 是被拒集合的**唯一**真源，逐项理由写在它上方；这里不再复述
    名单——本 docstring 原先逐字列举，随名单增长（de2a94b 加 broker、648b18f 加
    progress）失真成"broker 照常可用"，而 broker 早已被拒。写两遍就会有一遍撒谎。

    唯一的例外是 ``clock``：它既不能拒（合法纯计算要读"现在几点"）也不能直通（真
    SimClock 是可变把手，改它即缴械 check_stamped），故换成只读视图 ``_ReadOnlyClock``。

    **真 ctx 不在本对象图上**——存于模块级 WeakKeyDictionary（``_CTX_BACKING``），
    实例本身无任何指向真 ctx 的属性（``__dict__`` 空、无 ``_ctx`` slot）。故沙箱
    节点既够不到被剥夺的能力（被拒名单硬拦），也无从经任何私有属性反向取回真
    ctx（对象图上不可达 + 沙箱 AST 拒单下划线属性访问，双重保险）。
    """

    # 无 __slots__ 声明（也就没有 _ctx slot）；实例 __dict__ 保持空。
    def __init__(self, ctx: RunContext) -> None:
        _CTX_BACKING[self] = ctx

    def __getattr__(self, name):
        # __getattr__ 只在常规查找失败时触发——本类无实例属性，故所有属性都走这里。
        if name in _SANDBOX_DENIED_CTX_ATTRS:
            raise SandboxEscapeError(
                f"sandboxed node may not access ctx.{name}: effectful runtime "
                "capabilities are stripped from sandbox nodes (declared-deterministic "
                "must be truly deterministic and cannot bypass gates)")
        ctx = _CTX_BACKING.get(self)
        if ctx is None:
            raise AttributeError(name)
        if name == "clock":
            # 唯一一个不直通的委托：真 SimClock 是可变把手，换成只读视图（见
            # _SANDBOX_CLOCK_READABLE 上方）。受信节点走真 ctx，拿的仍是真钟。
            return _sandbox_clock_view(self, ctx)
        return getattr(ctx, name)

    def __setattr__(self, name, value):
        # 写侧 deny-all（读侧仍是拒绝名单）：旧实现只拦名单内的写、其余名字
        # setattr 穿透到真 ctx——沙箱节点可改写 halted/current_event/run_info
        # 毒害同 run 内后续受信节点（2026-07-11 设计评审发现）。现无任何合法
        # 沙箱节点写 ctx 属性（__init__ 也不写实例属性），故一律拒绝：新增的
        # RunContext 字段自动落在保护伞下，无需逐个入名单。
        raise SandboxEscapeError(
            f"sandboxed node may not set ctx.{name}: the run context is "
            "read-only from sandbox nodes")

class Engine:
    def __init__(self, compiled: CompileResult, instances: dict, ctx: RunContext,
                 breakpoints: set[str] | None = None, on_pause=None):
        self.compiled = compiled
        self.instances = dict(instances)
        self.ctx = ctx
        self.breakpoints = breakpoints or set()
        self.on_pause = on_pause
        self.after_node = None            # 测试/调试钩子
        self._prev: dict[tuple[str, str], Stamped | None] = {}
        self._event_idx = 0
        self._dead = False
        # 沙箱节点专用受限 ctx（剥离 _SANDBOX_DENIED_CTX_ATTRS）——懒构造、全 run 复用。
        self._restricted_ctx = _RestrictedContext(ctx)
        self._trusted_ids = self._resolve_trusted_ids(compiled)

    @staticmethod
    def _resolve_trusted_ids(compiled: CompileResult) -> frozenset[str]:
        """信任分界一次性定于**编译期图**（NodeDef.sandboxed），不读实例属性。

        旧实现按 ``getattr(inst, "sandboxed", False)`` 选 ctx——而实例属性正是
        沙箱源码写得动的东西：``setup``（或 ``on_bar``）里一句
        ``self.sandboxed = False`` 就能让引擎把真 ctx 交出去，成本证书却还写着
        llm_calls_per_bar=0 / deterministic=True（audit HIGH）。在 create_instance
        里"setup 后回填"补不住：本方法所在的选择发生在**每根 bar**，在 on_bar 里
        翻旗的节点从第 2 根起照样解禁。故信任只认 node_id → NodeDef。

        fail-closed：只有「node_id 在编译图里、其 type 已注册、且该 NodeDef 非沙箱
        来源」才算受信；其余（图外实例、未知 type）一律拿受限 ctx。
        """
        from alphaloom.nodes.registry import REGISTRY   # 延迟导入避开包级循环
        trusted = set()
        for nid, spec in (compiled.nodes or {}).items():
            d = REGISTRY.get(getattr(spec, "type", None))
            if d is not None and not d.sandboxed:
                trusted.add(nid)
        return frozenset(trusted)

    def run(self, events) -> None:
        for ev in events:
            self.step(ev)

    def step(self, ev: BarEvent) -> None:
        if self._dead:
            raise EngineDead("engine crashed earlier; discard this instance (crash contract)")
        try:
            self._step_inner(ev)
        except Exception:
            self._dead = True
            raise

    def _step_inner(self, ev: BarEvent) -> None:
        self.ctx.clock.advance(ev.ts_close)
        self.ctx.current_event = ev
        wave: dict[tuple[str, str], Stamped] = {}
        for node_id in self.compiled.order:
            inst = self.instances[node_id]
            raw_inputs: dict = {}
            rec_inputs: dict = {}
            for b in self.compiled.bindings.get(node_id, []):
                key = (b.src_node, b.src_port)
                stamped = self._prev.get(key) if b.feedback else wave.get(key)
                rec_inputs[b.dst_port] = stamped
                raw_inputs[b.dst_port] = stamped.value if isinstance(stamped, Stamped) else stamped
            if node_id in self.breakpoints and self.on_pause:
                self.on_pause(node_id, ev, raw_inputs)
            # 沙箱节点拿剥离能力的受限 ctx（C1 根治）；内置受信节点拿真 ctx。
            # 按 node_id 查编译期定下的受信集合——绝不读 inst 上的可变属性
            # （见 _resolve_trusted_ids：那条路让节点能自我解禁）。
            node_ctx = self.ctx if node_id in self._trusted_ids else self._restricted_ctx
            outputs = inst.on_bar(node_ctx, raw_inputs) or {}
            stamped_outputs: dict[str, Stamped] = {}
            for port, val in outputs.items():
                s = val if isinstance(val, Stamped) else Stamped(val, self.ctx.clock.now)
                check_stamped(node_id, s, self.ctx.clock.now)
                stamped_outputs[port] = s
                wave[(node_id, port)] = s
            if self.after_node:
                self.after_node(node_id, stamped_outputs)
            if self.ctx.recorder:
                self.ctx.recorder.record(self.ctx.run_id, self._event_idx, ev.ts_close,
                                         node_id, rec_inputs, stamped_outputs)
        self._prev = wave
        self._event_idx += 1
