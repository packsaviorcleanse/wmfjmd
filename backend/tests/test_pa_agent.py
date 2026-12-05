# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""pa_agent 节点测试（Phase 2：PA_Agent 1:1 复刻）。

Al Brooks 价格行为两阶段：阶段一市场诊断 → 策略路由 → 阶段二二元决策 + 未来预期。
一个节点内跑两阶段（同 committee 模式），富 trace 挂 signal.node_trace 信封（②）：{kind: pa_two_stage, validation, payload} 供前端/录制。
"""
import json

import pytest

import alphaloom.nodes  # noqa: F401 触发内置节点注册
from alphaloom.graph.model import NodeSpec
from alphaloom.nodes.pa_agent import route_strategy_files
from alphaloom.nodes.registry import create_instance, get_node_def
from alphaloom.runtime.context import RunContext, SimClock
from alphaloom.sandbox.audit import AuditLog


class _SequencedLLM:
    """按调用序返回 canned content（第 1 次阶段一诊断，第 2 次阶段二决策）。"""

    def __init__(self, contents):
        self._contents = list(contents)
        self.calls = []

    def chat(self, messages, tools=None, temperature=0.2, **params):
        idx = len(self.calls)
        self.calls.append({"messages": messages, "temperature": temperature, **params})
        content = self._contents[min(idx, len(self._contents) - 1)]
        return {"choices": [{"message": {"content": content}}]}


def _ctx(llm=None):
    ctx = RunContext(clock=SimClock(), run_id="t")
    ctx.llm = llm
    ctx.audit = AuditLog()
    return ctx


_CANDLE = {"ts": 0, "open": 2000, "high": 2015, "low": 1995, "close": 2010, "volume": 5}

_S1_PROCEED = {
    "cycle_position": "normal_channel", "alternative_cycle_position": None,
    "direction": "bullish", "diagnosis_confidence": 75, "market_phase": "stable",
    "detected_patterns": [], "key_signals": ["higher high", "pullback to ema"],
    "htf_context": "bullish channel", "entry_setup": "buy pullback",
    "strategy_files_needed": [], "gate_result": "proceed",
}
_S1_WAIT = {
    "cycle_position": "unknown", "direction": "neutral", "diagnosis_confidence": 20,
    "market_phase": "stable", "detected_patterns": [], "key_signals": [],
    "htf_context": "",
    "gate_trace": [{"node_id": "1.2", "question": "能否识别市场周期？", "answer": "否",
                    "reason": "结构混乱，无法定位周期频谱", "bar_range": "K8-K1"}],
    "gate_result": "wait",
}
_S2_LONG = {
    "decision": {
        "order_direction": "做多", "order_type": "突破单",
        "entry_price": 2010.5, "take_profit_price": 2050.0, "stop_loss_price": 1995.0,
        # 突破单锚点：无锚点时程序会按原作规则回退限价单（route_order_method）
        "entry_basis_bar": "K1", "entry_basis_extreme": "high",
        "entry_rule": "做多突破单=依据K线高点上方1跳动",
        "reasoning": "顺势通道回调后突破入场", "diagnosis_confidence": 75,
        "trade_confidence": 70, "estimated_win_rate": 55,
        "key_factors": ["HH+HL"], "watch_points": [], "risk_assessment": "低",
        "invalidation_condition": "跌破 1980",
    },
    "diagnosis_summary": {"cycle_position": "normal_channel", "direction": "bullish",
                          "key_signals": ["higher high"]},
    "decision_trace": [{"node_id": "10.3", "section": "交易者方程", "question": "方程是否通过？",
                        "answer": "是", "reason": "RR 2.5:1", "bar_range": "K1"}],
    "terminal": {"node_id": "11.2", "outcome": "trade", "label": "突破做多"},
    "next_bar_prediction": {"direction": "bullish",
                            "probabilities": {"bullish": 55, "bearish": 30, "neutral": 15},
                            "reasoning": "跟随强", "unpredictable": False,
                            "features_used": ["stage1_diagnosis"]},
    "next_cycle_prediction": {"cycle": "normal_channel", "direction": "bullish",
                              "probabilities": {"spike": 3, "micro_channel": 5,
                                                "tight_channel": 8, "normal_channel": 40,
                                                "broad_channel": 20, "trending_tr": 12,
                                                "trading_range": 8, "extreme_tr": 4},
                              "reasoning": "结构延续", "unpredictable": False,
                              "features_used": ["stage1_diagnosis"]},
}
_S2_NO_ORDER = {
    "decision": {
        "order_direction": None, "order_type": "不下单",
        "entry_price": None, "take_profit_price": None, "stop_loss_price": None,
        "reasoning": "区间中部无合格入场", "diagnosis_confidence": 60,
        "trade_confidence": 30, "estimated_win_rate": None,
        "key_factors": [], "watch_points": ["等待边界"], "risk_assessment": "观望",
    },
    "diagnosis_summary": {"cycle_position": "trading_range", "direction": "neutral",
                          "key_signals": []},
    "decision_trace": [{"node_id": "6.3", "section": "交易区间", "question": "是否在边界？",
                        "answer": "否", "reason": "价格在区间中部", "bar_range": "K40-K1"}],
    "terminal": {"node_id": "6.3", "outcome": "wait", "label": "区间中部不交易"},
    "next_bar_prediction": {"direction": "neutral",
                            "probabilities": {"bullish": 33, "bearish": 33, "neutral": 34},
                            "reasoning": "无方向", "unpredictable": False,
                            "features_used": ["stage1_diagnosis"]},
    "next_cycle_prediction": {"cycle": "trading_range", "direction": "neutral",
                              "probabilities": {"spike": 2, "micro_channel": 3,
                                                "tight_channel": 5, "normal_channel": 10,
                                                "broad_channel": 15, "trending_tr": 15,
                                                "trading_range": 45, "extreme_tr": 5},
                              "reasoning": "区间延续", "unpredictable": False,
                              "features_used": ["stage1_diagnosis"]},
}


def _warm_recent(n=19):
    """预热窗口（最老在前）：单边上行的多头趋势棒，EMA 上倾、ATR=6。

    PRE-AI 闸门要求 ≥20 根已收盘 K 线才肯花 token（PA check_preflight_data）——
    测试棒 _CANDLE 是第 20 根。走势与 _S1_PROCEED 的 bullish 诊断一致，
    程序方向投票也得出 bullish，不会反转 fixture 语义。"""
    bars = []
    for i in range(n):
        c = 1960.0 + 2 * i
        bars.append({"ts": i, "open": c - 5, "high": c + 1, "low": c - 6,
                     "close": c, "volume": 1.0, "ema": c - 2.0, "atr": 6.0})
    return bars


def _pa(params=None, *, warm=True):
    node = create_instance(NodeSpec("pa", "pa_agent", params or {}))
    if warm:
        node._recent = _warm_recent()
    return node


def test_pa_agent_two_stage_calls_and_maps_long_signal():
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    ctx = _ctx(llm)
    out = _pa().on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]

    assert len(llm.calls) == 2  # 阶段一 + 阶段二
    assert out["side"] == "long"
    assert out["stop"] == 1995.0
    assert out["qty"] == 0.0  # 交给下游 position_sizer
    trace = out["node_trace"]["payload"]
    assert trace["diagnosis"]["cycle_position"] == "normal_channel"
    assert trace["decision"]["order_type"] == "突破单"
    assert trace["next_bar_prediction"]["direction"] == "bullish"
    assert trace["next_cycle_prediction"]["cycle"] == "normal_channel"


def test_pa_agent_stage2_prompt_carries_stage1_diagnosis():
    """结构化交接：阶段二 user prompt 必须含阶段一诊断（cycle_position）。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    stage2_user = "".join(m["content"] for m in llm.calls[1]["messages"] if m["role"] == "user")
    assert "normal_channel" in stage2_user


