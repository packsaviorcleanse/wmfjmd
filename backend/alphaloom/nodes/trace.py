"""node_trace 信封（tier-2 ②）：LLM 决策节点富 trace 的统一挂载点。

形状：``signal["node_trace"] = {"kind": str, "validation": dict|None, "payload": dict}``
- kind：信封分发键，与 @node(trace_kind=...) 声明一致——它同时是**权威生产者标记**，
  读端只认声明了 trace_kind 的节点产出的信封，忽略下游拷贝。
- validation：解析/校验元数据（category/repairs/...），None = 该 kind 无校验概念。
- payload：kind 专属富数据（pa 两阶段全量 / committee 带角色标签的 roles / ...）。

迁移是**双读不双写**：新 run 只写 node_trace；旧录制不可变、自带旧键
（pa_trace/committee_trace/parse），兼容全部在读端回退。

下游剥离：signal 沿 sizer→risk→exec 逐段浅拷贝，引擎对每节点录 inputs+outputs——
不剥离的话同一份多 KB trace 每棒被序列化 6 次、还整包流进 live 侧栏分析 prompt。
sizer/risk 用 strip_trace 拷贝，录制里只有生产者那一份。
"""
from __future__ import annotations

# 信封新键 + 双读回退期的全部旧键。下游拷贝一律剥这些。
TRACE_KEYS = ("node_trace", "pa_trace", "committee_trace", "parse")


def strip_trace(sig: dict) -> dict:
    """返回剥离 trace 键的浅拷贝——绝不改动入参（生产者原 signal 已被引擎录制）。"""
    return {k: v for k, v in sig.items() if k not in TRACE_KEYS}


def envelope(kind: str, validation: dict | None, payload: dict) -> dict:
    return {"kind": kind, "validation": validation, "payload": payload}
