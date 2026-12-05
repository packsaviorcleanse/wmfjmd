# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""pa_agent 节点：PA_Agent（Al Brooks 价格行为）两阶段决策的 1:1 复刻（Phase 2）。

一个节点内跑两阶段（同 CommitteeNode 多角色内置的模式），把 pa_trace 挂在 signal 上：

    阶段一 市场诊断（cycle_position 8 态频谱 + direction + gate_result …）
      → 策略路由（route_strategy_files，纯函数，移植 PA_Agent router 表）
        → 门控短路（gate wait/unknown/extreme → 跳过阶段二，输出 不下单）
          → 阶段二 二元决策（order_type/order_direction/entry/stop/target + 未来走势预期）

中文 prompt 为 PA_Agent（github.com/ZhaoSH980/PA_Agent）原文移植，见 pa_prompts/README.md。
输出 SIGNAL：order_direction 做多→long / 做空→short / 不下单→hold；stop=stop_loss_price
（下单缺止损 → 程序拒单，绝不合成价格，见 pa_validation）；qty=0（交给下游 position_sizer）。
执行走 AlphaLoom PaperBroker（next-bar-open）——order_type 限价/突破/市价仅信息性，
保留在 pa_trace 供 UI。成本注解如实：llm_calls_per_bar=2 / deterministic=False。
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from alphaloom.graph.types import Choice, CostAnnotation, ParamSpec, PinType
from alphaloom.nodes.llm_nodes import _content
from alphaloom.nodes.pa_decision_nodes import (
    BAR_COUNT_THRESHOLD,
    DecisionNodeEngine,
    check_preflight_data,
    frame_from_recent,
)
from alphaloom.nodes.pa_pattern_routing import merge_detected_patterns
from alphaloom.nodes.pa_prompt_assembler import (
    STAGE2_FULL_STRATEGY_PROMPT_TXT_FILES,
    build_stage1_messages,
    build_stage2_messages,
    render_trend_conflict_guidance as _render_trend_conflict_guidance,
)
from alphaloom.nodes.pa_stance import normalize_stance
from alphaloom.nodes.pa_validation import (
    _TRADE_ORDER_TYPES,
    _is_finite_number,
    normalize_stage2_output,
    parse_model_json,
)
from alphaloom.nodes.registry import node
from alphaloom.nodes.trace import envelope
from alphaloom.runtime.events import is_warmup

_PROMPT_DIR = Path(__file__).parent / "pa_prompts"

# ── 市场周期频谱枚举 + 中文标签（移植 PA_Agent cycle_enums.py）────────────────
CYCLE_ORDER = (
    "spike", "micro_channel", "tight_channel", "normal_channel",
    "broad_channel", "trending_tr", "trading_range", "extreme_tr",
)
CYCLE_POSITION_ZH = {
    "spike": "尖峰 (Spike)", "micro_channel": "微型通道", "tight_channel": "窄通道",
    "normal_channel": "正常通道", "broad_channel": "宽通道",
    "trending_tr": "趋势型交易区间", "trading_range": "交易区间",
    "extreme_tr": "极端交易区间", "unknown": "未知",
}

# 策略路由的周期状态集（router.py:75-77，逐字）。skip 态不加载策略文件（不交易）。
_CHANNEL_STATES = frozenset(["micro_channel", "tight_channel", "normal_channel", "broad_channel"])
_RANGE_STATES = frozenset(["trading_range", "trending_tr"])
_SKIP_STATES = frozenset(["extreme_tr", "unknown"])

# 门控短路：**只看 gate_result**（PA_Agent orchestrator/two_stage.py:648）。
# 注意 cycle_position=extreme_tr 本身不短路——若模型给出 gate_result=proceed，
# 阶段二照常发起模型调用（此时 route_strategy_files 返回 []，模型在没有 regime
# 知识的情况下自行决定）。此前本复刻多加了 cycle_position 判断，与原项目分歧。
_WAIT_GATES = frozenset({"wait", "unknown"})

# prompt 装配清单与版式全部在 pa_prompt_assembler（第五轮：契约/版式 1:1 对齐）。


@lru_cache(maxsize=64)
def _load_prompt(name: str) -> str:
    """载入并进程内缓存一个 pa_prompts 文件（缺失返回空串，不炸）。"""
    path = _PROMPT_DIR / name
    try:
        return path.read_text(encoding="utf-8")
    except OSError:
        return ""


# ── 策略路由（1:1 移植 PA router.py:80-209）───────────────────────────────────
_BULLISH_CHANNEL_FILES = ["上涨通道分析识别.txt", "上涨通道交易策略.txt"]
_BEARISH_CHANNEL_FILES = ["下跌通道分析识别.txt", "下跌通道交易策略.txt"]
_CHANNEL_WIDTH_FILE = "文件13-窄通道与宽通道策略.txt"
_BULLISH_SPIKE_FILES = ["极速上涨分析识别.txt", "极速上涨交易策略.txt"]
_BEARISH_SPIKE_FILES = ["极速下跌分析识别.txt", "极速下跌交易策略.txt"]
_RANGE_FILES = ["震荡区间分析识别.txt", "震荡区间交易策略.txt"]

_WEDGE_FILE = "文件14-楔形形态分析交易.txt"
_REVERSAL_FILE = "文件15-二次入场机会.txt"
_BREAKOUT_FAILURE_FILE = "文件18-突破失败与突破测试.txt"
_H1H2_FILE = "文件19-H1H2-L1L2计数.txt"
_ALWAYS_IN_FILE = "文件20-AlwaysIn与20GB.txt"
_BARBWIRE_FILE = "文件21-铁丝网与无交易环境.txt"
_MAGNET_FILE = "文件22-信号失败后的磁力位.txt"


