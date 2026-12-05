# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# backend/alphaloom/eval/demo_coords.py
"""Canonical offline-demo coordinates shared by APIs and the local seed generator.

The values must stay byte-for-byte aligned with recorded request inputs. This module performs no
I/O or network access; it only supplies a single source of truth for deterministic replay.
"""
from __future__ import annotations

# 两类 demo 共用的标的 / 周期（demo.sqlite 的 BTC-USDT-SWAP 1m 一段）。
DEMO_INST = "BTC-USDT-SWAP"
DEMO_BAR = "1m"

# --- 消融演示"官方坐标"（/api/eval/ablation）------------------------------- #
# 招牌蓝图 agent_committee.loom，小窗口 50 根 1m bar（ts 0..2_940_000，含端）。
# committee 每 bar 3 次 LLM 调用，2 个独立臂（full / no_risk_officer；no_rag 与 full
# 逐字相同 → 回放命中 full 录制）。
DEMO_ABLATION_BLUEPRINT_ID = "agent_committee"
DEMO_ABLATION_START_MS = 0
DEMO_ABLATION_END_MS = 49 * 60_000        # ts 0..2_940_000（含端，50 根 bar）

# --- 进化演示"官方坐标"（/api/evolve）-------------------------------------- #
# ema_cross 种子（回测零 LLM，唯一 LLM 消耗 = 变异算子）。param_only 保守、小规模
# population=2 generations=2。train 窗种子真实成交（负收益 → 好变异有超越空间），
# valid 窗与 train 不重叠且远离（防泄漏；evolve 入口 _windows_overlap 硬校验）。
DEMO_EVOLVE_BLUEPRINT_ID = "ema_cross"
DEMO_EVOLVE_TRAIN = (57_600_000, 61_140_000)   # 60 bar，种子成交 5 笔、return≈-7%
DEMO_EVOLVE_VALID = (68_400_000, 71_940_000)   # 60 bar，与 train 无重叠（间隔充分）
DEMO_EVOLVE_POPULATION = 2
DEMO_EVOLVE_GENERATIONS = 2
DEMO_EVOLVE_PARAM_ONLY = True

__all__ = [
    "DEMO_INST",
    "DEMO_BAR",
    "DEMO_ABLATION_BLUEPRINT_ID",
    "DEMO_ABLATION_START_MS",
    "DEMO_ABLATION_END_MS",
    "DEMO_EVOLVE_BLUEPRINT_ID",
    "DEMO_EVOLVE_TRAIN",
    "DEMO_EVOLVE_VALID",
    "DEMO_EVOLVE_POPULATION",
    "DEMO_EVOLVE_GENERATIONS",
    "DEMO_EVOLVE_PARAM_ONLY",
]