def test_pa_agent_gate_wait_short_circuits_the_stage2_model_call():
    """阶段一 gate_result=wait → 跳过阶段二的**模型调用**（PA_Agent two_stage.py:648-683）。

    注意：PA_Agent 仍然照常产出 stage2_decision（程序合成的"不下单"），并照常发出
    Stage2Started/Stage2Done —— 被跳过的只是那一次 LLM 请求，不是"阶段二"本身。
    """
    llm = _SequencedLLM([json.dumps(_S1_WAIT)])
    ctx = _ctx(llm)
    out = _pa().on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert len(llm.calls) == 1                      # 只有阶段一那一次模型调用
    assert out["side"] == "hold"
    trace = out["node_trace"]["payload"]
    assert trace["decision"]["order_type"] == "不下单"   # 阶段二结果依然存在
    assert trace["terminal"]["outcome"] == "wait"


def test_pa_agent_runs_stage2_when_gate_proceeds_even_in_extreme_tr():
    """短路条件**只看 gate_result**，不看 cycle_position（PA_Agent two_stage.py:648）。

    extreme_tr + gate_result=proceed 时，PA_Agent 照常发起阶段二模型调用（此时策略路由
    返回 [] ，模型在没有 regime 知识的情况下自行决定）。此前本复刻额外用
    cycle_position ∈ {unknown, extreme_tr} 短路，是与原项目的真实分歧。
    """
    s1 = {**_S1_PROCEED, "cycle_position": "extreme_tr", "gate_result": "proceed"}
    llm = _SequencedLLM([json.dumps(s1), json.dumps(_S2_NO_ORDER)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]

    assert len(llm.calls) == 2                      # 阶段二真的跑了
    assert out["node_trace"]["payload"]["strategy_files"] == []  # extreme_tr 路由不加载任何策略文件
    assert out["side"] == "hold"


def test_pa_agent_gate_wait_response_is_derived_from_stage1_not_a_static_template():
    """移植 build_stage2_gate_wait_response（decision_tree.py:389）：合成的阶段二结果
    必须从阶段一派生——闸门停在哪个节点、沿用阶段一置信度、key_factors 取 key_signals。"""
    s1 = {
        **_S1_WAIT,
        "diagnosis_confidence": 22,
        "key_signals": ["重叠严重", "无方向"],
        "risk_warning": "铁丝网区域",
        "gate_trace": [{"node_id": "1.3", "question": "是否极端混乱？", "answer": "否",
                        "reason": "重叠度极高，方向感丧失", "bar_range": "K8-K1"}],
    }
    llm = _SequencedLLM([json.dumps(s1)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    dec = out["node_trace"]["payload"]["decision"]

    assert dec["order_type"] == "不下单"
    assert dec["order_direction"] is None
    assert dec["diagnosis_confidence"] == 22            # 沿用阶段一，而非硬编码 0
    assert dec["trade_confidence"] == 0
    assert dec["estimated_win_rate"] is None
    assert dec["key_factors"] == ["重叠严重", "无方向"]  # 取自 key_signals
    assert "1.3" in dec["reasoning"]                     # 闸门停在哪个节点
    assert "重叠度极高" in dec["reasoning"]              # 该节点的 reason
    assert dec["risk_assessment"] == "铁丝网区域"
    assert out["node_trace"]["payload"]["terminal"]["node_id"] == "1.3"
    assert out["node_trace"]["payload"]["terminal"]["outcome"] == "wait"
    summary = out["node_trace"]["payload"]["diagnosis_summary"]
    assert summary["cycle_position"] == "unknown"
    assert summary["key_signals"] == ["重叠严重", "无方向"]


# --------------------------------------------------------------------------- #
# Prompt 装配必须与 PA_Agent prompt_assembler.py:711-753 一致
# --------------------------------------------------------------------------- #
def _prompts(llm, idx):
    call = llm.calls[idx]
    sys_ = "".join(m["content"] for m in call["messages"] if m["role"] == "system")
    usr = "".join(m["content"] for m in call["messages"] if m["role"] == "user")
    return sys_, usr


def test_stage1_system_carries_persona_and_the_full_binary_decision_tree():
    """COMMON_SYSTEM_STAGE1_TXT_FILES = (提示词大纲, 二元决策) —— 阶段一 system 里必须有
    决策树（§0–§2 闸门子集就在其中；原项目也靠它做 prefix cache）。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    system, _ = _prompts(llm, 0)
    assert "价格行为分析师" in system          # 提示词大纲_人设与思维方式
    assert "# 交易二元决策树" in system        # 二元决策.txt —— 此前缺失


def test_stage1_user_carries_the_three_task_files():
    """STAGE1_TASK_PROMPT_TXT_FILES = (市场诊断框架, 文件16-K线信号识别, 逐棒分析检查单)"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 0)
    assert "市场诊断框架" in user or "第一层：周期频谱定位" in user
    assert "K线信号「字典」" in user           # 文件16 —— 此前缺失
    assert "# 逐棒分析检查单" in user          # 逐棒分析检查单 —— 此前缺失


def test_stage1_user_carries_the_deterministic_geometry_feature_table():
    """PA 在 K 线表之外再注入一张程序算出的几何特征表（prompt_assembler.py:1222），
    并规定 bar_type 以该表为准、模型不得覆盖（:250）。没有它，阶段一是在肉眼数形态。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 0)

    assert "几何特征" in user
    assert "序号 | 类型" in user and "近5突破" in user and "后续" in user
    assert "EMA20/ATR14 由程序" in user                 # 指标口径说明
    assert "bar_type" in user and "禁止覆盖" in user      # 权威性硬规则


def test_stage2_user_also_carries_the_geometry_table():
    """阶段二同样看到几何表：其输出契约要求 bar_type 沿用阶段一、不得重新推断。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert "序号 | 类型" in user


def test_geometry_table_bar_type_matches_the_pure_function():
    """prompt 里那一行的 bar_type 必须就是纯函数算出来的值——单一真源。"""
    from alphaloom.nodes.pa_features import compute_kline_geometry_features

    node = _pa()
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    # 一根大实体、收在顶部的阳线 → trend_bull
    candle = {"ts": 0, "open": 2000, "high": 2012, "low": 1998, "close": 2011, "volume": 5}
    node.on_bar(_ctx(llm), {"candle": candle, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 0)

    expected = compute_kline_geometry_features(
        [{"open": 2000, "high": 2012, "low": 1998, "close": 2011, "ema": 2005.0, "atr": 6.0}])[0]
    assert expected.bar_type == "trend_bull"
    assert "trend_bull" in user


def test_stage2_user_carries_the_base_files_before_routed_strategy():
    """STAGE2_BASE_PROMPT_TXT_FILES = (逐棒分析检查单, 文件16, 文件17-止损止盈仓位)"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert "# 逐棒分析检查单" in user
    assert "K线信号「字典」" in user
    assert "风控底线" in user                  # 文件17 —— 此前缺失（常驻加载）
    assert "上涨通道交易策略" in user or "通道" in user   # routed regime knowledge


def test_pa_agent_no_order_decision_maps_hold():
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_NO_ORDER)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    assert out["stop"] is None


def test_pa_agent_never_trades_on_a_stop_the_model_did_not_give():
    """真 bug 回归锁：模型给下单类型但 stop=null → 程序拒单，绝不合成止损。

    修复前：用 close∓atr_mult*atr 凭空造一个模型从未授权的止损并真的下单。
    PA 的铁律（json_validator.py:702-733）：下单三价+方向缺一即无效；
    无重试时安全方向只有拒单（不下单 + terminal=reject + 10.3=否）。"""
    s2 = json.loads(json.dumps(_S2_LONG))
    s2["decision"]["stop_loss_price"] = None
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(s2)])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    assert out["stop"] is None
    trace = out["node_trace"]["payload"]
    assert trace["decision"]["order_type"] == "不下单"
    assert trace["terminal"]["outcome"] == "reject"
    assert out["node_trace"]["validation"]["category"] == "c"   # 程序拒单 ≠ 模型说等待


def test_pa_agent_english_alias_order_still_trades():
    """别名滑笔回归锁：order_direction="long" / order_type="limit" → 照常成交。

    修复前被静默判 hold，下游无法区分「模型说等」和「我们没看懂」。"""
    s2 = json.loads(json.dumps(_S2_LONG))
    s2["decision"]["order_direction"] = "long"
    s2["decision"]["order_type"] = "limit"
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(s2)])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "long"
    assert out["stop"] == 1995.0
    assert out["node_trace"]["payload"]["decision"]["order_type"] == "限价单"


def test_pa_agent_truncated_stage2_json_is_repaired_and_trades():
    """max_tokens 截断（2048 上限实测可复现）→ 补齐括号后照常解析成交。"""
    full = json.dumps(_S2_LONG, ensure_ascii=False)
    truncated = full[: full.rfind("]") + 1]           # 掐掉收尾括号
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), truncated])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "long"
    assert "stage2:truncation_balanced" in out["node_trace"]["validation"]["repairs"]


def test_pa_agent_boolean_stop_is_program_rejected():
    """复核抓到的真分歧：isinstance(True,int) 为真 → "stop_loss_price": true
    会变成 stop=1.0 并真的下单（原作 jsonschema 会拒 bool，我们此前不会）。"""
    s2 = json.loads(json.dumps(_S2_LONG))
    s2["decision"]["stop_loss_price"] = True
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(s2)])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    assert out["stop"] is None
    assert out["node_trace"]["validation"]["category"] == "c"


def test_pa_agent_stage1_repairs_survive_on_gate_shortcircuit_path():
    """阶段一截断 → 程序补 gate_result=unknown → 短路站下。修复元数据必须
    跟到 node_trace.validation——这正是「程序修过的诊断」区别于「模型说等待」的证据。"""
    full = json.dumps(_S1_PROCEED, ensure_ascii=False)
    truncated = full[: full.rfind('"gate_result"')]    # 截在 gate_result 之前
    llm = _SequencedLLM([truncated])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert len(llm.calls) == 1                          # 短路：阶段二没问模型
    assert out["side"] == "hold"
    trace = out["node_trace"]["payload"]
    assert trace["gate_shortcircuited"] is True
    assert "stage1:truncation_balanced" in out["node_trace"]["validation"]["repairs"]


def test_pa_agent_stage1_repairs_survive_on_trade_path():
    """阶段一带围栏（修复后照常 proceed）→ 成交路径的 validation 也要带上阶段一修复。"""
    fenced_s1 = f"```json\n{json.dumps(_S1_PROCEED, ensure_ascii=False)}\n```"
    llm = _SequencedLLM([fenced_s1, json.dumps(_S2_LONG)])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "long"
    assert "stage1:text_normalized" in out["node_trace"]["validation"]["repairs"]


def test_pa_agent_stage2_prose_surfaces_error_category():
    """阶段二回纯文字（无 JSON）→ hold，且 node_trace.validation 记录类别 d——
    UI 能显示「为什么 hold」，不再和「模型说等待」混为一谈。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), "市场极端震荡，建议观望。"])
    out = _pa().on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    assert out["node_trace"]["validation"]["category"] == "d"


def test_pa_agent_stage2_prompt_injects_full_stance_guidance():
    """stance 参数必须注入完整分档指引（decision_stance.py:46-151），
    不是一句「决策倾向=conservative」——修复前两档 prompt 只差一个英文单词。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert "## 交易倾向（当前：保守 / conservative）" in user
    assert "40–59" in user                             # 保守档的置信度闸门
    assert "盈亏比上限 1.5:1" in user                  # 各档共同硬约束


def test_pa_agent_stance_param_actually_changes_the_prompt():
    """extreme 别名 → extreme_aggressive 档；两档 prompt 必须实质不同。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"stance": "extreme"}).on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert "极度激进 / extreme_aggressive" in user
    assert "25–40" in user
    assert "强制选定方向" in user