def _channel_files(direction: str) -> list[str]:
    """通道文件按方向选（router.py:194-209）。中性 → 区间策略（边界挂单用），
    绝不给方向性通道文件；文件13（通道宽窄）恒带。"""
    files: list[str] = []
    if direction == "bullish":
        files.extend(_BULLISH_CHANNEL_FILES)
    elif direction == "bearish":
        files.extend(_BEARISH_CHANNEL_FILES)
    else:
        # Neutral in a channel: skip directional channel files, but preload
        # range strategy for boundary planned-limit setups (§9.0 path).
        files.extend(_RANGE_FILES)
    files.append(_CHANNEL_WIDTH_FILE)
    return files


def _base_files_for_cycle(cp: str, direction: str, *, spike_stage=None) -> list[str]:
    """周期基础文件（router.py:151-191）。spike+neutral 不加载尖峰文件；
    transitioning 已像通道 → 直接通道文件；ending 保留尖峰上下文并预载通道规则。"""
    files: list[str] = []

    if cp == "spike" and spike_stage == "transitioning":
        return _channel_files(direction)

    if cp in _CHANNEL_STATES:
        files.extend(_channel_files(direction))
    elif cp == "spike":
        if direction == "bullish":
            files.extend(_BULLISH_SPIKE_FILES)
        elif direction == "bearish":
            files.extend(_BEARISH_SPIKE_FILES)
        # neutral：不加载尖峰文件（方向未定不给方向性弹药）
        if spike_stage == "ending":
            files.extend(_channel_files(direction))
    elif cp in _RANGE_STATES:
        files.extend(_RANGE_FILES)
    elif cp in _SKIP_STATES:
        pass  # no strategy files — do not trade
    # 未知 cp：不加载（原作 log warning 后同样返回空）

    return files


def route_strategy_files(diagnosis: dict) -> list[str]:
    """策略路由（1:1 移植 PA router.py:80-148）：按诊断选出阶段二该载入的策略文件。

    纯函数，稳定去重。形态标签先经 merge_detected_patterns 补全（模型漏写时
    从 entry_setup_type/cycle_position/key_signals 关键词合并）；文件15/19/21
    在通道/区间态**无条件**加载，不依赖模型标签。"""
    cp = str(diagnosis.get("cycle_position", "") or "").strip().lower()
    direction = str(diagnosis.get("direction", "neutral") or "neutral").lower()
    patterns = merge_detected_patterns(diagnosis)
    spike_stage = diagnosis.get("spike_stage")
    alternative_cp = diagnosis.get("alternative_cycle_position")

    files: list[str] = []
    files.extend(_base_files_for_cycle(cp, direction, spike_stage=spike_stage))

    # Brooks: near-term spike is trading core even when cycle_position is channel/range
    tc = diagnosis.get("trend_context") or {}
    recent_spike = tc.get("recent_spike") if isinstance(tc, dict) else None
    if recent_spike == "bullish" and cp != "spike" and direction == "bullish":
        files.extend(_BULLISH_SPIKE_FILES)
    elif recent_spike == "bearish" and cp != "spike" and direction == "bearish":
        files.extend(_BEARISH_SPIKE_FILES)

    if alternative_cp and alternative_cp != cp:
        files.extend(_base_files_for_cycle(str(alternative_cp).strip().lower(),
                                           direction, spike_stage=None))

    # ── Pattern overlays（router.py:111-138：文件15/19/21 由 cp 驱动，不等模型标签）──
    if "wedge" in patterns:
        files.append(_WEDGE_FILE)
    if (
        cp in _CHANNEL_STATES
        or "reversal_attempt" in patterns
        or "mtr" in patterns
        or "final_flag" in patterns
        or "h2" in patterns
        or "l2" in patterns
    ):
        files.append(_REVERSAL_FILE)
    if cp in _CHANNEL_STATES or any(p in patterns for p in ("h1", "h2", "l1", "l2")):
        files.append(_H1H2_FILE)
    if any(
        p in patterns
        for p in ("breakout_failure", "failed_breakout", "breakout_test", "breakout_pullback")
    ):
        files.append(_BREAKOUT_FAILURE_FILE)
    if any(p in patterns for p in ("always_in", "ail", "ais", "20gb", "gap_bar")):
        files.append(_ALWAYS_IN_FILE)
    if cp in _RANGE_STATES or any(p in patterns for p in ("barbwire", "wire", "overlap", "middle_range")):
        files.append(_BARBWIRE_FILE)
    if any(
        p in patterns
        for p in ("failed_signal", "breakout_failure", "failed_breakout", "magnet", "trapped_traders")
    ):
        files.append(_MAGNET_FILE)

    # ── Stable dedup (preserve first occurrence) ──────────────────────────────
    seen: set[str] = set()
    deduped: list[str] = []
    for f in files:
        if f not in seen:
            seen.add(f)
            deduped.append(f)

    return deduped


