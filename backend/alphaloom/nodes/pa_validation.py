# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""模型输出校验层（移植 PA_Agent json_validator.py + stage2_normalizer.py 核心子集）。

真实模型的输出不是干净 JSON：markdown 围栏、全角引号、未转义内嵌引号、分号当分隔符、
max_tokens 截断、英文枚举滑笔（long/limit/no_order）、以及最危险的——
**decision 与 trace/terminal 自相矛盾**（trace 判方程不通过却带着下单价格）。

移植原则：修复动作**只往保守方向走**——归一别名、补齐截断、拒掉缺字段的下单；
**绝不**替模型发明价格。下单三价+方向缺一 → 程序拒单（不下单 + terminal=reject），
而不是像修复前那样用 close∓atr*mult 凭空造一个模型从未授权的止损。

错误五分类（json_validator.py:1-9，逐字）：
  a — 语法错误（JSON 无效）
  b — 缺必填字段
  c — 非法值（枚举违规、类型不符、不下单却带价格 等）
  d — 纯文本（完全没有 JSON 结构）
  e — 服务商错误（配额/计费；不可重试）
本模块产出 a/c/d 三类；b/e 属于 schema 校验与传输层，不在本子集内。

不移植：coherence_checks 全套、预测值 rescale、validate_with_retry（花 token，推迟）。
来源：github.com/ZhaoSH980/PA_Agent @ pa_agent/ai/{json_validator,stage2_normalizer}.py。
"""
from __future__ import annotations

import json
import math
import re
from typing import Any, Literal

# ── 通用文本修复原语：已下沉为平台层（alphaloom/llm/parsing.py，第一梯队⑤）──
# 本模块只保留 PA 专属的部分：阶段一截断尾注入、五分类中的 b/c、schema 铁律。
from alphaloom.llm.parsing import (  # noqa: E402
    _balance_json_brackets,
    _escape_control_chars_in_json_strings,
    _extract_outer_json_object,  # noqa: F401  （历史公开名，测试/审计引用）
    _repair_semicolon_separator,  # noqa: F401
    _repair_unescaped_quotes,  # noqa: F401
    _strip_fences,
)


def _inject_stage1_missing_tail(text: str) -> str:
    """阶段一 JSON 在 gate_trace 前被截断时补最小闸门记录 + gate_result=unknown。

    unknown 会触发下游 _WAIT_GATES 短路——截断的诊断绝不进阶段二。"""
    tail = text.rstrip()
    if not tail.endswith((",", "]", "}")):
        return text

    if not tail.endswith(","):
        tail += ","

    stub_trace = (
        '{"node_id":"AUTO","question":"输出是否在gate_trace前被截断？",'
        '"answer":"否","reason":"JSON在gate_trace前截断，程序已补全最小闸门记录",'
        '"bar_range":"K1"}'
    )
    tail += f'"gate_trace":[{stub_trace}],"gate_result":"unknown"'
    return _balance_json_brackets(tail)


def _try_repair_json_syntax(
    text: str,
    stage: Literal["stage1", "stage2"],
    *,
    allow_tail_inject: bool = False,
) -> str | None:
    """截断导致语法错误时返回修复后的 JSON 文本，否则 None。"""
    if not text.strip().startswith("{"):
        return None

    candidate = text.rstrip()
    if stage == "stage1" and allow_tail_inject:
        candidate = _inject_stage1_missing_tail(candidate)
    candidate = _balance_json_brackets(candidate)
    if candidate == text.rstrip():
        return None
    try:
        json.loads(candidate)
    except json.JSONDecodeError:
        return None
    return candidate


# ── 解析入口（AlphaLoom 接缝：组合上面的修复流水线）──────────────────────────
def parse_model_json(
    text: str,
    stage: Literal["stage1", "stage2"] = "stage2",
) -> tuple[dict | None, dict]:
    """把模型原文变成 dict；失败时给出错误类别。

    返回 (obj, meta)。meta = {"category": None|"a"|"d", "repairs": [...]}——
    category=None 表示成功；repairs 记录动用过哪些修复，挂到 pa_trace 供 UI/审计。"""
    meta: dict[str, Any] = {"category": None, "repairs": []}
    raw = text or ""
    cleaned = _strip_fences(raw)
    if not cleaned.startswith("{"):
        meta["category"] = "d"
        return None, meta
    if cleaned != raw.strip():
        meta["repairs"].append("text_normalized")

    obj: Any = None
    try:
        obj = json.loads(cleaned)
    except json.JSONDecodeError:
        escaped = _escape_control_chars_in_json_strings(cleaned)
        if escaped != cleaned:
            try:
                obj = json.loads(escaped)
                meta["repairs"].append("control_chars_escaped")
            except json.JSONDecodeError:
                obj = None
        if obj is None:
            repaired = _try_repair_json_syntax(
                escaped, stage, allow_tail_inject=(stage == "stage1"))
            if repaired is not None:
                obj = json.loads(repaired)
                meta["repairs"].append("truncation_balanced")

    if not isinstance(obj, dict):
        meta["category"] = "a"
        return None, meta
    return obj, meta


# ── 别名表（stage2_normalizer.py:33-128，逐字）───────────────────────────────
_ORDER_DIRECTION_ALIASES: dict[str, str] = {
    "bearish": "做空",
    "bullish": "做多",
    "short": "做空",
    "long": "做多",
    "sell": "做空",
    "buy": "做多",
    "空头": "做空",
    "多头": "做多",
    "做空": "做空",
    "做多": "做多",
}

_TERMINAL_OUTCOME_ALIASES: dict[str, str] = {
    "action": "trade",
    "execute": "trade",
    "execution": "trade",
    "place_order": "trade",
    "breakout_entry": "trade",
    "breakout": "trade",
    "limit_entry": "trade",
    "market_entry": "trade",
    "entry": "trade",
    "trade_entry": "trade",
    "no_trade": "wait",
    "no_order": "wait",
    "wait": "wait",
    "reject": "reject",
    "trade": "trade",
    "proceed": "proceed",
}

_TRADE_ORDER_TYPES = frozenset({"限价单", "突破单", "市价单"})

_ORDER_TYPE_ALIASES: dict[str, str] = {
    "no_order": "不下单",
    "notrade": "不下单",
    "no_trade": "不下单",
    "hold": "不下单",
    "skip": "不下单",
    "none": "不下单",
    "wait": "不下单",
    "limit": "限价单",
    "limit_order": "限价单",
    "breakout": "突破单",
    "breakout_order": "突破单",
    "market": "市价单",
    "market_order": "市价单",
}

_NO_ORDER_PRICE_FIELDS = (
    "order_direction",
    "entry_price",
    "take_profit_price",
    "stop_loss_price",
    "entry_basis_bar",
    "entry_basis_extreme",
    "entry_rule",
)


def _normalize_order_type_aliases(decision: dict[str, Any]) -> bool:
    """英文 order_type 滑笔（no_order/limit/…）→ schema 中文枚举（stage2_normalizer.py:196-207）。"""
    raw = str(decision.get("order_type", "") or "").strip()
    if not raw:
        return False
    key = raw.lower().replace(" ", "_").replace("-", "_")
    mapped = _ORDER_TYPE_ALIASES.get(key) or _ORDER_TYPE_ALIASES.get(raw.lower())
    if mapped and mapped != raw:
        decision["order_type"] = mapped
        return True
    return False


def _normalize_order_direction_aliases(decision: dict[str, Any]) -> bool:
    """long/short/buy/sell → 做多/做空。"""
    raw = decision.get("order_direction")
    if not isinstance(raw, str) or not raw.strip():
        return False
    key = raw.strip().lower()
    mapped = _ORDER_DIRECTION_ALIASES.get(key) or _ORDER_DIRECTION_ALIASES.get(raw.strip())
    if mapped and mapped != raw:
        decision["order_direction"] = mapped
        return True
    return False


def _normalize_terminal_outcome(terminal: dict[str, Any], order_type: Any = None) -> bool:
    """no_trade/execute/… → wait/trade/reject/proceed（stage2_normalizer.py:322-340）。

    查表键先 lower().replace(" ","_")——多词别名（"no trade"/"limit entry"…）必须打得中。
    守卫：order_type=不下单 时映射结果为 trade 的 outcome 一律改 wait，
    否则留下「不下单 + terminal=trade」的自相矛盾。"""
    raw = str(terminal.get("outcome", "") or "").strip()
    if not raw:
        return False
    mapped = _TERMINAL_OUTCOME_ALIASES.get(raw.lower().replace(" ", "_"))
    if mapped and order_type == "不下单" and mapped == "trade":
        mapped = "wait"
    if mapped and mapped != raw:
        terminal["outcome"] = mapped
        return True
    return False


# ── trace 查询与 §14 安全舱口（stage2_normalizer.py:482-528）─────────────────
def _trace_node_answer(trace: Any, node_id: str) -> str | None:
    if not isinstance(trace, list):
        return None
    for item in trace:
        if not isinstance(item, dict):
            continue
        if str(item.get("node_id", "")).strip() == node_id:
            return str(item.get("answer", "") or "").strip()
    return None


def _section14_violated(trace: Any) -> bool:
    """§14 只有 answer=是 **且** reason 未含否认短语时才算触犯。

    背景：§14 的问题是「是否触犯禁止行为清单？」，部分模型把「扫描完成（无违规）」
    误写成 answer=是。用 reason 里的否认短语（未触犯/未违反/通过 等）兜住这个滑笔。"""
    _DENIAL_PHRASES = ("未触犯", "未违反", "无触犯", "无违规", "通过扫描", "扫描通过", "无禁止", "未触发")
    if not isinstance(trace, list):
        return False
    for item in trace:
        if not isinstance(item, dict):
            continue
        nid = str(item.get("node_id", "")).strip()
        if not nid.startswith("14"):
            continue
        if str(item.get("answer", "")).strip() != "是":
            continue
        reason = str(item.get("reason", "") or "")
        if any(phrase in reason for phrase in _DENIAL_PHRASES):
            continue
        return True
    return False


# ── 不下单纠偏（stage2_normalizer.py:531-603）────────────────────────────────
def _clear_decision_to_no_order(decision: dict[str, Any]) -> None:
    decision["order_type"] = "不下单"
    for field in _NO_ORDER_PRICE_FIELDS:
        decision[field] = None
    decision["estimated_win_rate"] = None
    decision["estimated_win_rate_reasoning"] = None
    # schema 要求 trade_confidence 非 null——强制清空时回填合法默认值
    if decision.get("trade_confidence") is None:
        decision["trade_confidence"] = 0
    if not isinstance(decision.get("trade_confidence_reasoning"), str) or not decision["trade_confidence_reasoning"]:
        decision["trade_confidence_reasoning"] = "无入场计划，不存在交易信心"


def _set_trace_node_answer(
    trace: Any,
    node_id: str,
    answer: str,
    *,
    reason_suffix: str = "",
) -> None:
    if not isinstance(trace, list):
        return
    for item in trace:
        if not isinstance(item, dict):
            continue
        if str(item.get("node_id", "")).strip() != node_id:
            continue
        item["answer"] = answer
        if reason_suffix:
            base = str(item.get("reason", "") or "").strip()
            item["reason"] = f"{base}{reason_suffix}".strip()
        return


def _coerce_decision_no_order(out: dict[str, Any]) -> list[str]:
    """trace/terminal 拒绝交易却带着下单价格（模型常见滑笔）→ 清成不下单。

    返回触发原因列表（空 = 未纠偏）。逻辑逐字对应 stage2_normalizer.py:566-603，
    只是把原来的 bool+log 换成返回 triggers 供 pa_trace 记录。"""
    decision = out.get("decision")
    if not isinstance(decision, dict):
        return []
    _normalize_order_type_aliases(decision)

    terminal = out.get("terminal")
    outcome = (
        str(terminal.get("outcome", "")).strip()
        if isinstance(terminal, dict)
        else ""
    )
    order_type = decision.get("order_type")

    if order_type not in _TRADE_ORDER_TYPES:
        if outcome in ("wait", "reject") and order_type != "不下单":
            _clear_decision_to_no_order(decision)
            return [f"order_type={order_type!r}+terminal.outcome={outcome}"]
        return []

    trace = out.get("decision_trace")

    triggers: list[str] = []
    if _trace_node_answer(trace, "10.3") == "否":
        triggers.append("10.3=否")
    if outcome in ("wait", "reject"):
        triggers.append(f"terminal.outcome={outcome}")
    if _section14_violated(trace):
        triggers.append("§14触犯")

    if not triggers:
        return []

    _clear_decision_to_no_order(decision)
    return triggers


# ── 不下单 ↔ null 铁律（json_validator.py:702-733 + 类型加固）────────────────
def _is_finite_number(value: Any) -> bool:
    """真实的有限数：bool 不算（isinstance(True,int) 为真——那是 stop=1.0 假成交的来源），
    NaN/Infinity 不算（json.loads 默认放行裸 NaN 字面量）。"""
    return (isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value))


def check_no_order_invariant(obj: dict) -> dict | None:
    """显式执行「不下单 ↔ 全 null」铁律。违反时返回 {'fields','allowed'}，否则 None。

    不下单分支逐字对应 json_validator.py:702-733。下单分支比原作**更严**：
    原作在 jsonschema 层用 number 类型 + enum 拒掉 bool/字符串/坏方向再重试
    （schemas.py:390）；无重试的移植把这层类型检查折进铁律——
    三价必须是有限实数、方向必须是 做多/做空，缺一即违规。"""
    decision = obj.get("decision", {})
    if not isinstance(decision, dict):
        return None

    order_type = decision.get("order_type")
    price_fields = ["entry_price", "take_profit_price", "stop_loss_price", "order_direction"]

    if order_type == "不下单":
        violated = [f for f in price_fields if decision.get(f) is not None]
        if violated:
            return {
                "fields": violated,
                "allowed": {f: [None] for f in violated},
            }
    elif order_type in ("限价单", "突破单", "市价单"):
        violated = [
            f for f in ("entry_price", "take_profit_price", "stop_loss_price")
            if not _is_finite_number(decision.get(f))
        ]
        if decision.get("order_direction") not in ("做多", "做空"):
            violated.append("order_direction")
        if violated:
            return {
                "fields": violated,
                "allowed": {
                    "entry_price": ["<finite number>"],
                    "take_profit_price": ["<finite number>"],
                    "stop_loss_price": ["<finite number>"],
                    "order_direction": ["做多", "做空"],
                },
            }
    else:
        # 枚举外的 order_type（如「止损单」「stop」）：原作靠 jsonschema 硬枚举
        # （schemas.py:336-339）+ 重试挡住；无重试的移植折进铁律。不拦的话它会
        # 绕过全部价格校验，再被 §11 周期路由提拔成真下单类型——在一份 entry/tp
        # 从未被校验的决策上开仓。
        return {
            "fields": ["order_type"],
            "allowed": {"order_type": ["限价单", "突破单", "市价单", "不下单"]},
        }
    return None


# ── 归一入口（AlphaLoom 接缝：别名 → 矛盾纠偏 → 铁律）────────────────────────
def normalize_stage2_output(out: dict[str, Any]) -> dict[str, Any]:
    """就地归一阶段二输出，返回校验元数据（挂 pa_trace 供 UI/审计）。

    meta = {"category": None|"c", "aliases": [...], "coercions": [...], "violations": [...]}。
    修复只往保守方向走：下单缺必需字段 → 拒单（terminal=reject + 10.3=否），绝不造价格。"""
    meta: dict[str, Any] = {"category": None, "aliases": [], "coercions": [], "violations": []}
    decision = out.get("decision")
    if not isinstance(decision, dict):
        return meta

    if _normalize_order_type_aliases(decision):
        meta["aliases"].append("order_type")
    if _normalize_order_direction_aliases(decision):
        meta["aliases"].append("order_direction")
    terminal = out.get("terminal")
    if isinstance(terminal, dict) and _normalize_terminal_outcome(
            terminal, decision.get("order_type")):
        meta["aliases"].append("terminal.outcome")

    meta["coercions"].extend(_coerce_decision_no_order(out))

    violation = check_no_order_invariant(out)
    if violation:
        meta["violations"].extend(violation["fields"])
        if decision.get("order_type") != "不下单":
            # 下单缺三价/方向、或 order_type 在枚举之外 → 程序拒单。
            # 这是本模块存在的第一理由：修复前缺止损会被凭空合成，
            # 枚举外类型会被 §11 路由提拔成真下单。
            meta["category"] = "c"
            _clear_decision_to_no_order(decision)
            _set_trace_node_answer(
                out.get("decision_trace"), "10.3", "否",
                reason_suffix=(
                    f"（程序校验：下单缺必需字段 {','.join(violation['fields'])}，"
                    "已改为不下单。）"))
            if isinstance(terminal, dict):
                terminal["outcome"] = "reject"
                terminal["node_id"] = "10.3"
            meta["coercions"].append("trade_order_missing_fields→不下单")
        else:
            # 不下单却带价格 → 置 null（往保守一侧收敛）
            _clear_decision_to_no_order(decision)
            meta["coercions"].append("no_order_prices→null")
    return meta