def test_pa_agent_preflight_rejects_short_window_without_spending_tokens():
    """PRE-AI 闸门：不足 20 根已收盘 K 线 → 站下，**零** LLM 调用（PA two_stage.py:387）。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    out = _pa(warm=False).on_bar(       # 冷节点：窗口里只有这 1 根
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert len(llm.calls) == 0
    assert out["side"] == "hold"
    pf = out["node_trace"]["payload"]["preflight"]
    assert pf["failed_check"] == "bar_count_lt_20"
    assert "20" in pf["message"]


def test_route_appends_spike_files_on_recent_spike_with_matching_direction():
    """路由的 trend_context 分支（PA router.py:101-106）：近端尖峰 + 方向一致 +
    cp≠spike → 追加尖峰策略文件（Brooks：近端尖峰是交易核心，即使周期是通道/区间）。"""
    diag = {"cycle_position": "normal_channel", "direction": "bullish",
            "trend_context": {"recent_spike": "bullish"}}
    files = route_strategy_files(diag)
    assert "极速上涨分析识别.txt" in files
    assert "极速上涨交易策略.txt" in files

    # 方向不一致 → 不追加
    diag_mismatch = {"cycle_position": "normal_channel", "direction": "bullish",
                     "trend_context": {"recent_spike": "bearish"}}
    assert "极速下跌分析识别.txt" not in route_strategy_files(diag_mismatch)

    # cp 本来就是 spike → 不重复追加（基础选择已含尖峰文件）
    diag_spike = {"cycle_position": "spike", "direction": "bullish",
                  "trend_context": {"recent_spike": "bullish"}}
    assert route_strategy_files(diag_spike).count("极速上涨分析识别.txt") == 1


def test_pa_agent_program_fills_trend_context():
    """apply_stage1 第 7 步（出厂即开）：trend_context 写进阶段一 JSON。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    tc = out["node_trace"]["payload"]["diagnosis"]["trend_context"]
    assert tc["trading_direction"] == "bullish"        # 跟随程序方向投票
    assert tc["relationship"] in ("aligned", "conflict", "neutral_background", "mixed")
    assert "with_trend_rule" in tc