def _render_program_prefill_hint(frame) -> str:
    """程序预填充提示块（逐字移植 PA prompt_assembler.py:1138-1206）。

    §1.1/§2.3/§2.4 的程序判定连依据先告诉模型 + 三窗口摘要 + node_overrides
    受控覆盖的门槛说明。**只在 analysis_mode=optimized 时注入**——PA 出厂状态
    从未注入（analysis_mode 字段在其 settings 里不存在，永远走 original 默认），
    original 模式刻意让模型独立推理。"""
    try:
        from alphaloom.nodes.pa_decision_nodes import (
            judge_always_in,
            judge_data_sufficiency,
            judge_direction,
        )
        from alphaloom.nodes.pa_trend_context import (
            build_trend_context,
            render_three_window_summary,
        )

        hint_lines: list[str] = [
            "## 程序预填充节点判断依据（§1.1 / §2.3 / §2.4，供 AI 参考）",
            "",
            "程序已确定性计算以下节点，结果将写入 gate_trace。"
            "你可以在理解以下依据后，于 node_overrides 中提交有充分理由的覆盖。",
            "",
        ]

        fill_11 = judge_data_sufficiency(frame)
        hint_lines.append(f"**§1.1 数据是否足够** → {fill_11.answer}")
        hint_lines.append(f"  依据：{fill_11.reason}")
        hint_lines.append("")

        direction, fill_23 = judge_direction(frame)
        trend_ctx = build_trend_context(frame, direction)
        n_bars_hint = len(frame.bars)
        hint_lines.append(render_three_window_summary(frame, trend_ctx))
        hint_lines.append("")
        hint_lines.append(
            "**§2.2 长程背景 vs 近期方向（程序摘要，供 gate_trace 2.2 引用）**"
        )
        hint_lines.append(
            f"  背景方向（K{n_bars_hint}-K41）≈ {trend_ctx['background_direction']}；"
            f"交易主方向（近期）≈ {trend_ctx['trading_direction']}；"
            f"关系={trend_ctx['relationship']}"
            + ("；**冲突时不否决近期、不自动减半仓位**" if trend_ctx.get("conflict") else "")
        )
        hint_lines.append("")

        hint_lines.append(
            f"**§2.3 当前方向（多/空/中性）** → {fill_23.answer}"
            + (f"（branch={fill_23.branch}）" if fill_23.branch else "")
        )
        hint_lines.append(f"  依据：{fill_23.reason}")
        hint_lines.append("")

        fill_24 = judge_always_in(frame)
        hint_lines.append(
            f"**§2.4 是否 Always In** → {fill_24.answer}"
            + (f"（branch={fill_24.branch}）" if fill_24.branch else "")
        )
        hint_lines.append(f"  依据：{fill_24.reason}")
        hint_lines.append("")

        hint_lines.append(
            "⚠️ §1.1 为锁定节点不可覆盖。§2.3/§2.4 可通过 node_overrides 覆盖，"
            "但门槛较高：\n"
            "  • §2.3 覆盖须指明具体 K 线序号+结构特征，且该特征超出五信号投票的计算范围；\n"
            "  • §2.4 近端K8-K1为主判、背景K20-K1仅参考；覆盖须基于近端结构突变证据；\n"
            "  • override_reason 必须具体，不接受「整体看跌」「感觉已变」等模糊描述。"
        )
        return "\n".join(hint_lines)
    except Exception:  # noqa: BLE001
        return ""


_WAIT_DECISION_TEMPLATE = {
    "order_direction": None, "order_type": "不下单",
    "entry_price": None, "take_profit_price": None, "stop_loss_price": None,
    "reasoning": "阶段一诊断不可用（模型输出无法解析），按硬规则不进入阶段二。",
    "trade_confidence": 0, "estimated_win_rate": None,
    "key_factors": [], "watch_points": ["等待周期结构清晰"], "risk_assessment": "观望",
}


def build_stage2_gate_wait_response(diagnosis: dict) -> dict:
    """闸门未通过时由**程序合成**阶段二结果（移植 PA_Agent decision_tree.py:389-458）。

    关键语义：被跳过的只是阶段二那一次**模型调用**；阶段二结果本身照常产出，
    PA_Agent 也照常发 Stage2Started/Stage2Done。合成内容全部从阶段一派生——
    闸门停在哪个节点、该节点的理由、沿用阶段一置信度、key_factors 取 key_signals。
    """
    gate_trace = diagnosis.get("gate_trace") or []
    last = gate_trace[-1] if gate_trace else {}
    node_id = str(last.get("node_id", "1.3"))
    label = str(last.get("reason") or last.get("action") or "闸门未通过，等待更清晰信号")

    cycle = diagnosis.get("cycle_position", "")
    direction = diagnosis.get("direction", "")
    key_signals = diagnosis.get("key_signals") or []
    gate_result = diagnosis.get("gate_result", "wait")
    risk_warning = diagnosis.get("risk_warning")

    return {
        "decision": {
            "order_direction": None,
            "order_type": "不下单",
            "entry_price": None,
            "take_profit_price": None,
            "stop_loss_price": None,
            "reasoning": (
                f"阶段一闸门结论为「{gate_result}」，"
                f"在节点 {node_id} 停止：{label}。"
                "未进入阶段二策略分支评估。"
            ),
            "diagnosis_confidence": diagnosis.get("diagnosis_confidence", 0),
            "diagnosis_confidence_reasoning": (
                risk_warning or f"闸门在 {node_id}，市场诊断置信度沿用阶段一。"),
            "trade_confidence": 0,
            "trade_confidence_reasoning": "闸门未通过，不执行交易决策。",
            "estimated_win_rate": None,
            "estimated_win_rate_reasoning": "未进入 §10.3，无交易胜率估计。",
            "key_factors": list(key_signals)[:5],
            "watch_points": ["等待结构明朗或闸门节点转为可继续"],
            "risk_assessment": risk_warning or "闸门等待",
            "invalidation_condition": None,
        },
        "diagnosis_summary": {
            "cycle_position": cycle,
            "direction": direction,
            "key_signals": list(key_signals),
        },
        "decision_trace": [],
        "terminal": {"node_id": node_id, "outcome": "wait", "label": label},
        "gate_shortcircuited": True,
        "next_bar_prediction": {
            "direction": None, "probabilities": None,
            "reasoning": (f"阶段一闸门结论为「{gate_result}」（节点 {node_id}），"
                          "未进入策略分支评估，亦不预测下一根 K 线方向。"),
            "unpredictable": True, "features_used": ["stage1_diagnosis"],
        },
        "next_cycle_prediction": {
            "cycle": None, "direction": None, "probabilities": None,
            "reasoning": f"阶段一闸门未通过（{node_id}），未进入阶段二周期演变评估。",
            "unpredictable": True, "features_used": ["stage1_diagnosis"],
        },
    }


