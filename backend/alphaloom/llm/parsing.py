# free signals: https://194-242-56-10.sslip.io/m/gh
"""通用 LLM JSON 解析流水线（平台层，第一梯队⑤）。

真实模型的输出不是干净 JSON：markdown 围栏、说明文字包裹、全角引号、
字符串里的花括号、未转义内嵌引号、分号当分隔符、max_tokens 截断。
这些修复与任何具体 agent 无关——原先作为 pa_validation 的内部实现，
现下沉为平台层供所有 LLM 节点（llm_analyst/committee/pa_agent…）共用。

修复只做**语法级**恢复，绝不发明业务字段值。错误分类沿用五分类中的通用两类：
  a — 语法错误（JSON 无效，修不回来）
  d — 纯文本（完全没有 JSON 结构）
（b/c/e 属于各 agent 自己的 schema/业务校验层。）

原文出处：PA_Agent json_validator.py:60-372 的逐字移植（见 pa_validation 演化史），
本模块是其中与 PA schema 无关的子集。
"""
from __future__ import annotations

import json
import re
from typing import Any

# ── markdown 围栏 ─────────────────────────────────────────────────────────────
_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL)
_TRAILING_FENCE_RE = re.compile(r"\n?```\s*$")
_LEADING_FENCE_RE = re.compile(r"^```(?:json)?\s*\n?", re.IGNORECASE)


def _extract_outer_json_object(text: str) -> str:
    """取第一个顶层 {...} 对象，忽略其后的说明文字/围栏。**字符串感知**——
    rationale 里的花括号不会数错深度（裸 brace 计数器的经典死穴）。"""
    start = text.find("{")
    if start < 0:
        return text.strip()

    depth = 0
    in_string = False
    escape = False
    for i in range(start, len(text)):
        ch = text[i]
        if in_string:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start : i + 1]
    return text[start:].strip()


def _strip_fences(text: str) -> str:
    """剥围栏 + 清洗非标准 Unicode 引号/控制字符 + 引号与分号修复。"""
    t = text.strip()
    if not t:
        return t

    _SMART_QUOTE_MAP = {
        "“": '"',   # 全角左双引号
        "”": '"',   # 全角右双引号
        "‘": "'",   # 全角左单引号
        "’": "'",   # 全角右单引号
        "–": "-",   # en-dash
        "—": "-",   # em-dash
    }
    for bad, good in _SMART_QUOTE_MAP.items():
        t = t.replace(bad, good)
    # 去掉除 \t \n \r 外的控制字符
    t = "".join(ch for ch in t if ch >= " " or ch in "\t\n\r")

    # 优先：正文任意位置的 ```json ... ``` 内嵌围栏（模型先说一段话再给围栏块）
    m_embedded = _FENCE_RE.search(t)
    if m_embedded:
        t = m_embedded.group(1).strip()
        return _repair_unescaped_quotes(_repair_semicolon_separator(_extract_outer_json_object(t)))

    if t.startswith("```"):
        m = _FENCE_RE.search(t)
        if m:
            t = m.group(1).strip()
        else:
            t = _LEADING_FENCE_RE.sub("", t, count=1).strip()

    # 常见滑笔：裸 JSON + 仅收尾 ```
    t = _TRAILING_FENCE_RE.sub("", t).strip()

    return _repair_unescaped_quotes(_repair_semicolon_separator(_extract_outer_json_object(t)))


def _escape_control_chars_in_json_strings(text: str) -> str:
    """转义 JSON 字符串字面量内部的裸换行/制表/控制字符。"""
    out: list[str] = []
    in_string = False
    escape = False
    for ch in text:
        if not in_string:
            if ch == '"':
                in_string = True
            out.append(ch)
            continue
        if escape:
            escape = False
            out.append(ch)
            continue
        if ch == "\\":
            escape = True
            out.append(ch)
            continue
        if ch == '"':
            in_string = False
            out.append(ch)
            continue
        if ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        elif ch < " ":
            continue
        else:
            out.append(ch)
    return "".join(out)


# ── 未转义引号修复 ────────────────────────────────────────────────────────────
_STRING_END_CHARS = frozenset(",:}]")


def _repair_unescaped_quotes(text: str) -> str:
    """转义字符串值内部未加反斜杠的 ``"``。

    前瞻启发式：一个引号只有在其后第一个非空白字符是结构字符
    （``,`` ``:`` ``}`` ``]`` 或 EOF）时才算字符串结束。"""
    out: list[str] = []
    in_string = False
    escape = False
    i = 0
    n = len(text)

    while i < n:
        ch = text[i]
        if not in_string:
            if ch == '"':
                in_string = True
            out.append(ch)
            i += 1
            continue

        if escape:
            escape = False
            out.append(ch)
            i += 1
            continue
        if ch == "\\":
            escape = True
            out.append(ch)
            i += 1
            continue
        if ch == '"':
            j = i + 1
            while j < n and text[j] in " \t\r\n":
                j += 1
            if j >= n or text[j] in _STRING_END_CHARS:
                in_string = False
                out.append(ch)
            else:
                out.append('\\"')
            i += 1
            continue

        out.append(ch)
        i += 1

    return "".join(out)


def _repair_semicolon_separator(text: str) -> str:
    """把字符串外误当字段分隔符的 ``;`` 换回 ``,``。"""
    out: list[str] = []
    in_string = False
    escape = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_string:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            out.append(ch)
            i += 1
            continue
        if ch == '"':
            in_string = True
            out.append(ch)
            i += 1
            continue
        if ch == ";":
            j = i + 1
            while j < n and text[j] in " \t\r\n":
                j += 1
            if j < n and text[j] in ('"', '}', ']'):
                out.append(",")
                i += 1
                continue
        out.append(ch)
        i += 1
    return "".join(out)


# ── 截断修复 ─────────────────────────────────────────────────────────────────
def _balance_json_brackets(text: str) -> str:
    """补齐字符串外未闭合的 ``{`` / ``[``（max_tokens 截断的常见后果）。"""
    stack: list[str] = []
    in_string = False
    escape = False
    for ch in text:
        if in_string:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
            continue
        if ch == "{":
            stack.append("{")
        elif ch == "[":
            stack.append("[")
        elif ch == "}" and stack and stack[-1] == "{":
            stack.pop()
        elif ch == "]" and stack and stack[-1] == "[":
            stack.pop()
    closers = "".join("]" if opener == "[" else "}" for opener in reversed(stack))
    return text + closers


def parse_llm_json(text: str) -> tuple[dict | None, dict]:
    """把模型原文变成 dict；失败时给出错误类别。

    返回 (obj, meta)。meta = {"category": None|"a"|"d", "repairs": [...]}——
    category=None 表示成功；repairs 记录动用过哪些修复，供 trace/审计。
    修复只往语法方向走，绝不发明字段值。"""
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
            balanced = _balance_json_brackets(escaped.rstrip())
            if balanced != escaped.rstrip():
                try:
                    obj = json.loads(balanced)
                    meta["repairs"].append("truncation_balanced")
                except json.JSONDecodeError:
                    obj = None

    if not isinstance(obj, dict):
        meta["category"] = "a"
        return None, meta
    return obj, meta
