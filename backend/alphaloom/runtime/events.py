# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
from __future__ import annotations
from dataclasses import dataclass

@dataclass(frozen=True)
class BarEvent:
    candle: dict
    bar_ms: int
    # 预热播种棒（实时会话启动时灌入的历史已收盘 K 线）：LLM 节点必须静默
    # 积累上下文、不发起模型调用、不播报阶段——预热耗时从"等 min_bars 根
    # 实时收盘"（15m×20=5小时）降为一次历史抓取。判定统一走 is_warmup(ctx)。
    warmup: bool = False

    @property
    def ts_open(self) -> int:
        return int(self.candle["ts"])

    @property
    def ts_close(self) -> int:
        return int(self.candle["ts"]) + self.bar_ms


def is_warmup(ctx) -> bool:
    """当前棒是否为预热播种棒。所有会调 ctx.llm 的节点在发起调用前必须先问它；
    getattr 双兜底：直调 on_bar 的旧测试可能没有 current_event。"""
    return bool(getattr(getattr(ctx, "current_event", None), "warmup", False))