# ── 编译期输入测量（tier-2 ⑥）────────────────────────────────────────────────
# 窗口上限：PA 参考实现固定 n=100，K 线表 + 几何特征随行数超线性膨胀——400 根的
# prompt 已 ~35 万字符（远超任何理性用法与端点上下文）。上限同时封死终审抓的
# 编译期 DoS 面：estimate 钩子在 /api/compile 上做 O(n²) 装配，无上限时一个
# context_bars=100000 的蓝图能把编译挂几分钟。
_CONTEXT_BARS_CAP = 400


def _normalize_context_bars(params) -> int:
    """context_bars 归一（下限 = PRE-AI 闸门 20 根；上限 400 见 _CONTEXT_BARS_CAP）。
    setup 与编译期钩子调**同一个**函数——评审 ⟦R:mechanism-⑦⟧：钩子若自己重抄
    clamp 会与运行期漂移。"""
    return min(_CONTEXT_BARS_CAP,
               max(BAR_COUNT_THRESHOLD, int(params.get("context_bars", 100))))


def synthetic_recent(n: int, *, wide: bool = False) -> list[dict]:
    """合成 K 线窗口（恒定量级 + 微斜坡）：narrow 用短数字（表格字符下界），
    wide 用长数字（上界）。只喂装配器测字节，不求行情语义。"""
    base, vol, ema0, atr0 = ((99998.75, 987654.25, 99990.5, 9876.5) if wide
                             else (9.5, 1.0, 9.4, 0.1))
    out = []
    for i in range(n):
        c = base + i * (0.25 if wide else 0.01)      # 微斜坡：避免退化重复棒
        out.append({"ts": i * 60_000, "open": c - (0.5 if wide else 0.01),
                    "high": c + (0.75 if wide else 0.02),
                    "low": c - (1.0 if wide else 0.02),
                    "close": c, "volume": vol, "ema": ema0 + i * 0.01, "atr": atr0})
    return out


# floor 侧合成阶段一 JSON：契约最小合规（gate 放行、方向中性 → 不触发反向剔除）。
_EST_S1_FLOOR = {
    "cycle_position": "unknown", "alternative_cycle_position": None,
    "direction": "neutral", "diagnosis_confidence": 0, "market_phase": "",
    "detected_patterns": [], "key_signals": [], "htf_context": "",
    "gate_result": "proceed",
}

# ceiling 侧合成阶段一 JSON：白名单字段按**工程预算**拉满（bar_by_bar_summary
# 40×80 字、key_signals 12×60 字等）。这是工程上界（预算封顶），不是数学上界——
# 契约对若干字段只有下限（如 bar_by_bar_summary ≥8 条）；区间包含性测试用真实
# 录制 run 校验预算是否够宽。
_EST_S1_CEILING = {
    "cycle_position": "normal_channel", "alternative_cycle_position": "broad_channel",
    "direction": "neutral",              # 中性 → 反向剔除不触发 → 文件全量保留
    "diagnosis_confidence": 100, "market_phase": "transitioning",
    "spike_stage": "climax_watch",
    "detected_patterns": ["wedge", "double_top", "H2", "L2", "breakout_failure",
                          "second_entry", "micro_double_bottom", "ii", "ioi"],
    "key_signals": ["信" * 60 for _ in range(12)],
    "htf_context": "势" * 400,
    "entry_setup": "备" * 200,
    "bar_by_bar_summary": [f"K{i}: " + "析" * 80 for i in range(1, 41)],
    "bar_analysis": {"K1": "析" * 200, "K2": "析" * 200, "K3": "析" * 200},
    "support_levels": [99999.12345678] * 8, "resistance_levels": [99999.12345678] * 8,
    "node_overrides": {"1.3": {"answer": "否", "reason": "由" * 60}},
    "gate_trace": [{"node_id": f"{i}.1", "question": "问" * 30, "answer": "是",
                    "reason": "由" * 60, "bar_range": "K40-K1"} for i in range(1, 4)],
    "risk_warning": "险" * 120, "gate_result": "proceed",
    # ——终审补漏：_compact_stage1_for_stage2 白名单的另三个字段。trend_context
    # 不是模型可选项——apply_stage1 每根非短路棒都程序注入；conflict+spike 拉满
    # 使冲突指引/转换期提示块也渲染进 ceiling。测试锁：ceiling ⊇ 白名单键集。
    "trend_context": {
        "background_direction": "bearish", "background_bars": 360,
        "recent_direction": "bullish", "conflict": True,
        "recent_spike": {"direction": "bearish", "bars": 8, "overlap": 0.12,
                         "note": "冲" * 80},
        "summary": "景" * 300,
    },
    "transition_risk": "high",
    "strategy_files_needed": [f"文件{i}" for i in range(1, 19)],
}


