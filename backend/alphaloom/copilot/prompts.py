"""Copilot 系统提示词构建（AlphaLoom D3 Task 6）。

`build_system_prompt(registry)` 动态从 REGISTRY 生成**全 NodeDef 目录**（每个节点的
类型/类别/输入引脚+类型/输出引脚+类型/参数契约），拼上 .loom JSON schema 说明，以及硬约束
"下单必须过 RiskGate"——这是招牌卖点：即便 LLM 也造不出绕过风控的图，因为
``execute_order`` 的输入只吃 ``risk_stamped_signal``，而全宇宙唯一能产它的是 RiskGate。
编译器的类型系统就是合规官，绕风控的图会被 TYPE_MISMATCH 拦下并把 fix_hint 喂回 LLM。

**参数契约（sub-project A 的 ParamSpec 进目录）**：每个节点的参数不再是裸名字清单
（``params=[period]``——LLM 只能瞎猜值），而是逐参数一行的完整契约：

    name:type[=default] [min..max] {allowed|values} required advanced  # Label: help

编译器（``graph/compiler.validate_params``）对内置节点强制 required / 闭区间 min-max /
封闭 choices / 未知参数名，所以这份记号与真实拒绝规则逐条对应——LLM 读得到的约束就是
编译器会拦的约束。渲染必须**确定性**（节点按 type 排序、参数按名排序、LocalizedText
固定取英文）：录制回放的 key 嵌整份 request，目录一抖动就是全库 miss。
"""
from __future__ import annotations

import json
from typing import Any, Mapping

from alphaloom.graph.types import UNSET


def _format_pins(pins) -> str:
    """{'signal': PinType.SIGNAL} -> 'signal:signal, candle:candle'（类型取 .value）。"""
    if not pins:
        return "(none)"
    return ", ".join(f"{name}:{ptype.value}" for name, ptype in pins.items())


def _english(value: Any) -> str:
    """LocalizedText（str | {"zh":…, "en":…}）→ 目录用的英文串（目录本身是英文提示词）。"""
    if isinstance(value, dict):
        return str(value.get("en") or value.get("zh") or "").strip()
    return str(value or "").strip()


def _format_bound(value: float) -> str:
    """边界渲染：整数值不带 .0（``[0..1]`` 而非 ``[0.0..1.0]``），保持简短确定。"""
    number = float(value)
    return str(int(number)) if number.is_integer() else repr(number)


def _format_default(value: Any) -> str:
    """默认值按 JSON 字面量渲染——LLM 要往 .loom JSON 里抄它，且空串必须可见
    （``inst:str=""`` 而不是尾巴上一个看不见的等号）。"""
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True)
    except (TypeError, ValueError):
        return repr(value)


def _label_adds_nothing(name: str, label: str) -> bool:
    """label 只是参数名的人类拼写（period→"Period"、max_qty→"Max qty"）时不渲染——
    目录进每一次生成调用，这类同义重复纯属 token 膨胀。"""
    return label.lower().replace(" ", "_") == name.lower()


def _format_param(name: str, spec) -> str:
    """一个参数的契约行：``name:type[=default] [min..max] {a|b} required advanced  # Label: help``。

    advanced（专家覆盖项）只留契约、丢 help 正文：这类参数不该被 LLM 主动填，解释
    文字对生成没有帮助，只增大每次调用的目录体积。
    """
    type_name = getattr(spec.type, "__name__", None) or str(spec.type)
    out = f"{name}:{type_name}"
    if spec.default is not UNSET:
        out += f"={_format_default(spec.default)}"
    if spec.min is not None or spec.max is not None:
        low = "" if spec.min is None else _format_bound(spec.min)
        high = "" if spec.max is None else _format_bound(spec.max)
        out += f" [{low}..{high}]"
    if spec.choices:
        out += " {" + "|".join(str(c.value) for c in spec.choices) + "}"
    if spec.unit:
        out += f" unit={spec.unit}"
    if spec.required:
        out += " required"
    if spec.advanced:
        out += " advanced"

    label = _english(spec.label)
    if label and _label_adds_nothing(name, label):
        label = ""
    help_text = "" if spec.advanced else _english(spec.help)
    prose = ": ".join(part for part in (label, help_text) if part)
    if prose:
        out += f"  # {prose}"
    return out


def _format_node_line(node_def) -> str:
    """一个节点：一行头（引脚 + 类型 + 成本）+ 每参数一行契约（无参数则明说）。"""
    cost = node_def.cost
    lines = [
        f"- {node_def.type} [{node_def.category}] "
        f"inputs={{{_format_pins(node_def.inputs)}}} "
        f"outputs={{{_format_pins(node_def.outputs)}}} "
        f"llm_calls_per_bar={cost.llm_calls_per_bar}"
    ]
    params = node_def.params or {}
    if not params:
        lines.append("    (no params)")
    else:
        lines.extend(f"    {_format_param(k, params[k])}" for k in sorted(params))
    return "\n".join(lines)


def build_node_catalog(registry: Mapping[str, object]) -> str:
    """从 REGISTRY 动态生成节点清单（类型 + 引脚 + 类型 + **逐参数契约**）。

    确定性：节点按 type 排序、参数按名排序、LocalizedText 固定取英文（回放稳定）。
    """
    lines = [_format_node_line(registry[t]) for t in sorted(registry)]
    return "\n".join(lines)