def test_stage2_conflict_guidance_injected_only_on_conflict():
    """阶段二「新旧趋势冲突指导」块（prompt_assembler.py:1628-1648）：
    conflict=True 才注入；核心句——禁止仅因长程背景相反而判 gate=wait。"""
    from alphaloom.nodes.pa_agent import _render_trend_conflict_guidance
    no_conflict = {"trend_context": {"conflict": False}}
    assert _render_trend_conflict_guidance(no_conflict) == ""

    conflicted = {"trend_context": {
        "conflict": True, "background_direction": "bullish",
        "trading_direction": "bearish", "recent_spike": "bearish",
        "with_trend_rule": "近期或主要任一同向即顺势；当前做空顺近期"}}
    text = _render_trend_conflict_guidance(conflicted)
    assert "新旧趋势冲突指导" in text
    assert "禁止**仅因长程背景相反" in text or "禁止" in text
    assert "尖峰" in text                              # recent_spike 附加行


def test_pa_agent_prefill_hint_gated_by_analysis_mode():
    """程序预填充提示块（§1.1/§2.3/§2.4 判定 + node_overrides 邀请）在 PA 出厂
    状态从未注入（analysis_mode 字段不存在，永远 original）——镜像为参数，
    默认 original 不注入；optimized 注入。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 0)
    assert "程序预填充节点判断依据" not in user        # 出厂默认：不注入

    llm2 = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"analysis_mode": "optimized"}).on_bar(
        _ctx(llm2), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user2 = _prompts(llm2, 0)
    assert "程序预填充节点判断依据" in user2
    assert "node_overrides" in user2                   # 第③项：覆盖通道的说明原文
    assert "程序三窗口结构摘要" in user2
    assert "§1.1 为锁定节点不可覆盖" in user2


def test_pa_agent_unknown_order_type_is_rejected_not_promoted():
    """复核 major 的端到端回归锁：模型给「止损单」（枚举外）+ 仅有止损价 →
    必须程序拒单；此前会被 §11 周期路由提拔成限价单并真的下单（entry/tp 全 null）。"""
    s2 = json.loads(json.dumps(_S2_LONG))
    s2["decision"]["order_type"] = "止损单"
    s2["decision"]["entry_price"] = None
    s2["decision"]["take_profit_price"] = None
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(s2)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    trace = out["node_trace"]["payload"]
    assert trace["decision"]["order_type"] == "不下单"
    assert out["node_trace"]["validation"]["category"] == "c"
    assert not any(str(n.get("node_id", "")).startswith("11.")
                   for n in trace["decision_trace"])       # 没被 §11 提拔


def test_lessons_pin_is_texts_typed_so_miswiring_fails_at_compile():
    """第一梯队④：核查确认 ema.value→pa.lessons 此前能编译（同为 SERIES），
    默认参数下静默丢数据、开经验库则运行时炸引擎。lessons 两端改为 TEXTS 后，
    误接线在编译期就是 TYPE_MISMATCH——类型系统干它该干的活。"""
    from alphaloom.graph.compiler import compile_blueprint
    from alphaloom.graph.model import BlueprintSpec, EdgeSpec, _parse_ref

    nd = get_node_def("pa_agent")
    assert nd.inputs["lessons"].name == "TEXTS"
    exp = get_node_def("experience_retrieve")
    assert exp.outputs["lessons"].name == "TEXTS"

    def edge(src, dst):
        return EdgeSpec(_parse_ref(src), _parse_ref(dst))

    bp = BlueprintSpec(
        id="miswire", name="miswire",
        nodes=[NodeSpec("feed", "candle_feed", {}),
               NodeSpec("ema", "ema", {"period": 20}),
               NodeSpec("atr", "atr", {"period": 14}),
               NodeSpec("pa", "pa_agent", {})],
        edges=[edge("feed.out", "pa.candle"),
               edge("feed.out", "ema.candle"),
               edge("feed.out", "atr.candle"),
               edge("ema.value", "pa.ema"),
               edge("atr.value", "pa.atr"),
               edge("ema.value", "pa.lessons")],   # 数值序列 → 文本列表：必须编译失败
        meta={})
    r = compile_blueprint(bp)
    assert not r.ok
    assert any(e.code == "TYPE_MISMATCH" for e in r.errors)


def test_pa_agent_ema_atr_pins_are_required():
    """复核 minor：ema/atr 双双悬空是合法接线，但 preflight 会以「指标预热不足」
    永久拒棒——同 context_bars<20 一类的自砖陷阱。契约层改为必连。"""
    nd = get_node_def("pa_agent")
    assert "ema" not in nd.optional_inputs
    assert "atr" not in nd.optional_inputs
    assert "lessons" in nd.optional_inputs                 # 经验库仍可悬空


def test_pa_agent_context_bars_floor_covers_preflight_threshold():
    """陷阱回归锁：context_bars=8 时窗口永远到不了 20 根 → preflight 永久拒绝。
    setup 下限必须抬到 BAR_COUNT_THRESHOLD（PA 的分析窗口本就 ≥20）。"""
    node = _pa({"context_bars": 8})
    assert node.context_bars >= 20
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    out = node.on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert len(llm.calls) == 2                  # 预热窗口没被截断，正常分析
    assert out["side"] == "long"


def test_pa_agent_program_fills_gate_and_decision_traces():
    """程序权威层端到端：gate_trace 有 §1.1/§2.3/§2.4 程序节点，
    decision_trace 有 §9.1 与 §11 节点，direction 由程序五信号投票裁定。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    trace = out["node_trace"]["payload"]
    gate_ids = {n["node_id"] for n in trace["diagnosis"]["gate_trace"]}
    assert {"1.1", "1.3", "2.3", "2.4", "2.5"} <= gate_ids
    assert trace["diagnosis"]["direction"] == "bullish"     # 程序投票（预热窗口单边上行）
    decision_ids = {n["node_id"] for n in trace["decision_trace"]}
    assert "9.1" in decision_ids
    assert "11.2" in decision_ids                            # normal_channel → §11.2
    assert out["side"] == "long"                             # 有锚点+10.3是 → 突破单保留