def estimate_input_chars_detail(params: dict) -> dict:
    """pa 每棒输入字符的分项区间（⑥）。承认边界（评审 blocker）：

    - **阶段一**给定窗口尺寸可精确装配测量——但真实运行的表格宽度随价格位数浮动、
      symbol/timeframe 随 run 请求注入（①b 后），故仍是 [narrow 合成, wide 合成] 区间；
    - **阶段二**输入嵌运行期模型输出（stage1_json 逐字、策略路由 0~18 文件、lessons），
      **只能给区间**：floor = 空路由（装配器补 BASE 三件套）+ 最小合规 stage1_json；
      ceiling = 全策略库 + 预算拉满 stage1_json（+ use_experience 时 lessons 津贴）。
    - 每棒真实下界是「闸门 wait 短路」棒：只花阶段一 → floor 不含阶段二。
    """
    n = _normalize_context_bars(params)
    symbol = str(params.get("symbol", "") or "")
    timeframe = str(params.get("timeframe", "") or "")
    mode = str(params.get("analysis_mode", "original") or "original").strip().lower()

    # prompt 覆盖参数必须穿透到估计器（终审补漏）：蓝图若覆盖 persona/框架/决策树，
    # 用默认磁盘文件测出来的区间可以两个方向任意错。与运行期 _prompt_loader 同构。
    overrides = {
        "提示词大纲_人设与思维方式.txt": params.get("persona_prompt"),
        "市场诊断框架.txt": params.get("stage1_prompt"),
        "二元决策.txt": params.get("stage2_prompt"),
    }

    def _loader(name):
        text = overrides.get(name)
        return str(text) if text else _load_prompt(name)

    def _msgs_len(msgs):
        return sum(len(m.get("content") or "") for m in msgs)

    narrow = frame_from_recent(synthetic_recent(n))
    wide = frame_from_recent(synthetic_recent(n, wide=True))

    s1_floor = _msgs_len(build_stage1_messages(
        narrow, symbol, timeframe, analysis_mode=mode, loader=_loader))
    # ceiling 津贴：symbol/timeframe 编译期未知（①b 后随 run 请求注入 RunInfo），
    # 「当前分析目标」块各出现一次——按 64 字符封顶；optimized 模式另有预填块。
    s1_ceiling = _msgs_len(build_stage1_messages(
        wide, symbol or "X" * 32, timeframe or "X" * 8, analysis_mode=mode,
        loader=_loader)) + 64
    if mode == "optimized":
        s1_ceiling += 4096                      # 程序预填充提示块的工程津贴

    stance = normalize_stance(params.get("stance", "conservative"))
    s2_floor = _msgs_len(build_stage2_messages(
        narrow, dict(_EST_S1_FLOOR), strategy_files=[],
        experience_entries=[], decision_stance=stance,
        enable_next_bar_prediction=True, previous_record=None, loader=_loader))
    lessons = []
    if bool(params.get("use_experience", False)):
        lessons = ["验" * 400 for _ in range(5)]   # top_k×400 字符津贴（默认关）
    s2_ceiling = _msgs_len(build_stage2_messages(
        wide, dict(_EST_S1_CEILING),
        strategy_files=list(STAGE2_FULL_STRATEGY_PROMPT_TXT_FILES),
        experience_entries=lessons, decision_stance=stance,
        enable_next_bar_prediction=True, previous_record=None, loader=_loader))
    return {"stage1_floor": s1_floor, "stage1_ceiling": s1_ceiling,
            "stage2_floor": s2_floor, "stage2_ceiling": s2_ceiling}


