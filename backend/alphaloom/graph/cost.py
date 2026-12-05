# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations
import math
from dataclasses import dataclass, asdict, field
from alphaloom.nodes.registry import NodeDef

_LATENCY_RANK = {"fast": 0, "slow": 1, "llm": 2}

# 输入 token 换算比率：字符数是主字段，token 只是带标签的保守估算视图。
# 比率与分词器有关（ctx.llm 可插拔），因此证书会同时附带 basis 字符串。
TOKENS_PER_CHAR = 0.62
TOKEN_RATIO_BASIS = "0.62 tok/char; conservative static estimate"


def resolve_input_chars(defn: NodeDef, params: dict) -> dict | None:
    """解析节点每棒输入字符区间 {floor, ceiling}（⑥）。规则同 resolve_min_bars：
    沙箱跳过钩子（无静态通道——估不出就是 None）；钩子缺席/答 None → None
    （部分覆盖是诚实状态，证书带 complete 标志）；坏参数尽管抛，编译器兜。"""
    hook = None if defn.sandboxed else getattr(defn.cls, "estimate_input_chars_per_bar", None)
    if hook is None:
        return None
    v = hook(dict(params or {}))
    if v is None:
        return None
    floor, ceiling = int(v["floor"]), int(v["ceiling"])
    if floor < 0 or ceiling < floor:
        raise ValueError(f"bad input-chars interval floor={floor} ceiling={ceiling}")
    return {"floor": floor, "ceiling": ceiling}


def resolve_min_bars(defn: NodeDef, params: dict) -> int:
    """解析一个节点在给定参数下的预热棒数（tier-2 ③）。

    优先级：classmethod ``min_bars_for(params)``（参数感知钩子）> 静态
    ``NodeDef.min_bars``。规则：

    - **沙箱节点跳过钩子**，只认静态声明——编译期执行不受信代码是
      /api/compile 上的新攻击面（镜像成本证书对沙箱自证的不信任，C1）；
      静态声明与 inputs/outputs 一样源码可见、可评审，照常采信。
    - 钩子应尽量全函数：答不了（如参数缺失）返回 None → 回退静态值；
      **坏参数（如 period='abc'）尽管抛**——编译器把异常转成结构化
      PARAM_INVALID（cost 层不吞，谁调谁兜）。
    """
    hook = None if defn.sandboxed else getattr(defn.cls, "min_bars_for", None)
    if hook is not None:
        v = hook(dict(params or {}))
        if v is not None:
            return max(1, int(v))
    return max(1, int(defn.min_bars))


@dataclass(frozen=True)
class CostCertificate:
    llm_calls_per_bar: int
    daily_token_ceiling: int
    worst_latency_class: str
    deterministic_ratio: float
    # 预热期（③）：全图 max(节点 min_bars)。此前的输出在「决策级可信」定义下
    # 属偏差期/不可产出期——回测短于它整程都是预热（report.warmup_warning）。
    # 注意：引擎不跳过预热棒；「无 LLM 调用/交易」的强断言只对带硬闸门的节点
    # 成立（pa_agent），ema_cross 从第 2 根就能合法交易——UI 措辞据此分级。
    warmup_bars: int = 0
    # 输入字符区间（⑥，字符为主）：{node_id: {floor, ceiling} | null}，只列
    # llm_calls_per_bar > 0 的节点。阶段一近似精确、阶段二只能区间（嵌运行期
    # 模型输出）——「装配确定性」≠「输入确定性」（设计评审 blocker 的修正）。
    est_input_chars_per_bar: dict = field(default_factory=dict)
    # 覆盖完整性：所有 LLM 节点都有区间估计才 True——部分和绝不冒充全图总量。
    input_estimate_complete: bool = True
    # token 标注视图（仅 complete 时发布，否则 None）：sum(ceiling) × 0.62 上取整。
    est_input_tokens_per_bar_ceiling: int | None = None
    # 全图日 token 视图 = 既有输出上界 daily_token_ceiling + 输入视图 × bars/day。
    daily_token_ceiling_total: int | None = None
    token_ratio_basis: str = TOKEN_RATIO_BASIS
    # 外部可变状态节点（owner 裁决 E/id53 选项 C）：**本图中输出依赖 run 之外可变
    # 状态的节点 id**（当前唯一来源是经验库检索类节点 experience_retrieve /
    # calibration_retrieve——它们读一份跨 run 共享、被 experience_write 改写的
    # SQLite）。非空即意味着 `deterministic_ratio` 的可复现性断言是**有条件的**：
    # "给定同一份经验库"下可复现，而不是"任何人零成本复算"。
    #
    # 为什么不翻 `deterministic=False`：那个标志在全仓语义里等于"需要录制回放"，
    # 而检索没有任何 LLM 调用可回放——换一个假话而已（裁决否掉了选项 A/B）。
    # 故 ratio 与综合分**一字不动**，改的是断言的措辞与它的条件（scorecard 的
    # determinism note、CertPanel 的文案）。
    #
    # 已知边界（如实记录）：只列**输出**依赖该状态的节点。纯写入节点
    # （experience_write）不在列——它自己的输出（written: bool）不读库，它是这份
    # 可变性的**来源**：它污染的是**后续**含检索节点的 run，而那些 run 的证书会
    # 自己列出检索节点。只有写节点、没有检索节点的图，其自身输出确实可复现。
    external_state_nodes: list = field(default_factory=list)

    def to_dict(self) -> dict:
        return asdict(self)


def build_certificate(nodes: list[tuple[str, NodeDef, dict]], bars_per_day: int) -> CostCertificate:
    """由 (node_id, NodeDef, params) 三元组构建证书（③/⑥ 起参数感知）。

    调用方（编译器）必须已对每个节点跑过 resolve_min_bars / resolve_input_chars
    的校验前置检查（异常 → PARAM_INVALID），本函数假定钩子不再抛。
    """
    defs = [d for _, d, _ in nodes]
    calls = sum(d.cost.llm_calls_per_bar for d in defs)
    tokens = sum(d.cost.llm_calls_per_bar * d.cost.max_tokens_per_call for d in defs) * bars_per_day
    worst = max((d.cost.latency_class for d in defs),
                key=lambda c: _LATENCY_RANK[c], default="fast")
    det = (sum(1 for d in defs if d.cost.deterministic) / len(defs)) if defs else 1.0
    warmup = max((resolve_min_bars(d, p) for _, d, p in nodes), default=0)
    # 外部可变状态节点（id53 选项 C）：按编译顺序列 node id，不改 det/ratio。
    external = [nid for nid, d, _ in nodes if d.cost.external_state]

    # 输入区间（⑥）：只对 LLM 节点求估计；LLM 节点缺钩子 → null + complete=False。
    est: dict[str, dict | None] = {}
    complete = True
    for nid, d, p in nodes:
        if d.cost.llm_calls_per_bar <= 0:
            continue
        interval = resolve_input_chars(d, p)
        est[nid] = interval
        if interval is None:
            complete = False
    tokens_in = None
    daily_total = None
    if complete:
        ceil_chars = sum(v["ceiling"] for v in est.values()) if est else 0
        tokens_in = math.ceil(ceil_chars * TOKENS_PER_CHAR)
        daily_total = tokens + tokens_in * bars_per_day
    return CostCertificate(calls, tokens, worst, round(det, 4), warmup_bars=warmup,
                           est_input_chars_per_bar=est,
                           input_estimate_complete=complete,
                           est_input_tokens_per_bar_ceiling=tokens_in,
                           daily_token_ceiling_total=daily_total,
                           external_state_nodes=external)
