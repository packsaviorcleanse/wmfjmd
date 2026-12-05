# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations
from dataclasses import dataclass
from typing import Any, Callable
from alphaloom.graph.types import Stamped

class CausalityError(Exception):
    """节点试图产出/传播 as_of 晚于当前时钟的数据 —— 图感知了未来。"""

class SimClock:
    def __init__(self) -> None:
        self.now: int = 0

    def advance(self, ts: int) -> None:
        if ts < self.now:
            raise ValueError(f"clock cannot go backwards: {ts} < {self.now}")
        self.now = ts

def check_stamped(node_id: str, obj: Any, now: int) -> None:
    if isinstance(obj, Stamped):
        if obj.as_of > now:
            raise CausalityError(
                f"node {node_id!r} emitted data stamped as_of={obj.as_of} "
                f"but clock is {now}: graphs must not perceive the future")
    elif isinstance(obj, dict):
        for v in obj.values():
            if isinstance(v, Stamped) and v.as_of > now:
                raise CausalityError(
                    f"node {node_id!r} emitted nested future data (as_of={v.as_of} > now={now})")

@dataclass(frozen=True)
class RunInfo:
    """本次 run 的坐标（tier-2 ①）：runner/live 启动时注入一次，全 run 不变。

    权威链：API 请求体 → RunInfo → 节点（feed params 只是 Studio 展示默认）。
    节点消费优先级：params 显式覆盖 > ctx.run_info > 兜底——params 优先承重
    （A/B harness 的 prompt 字节 parity 靠显式参数钉住，有测试锁）。
    frozen 保护对象本身；ctx.run_info 槽位由沙箱 ctx 写侧 deny-all 保护。
    """
    inst: str
    bar: str
    mode: str        # "backtest" | "live"


@dataclass
class RunContext:
    clock: SimClock
    run_id: str
    broker: Any = None
    recorder: Any = None
    current_event: Any = None
    halted: bool = False
    run_info: RunInfo | None = None
    llm: Any = None      # RecordingLLMClient | None：LLM 节点在 None 时抛清晰错误
    audit: Any = None    # AuditLog：每次 LLM/检索调用留痕（provenance）
    # 慢节点的进度回调（可选）。pa_agent 一次 on_bar 要跑两次巨型 LLM 调用（实测
    # 阶段一 ~28k prompt tokens / 14.4s），期间 engine.step 完全阻塞、live 会话不发
    # 任何事件——UI 会静止 ~30s。慢节点调用 ctx.progress({...}) 报告它正在做哪一阶段；
    # live.py 把它接到 WS sink。回测不设置它（None），节点必须容忍缺席。
    # 受限 ctx 会剥离它（沙箱节点不得向所有观察者的浏览器推事件）。
    progress: Callable[[dict], None] | None = None