# 参数契约记号的图例（每条都对应 graph/compiler.validate_params 的真实拒绝规则；
# 最后一条如实圈出强制范围——sandboxed 节点自报的 choices/min/max 编译期不受信）。
# **公开常量**：evolve 的变异算子提示也内嵌同一份目录，必须共享同一份图例
# （单一真源；那里 param_only 模式下参数越界会白烧一轮修复重试）。
CATALOG_LEGEND = """\
Each node is one line, followed by one indented line per parameter:
    name:type[=default] [min..max] {allowed|values} required advanced  # Label: help
- "=default" is the schema default — omit the param to accept it. No "=default"
  means there is none.
- "required" params MUST be set, or the compiler rejects the node (PARAM_INVALID).
- [min..max] bounds are INCLUSIVE; a blank side is unbounded.
- {a|b|c} is a closed set — any other value is rejected.
- "unit=<u>" names the unit the value is expressed in; it is not part of the value.
- "advanced" params are expert overrides; leave them out unless asked for.
- Param names not listed here are rejected. Never invent params.
- Ranges, closed sets and unknown-name rejection are enforced on built-in nodes;
  sandboxed (user-authored) nodes are trusted, so there they may only warn."""


_SCHEMA = """\
A .loom blueprint is a JSON object with this exact shape:
{
  "id": "<slug>",
  "name": "<human name>",
  "nodes": [{"id": "<unique>", "type": "<one of the catalog types>", "params": {...}}],
  "edges": [{"from": "<nodeId>.<outputPin>", "to": "<nodeId>.<inputPin>", "feedback": false}],
  "meta": {}
}
Every edge's "from" is a node's OUTPUT pin and "to" is a node's INPUT pin, written as
"nodeId.pinName". Types on the two ends of an edge MUST match exactly (see the catalog).
Set "feedback": true on exactly one intentional back-edge if you build a cycle."""


_RISK_CONSTRAINT = """\
HARD CONSTRAINT — orders must pass the RiskGate:
The execute_order node's "signal" input only accepts the type "risk_stamped_signal".
The ONLY node in the entire universe that produces "risk_stamped_signal" is the
risk_gate node (RiskGate). Therefore EVERY order-executing path MUST route the trading
signal through a risk_gate node before reaching execute_order. You CANNOT wire a plain
"signal" straight into execute_order — the compiler's type system is the compliance
officer and will reject it with a TYPE_MISMATCH error. Typical order path:
  ...decision(signal) -> position_sizer(signal->sized) -> risk_gate(signal->stamped)
  -> execute_order(signal)."""


_INSTRUCTIONS = """\
You translate a user's plain-language strategy description into a valid .loom blueprint.
Reply with ONLY the JSON object — no markdown fences, no prose before or after.
Use only node types from the catalog below. If a previous attempt failed to compile, you
will be given the compiler errors (with fix hints); fix exactly those and try again."""


def build_system_prompt(registry: Mapping[str, object]) -> str:
    """完整系统提示：指令 + 全节点目录（含参数契约 + 图例）+ loom schema + 风控硬约束。"""
    catalog = build_node_catalog(registry)
    return (
        f"{_INSTRUCTIONS}\n\n"
        f"NODE CATALOG (type [category] inputs/outputs/params):\n"
        f"{CATALOG_LEGEND}\n{catalog}\n\n"
        f"{_SCHEMA}\n\n"
        f"{_RISK_CONSTRAINT}\n"
    )


_EXPLAIN_SYSTEM = """\
You are a trading-systems tutor. Given a .loom blueprint JSON, explain in plain English
what the strategy does: the data it reads, the indicators, the decision logic, how risk is
enforced, and how orders are executed. Be concise (a short paragraph). Plain prose only."""

# 中文输出指令（追加在英文系统提示之后——内容要求不变，只换输出语言）。
# 英文分支的字节必须**逐字不动**（回放 key 嵌整份 request；见 tests/test_copilot.py
# 的冻结副本断言），所以中文只能是"追加一段"，绝不能改写上面那三行。
_EXPLAIN_ZH_SUFFIX = """\
请用中文回答：用简短的一段话解释这张蓝图在做什么（纯文字，不要分点、不要 markdown）。"""


def build_explain_messages(loom: dict, lang: str = "en") -> list[dict]:
    """explain 的消息。``lang="zh"`` 追加中文输出指令；``"en"``（默认）逐字沿用原提示。

    支持语言集的**单一真源是线上契约** ``api.schemas.CopilotExplainIn.lang``
    （``Literal["en", "zh"]``，未支持的值在入口就 422）；本函数对其他取值一律按
    英文渲染，不额外维护一份语言清单。
    """
    system = _EXPLAIN_SYSTEM
    if lang == "zh":
        system = f"{_EXPLAIN_SYSTEM}\n{_EXPLAIN_ZH_SUFFIX}"
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": json.dumps(loom, ensure_ascii=False, sort_keys=True)},
    ]


_OPTIMIZE_SYSTEM = """\
You improve a trading strategy. You are given the current .loom blueprint JSON and its
backtest report (summary metrics like num_trades, win_rate, total_return). Propose a
mutated blueprint that plausibly improves the metrics — tweak params, add/remove/rewire
nodes. When you tweak a param, stay INSIDE its declared [min..max] range and {choices}
from the catalog — out-of-range or off-menu values are rejected by the compiler
(PARAM_INVALID), which costs you a repair round. Keep the same .loom schema and obey the
HARD CONSTRAINT: orders must still pass a risk_gate before execute_order. Reply with
ONLY the mutated blueprint JSON object."""


def build_optimize_messages(loom: dict, report: dict, registry: Mapping[str, object]) -> list[dict]:
    catalog = build_node_catalog(registry)
    user = json.dumps(
        {"blueprint": loom, "backtest_report": report}, ensure_ascii=False, sort_keys=True)
    return [
        {"role": "system",
         "content": (f"{_OPTIMIZE_SYSTEM}\n\nNODE CATALOG:\n"
                     f"{CATALOG_LEGEND}\n{catalog}\n\n{_RISK_CONSTRAINT}")},
        {"role": "user", "content": user},
    ]