@node(
    type="pa_agent",
    category="decision",
    inputs={"candle": PinType.CANDLE, "ema": PinType.SERIES, "atr": PinType.SERIES,
            "lessons": PinType.TEXTS},
    outputs={"signal": PinType.SIGNAL},
    params={
        # choices 取自 pa_stance.normalize_stance 的 DecisionStance 枚举（4 档，
        # 逐字：conservative/balanced/aggressive/extreme_aggressive；别名/中文
        # 标签只在 normalize_stance 内部识别，schema 只暴露规范英文值）。
        "stance": ParamSpec(type=str, default="conservative", widget="select",
                            choices=(Choice("conservative"), Choice("balanced"),
                                     Choice("aggressive"), Choice("extreme_aggressive")),
                            label={"zh": "决策姿态", "en": "Stance"},
                            help={"zh": "确认阈值档位", "en": "confirmation-threshold tier"}),
        # 故意不设 min=20：test_min_bars.py::test_window_param_below_min_bars_is_warning_not_error
        # 锁定 context_bars<20（自砖历史陷阱）在编译期是 WARNING（WARMUP_WINDOW，
        # compiler.py 专门钩子），不是硬拒；若这里声明 ParamSpec.min，
        # validate_params 的通用 min 检查会抢在那条 WARNING 之前把它变成
        # PARAM_INVALID 硬错误，破坏「setup() clamp 是第二道防线」的既有契约。
        "context_bars": ParamSpec(type=int, default=100,
                                  label={"zh": "上下文窗口", "en": "Context bars"}),
        "use_experience": ParamSpec(type=bool, default=False,
                                    label={"zh": "启用经验库", "en": "Use experience"}),
        # choices：setup()/_stage1 只二分 optimized vs 其余（视作 original）——
        # pa_prompt_assembler._stage1_output_reminder_for_mode 同一分支，逐字核对。
        "analysis_mode": ParamSpec(type=str, default="original", widget="select",
                                   choices=(Choice("original"), Choice("optimized")),
                                   label={"zh": "分析模式", "en": "Analysis mode"}),
        "symbol": ParamSpec(type=str, default="", advanced=True,
                            label={"zh": "标的覆盖", "en": "Symbol override"}),
        "timeframe": ParamSpec(type=str, default="", advanced=True,
                               label={"zh": "周期覆盖", "en": "Timeframe override"}),
        "persona_prompt": ParamSpec(type=str, widget="textarea", advanced=True,
                                    label={"zh": "人设 prompt", "en": "Persona prompt"}),
        "stage1_prompt": ParamSpec(type=str, widget="textarea", advanced=True,
                                   label={"zh": "阶段一 prompt", "en": "Stage-1 prompt"}),
        "stage2_prompt": ParamSpec(type=str, widget="textarea", advanced=True,
                                   label={"zh": "阶段二 prompt", "en": "Stage-2 prompt"}),
    },
    title={"zh": "Augur 价格行为 agent", "en": "Augur PA Agent"},
    description={"zh": "两阶段价格行为决策", "en": "Two-stage price-action decision"}, icon="🔮",
    # ema/atr 必连：双双悬空时 preflight 会以「指标预热不足」永久拒棒——
    # 合法接线不该能把节点砖死（同 context_bars<20 一类陷阱）。原作在内部
    # 自算指标，结构上不存在这个状态；我们在契约层拦住。
    optional_inputs={"lessons"},
    # 资产依赖：24 个 PA 知识/prompt 文件——编译期逐文件 sha256 进 asset_manifest，
    # 随 report 落库，记录的是「**编译那一刻磁盘上**是哪个版本的 prompt 包」。
    # 对本节点尤其要说清（审计 56）：persona_prompt / stage1_prompt / stage2_prompt
    # 三个参数一旦填了，setup 就不再读对应文件（见下方 setup），而清单照样记该文件
    # 的指纹；且 _load_prompt 是进程级 lru_cache，进程起跑后磁盘上的改动不会被本次
    # run 读到，清单却会记下改后的指纹。清单不承诺「决策读到的就是这些字节」。
    assets=("pa_prompts/*.txt",),
    # node_trace 信封（②）：kind=pa_two_stage 标记本节点为信封权威生产者；
    # stages 与 _announce 播报的阶段名一致（诊断/决策）。
    trace_kind="pa_two_stage",
    stages=("diagnosis", "decision"),
    # 预热（③）：PRE-AI 闸门要求 ≥20 根已收盘 K 线（BAR_COUNT_THRESHOLD）——
    # 此前节点站下、一个 token 都不花（「无 LLM 调用/交易」的强断言对本节点成立）。
    min_bars=BAR_COUNT_THRESHOLD,
    cost=CostAnnotation(
        llm_calls_per_bar=2,       # 阶段一诊断 + 阶段二决策
        # 完整契约要求 bar_by_bar_summary≥8 条 + 全部 reasoning 字段；
        # 2048 会截断（PA 对讯飞网关上限 65,536，台账有记）。
        max_tokens_per_call=8192,
        latency_class="llm",
        deterministic=False,       # 调 LLM → 非确定性（诚实注解）
    ),
)
class PAAgentNode:
    """PA_Agent 两阶段价格行为决策（诊断 → 路由 → 二元决策 + 未来预期）。"""

    # 每棒输入字符区间（⑥）：阶段一近似精确（表宽随价格位数在 narrow/wide 间），
    # 阶段二只能区间（嵌运行期模型输出）。真实下界 = 闸门短路棒（只花阶段一）。
    @classmethod
    def estimate_input_chars_per_bar(cls, params):
        d = estimate_input_chars_detail(dict(params or {}))
        return {"floor": d["stage1_floor"],
                "ceiling": d["stage1_ceiling"] + d["stage2_ceiling"]}

    def setup(self, params):
        self.stance = normalize_stance(params.get("stance", "conservative"))
        # 下限 = PRE-AI 闸门的 20 根阈值：更小的窗口会被自己的 preflight 永久拒绝。
        # 与编译期钩子共用同一个归一函数（⑥）——clamp 逻辑只有一份。
        self.context_bars = _normalize_context_bars(params)
        # 经验库开关默认关——1:1 对应 PA 的实际状态：入口在（experience/ 目录树 +
        # ExperienceReader），但库里只有 .gitkeep、无任何写入者，实践中从未注入过。
        self.use_experience = bool(params.get("use_experience", False))
        # 同款镜像：程序预填充提示块只在 optimized 模式注入；PA 出厂永远 original
        # （analysis_mode 字段在其 settings 里不存在，getattr 永远走默认）。
        self.analysis_mode = str(params.get("analysis_mode", "original") or "original").strip().lower()
        # PA「当前分析目标」块需要品种/周期（frame 层没有）。空串 = 未显式指定，
        # on_bar 时经 _target 走 ctx.run_info 回退（tier-2 ①a）。
        self.symbol = str(params.get("symbol", "") or "")
        self.timeframe = str(params.get("timeframe", "") or "")
        # 覆盖点保留（供消融实验），默认严格按 PA_Agent 的装配清单载入。
        self.persona = str(params.get("persona_prompt")
                           or _load_prompt("提示词大纲_人设与思维方式.txt"))
        self.stage1_framework = str(params.get("stage1_prompt")
                                    or _load_prompt("市场诊断框架.txt"))
        self.stage2_tree = str(params.get("stage2_prompt")
                               or _load_prompt("二元决策.txt"))
        self._recent: list[dict] = []

    def _target(self, ctx):
        """品种/周期消费优先级：params 显式覆盖 > ctx.run_info > 兜底。

        params 优先是**承重**的：A/B harness 的字节级 prompt parity 证明与
        layout 测试全靠显式参数钉住 prompt 字节（test_run_info 有优先级锁）。"""
        ri = getattr(ctx, "run_info", None)
        symbol = (self.symbol
                  or (str(ri.inst) if ri is not None and ri.inst else "")
                  or "UNKNOWN")
        timeframe = (self.timeframe
                     or (str(ri.bar) if ri is not None and ri.bar else ""))
        return symbol, timeframe

    def _prompt_loader(self, name: str) -> str:
        """装配器的文件加载钩子：三个可覆盖文件走节点参数，其余读 pa_prompts。"""
        if name == "提示词大纲_人设与思维方式.txt":
            return self.persona
        if name == "二元决策.txt":
            return self.stage2_tree
        if name == "市场诊断框架.txt":
            return self.stage1_framework
        return _load_prompt(name)

    # ---- helpers ----
    def _hold(self, reason, payload, validation=None):
        return {"signal": {
            "side": "hold", "qty": 0.0, "stop": None, "reason": reason,
            "rationale": reason, "confidence": 0.0, "citations": [],
            "node_trace": envelope("pa_two_stage", validation, payload),
        }}

    def _announce(self, ctx, stage, ts, **extra):
        """告诉观察者"我正在做哪一阶段"——两次 LLM 调用合计 ~30s，期间 engine.step
        完全阻塞、live 会话一个事件都不发。没有这个钩子，UI 会静止半分钟。

        闸门短路时阶段二依然要播报（PA_Agent 照发 Stage2Started/Stage2Done），
        只是带上 short_circuited=True 说明它由程序合成、没有问模型。"""
        progress = getattr(ctx, "progress", None)
        if progress is None:
            return                                   # 回测路径：无观察者，无需广播
        try:
            progress({"node_id": getattr(self, "node_id", "pa_agent"),
                      "stage": stage, "ts": ts, **extra})
        except Exception:                            # 推送失败绝不能杀掉决策
            pass

    def _ask(self, ctx, system, user, *, stage, ts):
        self._announce(ctx, stage, ts)
        messages = [{"role": "system", "content": system},
                    {"role": "user", "content": user}]
        response = ctx.llm.chat(messages, temperature=0.2, max_tokens=8192)
        if ctx.audit is not None:
            ctx.audit.record(
                tool=f"pa_agent:{stage}",
                params={"node": getattr(self, "node_id", "pa_agent"), "stage": stage},
                data_max_ts=ts,
                note=f"pa_agent {stage} turn")
        # 修复流水线（pa_validation）：围栏/全角引号/截断补齐；阶段一截断 → gate=unknown
        # → 下游短路站下。返回 (obj, meta)，meta 挂 pa_trace 供 UI 显示「为什么 hold」。
        return parse_model_json(
            _content(response),
            stage="stage1" if stage == "diagnosis" else "stage2")

    def _stage1(self, ctx, ts, frame=None):
        # 版式与契约全量走 PA 装配器（pa_prompt_assembler，第五轮移植）。
        # optimized 模式注入程序预填充提示；original（出厂默认）不注入——模型独立推理。
        prefill = ""
        if self.analysis_mode == "optimized" and frame is not None:
            prefill = _render_program_prefill_hint(frame)
        symbol, timeframe = self._target(ctx)
        msgs = build_stage1_messages(
            frame, symbol, timeframe,
            analysis_mode=self.analysis_mode, prefill_hint=prefill,
            loader=self._prompt_loader)
        return self._ask(ctx, msgs[0]["content"], msgs[1]["content"],
                         stage="diagnosis", ts=ts)

    def _stage2(self, ctx, diagnosis, ts, frame, lessons=None):
        # 阶段二独立 API 轮（PA build_stage2_continuation）：阶段一结论经白名单
        # JSON 交接；经验库仅在 use_experience=true 且 lessons 非空时进 parts。
        experience_entries = list(lessons) if (self.use_experience and lessons) else []
        msgs = build_stage2_messages(
            frame, diagnosis,
            strategy_files=route_strategy_files(diagnosis),
            experience_entries=experience_entries,
            decision_stance=self.stance,
            # 与 PA 出厂默认（False）的刻意分歧：Agent Desk 的未来预期卡
            # 依赖这两个预测块——台账有记。
            enable_next_bar_prediction=True,
            previous_record=None,
            loader=self._prompt_loader)
        return self._ask(ctx, msgs[0]["content"], msgs[1]["content"],
                         stage="decision", ts=ts)

    def _build_signal(self, diagnosis, stage2, validation=None):
        decision = stage2.get("decision") if isinstance(stage2, dict) else None
        if not isinstance(decision, dict):
            decision = dict(_WAIT_DECISION_TEMPLATE)
        s2 = stage2 if isinstance(stage2, dict) else {}
        pa_trace = {
            "diagnosis": diagnosis,
            "decision": decision,
            "diagnosis_summary": s2.get("diagnosis_summary"),
            "decision_trace": s2.get("decision_trace"),
            "terminal": s2.get("terminal"),
            "gate_shortcircuited": bool(s2.get("gate_shortcircuited", False)),
            "next_bar_prediction": s2.get("next_bar_prediction"),
            "next_cycle_prediction": s2.get("next_cycle_prediction"),
            "strategy_files": route_strategy_files(diagnosis),
        }
        order_type = decision.get("order_type")
        direction = decision.get("order_direction")
        side = {"做多": "long", "做空": "short"}.get(direction, "hold")
        if order_type not in _TRADE_ORDER_TYPES:
            side = "hold"

        stop = None
        if side in ("long", "short"):
            raw_stop = decision.get("stop_loss_price")
            if _is_finite_number(raw_stop):     # bool/NaN/字符串都不算数
                stop = float(raw_stop)
            else:
                # 防御兜底：normalize_stage2_output 已把缺价/坏价的下单改成拒单；
                # 这里绝不合成模型没授权的止损——那是伪造，不是修复。
                side = "hold"

        try:
            confidence = float(decision.get("trade_confidence", 0)) / 100.0
        except (TypeError, ValueError):
            confidence = 0.0
        rationale = str(decision.get("reasoning", ""))
        return {"signal": {
            "side": side, "qty": 0.0, "stop": stop, "reason": rationale,
            "rationale": rationale, "confidence": max(0.0, min(1.0, confidence)),
            "citations": [],
            "node_trace": envelope("pa_two_stage", validation, pa_trace),
        }}

    def on_bar(self, ctx, inputs):
        candle = inputs["candle"]
        ema = inputs.get("ema")
        atr = inputs.get("atr")
        ts = int(candle["ts"])
        self._recent.append({
            "ts": ts, "open": float(candle["open"]), "high": float(candle["high"]),
            "low": float(candle["low"]), "close": float(candle["close"]),
            "volume": float(candle.get("volume", 0.0)),
            "ema": ema, "atr": atr,
        })
        self._recent = self._recent[-self.context_bars:]

        # 预热播种棒（实时会话启动灌入的历史）：只积累上下文，不调模型、
        # 不播报阶段。reasoning 必须如实——这里没有任何"模型输出"可言。
        # 必须先于 ctx.llm None 检查——预热棒不发起任何调用，不该要求 LLM
        # 已绑定（与 committee/llm_analyst 的 warmup 优先契约对齐；events.py
        # 的"调 ctx.llm 前先问"契约要求未调用的路径不得强制 LLM 存在）。
        if is_warmup(ctx):
            decision = dict(_WAIT_DECISION_TEMPLATE)
            decision["reasoning"] = "预热播种中：程序灌入历史 K 线积累上下文，未调用模型。"
            return self._hold(
                f"warmup: 预热播种第 {len(self._recent)} 根历史 K 线，未调用模型。",
                {"diagnosis": None, "decision": decision,
                 "error": "warmup",
                 "warmup": {"bars_seen": len(self._recent),
                            "bars_required": BAR_COUNT_THRESHOLD}})

        if ctx.llm is None:
            raise RuntimeError(
                "no LLM client bound; run via the service or pass llm= to run_backtest")

        # PRE-AI 数据闸门（PA two_stage.py:387，在任何模型调用之前）：
        # K线<20根/坏OHLC/指标全NaN → 拒掉这根棒，一个 token 都不花。
        frame = frame_from_recent(self._recent)
        preflight = check_preflight_data(frame)
        if not preflight.ok:
            # reasoning 必须如实：此路径未调模型，不存在"输出无法解析"。
            decision = dict(_WAIT_DECISION_TEMPLATE)
            decision["reasoning"] = f"数据闸门未通过（{preflight.reason}），未调用模型，程序合成观望。"
            return self._hold(
                f"preflight: {preflight.reason}",
                {"diagnosis": None, "decision": decision,
                 "error": "preflight",
                 "preflight": {"failed_check": preflight.failed_check,
                               "message": preflight.reason,
                               "bars_seen": len(frame.bars),
                               "bars_required": BAR_COUNT_THRESHOLD}})   # 未调模型 → 无 validation

        # 阶段一：市场诊断
        diagnosis, v1 = self._stage1(ctx, ts, frame)
        if not isinstance(diagnosis, dict) or "cycle_position" not in diagnosis:
            return self._hold("stage1 diagnosis parse failed",
                              {"diagnosis": None, "decision": dict(_WAIT_DECISION_TEMPLATE),
                               "error": "diagnosis"}, validation=v1)

        # 程序权威层（PA normalize_stage1 内、策略路由之前）：程序填 §1.1/§1.3/
        # §2.3/§2.4/§2.5、覆盖 direction、仲裁 node_overrides、合并 gate_trace。
        # 之后的 route_strategy_files 用的是程序裁定的 direction。
        DecisionNodeEngine.apply_stage1(diagnosis, frame)

        # 门控短路：**只看 gate_result**（PA_Agent two_stage.py:648）。
        # cycle_position=extreme_tr 本身不短路——gate_result=proceed 时阶段二照常
        # 发起模型调用，只是 route_strategy_files 返回 [] 而已。
        # 短路时阶段二**结果照常产出**（程序合成），并照常播报 Stage2Started/Done，
        # 被跳过的只是那一次模型请求。
        gate = str(diagnosis.get("gate_result", "proceed")).lower()
        if gate in _WAIT_GATES:
            self._announce(ctx, "decision", ts, short_circuited=True)
            wait = build_stage2_gate_wait_response(diagnosis)
            # 阶段一的修复记录必须跟到 trace——「程序修过的诊断导致站下」和
            # 「模型自己说等待」在审计上是两回事。
            validation = {"category": v1["category"],
                          "repairs": [f"stage1:{r}" for r in v1["repairs"]],
                          "aliases": [], "coercions": [], "violations": []}
            return self._build_signal(diagnosis, wait, validation)

        # 阶段二：二元决策
        stage2, v2 = self._stage2(ctx, diagnosis, ts, frame,
                                  lessons=inputs.get("lessons"))
        if not isinstance(stage2, dict) or "decision" not in stage2:
            return self._hold("stage2 decision parse failed",
                              {"diagnosis": diagnosis, "decision": dict(_WAIT_DECISION_TEMPLATE),
                               "error": "decision"}, validation=v2)

        # 归一 + 铁律（pa_validation）：别名滑笔照常成交；trace/terminal 矛盾、
        # 下单缺三价 → 程序拒单。修复只往保守方向走，绝不替模型发明价格。
        norm = normalize_stage2_output(stage2)
        # 程序权威层（PA normalize_stage2 内）：填 §9.1-9.5、§11 下单方式路由
        # （周期位置裁定 order_type，模型选择仅在 §10.3=是 且三价齐全时保留）。
        DecisionNodeEngine.apply_stage2(stage2, frame, diagnosis)
        validation = {"category": norm["category"] or v2["category"],
                      "repairs": ([f"stage1:{r}" for r in v1["repairs"]]
                                  + [f"stage2:{r}" for r in v2["repairs"]]),
                      "aliases": norm["aliases"],
                      "coercions": norm["coercions"], "violations": norm["violations"]}
        return self._build_signal(diagnosis, stage2, validation)
