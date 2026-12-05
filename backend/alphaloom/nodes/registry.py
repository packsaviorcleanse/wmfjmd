# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""节点注册表（进程级单例 REGISTRY）。

**命名空间假设（单用户，D4 Carryover）**：``REGISTRY`` 是进程级全局字典，内置
节点在 import 期注册，自定义节点经 ``POST /api/nodes/custom`` 沙箱编译后**热注册
进同一进程级 REGISTRY**。因此**自定义节点跨请求、跨 ``create_app`` 实例、跨用户
可见**——A 用户注册的 ``custom_double`` 立即对 B 用户的 ``GET /api/nodes`` /
``/api/compile`` 可见，重名注册返回 422（``registry.node`` 抛 ValueError → 沙箱
``exec_error``，优雅但仍污染全局命名空间）。

AlphaLoom 当前定位是**单用户本地/演示部署**，此语义可接受且已被测试锁定
（见 ``tests/test_registry.py::test_registry_is_process_global_single_user``）。
**多用户生产部署需引入 session/租户命名空间**（按会话前缀注册、或每会话独立
REGISTRY 视图），并入 D4 Carryover（沙箱资源限额批次）。届时 ``compile_node_source``
与 ``/api/nodes/custom`` 应带 session 键，隔离各租户的自定义节点。
"""
from __future__ import annotations
from dataclasses import dataclass, field, replace
from typing import Any
from alphaloom.graph.types import PinType, CostAnnotation, ParamSpec, UNSET, normalize_param
from alphaloom.graph.model import NodeSpec

@dataclass(frozen=True)
class NodeDef:
    type: str
    category: str
    cls: type
    inputs: dict[str, PinType]
    outputs: dict[str, PinType]
    params: dict[str, ParamSpec] = field(default_factory=dict)
    cost: CostAnnotation = CostAnnotation()
    optional_inputs: frozenset[str] = field(default_factory=frozenset)
    # 资产依赖声明（相对 nodes 包目录的 glob，如 "pa_prompts/*.txt"）。
    # 编译器据此产出 asset_manifest（路径→**编译时刻磁盘字节**的 sha256），随 report
    # 落库。它不是「本次 run 用掉的字节」的指纹——进程级缓存与 prompt 覆盖参数都能
    # 让二者分叉，边界见 graph/compiler.py CompileResult.asset_manifest（审计 56）。
    assets: tuple[str, ...] = ()
    # 来源标记：True = 经 /api/nodes/custom 沙箱热注册的自定义节点（不受信）；
    # False = 进程内置节点（受信）。守门层据此不信任沙箱节点的成本证书自证
    # （沙箱节点可声明 llm_calls_per_bar=0 却运行期偷调 LLM——见 C1 修复），
    # 且运行期给沙箱节点一个剥离 .llm/.audit 的受限 ctx 视图（engine.py）。
    sandboxed: bool = False
    # node_trace 信封声明（tier-2 ②）：trace_kind 非空 = 该节点是信封的权威生产者
    # （读端凭此忽略下游浅拷贝里的信封副本）；stages 是慢节点 progress 播报的阶段名。
    trace_kind: str = ""
    stages: tuple[str, ...] = ()
    # 预热声明（tier-2 ③）：输出达到「决策级可信」所需棒数（唯一语义——ema 是
    # seed 偏差消退期而非首个非 None）。参数相关的节点另配 classmethod
    # min_bars_for(params)（内置 only，见 graph/cost.resolve_min_bars）；本字段是
    # 静态默认兼沙箱节点唯一可用的声明通道（沙箱 AST 禁 classmethod）。
    min_bars: int = 1
    title: Any = ""          # LocalizedText
    description: Any = ""     # LocalizedText
    icon: str = ""

# 进程级单例：跨请求/跨 create_app/跨用户共享（单用户假设，见模块 docstring）。
# 多用户部署需 session 命名空间（D4 Carryover）。
REGISTRY: dict[str, NodeDef] = {}

def node(*, type: str, category: str, inputs: dict, outputs: dict,
         params: dict | None = None, cost: CostAnnotation = CostAnnotation(),
         optional_inputs: set[str] | frozenset[str] | tuple[str, ...] | list[str] | None = None,
         sandboxed: bool = False, assets: tuple[str, ...] | list[str] | None = None,
         trace_kind: str = "", stages: tuple[str, ...] | list[str] | None = None,
         min_bars: int = 1,
         title: Any = "", description: Any = "", icon: str = ""):
    def deco(cls):
        if type in REGISTRY:
            raise ValueError(f"node type {type!r} already registered")
        optional = frozenset(optional_inputs or ())
        unknown = optional - set(inputs)
        if unknown:
            raise ValueError(f"optional inputs not declared for {type!r}: {sorted(unknown)}")
        specs = {k: normalize_param(v) for k, v in (params or {}).items()}
        REGISTRY[type] = NodeDef(type, category, cls, dict(inputs), dict(outputs),
                                 specs, cost, optional,
                                 sandboxed=sandboxed, assets=tuple(assets or ()),
                                 trace_kind=str(trace_kind or ""),
                                 stages=tuple(stages or ()),
                                 min_bars=max(1, int(min_bars)),
                                 title=title, description=description, icon=icon)
        cls.node_type = type
        return cls
    return deco

def get_node_def(t: str) -> NodeDef:
    return REGISTRY[t]

def mark_sandboxed(t: str) -> None:
    """把已注册 type 标记为沙箱来源（不受信）。沙箱编译成功后调用——@node 装饰器
    对内置/沙箱源码无差别，来源标记须由沙箱编译器在注册后回填。"""
    d = REGISTRY.get(t)
    if d is not None and not d.sandboxed:
        REGISTRY[t] = replace(d, sandboxed=True)

def unregister(t: str) -> bool:
    """把一个**沙箱来源**的 type 移出 REGISTRY；内置节点一律不动。返回是否真的删了。

    唯一正当用途（Text-to-Node 的草稿卫生）：copilot 的 ``text_to_node`` 拿沙箱当
    校验器用，而 ``compile_node_source`` 的校验**副作用就是注册**——生成期每成功一
    轮就往进程级 REGISTRY 里塞一个用户还没点"注册"的草稿节点，它会立刻出现在
    ``GET /api/nodes`` 的面板里、能被别人连线编译，且同名重生成还会撞
    "already registered"。所以生成端校验完必须把它摘掉；真正的落地注册由用户点
    "注册" 后走既有的 ``POST /api/nodes/custom`` 完成（那条路径不调本函数）。

    守卫：只删 ``sandboxed=True`` 的定义。内置节点（ema/risk_gate/…）是进程不变量，
    一个手滑的 type 名字不该能把它们从注册表里抹掉——那会让所有后续编译 KeyError。
    """
    d = REGISTRY.get(t)
    if d is None or not d.sandboxed:
        return False
    del REGISTRY[t]
    return True

def create_instance(spec: NodeSpec):
    d = get_node_def(spec.type)
    inst = d.cls()
    inst.state = {}
    inst.node_id = spec.id
    inst.def_ = d
    # 这里**故意不再**往实例上写 sandboxed 标记：它曾是引擎选 ctx 的依据，而实例属性
    # 是沙箱源码写得动的东西——``setup`` 或 ``on_bar`` 里一句 ``self.sandboxed = False``
    # 就能换到未剥离的真 ctx（audit HIGH）。信任分界现由编译期 NodeDef 定于
    # Engine.__init__（见 runtime/engine.py::_resolve_trusted_ids），按 node_id 命中；
    # 节点在自己实例上写什么都不再影响它拿到哪个 ctx。权威身份仍可经 inst.def_.sandboxed
    # 读到（def_ 是 frozen dataclass 且属于受信注册表）。
    merged = {k: s.default for k, s in d.params.items() if s.default is not UNSET}
    merged.update(spec.params)
    inst.setup(merged)
    return inst