def test_pa_agent_program_overwrites_order_type_by_cycle():
    """trading_range + 模型给突破单但无锚点 → 程序按周期表改写为限价单。"""
    s1 = json.loads(json.dumps(_S1_PROCEED))
    s1["cycle_position"] = "trading_range"
    s2 = json.loads(json.dumps(_S2_LONG))
    del s2["decision"]["entry_basis_bar"]
    del s2["decision"]["entry_basis_extreme"]
    del s2["decision"]["entry_rule"]
    llm = _SequencedLLM([json.dumps(s1), json.dumps(s2)])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["node_trace"]["payload"]["decision"]["order_type"] == "限价单"
    assert out["side"] == "long"                             # 改写方式不改方向/价格


def test_stage1_contract_tells_model_program_owns_nodes():
    """契约必须告诉模型：§1.1/§2.3/§2.4 由程序判定、AI 不输出；
    并带 gate_trace 字段（此前缺失——程序合并的落点）。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 0)
    assert "§1.1/§2.3/§2.4 由程序判定，AI 不输出" in user
    assert '"gate_trace"' in user


def test_pa_agent_lessons_ignored_while_switch_off_by_default():
    """经验库开关默认**关**——1:1 对应 PA 的实际状态：入口在（experience/ 目录树 +
    ExperienceReader），但库里只有 .gitkeep、无任何写入者，实践中从未注入过。
    lessons pin 接了线也不注入，除非显式 use_experience=true。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0,
                             "lessons": ["区间中部追单被扫损"]})
    _, user = _prompts(llm, 1)
    assert "经验库" not in user


def test_pa_agent_injects_lessons_into_stage2_prompt():
    """use_experience=true 且 lessons pin 非空 → 注入 PA 逐字格式
    （prompt_assembler.py:1784-1808），位置在策略知识之后。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"use_experience": True}).on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0,
                    "lessons": ["区间中部追单被扫损", "边界限价单胜率更高"]})
    _, user = _prompts(llm, 1)
    assert "## 经验库(最近案例,供参考)" in user
    assert "以下案例仅作对照，**不得**因相似就改变对本图结构/方向的独立判断。" in user
    assert "### 案例 1" in user and "### 案例 2" in user
    assert "区间中部追单被扫损" in user
    # PA 的相对位置：经验库在知识文件（BASE 三件套殿后）之后、输出契约之前
    assert user.index("# 逐棒分析检查单") < user.index("## 经验库")
    assert user.index("## 经验库") < user.index("请严格按照以下 JSON 格式输出决策结果")


def test_pa_agent_lessons_absent_keeps_stage2_clean():
    """lessons pin 悬空（蓝图不连 experience_retrieve）→ 阶段二没有经验库块，零破坏。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert "经验库" not in user


