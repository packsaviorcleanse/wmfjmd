# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""模型输出校验层（移植 PA_Agent json_validator.py + stage2_normalizer.py 的核心子集）。

修复前已实证的三个坏行为：
  1. 伪造止损假成交：模型给 限价单+null 止损，节点用 close∓atr*mult 造一个止损并真的下单；
  2. 别名静默 hold：order_direction="long"（非「做多」）被判 hold，下游无法区分「模型说等」；
  3. max_tokens 截断 → JSON 解析失败 → 静默 hold。

移植范围（约 400 行）：文本修复流水线（json_validator.py:103-372）、
别名表（stage2_normalizer.py:33-128）、五类错误分类 a-e、
不下单↔null 铁律（json_validator.py:702-733）、
trace/terminal 矛盾纠偏（stage2_normalizer.py:566-603）。
不移植：coherence_checks、预测 rescale、validate_with_retry（花 token，推迟）。
"""
import json

from alphaloom.nodes.pa_validation import (
    check_no_order_invariant,
    normalize_stage2_output,
    parse_model_json,
)


def _long_decision(**over):
    d = {
        "order_direction": "做多", "order_type": "突破单",
        "entry_price": 2010.5, "take_profit_price": 2050.0, "stop_loss_price": 1995.0,
        "reasoning": "顺势突破", "trade_confidence": 70,
    }
    d.update(over)
    return d


def _stage2(decision=None, terminal=None, trace=None):
    return {
        "decision": decision if decision is not None else _long_decision(),
        "terminal": terminal if terminal is not None else
            {"node_id": "11.2", "outcome": "trade", "label": "突破做多"},
        "decision_trace": trace if trace is not None else
            [{"node_id": "10.3", "answer": "是", "reason": "RR 达标"}],
    }


# ── parse_model_json：文本修复流水线 ─────────────────────────────────────────
def test_parse_plain_json_object():
    obj, meta = parse_model_json('{"a": 1}')
    assert obj == {"a": 1}
    assert meta["category"] is None


def test_parse_strips_markdown_fence():
    obj, _ = parse_model_json('```json\n{"a": 1}\n```')
    assert obj == {"a": 1}


def test_parse_finds_fenced_json_after_prose():
    text = '让我分析一下当前市场。\n\n```json\n{"cycle_position": "spike"}\n```\n以上。'
    obj, _ = parse_model_json(text)
    assert obj == {"cycle_position": "spike"}


def test_parse_ignores_trailing_prose_after_bare_object():
    obj, _ = parse_model_json('{"a": 1}\n\n补充说明：以上分析仅供参考。')
    assert obj == {"a": 1}


def test_parse_repairs_smart_quotes():
    # 模型偶发输出全角引号——直接 json.loads 必炸
    obj, _ = parse_model_json('{“a”: “b”}')
    assert obj == {"a": "b"}


def test_parse_repairs_semicolon_field_separator():
    obj, _ = parse_model_json('{"a": "x"; "b": 2}')
    assert obj == {"a": "x", "b": 2}


def test_parse_repairs_unescaped_inner_quotes():
    # reason 里嵌了未转义引号："他说"突破"有效"
    obj, _ = parse_model_json('{"reason": "该"突破"有效", "n": 1}')
    assert obj == {"reason": '该"突破"有效', "n": 1}


def test_parse_repairs_truncated_json_by_balancing_brackets():
    """max_tokens 截断（实测 2048 上限可复现）→ 补齐括号后照常解析。"""
    full = json.dumps(_stage2(), ensure_ascii=False)
    truncated = full[: full.rfind("]") + 1]   # 掐掉收尾的 }}，留下悬空的对象
    obj, meta = parse_model_json(truncated, stage="stage2")
    assert isinstance(obj, dict)
    assert obj["decision"]["order_type"] == "突破单"
    assert "truncation_balanced" in meta["repairs"]


def test_parse_stage1_truncation_injects_unknown_gate_tail():
    """阶段一在 gate_trace 前被截断 → 程序补最小闸门记录 + gate_result=unknown
    （json_validator.py:334-349）。unknown 会触发我们的 _WAIT_GATES 短路 → 稳妥站下。"""
    s1 = {"cycle_position": "spike", "direction": "bullish",
          "diagnosis_confidence": 60, "gate_result": "proceed"}
    full = json.dumps(s1, ensure_ascii=False)
    truncated = full[: full.rfind('"gate_result"')]      # 以逗号结尾的残句
    obj, meta = parse_model_json(truncated, stage="stage1")
    assert obj is not None
    assert obj["gate_result"] == "unknown"
    assert obj["cycle_position"] == "spike"


def test_parse_pure_prose_is_category_d():
    obj, meta = parse_model_json("市场目前极端震荡，建议观望。")
    assert obj is None
    assert meta["category"] == "d"


def test_parse_hopeless_syntax_is_category_a():
    obj, meta = parse_model_json('{"a": [}]]')
    assert obj is None
    assert meta["category"] == "a"


def test_parse_empty_text_is_category_d():
    obj, meta = parse_model_json("")
    assert obj is None
    assert meta["category"] == "d"


# ── 别名归一：英文/同义词滑笔 → schema 枚举 ──────────────────────────────────
def test_normalize_maps_english_order_aliases():
    out = _stage2(_long_decision(order_direction="long", order_type="limit"))
    meta = normalize_stage2_output(out)
    assert out["decision"]["order_direction"] == "做多"
    assert out["decision"]["order_type"] == "限价单"
    assert meta["aliases"]          # 记录了修复动作


def test_normalize_maps_no_order_aliases_to_buxiadan():
    for alias in ("no_order", "hold", "wait", "skip", "none"):
        out = _stage2(_long_decision(order_type=alias, order_direction=None,
                                     entry_price=None, take_profit_price=None,
                                     stop_loss_price=None),
                      terminal={"node_id": "6.3", "outcome": "wait", "label": "观望"})
        normalize_stage2_output(out)
        assert out["decision"]["order_type"] == "不下单", alias


def test_normalize_maps_terminal_outcome_aliases():
    out = _stage2(terminal={"node_id": "6.3", "outcome": "no_trade", "label": "x"},
                  decision=_long_decision(order_type="不下单", order_direction=None,
                                          entry_price=None, take_profit_price=None,
                                          stop_loss_price=None))
    normalize_stage2_output(out)
    assert out["terminal"]["outcome"] == "wait"


def test_normalize_maps_spaced_terminal_outcome_and_clears_priced_order():
    """复核抓到的 major：原作在查表前做 lower().replace(" ","_")
    （stage2_normalizer.py:332-333）——漏掉它，"no trade"（带空格）打不中别名表，
    带价格的矛盾单就逃过 wait/reject 纠偏活下来。"""
    out = _stage2(terminal={"node_id": "6.3", "outcome": "no trade", "label": "x"})
    normalize_stage2_output(out)
    assert out["terminal"]["outcome"] == "wait"
    assert out["decision"]["order_type"] == "不下单"       # 纠偏必须跟着触发
    assert out["decision"]["entry_price"] is None


def test_normalize_terminal_trade_alias_with_no_order_becomes_wait():
    """原作守卫（stage2_normalizer.py:334-337）：order_type=不下单 时，
    映射结果为 trade 的 outcome（execute/entry/甚至字面 trade）一律改 wait——
    否则留下「不下单 + terminal=trade」的自相矛盾。"""
    for outcome in ("execute", "entry", "trade"):
        out = _stage2(
            _long_decision(order_type="不下单", order_direction=None, entry_price=None,
                           take_profit_price=None, stop_loss_price=None),
            terminal={"node_id": "6.3", "outcome": outcome, "label": "x"})
        normalize_stage2_output(out)
        assert out["terminal"]["outcome"] == "wait", outcome


# ── 不下单 ↔ null 铁律（json_validator.py:702-733 逐字）─────────────────────
def test_invariant_flags_no_order_with_prices():
    out = _stage2(_long_decision(order_type="不下单"))
    violation = check_no_order_invariant(out)
    assert violation is not None
    assert "entry_price" in violation["fields"]
    assert "stop_loss_price" in violation["fields"]


def test_invariant_flags_trade_order_with_missing_prices():
    out = _stage2(_long_decision(stop_loss_price=None))
    violation = check_no_order_invariant(out)
    assert violation is not None
    assert violation["fields"] == ["stop_loss_price"]


def test_invariant_flags_non_numeric_and_non_finite_prices():
    """复核抓到的两条：isinstance(True,int) 为真 → bool 止损变 stop=1.0 真下单；
    字符串价格躲过 is None 检查 → trace 显示成交样而信号实为 hold。
    原作靠 jsonschema number/enum + 重试挡住这些（schemas.py:390）；
    无重试的移植把类型检查折进铁律：下单三价必须是有限实数、方向必须是 做多/做空。"""
    for bad_stop in (True, "1995.5", float("nan"), float("inf")):
        out = _stage2(_long_decision(stop_loss_price=bad_stop))
        violation = check_no_order_invariant(out)
        assert violation is not None, repr(bad_stop)
        assert "stop_loss_price" in violation["fields"], repr(bad_stop)

    out = _stage2(_long_decision(order_direction="sideways"))
    violation = check_no_order_invariant(out)
    assert violation is not None
    assert "order_direction" in violation["fields"]


def test_normalize_rejects_trade_order_with_string_prices():
    """字符串价格 → 和 null 止损同路：程序拒单，trace 与实际行为一致。"""
    out = _stage2(_long_decision(stop_loss_price="1995.5"))
    meta = normalize_stage2_output(out)
    assert out["decision"]["order_type"] == "不下单"
    assert out["terminal"]["outcome"] == "reject"
    assert meta["category"] == "c"


def test_invariant_flags_out_of_enum_order_type():
    """复核抓到的 major：枚举外的 order_type（如「止损单」）此前绕过铁律
    （只检查 不下单 和三种下单类型），随后被 route_order_method 的周期默认路径
    提拔成真下单类型——在一份 entry/tp 从未被校验的决策上开仓。
    原作靠 jsonschema 硬枚举+重试挡住（schemas.py:336-339）；无重试的移植
    必须把枚举检查也折进铁律。"""
    out = _stage2(_long_decision(order_type="止损单",
                                 entry_price=None, take_profit_price=None))
    violation = check_no_order_invariant(out)
    assert violation is not None
    assert "order_type" in violation["fields"]


def test_normalize_rejects_unknown_order_type_before_routing():
    """未知 order_type + terminal=trade + 10.3=是 → 程序拒单（不下单/reject/类别c），
    绝不能带着未校验的价格活到 §11 路由被提拔。"""
    out = _stage2(_long_decision(order_type="止损单",
                                 entry_price=None, take_profit_price=None))
    meta = normalize_stage2_output(out)
    assert out["decision"]["order_type"] == "不下单"
    assert out["decision"]["stop_loss_price"] is None
    assert out["terminal"]["outcome"] == "reject"
    assert meta["category"] == "c"


def test_invariant_passes_coherent_outputs():
    assert check_no_order_invariant(_stage2()) is None
    clean_wait = _stage2(
        _long_decision(order_type="不下单", order_direction=None, entry_price=None,
                       take_profit_price=None, stop_loss_price=None),
        terminal={"node_id": "6.3", "outcome": "wait", "label": "x"})
    assert check_no_order_invariant(clean_wait) is None


# ── normalize：铁律违规的自动纠偏（安全方向 = 拒单，绝不造价格）──────────────
def test_normalize_rejects_trade_order_missing_stop():
    """修复前的真 bug：限价单+null 止损会被凭空造一个止损并下单。
    修复后：程序拒单（不下单 + terminal=reject + 10.3=否 + 类别 c），绝不造价格。"""
    out = _stage2(_long_decision(order_type="限价单", stop_loss_price=None))
    meta = normalize_stage2_output(out)
    d = out["decision"]
    assert d["order_type"] == "不下单"
    assert d["entry_price"] is None and d["stop_loss_price"] is None
    assert d["order_direction"] is None
    assert out["terminal"]["outcome"] == "reject"
    assert out["terminal"]["node_id"] == "10.3"
    assert meta["category"] == "c"
    assert any("stop_loss_price" in v for v in meta["violations"])


def test_normalize_nulls_prices_when_no_order_carries_them():
    out = _stage2(_long_decision(order_type="不下单"),
                  terminal={"node_id": "6.3", "outcome": "wait", "label": "x"})
    meta = normalize_stage2_output(out)
    d = out["decision"]
    assert d["entry_price"] is None and d["stop_loss_price"] is None
    assert d["order_direction"] is None
    assert meta["coercions"]


# ── trace/terminal 矛盾纠偏（stage2_normalizer.py:566-603）──────────────────
def test_normalize_clears_decision_when_equation_failed():
    """10.3=否却带着下单价格 → 程序改 不下单（模型常见滑笔）。"""
    out = _stage2(trace=[{"node_id": "10.3", "answer": "否", "reason": "RR 不达标"}])
    meta = normalize_stage2_output(out)
    assert out["decision"]["order_type"] == "不下单"
    assert out["decision"]["entry_price"] is None
    assert any("10.3" in c for c in meta["coercions"])


def test_normalize_clears_decision_when_terminal_says_wait():
    out = _stage2(terminal={"node_id": "6.3", "outcome": "wait", "label": "x"})
    normalize_stage2_output(out)
    assert out["decision"]["order_type"] == "不下单"


def test_normalize_clears_decision_on_section14_violation():
    out = _stage2(trace=[
        {"node_id": "10.3", "answer": "是", "reason": "RR 达标"},
        {"node_id": "14.2", "answer": "是", "reason": "逆势追单，触犯禁止清单"},
    ])
    normalize_stage2_output(out)
    assert out["decision"]["order_type"] == "不下单"


def test_normalize_keeps_trade_when_section14_answer_is_scan_completed_slip():
    """§14 answer=是 但 reason 明说「未触犯」→ 是模型把「扫描完成」写成了「是」，
    不算触犯（stage2_normalizer.py:493-528 的安全舱口）。"""
    out = _stage2(trace=[
        {"node_id": "10.3", "answer": "是", "reason": "RR 达标"},
        {"node_id": "14", "answer": "是", "reason": "已扫描，未触犯任何禁止条款"},
    ])
    normalize_stage2_output(out)
    assert out["decision"]["order_type"] == "突破单"      # 保住交易


def test_clear_to_no_order_backfills_required_confidence_fields():
    """被强制清空时 trade_confidence 不能是 null（schema 要求）→ 回填 0 + 默认理由。"""
    out = _stage2(_long_decision(order_type="限价单", stop_loss_price=None,
                                 trade_confidence=None))
    normalize_stage2_output(out)
    assert out["decision"]["trade_confidence"] == 0
    assert out["decision"]["trade_confidence_reasoning"]
