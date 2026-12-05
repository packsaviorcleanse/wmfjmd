from __future__ import annotations
from dataclasses import dataclass
from enum import Enum
from typing import Any

class PinType(str, Enum):
    EXEC = "exec"
    CANDLE = "candle"
    SERIES = "series"          # 数值序列（float/None per bar）
    # 文本列表（list[str]，如经验库教训）。与数值序列名义区分——
    # ema.value→lessons 这类误接线在编译期即 TYPE_MISMATCH，
    # 而非默认参数下静默丢数据、开经验库后运行时炸引擎。
    TEXTS = "texts"
    SIGNAL = "signal"
    RISK_STAMPED_SIGNAL = "risk_stamped_signal"
    BOOL = "bool"

@dataclass(frozen=True)
class Stamped:
    """数据引脚上流动的值：value + as-of 毫秒时间戳（因果类型系统的载体）。"""
    value: Any
    as_of: int

@dataclass(frozen=True)
class CostAnnotation:
    llm_calls_per_bar: int = 0
    max_tokens_per_call: int = 0
    latency_class: str = "fast"   # fast | slow | llm
    deterministic: bool = True
    # 输出依赖 run 之外的**可变**状态（owner 裁决 E/id53 选项 C）。
    # 与 `deterministic` **正交**，不是它的第三态：`deterministic=False` 在全仓
    # 语义里恒等于"这一步要靠录制回放才能复现（有 LLM 调用）"，而经验库检索没有
    # 任何调用可回放——它只是读一份别的 run 会改写的共享 SQLite。把这两件事塞进
    # 一个标志位（或做成三态）会同时污染沙箱能力闸门与 NodePalette 的成本 chip，
    # 裁决明确否掉了那条路。这里加一个独立事实位：编译器据此在成本证书上列出
    # `external_state_nodes`，让"确定性"的断言可以被**条件化**而不是被推翻。
    external_state: bool = False

# ── Parameter schema (single source of truth for a node's params) ──────────
UNSET: Any = object()          # sentinel: "no static default"
LocalizedText = "str | dict"   # {"zh":…, "en":…} | str  (mirrors frontend loom.ts)

@dataclass(frozen=True)
class Choice:
    value: str
    label: Any = ""            # LocalizedText

@dataclass(frozen=True)
class ParamSpec:
    type: type                 # int | float | str | bool
    default: Any = UNSET       # concrete default (schema owns it) or UNSET
    label: Any = ""            # LocalizedText
    help: Any = ""             # LocalizedText
    widget: str = ""           # "" = infer; number|text|textarea|select|toggle
    choices: tuple = ()        # tuple[Choice, ...]
    min: float | None = None
    max: float | None = None
    step: float | None = None
    required: bool = False
    advanced: bool = False
    unit: str = ""

    def __post_init__(self):
        if self.required and self.default is not UNSET:
            raise ValueError(f"ParamSpec cannot be both required and have a default ({self.default!r})")

_WIDGET_BY_TYPE = {int: "number", float: "number", str: "text", bool: "toggle"}

def normalize_param(p: "ParamSpec | type") -> ParamSpec:
    if isinstance(p, ParamSpec):
        return p
    if isinstance(p, type):
        return ParamSpec(type=p)
    raise TypeError(f"param spec must be a type or ParamSpec, got {p!r}")

def resolve_widget(spec: ParamSpec) -> str:
    if spec.widget:
        return spec.widget
    if spec.choices:
        return "select"
    return _WIDGET_BY_TYPE.get(spec.type, "text")
