# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""Transport retry wrapper: patient waits on transient throttle, short
exponential backoff on other errors. Exhaustion re-raises the last exception.

两类可重试的瞬时错误：
- **突发限流**：xf-yun (讯飞 Spark) MaaS 对突发限流（~4 连发 → 429 code 11210）。
- **服务器繁忙**：astron / MaaS 高负载时 503 code 10310 "The system is busy"。
两者都是"稍后再试"，给同一条**耐心但有界**的退避阶梯——回测/长跑不怕慢，但耗尽
（约 12 分钟）仍抛，避免端点真宕机时永久挂。其他错误走短阶梯（真 bug 不该久等）。
"""
from __future__ import annotations

import time
from contextvars import ContextVar
from typing import Any, Callable

from alphaloom.llm.client import Transport

# 瞬时限流/繁忙的耐心退避：15,30 起，封顶 120，共约 12 分钟后放弃。
TRANSIENT_WAITS = (15.0, 30.0, 60.0, 60.0, 60.0, 60.0, 60.0, 120.0, 120.0, 120.0)
GENERIC_WAITS = (2.0, 4.0, 8.0)


class RetryCancelled(RuntimeError):
    """The owning run/session was stopped while a retry was pending."""


_CANCELLED: ContextVar[Callable[[], bool] | None] = ContextVar(
    "alphaloom_retry_cancelled", default=None)


def start_retry_cancellation(cancelled: Callable[[], bool]):
    """Bind a cancellation predicate to retries in the current worker."""
    return _CANCELLED.set(cancelled)


def finish_retry_cancellation(token) -> None:
    try:
        _CANCELLED.reset(token)
    except ValueError:  # pragma: no cover - defensive context guard
        pass


def _raise_if_cancelled() -> None:
    cancelled = _CANCELLED.get()
    if cancelled is not None and cancelled():
        raise RetryCancelled("LLM retry cancelled because the run was stopped")


def _wait(seconds: float, sleep: Callable[[float], None]) -> None:
    """Wait interruptibly when using the real clock.

    A custom sleeper remains a single call so deterministic callers can inspect
    the exact retry ladder without waiting in real time.
    """
    _raise_if_cancelled()
    if sleep is not time.sleep:
        sleep(seconds)
        _raise_if_cancelled()
        return
    deadline = time.monotonic() + seconds
    while True:
        _raise_if_cancelled()
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(remaining, 0.25))


def _is_transient(exc: Exception) -> bool:
    """瞬时可重试：突发限流（429/11210/RateLimitError）或服务器繁忙
    （503/10310/"is busy"/InternalServerError）。按类型名 + 文本双判，
    不依赖具体 SDK 异常类。"""
    if type(exc).__name__ in ("RateLimitError", "InternalServerError"):
        return True
    text = str(exc).lower()
    return ("429" in text or "11210" in text            # 突发限流
            or "503" in text or "10310" in text or "is busy" in text)  # 服务器繁忙


def with_retry(
    transport: Transport,
    sleep: Callable[[float], None] = time.sleep,
) -> Transport:
    def send(request: dict[str, Any]) -> dict[str, Any]:
        transient_i = 0
        generic_i = 0
        while True:
            _raise_if_cancelled()
            try:
                return transport(request)
            except Exception as exc:  # noqa: BLE001 - classified below, re-raised on exhaustion
                if _is_transient(exc):
                    if transient_i >= len(TRANSIENT_WAITS):
                        raise
                    _wait(TRANSIENT_WAITS[transient_i], sleep)
                    transient_i += 1
                else:
                    if generic_i >= len(GENERIC_WAITS):
                        raise
                    _wait(GENERIC_WAITS[generic_i], sleep)
                    generic_i += 1

    return send
