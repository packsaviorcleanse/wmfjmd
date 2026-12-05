# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""通用 LLM JSON 解析流水线（alphaloom/llm/parsing.py）。

第一梯队⑤：把 pa_validation 里与 PA 无关的文本修复原语下沉为平台层——
围栏剥离、全角引号清洗、字符串感知的对象提取、未转义引号/分号修复、
截断括号补齐、错误分类（a=语法 / d=纯文本）。llm_analyst/committee 换用后
免费获得同等加固（此前的裸 brace 计数器连字符串里的花括号都会数错）。
"""
import json

from alphaloom.llm.parsing import parse_llm_json


def test_plain_object():
    obj, meta = parse_llm_json('{"side": "long"}')
    assert obj == {"side": "long"}
    assert meta["category"] is None and meta["repairs"] == []


def test_brace_inside_string_value():
    """裸 brace 计数器的经典死穴：rationale 里出现 { } 会数错深度。"""
    obj, _ = parse_llm_json('{"rationale": "risk {elevated} today", "side": "long"}')
    assert obj == {"rationale": "risk {elevated} today", "side": "long"}


def test_markdown_fence_and_prose_wrapper():
    obj, meta = parse_llm_json('分析如下。\n```json\n{"side": "short"}\n```\n以上。')
    assert obj == {"side": "short"}
    assert "text_normalized" in meta["repairs"]


def test_smart_quotes_and_semicolon_repair():
    obj, _ = parse_llm_json('{“side”: “hold”; “confidence”: 0.5}')
    assert obj == {"side": "hold", "confidence": 0.5}


def test_unescaped_inner_quote_repair():
    obj, _ = parse_llm_json('{"rationale": "突破"假信号"居多", "side": "hold"}')
    assert obj == {"rationale": '突破"假信号"居多', "side": "hold"}


def test_truncated_json_balanced():
    full = json.dumps({"side": "long", "nested": {"a": [1, 2]}})
    obj, meta = parse_llm_json(full[: full.rfind("]") + 1])
    assert obj["side"] == "long"
    assert "truncation_balanced" in meta["repairs"]


def test_pure_prose_is_category_d():
    obj, meta = parse_llm_json("市场震荡，建议观望。")
    assert obj is None and meta["category"] == "d"


def test_hopeless_syntax_is_category_a():
    obj, meta = parse_llm_json('{"a": [}]]')
    assert obj is None and meta["category"] == "a"


def test_pa_validation_reuses_the_shared_primitives():
    """pa_validation 的 parse_model_json 必须构建在共享原语之上（不再自带拷贝）。"""
    import alphaloom.llm.parsing as parsing
    import alphaloom.nodes.pa_validation as pv
    assert pv._strip_fences is parsing._strip_fences
    assert pv._balance_json_brackets is parsing._balance_json_brackets