def test_pa_agent_lessons_never_enter_stage1():
    """PA 只在阶段二注入经验库——阶段一诊断必须不受历史案例影响。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"use_experience": True}).on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0,
                    "lessons": ["某条教训"]})
    _, user = _prompts(llm, 0)
    assert "经验库" not in user


def test_pa_agent_lessons_entries_truncate_at_400_chars():
    """单条案例超 400 字符 → 截断到 397 + "..."（PA :1805-1806 逐字）。"""
    long_lesson = "训" * 600
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"use_experience": True}).on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0,
                    "lessons": [long_lesson]})
    _, user = _prompts(llm, 1)
    assert "训" * 397 + "..." in user
    assert "训" * 398 not in user


def test_stance_block_is_the_first_stage2_content_block():
    """PA 把 stance_block 放 stage2_parts 首位（prompt_assembler.py:1513-1514）——
    倾向指引必须先于知识文件（含 BASE 三件套）出现。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert user.index("## 交易倾向") < user.index("# 逐棒分析检查单")


def test_pa_agent_bad_stage1_json_falls_back_hold():
    llm = _SequencedLLM(["not json at all"])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    assert "diagnosis" in out["rationale"].lower()


def test_pa_agent_bad_stage2_json_falls_back_hold():
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), "garbage"])
    out = _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "hold"
    assert "decision" in out["rationale"].lower()


def test_pa_agent_without_llm_client_raises():
    with pytest.raises(RuntimeError, match="no LLM client bound"):
        _pa().on_bar(_ctx(llm=None), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})


def test_pa_agent_cost_annotation_is_two_calls():
    d = get_node_def("pa_agent")
    assert d.category == "decision"
    assert d.cost.llm_calls_per_bar == 2
    assert d.cost.deterministic is False
    assert d.cost.latency_class == "llm"
    assert d.outputs["signal"].value == "signal"


def test_pa_agent_reports_stage_progress_while_it_thinks():
    """PA blocks ~30s inside on_bar (2 huge LLM calls). Without a progress hook the
    live UI shows nothing at all for that whole window. It must announce each stage."""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    ctx = _ctx(llm)
    seen = []
    ctx.progress = seen.append
    _pa().on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})

    assert [e["stage"] for e in seen] == ["diagnosis", "decision"]
    assert all(e["node_id"] == "pa" for e in seen)
    assert all(e["ts"] == _CANDLE["ts"] for e in seen)


def test_pa_agent_still_announces_stage2_when_the_gate_short_circuits():
    """PA_Agent 在短路时仍然发 Stage2Started/Stage2Done（two_stage.py:644,661）——
    阶段二"发生"了，只是由程序合成、没有调用模型。桌面必须照实反映这一点。"""
    llm = _SequencedLLM([json.dumps(_S1_WAIT)])
    ctx = _ctx(llm)
    seen = []
    ctx.progress = seen.append
    _pa().on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})

    assert [e["stage"] for e in seen] == ["diagnosis", "decision"]
    assert seen[0].get("short_circuited") is not True
    assert seen[1]["short_circuited"] is True   # 阶段二没有真的问模型
    assert len(llm.calls) == 1


def test_pa_agent_without_progress_hook_still_runs():
    """Backtest never sets ctx.progress; the node must not care."""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    ctx = _ctx(llm)
    assert not hasattr(ctx, "progress") or ctx.progress is None
    out = _pa().on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})["signal"]
    assert out["side"] == "long"


def test_sandboxed_node_cannot_reach_ctx_progress():
    """progress is a channel to every watching browser — untrusted nodes must not spam it."""
    from alphaloom.runtime.engine import _SANDBOX_DENIED_CTX_ATTRS
    assert "progress" in _SANDBOX_DENIED_CTX_ATTRS


