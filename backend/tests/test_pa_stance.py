# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""决策倾向档位（移植 PA_Agent decision_stance.py，逐字）。

修复前的硬伤：蓝图上的 `stance` 参数只往 prompt 里写一句「决策倾向=conservative」，
`build_decision_stance_guidance` 的整套数值闸门一个字都没注入——conservative 和
extreme_aggressive 两档在 7.6 万字符的 prompt 里只差一个英文单词，旋钮空转。

PA 真正注入的是分档 trade_confidence 数值闸门 + 各档共同的硬约束
（decision_stance.py:46-151），且只进阶段二、必须是第一个内容块
（prompt_assembler.py:1509,1513-1514）。
"""
import pytest

from alphaloom.nodes.pa_stance import (
    build_decision_stance_guidance,
    normalize_stance,
    stance_label_zh,
)


# ── normalize_stance：settings/UI 值 → 已知档位 ───────────────────────────────
def test_normalize_stance_passthrough_and_default():
    assert normalize_stance("conservative") == "conservative"
    assert normalize_stance("balanced") == "balanced"
    assert normalize_stance("aggressive") == "aggressive"
    assert normalize_stance("extreme_aggressive") == "extreme_aggressive"
    assert normalize_stance(None) == "conservative"
    assert normalize_stance("") == "conservative"
    assert normalize_stance("nonsense") == "conservative"


def test_normalize_stance_aliases_chinese_and_short_forms():
    assert normalize_stance("保守") == "conservative"
    assert normalize_stance("均衡") == "balanced"
    assert normalize_stance("激进") == "aggressive"
    assert normalize_stance("极度激进") == "extreme_aggressive"
    assert normalize_stance("extreme") == "extreme_aggressive"
    assert normalize_stance("  Aggressive  ") == "aggressive"   # strip + lower


def test_stance_label_zh():
    assert stance_label_zh("balanced") == "均衡"
    assert stance_label_zh("extreme") == "极度激进"
    assert stance_label_zh(None) == "保守"


# ── build_decision_stance_guidance：分档数值闸门（PA 源码逐字）────────────────
def test_guidance_header_carries_label_and_id():
    text = build_decision_stance_guidance("conservative")
    assert text.startswith("## 交易倾向（当前：保守 / conservative）")


@pytest.mark.parametrize("stance,gate", [
    ("conservative", "40–59"),          # 40-59 或结构歧义 → 优先不下单
    ("balanced", "35–49"),              # 35-49 且入场逻辑完整 → 可下单
    ("aggressive", "30–44"),            # 30-44 且逻辑链完整 → 可下单
    ("extreme_aggressive", "25–40"),    # 可低至 25-40，仅限 10.3=是
])
def test_guidance_carries_stance_specific_confidence_gate(stance, gate):
    assert gate in build_decision_stance_guidance(stance)


def test_common_rules_present_in_every_stance():
    """通用硬约束各档都必须带：盈亏比上限 1.5:1、decision 与 trace 一致性。"""
    for stance in ("conservative", "balanced", "aggressive", "extreme_aggressive"):
        text = build_decision_stance_guidance(stance)
        assert "盈亏比上限 1.5:1" in text
        assert "decision 与 trace/terminal 必须一致" in text
        assert "不得伪造 trace" in text


def test_extreme_aggressive_forces_directional_choice():
    text = build_decision_stance_guidance("extreme_aggressive")
    assert "强制选定方向" in text
    assert "禁止因犹豫而输出「不下单」" in text