def test_pa_agent_audit_records_both_stages():
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    ctx = _ctx(llm)
    _pa().on_bar(ctx, {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    tools = [d["tool"] for d in ctx.audit.as_dicts()]
    assert tools == ["pa_agent:diagnosis", "pa_agent:decision"]


# --------------------------------------------------------------------------- #
# 策略路由纯函数（移植 PA_Agent router 表）
# --------------------------------------------------------------------------- #
def test_route_spike_bullish_loads_fast_up_files():
    files = route_strategy_files({"cycle_position": "spike", "direction": "bullish"})
    assert "极速上涨分析识别.txt" in files
    assert "极速上涨交易策略.txt" in files


def test_route_normal_channel_bearish_loads_down_channel_files():
    files = route_strategy_files({"cycle_position": "normal_channel", "direction": "bearish"})
    assert "下跌通道分析识别.txt" in files
    assert "下跌通道交易策略.txt" in files


def test_route_trading_range_loads_range_files():
    files = route_strategy_files({"cycle_position": "trading_range", "direction": "neutral"})
    assert "震荡区间分析识别.txt" in files
    assert "震荡区间交易策略.txt" in files


def test_route_unknown_and_extreme_load_nothing():
    assert route_strategy_files({"cycle_position": "unknown", "direction": "neutral"}) == []
    assert route_strategy_files({"cycle_position": "extreme_tr", "direction": "neutral"}) == []


def test_route_wedge_pattern_overlay_appended():
    files = route_strategy_files({"cycle_position": "normal_channel", "direction": "bullish",
                                  "detected_patterns": ["wedge"]})
    assert "文件14-楔形形态分析交易.txt" in files


def test_route_neutral_direction_never_gets_directional_files():
    """复核 major：中性方向此前错拿**多头**文件。原作（router.py:170-176,199-208）：
    spike+neutral → 不加载尖峰文件；channel+neutral → 区间策略 + 文件13（边界挂单用），
    绝不加载方向性通道文件。程序方向投票常出 neutral，这条每根棒都可达。"""
    spike = route_strategy_files({"cycle_position": "spike", "direction": "neutral"})
    assert "极速上涨分析识别.txt" not in spike
    assert "极速下跌分析识别.txt" not in spike

    ch = route_strategy_files({"cycle_position": "normal_channel", "direction": "neutral"})
    assert "上涨通道分析识别.txt" not in ch
    assert "下跌通道分析识别.txt" not in ch
    assert "震荡区间分析识别.txt" in ch
    assert "文件13-窄通道与宽通道策略.txt" in ch


def test_route_channel_states_always_load_reversal_and_count_files():
    """复核 major：cp 驱动的 overlay（router.py:114-124）——通道态**无条件**加载
    文件15（二次入场）+ 文件19（H1H2-L1L2 计数），不依赖模型写没写 detected_patterns。"""
    files = route_strategy_files({"cycle_position": "normal_channel", "direction": "bullish"})
    assert "文件15-二次入场机会.txt" in files
    assert "文件19-H1H2-L1L2计数.txt" in files


def test_route_range_states_always_load_barbwire():
    """区间态无条件加载 文件21（铁丝网，router.py:132）。"""
    files = route_strategy_files({"cycle_position": "trading_range", "direction": "neutral"})
    assert "文件21-铁丝网与无交易环境.txt" in files


def test_route_breakout_failure_loads_both_18_and_22():
    """breakout_failure 同时路由 文件18 与 文件22（router.py:125-129,134-138）——
    此前的一对一映射表只给 文件18。"""
    files = route_strategy_files({"cycle_position": "normal_channel", "direction": "bullish",
                                  "detected_patterns": ["breakout_failure"]})
    assert "文件18-突破失败与突破测试.txt" in files
    assert "文件22-信号失败后的磁力位.txt" in files


def test_route_alternative_cycle_covers_spike_and_channel_width():
    """复核 minor：alt=spike 此前被静默忽略（原作任何 alt≠cp 都走 _base_files_for_cycle，
    router.py:108-109）；alt=channel 必须带 文件13（_channel_files 恒带，:208）。"""
    files = route_strategy_files({"cycle_position": "trading_range", "direction": "bullish",
                                  "alternative_cycle_position": "spike"})
    assert "极速上涨分析识别.txt" in files

    files = route_strategy_files({"cycle_position": "spike", "direction": "bullish",
                                  "alternative_cycle_position": "broad_channel"})
    assert "文件13-窄通道与宽通道策略.txt" in files


def test_merge_detected_patterns_completes_model_omissions():
    """merge_detected_patterns（pattern_routing.py:95-145）：模型漏写标签时程序从
    entry_setup_type / cycle_position / key_signals 关键词补全路由。"""
    from alphaloom.nodes.pa_pattern_routing import merge_detected_patterns

    merged = merge_detected_patterns({"bar_analysis": {"entry_setup_type": "tr_boundary"}})
    assert "middle_range" in merged and "barbwire" in merged

    merged = merge_detected_patterns({"cycle_position": "trading_range"})
    assert "overlap" in merged                          # _CYCLE_POSITION_PATTERN_TAGS

    merged = merge_detected_patterns({"key_signals": ["三推楔形收敛，两线收拢"]})
    assert "wedge" in merged                            # 关键词补全


def test_stage1_prompt_uses_pa_full_layout():
    """第五轮：阶段一版式与 PA 逐字对齐（prompt_assembler.py:983-1256）。
    A/B 已证明版式不是中性胶水——它系统性影响模型的叙事焦点。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"symbol": "SOL-USDT-SWAP", "timeframe": "5m"}).on_bar(
        _ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    system, user = _prompts(llm, 0)
    # system：四个内联规则 + persona + 决策树，"\n\n---\n\n" 连接
    assert "## 语言要求（阶段一、阶段二均必须遵守）" in system
    assert "## 价格行为常用术语" in system
    assert "## 思考与正式输出分离" in system
    # user：PA 的任务版式
    assert "## 阶段一任务" in user
    assert "## 当前分析目标" in user
    assert "品种:SOL-USDT-SWAP 周期:5m" in user
    assert "## ⚠️ 分析窗口分层规则（强制，必须遵守）" in user
    assert "阳阴" in user                              # K 线表带阳阴列
    assert "detected_patterns 判定表" in user          # pattern supplement
    assert "【最后一步·必做】" in user                 # 尾部提醒
    # 完整契约：此前压缩掉的字段全部回归
    assert '"bar_by_bar_summary"' in user
    assert '"bar_analysis"' in user
    assert '"support_levels"' in user
    assert "node_overrides" in user
    assert "逐K摘要硬规则" in user


def test_stage2_prompt_uses_pa_full_layout():
    """阶段二版式对齐：API 任务规则开头、白名单交接的阶段一 JSON 在知识块之后、
    K 线表在诊断 JSON 之后、完整契约含 entry_basis/bar_analysis/reasoning 字段。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert user.startswith("## 阶段二 API 任务模式")
    assert "## 阶段二任务" in user
    # 顺序：stance 块 → …知识… → 阶段一诊断结果 → K线数据
    i_stance = user.index("## 交易倾向（当前：")
    i_diag = user.index("## 阶段一诊断结果")
    i_kline = user.index("## K线数据(共")
    assert i_stance < i_diag < i_kline
    # 契约完整性（此前压缩掉的字段）
    assert '"entry_basis_bar"' in user
    assert '"trade_confidence_reasoning"' in user
    assert '"estimated_win_rate_reasoning"' in user
    assert '"entry_bar"' in user and '"signal_bar"' in user
    assert "## 下一根K线预测任务" in user              # 预测指令（我们部署默认开）
    assert "## 下一个市场周期预测任务" in user
    assert "【最后一步·必做】" in user                 # stage2 尾部提醒
    # 突破单跳动提示（程序按 K 线小数位推断）
    assert "突破单定价（程序推断最小跳动" in user


def test_stage2_stage1_handoff_uses_compact_whitelist():
    """阶段一 JSON 交接走 _compact_stage1_for_stage2 白名单——
    node_overrides 等未白名单键不得泄漏进阶段二。"""
    s1 = json.loads(json.dumps(_S1_PROCEED))
    s1["node_overrides"] = [{"node_id": "2.3", "answer": "是", "branch": "bullish",
                             "override_reason": "x"}]
    llm = _SequencedLLM([json.dumps(s1), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    # 只检查交接 JSON 段（契约说明文本里合法地提到 node_overrides 用法）
    handoff = user[user.index("## 阶段一诊断结果"): user.index("## K线数据(共")]
    assert '"node_overrides"' not in handoff
    assert '"trend_context"' in handoff                # 白名单内的键照常交接


def test_stage2_drops_opposite_direction_strategy_files():
    """stage2_user_task_txt_files（PA :793-826）：按方向剔除反向通道/尖峰文件，
    BASE 三件套追加在路由文件之后、稳定去重。"""
    from alphaloom.nodes.pa_prompt_assembler import stage2_user_task_txt_files
    files = stage2_user_task_txt_files(
        ["上涨通道分析识别.txt", "下跌通道分析识别.txt", "极速下跌交易策略.txt"],
        direction="bullish")
    assert "上涨通道分析识别.txt" in files
    assert "下跌通道分析识别.txt" not in files          # 反向通道被剔除
    assert "极速下跌交易策略.txt" not in files          # 反向尖峰被剔除
    assert files[-3:] == ["逐棒分析检查单.txt", "文件16-K线信号识别.txt",
                          "文件17-止损和止盈与仓位管理.txt"]   # BASE 殿后

    # 端到端：bullish 通道知识进了 prompt，反向内容没进
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 1)
    assert "识别上涨通道" in user                       # 上涨通道分析识别.txt 的正文标记
    assert "识别下跌通道" not in user


def test_pa_agent_max_tokens_covers_full_schema():
    """完整契约要求 bar_by_bar_summary≥8 条 + 全部 reasoning 字段——
    max_tokens 从 2048 提到 8192（PA 讯飞上限 65,536，此前差异在台账）。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    assert llm.calls[0]["max_tokens"] == 8192
    assert llm.calls[1]["max_tokens"] == 8192


def test_stage1_contract_gate_rule_follows_analysis_mode():
    """复核 minor：original（出厂默认）模式必须附加「原始分析过程闸门硬规则」——
    AI 显式写出全部节点（含 0.1/0.2）、禁止输出 14.1（prompt_assembler.py:585-611）；
    「§1.1/§2.3/§2.4 由程序判定，AI 不输出」只属于 optimized 模式的净语义。"""
    llm = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa().on_bar(_ctx(llm), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user = _prompts(llm, 0)
    assert "原始分析过程闸门硬规则" in user
    assert "`0.1`、`0.2`、`1.1`、`1.2`、`1.3`、`2.1`、`2.2`、`2.3`、`2.4`、`2.5`" in user
    assert '禁止在 gate_trace 中输出 node_id 为 "14.1" 的节点' in user

    llm2 = _SequencedLLM([json.dumps(_S1_PROCEED), json.dumps(_S2_LONG)])
    _pa({"analysis_mode": "optimized"}).on_bar(
        _ctx(llm2), {"candle": _CANDLE, "ema": 2005.0, "atr": 6.0})
    _, user2 = _prompts(llm2, 0)
    assert "原始分析过程闸门硬规则" not in user2


# --------------------------------------------------------------------------- #
# 蓝图端到端：编译 + 用假 LLM 跑 backtest（决策经 sizer→RiskGate→exec 成交）
# --------------------------------------------------------------------------- #
class _PALLM:
    """按 stage2 独有标记（"阶段二 API 任务模式"，只出现在阶段二 user 开头）回 stage1/stage2 JSON。

    注意不能用"阶段二"判别——阶段一 prompt 内嵌的市场诊断框架本身就提到"阶段二"。
    """

    def __init__(self, s1, s2):
        self.s1 = json.dumps(s1, ensure_ascii=False)
        self.s2 = json.dumps(s2, ensure_ascii=False)
        self.calls = 0

    def chat(self, messages, tools=None, temperature=0.2, **params):
        self.calls += 1
        user = "".join(m["content"] for m in messages if m["role"] == "user")
        content = self.s2 if "阶段二 API 任务模式" in user else self.s1
        return {"choices": [{"message": {"content": content}}]}


def test_pa_blueprint_compiles():
    from pathlib import Path

    from alphaloom.graph.compiler import compile_blueprint
    from alphaloom.graph.model import load_loom_file

    repo = Path(__file__).resolve().parents[2]
    bp = load_loom_file(repo / "blueprints" / "augur.loom")
    r = compile_blueprint(bp)
    assert r.ok, [e.to_dict() for e in r.errors]
    # LLM 节点在图里 → 成本证书如实反映非确定性（每 bar 2 次 LLM 调用）
    assert r.certificate.deterministic_ratio < 1.0
    assert r.certificate.to_dict()["llm_calls_per_bar"] >= 2


def test_pa_blueprint_backtest_places_trades(tmp_path):
    from pathlib import Path

    from alphaloom.backtest.runner import run_backtest
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from alphaloom.graph.model import load_loom_file
    from tests.fixtures.synth import gen_candles

    repo = Path(__file__).resolve().parents[2]
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("SOL-USDT-SWAP", "5m", gen_candles(40, seed=21, trend=0.003, start_price=100))
    bp = load_loom_file(repo / "blueprints" / "augur.loom")
    llm = _PALLM(_S1_PROCEED, _S2_LONG)

    report = run_backtest(bp, db, inst="SOL-USDT-SWAP", bar="5m", llm=llm, record_dir=tmp_path)

    assert report.bars == 40
    assert "net_pnl" in report.summary
    assert report.summary["num_trades"] >= 1   # 做多决策经盖章后成交（含 EOD 平仓）
    # PRE-AI 闸门：前 19 根预热棒零 LLM 调用（PA check_preflight_data，bars≥20 才分析），
    # 其后每根 bar 2 次（阶段一 + 阶段二）：(40-19)×2 = 42。
    assert llm.calls == 42
    assert Path(report.recording_path).exists()
