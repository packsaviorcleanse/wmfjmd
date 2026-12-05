# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""Copilot 后端测试（AlphaLoom D3 Task 6）。

招牌演示核心：text_to_blueprint 把自然语言变蓝图 → 编译 → 失败则把 CompileError
（含 fix_hint）喂回 LLM 让它自修复重试 ≤3 次。这是 "Agent 在可验证环境自修复" 的
自证：编译器报错真进重试提示，坏图（绕风控 TYPE_MISMATCH）→ CompileError → fix_hint
进提示 → 修正图 → ok。

mock llm 技巧：_SequencedLLM 按调用序返回不同 loom JSON（第一次坏、第二次好），
验证自修复循环。此外有一个用**真** compile_blueprint 的集成测试（不是 mock 假
compile_fn 就完事）。
"""
import json

import pytest

import alphaloom.nodes  # 触发全部内置节点注册（REGISTRY 满）
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import loads_loom
from alphaloom.graph.types import Choice, CostAnnotation, ParamSpec
from alphaloom.llm.recording import RecordingLLMClient
from alphaloom.nodes.registry import REGISTRY, NodeDef
from alphaloom.copilot import blueprint as bp_mod
from alphaloom.copilot import layout as layout_mod
from alphaloom.copilot import prompts as prompts_mod


# --------------------------------------------------------------------------- #
# mock LLM：按调用序返回预置 content，并记录每次收到的 messages（用于断言 fix_hint
# 是否进了重试提示）。content 直接是 loom JSON 字符串（system prompt 要求 JSON-only）。
# --------------------------------------------------------------------------- #
class _SequencedLLM:
    def __init__(self, contents):
        self._contents = list(contents)
        self.calls = []

    def chat(self, messages, tools=None, temperature=0.2, **params):
        idx = len(self.calls)
        self.calls.append({"messages": messages, "temperature": temperature, **params})
        content = self._contents[min(idx, len(self._contents) - 1)]
        return {"choices": [{"message": {"content": content}}]}


# 一个合法蓝图：feed → ema×2 → cross → sizer → risk_gate → execute（下单过风控）。
_GOOD_LOOM = {
    "id": "gen_v1",
    "name": "generated",
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "BTC-USDT-SWAP", "bar": "1m"}},
        {"id": "ema_fast", "type": "ema", "params": {"period": 12}},
        {"id": "ema_slow", "type": "ema", "params": {"period": 26}},
        {"id": "atr", "type": "atr", "params": {"period": 14}},
        {"id": "cross", "type": "cross_signal", "params": {"atr_mult": 2.0}},
        {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
        {"id": "risk", "type": "risk_gate", "params": {"max_qty": 100.0, "require_stop": True}},
        {"id": "exec", "type": "execute_order", "params": {}},
    ],
    "edges": [
        {"from": "feed.out", "to": "ema_fast.candle"},
        {"from": "feed.out", "to": "ema_slow.candle"},
        {"from": "feed.out", "to": "atr.candle"},
        {"from": "ema_fast.value", "to": "cross.fast"},
        {"from": "ema_slow.value", "to": "cross.slow"},
        {"from": "feed.out", "to": "cross.candle"},
        {"from": "atr.value", "to": "cross.atr"},
        {"from": "cross.signal", "to": "sizer.signal"},
        {"from": "feed.out", "to": "sizer.candle"},
        {"from": "sizer.sized", "to": "risk.signal"},
        {"from": "risk.stamped", "to": "exec.signal"},
    ],
    "meta": {},
}

# 坏蓝图：sizer.sized(signal) 直连 exec.signal(risk_stamped_signal) —— 绕过 RiskGate。
# 编译器必报 TYPE_MISMATCH（招牌卖点：即便 LLM 也造不出绕风控的图）。
_BAD_BYPASS_LOOM = {
    "id": "gen_v1",
    "name": "generated",
    "nodes": [
        {"id": "feed", "type": "candle_feed", "params": {"inst": "BTC-USDT-SWAP", "bar": "1m"}},
        {"id": "ema_fast", "type": "ema", "params": {"period": 12}},
        {"id": "ema_slow", "type": "ema", "params": {"period": 26}},
        {"id": "atr", "type": "atr", "params": {"period": 14}},
        {"id": "cross", "type": "cross_signal", "params": {"atr_mult": 2.0}},
        {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
        {"id": "exec", "type": "execute_order", "params": {}},
    ],
    "edges": [
        {"from": "feed.out", "to": "ema_fast.candle"},
        {"from": "feed.out", "to": "ema_slow.candle"},
        {"from": "feed.out", "to": "atr.candle"},
        {"from": "ema_fast.value", "to": "cross.fast"},
        {"from": "ema_slow.value", "to": "cross.slow"},
        {"from": "feed.out", "to": "cross.candle"},
        {"from": "atr.value", "to": "cross.atr"},
        {"from": "cross.signal", "to": "sizer.signal"},
        {"from": "feed.out", "to": "sizer.candle"},
        # 绕风控：signal 直连 risk_stamped_signal 输入端 → TYPE_MISMATCH
        {"from": "sizer.sized", "to": "exec.signal"},
    ],
    "meta": {},
}


def _real_compile_fn(loom_dict):
    """真实 compile_fn：loom dict → BlueprintSpec → compile_blueprint（集成用）。"""
    return compile_blueprint(loads_loom(json.dumps(loom_dict)))


# --------------------------------------------------------------------------- #
# 系统提示词：含全 NodeDef 目录 + loom schema + 风控硬约束
# --------------------------------------------------------------------------- #
def test_system_prompt_contains_full_node_catalog():
    """系统提示词动态含全 REGISTRY 节点目录（类型 + 引脚 + 类型标注）。"""
    prompt = prompts_mod.build_system_prompt(REGISTRY)
    # 每个注册的节点类型都出现在提示词里（动态生成，不是硬编码子集）
    for node_type in REGISTRY:
        assert node_type in prompt, f"node type {node_type!r} missing from catalog"
    # 引脚类型信息也在（下游 LLM 才知道怎么连线）
    assert "risk_stamped_signal" in prompt
    assert "signal" in prompt


def test_system_prompt_states_risk_gate_hard_constraint():
    """系统提示词含 "下单必须过 RiskGate" 硬约束（招牌卖点写进提示）。"""
    prompt = prompts_mod.build_system_prompt(REGISTRY)
    low = prompt.lower()
    assert "risk_gate" in low or "riskgate" in low
    assert "risk_stamped_signal" in low
    # 明确说明 execute_order 只吃 risk_stamped_signal（唯一 RiskGate 产出）
    assert "execute_order" in prompt


def test_system_prompt_documents_loom_schema():
    """提示词说明 .loom JSON schema（nodes/edges/from/to）。"""
    prompt = prompts_mod.build_system_prompt(REGISTRY)
    for token in ("nodes", "edges", "from", "to"):
        assert token in prompt


# --------------------------------------------------------------------------- #
# text_to_blueprint：NL → 合法 loom
# --------------------------------------------------------------------------- #
def test_text_to_blueprint_produces_compilable_loom():
    """一次到位：LLM 返回合法 loom → compile ok → 返回 {loom, notes}。"""
    llm = _SequencedLLM([json.dumps(_GOOD_LOOM)])
    result = bp_mod.text_to_blueprint(
        "EMA cross trend follow that routes orders through the risk gate",
        REGISTRY, llm, compile_fn=_real_compile_fn)
    assert "loom" in result and "notes" in result
    # 返回的 loom 真能编译过（用真 compile_blueprint 复核）
    compiled = _real_compile_fn(result["loom"])
    assert compiled.ok, [e.to_dict() for e in compiled.errors]
    # 只调了一次 LLM（首图即合法）
    assert len(llm.calls) == 1


# --------------------------------------------------------------------------- #
# 编译错误自修复（核心自证）——用真 compile_blueprint
# --------------------------------------------------------------------------- #
def test_compile_error_self_repair_loop_with_real_compiler():
    """招牌自证：首图绕风控（TYPE_MISMATCH）→ 编译器拦 → fix_hint 进重试提示 →
    第二图修正 → 最终 ok。用**真** compile_blueprint，不是假 compile_fn。"""
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM), json.dumps(_GOOD_LOOM)])
    result = bp_mod.text_to_blueprint(
        "trade EMA crosses", REGISTRY, llm, compile_fn=_real_compile_fn, max_retries=3)

    # 最终产出的 loom 编译通过（自修复成功）
    compiled = _real_compile_fn(result["loom"])
    assert compiled.ok, [e.to_dict() for e in compiled.errors]

    # 恰好两次 LLM 调用：首次坏图、第二次修正图（≤3 重试）
    assert len(llm.calls) == 2

    # 关键自证：断言只针对**追加的编译反馈那条 user 消息**，不是整串 messages。
    # （system prompt 本就含 TYPE_MISMATCH/RiskGate/risk_stamped_signal 字样，对整串断言
    #  会永远为真、即便反馈路径被删也绿——那样测不出任何东西。M1 修复。）
    feedback_msgs = [
        m["content"] for m in llm.calls[1]["messages"]
        if m["role"] == "user" and "failed to compile" in m["content"]]
    assert feedback_msgs, "compiler feedback was not fed back into the second LLM call"
    feedback = feedback_msgs[-1]
    # 第二次调用真带了首次编译错误的 code + fix_hint —— 编译器报错真喂回 LLM
    assert "TYPE_MISMATCH" in feedback
    assert "RiskGate" in feedback or "risk_stamped_signal" in feedback

    # notes 记录了自修复轨迹（重试次数可见，provenance）
    assert result["notes"]


def test_compile_error_bypass_is_actually_rejected_by_real_compiler():
    """底座自证：绕风控的坏图确实被真 compile_blueprint 判 TYPE_MISMATCH（不是靠 mock）。"""
    compiled = _real_compile_fn(_BAD_BYPASS_LOOM)
    assert not compiled.ok
    codes = [e.code for e in compiled.errors]
    assert "TYPE_MISMATCH" in codes
    # 且 fix_hint 明确指向走 RiskGate（这就是喂回 LLM 的修复线索）
    hints = " ".join(e.fix_hint or "" for e in compiled.errors)
    assert "RiskGate" in hints or "risk_stamped_signal" in hints


def test_text_to_blueprint_gives_up_after_max_retries():
    """始终坏图 → 达到 max_retries 后放弃并抛错（不无限循环）；错误含最后编译报告。"""
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM)])  # 永远返回坏图
    with pytest.raises(bp_mod.BlueprintGenerationError) as ei:
        bp_mod.text_to_blueprint(
            "trade", REGISTRY, llm, compile_fn=_real_compile_fn, max_retries=3)
    # 最多 3 次尝试（不是无限）
    assert len(llm.calls) == 3
    assert "TYPE_MISMATCH" in str(ei.value)


# --------------------------------------------------------------------------- #
# 自动布局：每节点有 position，无重叠，进 meta.positions
# --------------------------------------------------------------------------- #
def test_layout_assigns_position_to_every_node_no_overlap():
    """按拓扑 order 分层分列，每节点一个唯一 position（无两节点重叠）。"""
    compiled = _real_compile_fn(_GOOD_LOOM)
    assert compiled.ok
    positions = layout_mod.layout(_GOOD_LOOM, compiled.order)
    node_ids = {n["id"] for n in _GOOD_LOOM["nodes"]}
    # 每个节点都有 position
    assert set(positions) == node_ids
    # 无重叠：所有 (x, y) 两两不同
    coords = [(p["x"], p["y"]) for p in positions.values()]
    assert len(coords) == len(set(coords)), "positions overlap"
    # 每个 position 是 {x, y} 数值
    for p in positions.values():
        assert isinstance(p["x"], (int, float)) and isinstance(p["y"], (int, float))


def test_layout_places_upstream_left_of_downstream():
    """分层布局：拓扑靠前的节点列号（x）不大于其下游（feed 在 exec 左侧）。"""
    compiled = _real_compile_fn(_GOOD_LOOM)
    positions = layout_mod.layout(_GOOD_LOOM, compiled.order)
    assert positions["feed"]["x"] < positions["exec"]["x"]
    assert positions["feed"]["x"] < positions["risk"]["x"]


def test_text_to_blueprint_writes_positions_into_meta():
    """text_to_blueprint 返回的 loom 经自动布局后 position 进 meta.positions（前端 loomToFlow 读它）。"""
    llm = _SequencedLLM([json.dumps(_GOOD_LOOM)])
    result = bp_mod.text_to_blueprint(
        "ema cross", REGISTRY, llm, compile_fn=_real_compile_fn)
    positions = result["loom"]["meta"]["positions"]
    node_ids = {n["id"] for n in result["loom"]["nodes"]}
    assert set(positions) == node_ids
    for p in positions.values():
        assert "x" in p and "y" in p


# --------------------------------------------------------------------------- #
# explain：自然语言解释图在干什么
# --------------------------------------------------------------------------- #
def test_explain_returns_non_empty_narrative():
    llm = _SequencedLLM(["This blueprint follows EMA crosses and gates every order through risk."])
    text = bp_mod.explain(_GOOD_LOOM, llm)
    assert isinstance(text, str) and text.strip()
    # 图内容进了 LLM 提示（不是空手解释）
    sent = json.dumps(llm.calls[0]["messages"])
    assert "cross_signal" in sent or "risk_gate" in sent


def test_explain_falls_back_to_non_empty_on_empty_llm_content():
    """LLM 空返回时 explain 仍产非空叙述（契约 "非空" 兜底，m1 修复）。"""
    for empty in ("", "   \n\t "):
        llm = _SequencedLLM([empty])
        text = bp_mod.explain(_GOOD_LOOM, llm)
        assert isinstance(text, str) and text.strip()


# --------------------------------------------------------------------------- #
# optimize：读回测报告 → 提出图变异 + diff
# --------------------------------------------------------------------------- #
def test_optimize_produces_diff_from_report():
    """optimize 读 report → LLM 产变异 loom → 返回 {loom, diff, notes}，diff 高亮改动。"""
    # 变异图：把 atr period 从 14 改成 20（一个节点 param 改动）
    mutated = json.loads(json.dumps(_GOOD_LOOM))
    for n in mutated["nodes"]:
        if n["id"] == "atr":
            n["params"]["period"] = 20
    llm = _SequencedLLM([json.dumps(mutated)])
    report = {"summary": {"num_trades": 3, "win_rate": 0.33, "total_return": -0.05}}
    result = bp_mod.optimize(_GOOD_LOOM, report, llm, compile_fn=_real_compile_fn)
    assert "loom" in result and "diff" in result and "notes" in result
    # 变异图仍能编译
    assert _real_compile_fn(result["loom"]).ok
    # diff 标出改动的节点（atr）
    diff = result["diff"]
    changed_ids = {c["id"] for c in diff.get("changed", [])}
    assert "atr" in changed_ids
    # report 进了 LLM 提示（optimize 真读了回测结果）
    sent = json.dumps(llm.calls[0]["messages"])
    assert "win_rate" in sent or "num_trades" in sent


# --------------------------------------------------------------------------- #
# 接缝：copilot 层自带 default_compile_fn（loom dict → loads_loom → compile_blueprint）
# 真实调用无需手拼 wrapper（Task 8 api 层可直接 text_to_blueprint(nl, defs, llm)）。
# --------------------------------------------------------------------------- #
def test_default_compile_fn_uses_real_compiler():
    """copilot 层自带的 default_compile_fn 对合法/非法图给出正确 ok 判定（用真编译器）。"""
    good = bp_mod.default_compile_fn(_GOOD_LOOM)
    assert good.ok and good.order
    bad = bp_mod.default_compile_fn(_BAD_BYPASS_LOOM)
    assert not bad.ok
    assert "TYPE_MISMATCH" in [e.code for e in bad.errors]


def test_default_compile_fn_wraps_malformed_json_as_compile_error():
    """畸形结构（缺 nodes）→ default_compile_fn 包成 not-ok 结果（喂回自修复循环，不炸）。"""
    result = bp_mod.default_compile_fn({"id": "x"})  # 无 nodes/edges
    assert not result.ok
    assert result.errors


def test_text_to_blueprint_works_without_explicit_compile_fn():
    """不传 compile_fn 时走 default_compile_fn（真编译器）——Task 8 api 层零拼装可用。"""
    llm = _SequencedLLM([json.dumps(_GOOD_LOOM)])
    result = bp_mod.text_to_blueprint("ema cross with risk gate", REGISTRY, llm)
    assert _real_compile_fn(result["loom"]).ok
    assert result["loom"]["meta"]["positions"]


def test_optimize_diff_detects_added_and_removed_nodes():
    """diff 检测新增/删除节点（前端 diff 预览的数据来源）。"""
    # 变异图：删掉 atr、加一个 rsi
    mutated = json.loads(json.dumps(_GOOD_LOOM))
    mutated["nodes"] = [n for n in mutated["nodes"] if n["id"] != "atr"]
    mutated["nodes"].append({"id": "rsi1", "type": "rsi", "params": {"period": 14}})
    diff = bp_mod.diff_blueprints(_GOOD_LOOM, mutated)
    added = {c["id"] for c in diff["added"]}
    removed = {c["id"] for c in diff["removed"]}
    assert "rsi1" in added
    assert "atr" in removed


# --------------------------------------------------------------------------- #
# ParamSpec 富目录（Copilot upgrade Task 1）：sub-project A 给每个内置节点配了完整
# ParamSpec（type/default/label/help/widget/choices/min/max/required/advanced/unit），
# 但目录此前只吐**裸参数名**——LLM 只能瞎猜参数值。现在每个参数渲染出契约：
#     name:type[=default] [min..max] {a|b|c} required advanced  # Label: help
# --------------------------------------------------------------------------- #
def _catalog_param_line(catalog: str, node_type: str, param: str) -> str:
    """从目录里取出 <node_type> 节点下 <param> 那一行（断言用，找不到则失败）。"""
    lines = catalog.split("\n")
    start = next(i for i, ln in enumerate(lines) if ln.startswith(f"- {node_type} "))
    for ln in lines[start + 1:]:
        if ln.startswith("- "):
            break
        if ln.strip().startswith(f"{param}:"):
            return ln.strip()
    raise AssertionError(f"param {param!r} not found under node {node_type!r}:\n{catalog}")


def test_node_catalog_renders_param_type_default_and_range():
    """ema.period / risk_gate.max_leverage：类型 + 默认值 + 上下界 + required 都在目录里。"""
    catalog = prompts_mod.build_node_catalog(REGISTRY)

    period = _catalog_param_line(catalog, "ema", "period")
    assert period.startswith("period:int")     # 类型
    assert "[1..]" in period                   # min=1，无上界
    assert "required" in period                # 无默认 → 必填（编译器会拦）
    assert "=" not in period.split()[0]        # required 参数没有默认值可抄

    lev = _catalog_param_line(catalog, "risk_gate", "max_leverage")
    assert lev.startswith("max_leverage:float=0.0")   # 类型 + 默认值
    assert "[0..]" in lev

    pct = _catalog_param_line(catalog, "position_sizer", "risk_pct")
    assert pct.startswith("risk_pct:float=0.02")
    assert "[0..1]" in pct                     # 双边界


def test_node_catalog_renders_param_choices():
    """pa_agent.stance / position_sizer.mode：封闭取值集渲染成 {a|b|c}（编译器硬拦其他值）。"""
    catalog = prompts_mod.build_node_catalog(REGISTRY)

    stance = _catalog_param_line(catalog, "pa_agent", "stance")
    assert stance.startswith('stance:str="conservative"')
    assert "{conservative|balanced|aggressive|extreme_aggressive}" in stance

    mode = _catalog_param_line(catalog, "position_sizer", "mode")
    assert "{risk|full}" in mode


def test_node_catalog_renders_help_text_for_plain_params():
    """label/help（LocalizedText → 取英文）进目录，LLM 才知道参数是什么意思。"""
    catalog = prompts_mod.build_node_catalog(REGISTRY)
    inst = _catalog_param_line(catalog, "candle_feed", "inst")
    assert "SOL-USDT-SWAP" in inst          # help 的英文串
    qty = _catalog_param_line(catalog, "risk_gate", "max_qty")
    assert "0 disables the cap" in qty


def test_node_catalog_keeps_advanced_contract_but_drops_its_help_text():
    """advanced（专家覆盖项）只保留契约、不带 help 正文——目录进每一次生成调用，
    这类参数的解释文字纯属膨胀。用合成 registry 断言（内置 advanced 参数当下都没写
    help，真 REGISTRY 断不出差别）。"""
    defs = {"synthetic_node": NodeDef(
        "synthetic_node", "test", object, {}, {},
        {"plain": ParamSpec(type=int, default=3, help="keep this help"),
         "expert": ParamSpec(type=str, default="x", advanced=True,
                             label="Expert knob", help="DROP THIS HELP")},
        CostAnnotation())}
    catalog = prompts_mod.build_node_catalog(defs)

    assert "keep this help" in catalog                  # 普通参数 help 留着
    assert "DROP THIS HELP" not in catalog              # advanced help 丢掉
    expert = _catalog_param_line(catalog, "synthetic_node", "expert")
    assert expert.startswith('expert:str="x"')          # 契约仍在
    assert "advanced" in expert                         # 标记仍在


def test_node_catalog_localized_text_prefers_english():
    """label/help 是 LocalizedText（str | {"zh","en"}）——目录是英文提示词，取 en。"""
    defs = {"synthetic_node": NodeDef(
        "synthetic_node", "test", object, {}, {},
        {"p": ParamSpec(type=int, default=1, label={"zh": "中文标签", "en": "English label"},
                        help={"zh": "中文帮助", "en": "English help"})},
        CostAnnotation())}
    catalog = prompts_mod.build_node_catalog(defs)
    assert "English label" in catalog and "English help" in catalog
    assert "中文标签" not in catalog and "中文帮助" not in catalog


def test_node_catalog_is_deterministic_across_builds():
    """两次构建逐字相同（录制回放 key 嵌整份 request，目录抖动 = 全库 miss）。"""
    a = prompts_mod.build_node_catalog(REGISTRY)
    b = prompts_mod.build_node_catalog(REGISTRY)
    assert a == b
    # 节点行按 type 排序、参数行按参数名排序（可预测顺序，不吃 dict 插入序）
    node_types = [ln[2:].split(" ")[0] for ln in a.split("\n") if ln.startswith("- ")]
    assert node_types == sorted(node_types)
    stance_block = a.split("- pa_agent ")[1].split("\n- ")[0]
    names = [ln.strip().split(":")[0] for ln in stance_block.split("\n")[1:] if ln.strip()]
    assert names == sorted(names)


def test_node_catalog_renders_node_without_params():
    """无参数节点（execute_order）仍出现在目录里，并明说它没有参数。"""
    catalog = prompts_mod.build_node_catalog(REGISTRY)
    block = catalog.split("- execute_order ")[1].split("\n- ")[0]
    assert "(no params)" in block


def test_node_catalog_omits_bare_param_name_list():
    """回归守卫：不再出现旧的 params=[a, b] 裸名清单（LLM 只能瞎猜值的形态）。"""
    catalog = prompts_mod.build_node_catalog(REGISTRY)
    assert "params=[" not in catalog


def test_system_prompt_explains_the_param_contract_notation():
    """提示词带一段说明，让 LLM 读得懂 [min..max] / {a|b} / required / advanced 记号。"""
    prompt = prompts_mod.build_system_prompt(REGISTRY)
    assert "NODE CATALOG" in prompt
    for token in ("min..max", "required", "{a|b|c}", "advanced"):
        assert token in prompt, f"legend missing {token!r}"
    assert "inclusive" in prompt.lower()
    # 目录本体（含参数契约）真在系统提示里
    assert "{conservative|balanced|aggressive|extreme_aggressive}" in prompt


# =========================================================================== #
# ⚠️  FROZEN PROMPT CANARY — DO NOT "JUST UPDATE THE SHA" AND MOVE ON  ⚠️
#
# 这串 sha256 锁的是 build_system_prompt(内置 REGISTRY) 的**逐字字节**，因为
# data/llm_calls.sqlite 里已提交的 copilot 种子行，其 replay key 就是整份 request
# （含这段 system prompt）的 hash。字节一变，离线演示（ALPHALOOM_OFFLINE=1 /
# README 快速开始 / 全新 clone 无 .env）全部 replay miss。
#
# 本测试**一定会**在你动 prompts.py 的目录/图例/schema/风控段、或增删任何内置节点
# 及其 ParamSpec 时失败 —— 那就是它的全部意义。失败时必须三件事一起做：
#   1) 把新的 sha 填进来（顺手核对 diff 是你真想要的字节变化）；
#   2) 重跑 `python scripts/seed_recordings.py` 再 `--verify`（零配额，绝不联网）；
#   3) 告诉 controller：已提交的 data/llm_calls.sqlite 需要重新策展提交
#      （spark-x1 种子行已被替换，那份 blob 由 controller 做提交手术）。
# 只改 sha 不重录 = 演示当场崩在观众面前。
# =========================================================================== #
_FROZEN_SYSTEM_PROMPT_SHA256 = (
    "17a2bc5797b9852c48cb355013259da1148cba69afc13af178e432a7347940fd")


def _builtin_registry() -> dict:
    """只取内置节点（cls 定义在 ``alphaloom.nodes.*``）。

    REGISTRY 是**进程级单例**，别的测试模块在 import 期就往里注册自己的探针节点
    （tc_*/te_*/evo_* 等），直接对整个 REGISTRY 取 hash 会随"这次跑了哪些测试文件"
    漂移。``scripts/seed_recordings.py`` 只 import ``alphaloom.nodes``，所以真正决定
    种子字节的就是这份内置集合——本 helper 与那条路径逐字等价（已核对）。
    """
    return {t: d for t, d in REGISTRY.items()
            if getattr(d.cls, "__module__", "").startswith("alphaloom.nodes")}


def test_generation_system_prompt_bytes_are_frozen():
    """种子字节守门：内置节点的生成提示词 sha256 必须与冻结值一致（见上方大段说明）。"""
    import hashlib

    builtins = _builtin_registry()
    # 防"过滤器筛空了却仍绿"的假阳性：内置集合必须真的在里面
    assert {"ema", "risk_gate", "pa_agent", "execute_order"} <= set(builtins)
    prompt = prompts_mod.build_system_prompt(builtins)
    digest = hashlib.sha256(prompt.encode("utf-8")).hexdigest()

    assert digest == _FROZEN_SYSTEM_PROMPT_SHA256, (
        "The Copilot generation prompt bytes changed (sha "
        f"{digest} != frozen {_FROZEN_SYSTEM_PROMPT_SHA256}).\n"
        "Every committed copilot seed row in data/llm_calls.sqlite is keyed on these "
        "bytes and now MISSES. Do all three: (1) update the frozen sha here, "
        "(2) re-run `python scripts/seed_recordings.py` then `--verify` (offline, "
        "zero quota), (3) tell the controller the committed data/llm_calls.sqlite "
        "needs re-curating.")


def test_optimize_prompt_carries_param_contracts_and_bounds_rule():
    """optimize 也吃富目录，并被要求把参数变异控制在 min/max / choices 内。"""
    messages = prompts_mod.build_optimize_messages(_GOOD_LOOM, {"summary": {}}, REGISTRY)
    system = messages[0]["content"]
    assert "risk_pct:float=0.02" in system and "[0..1]" in system
    assert "{conservative|balanced|aggressive|extreme_aggressive}" in system
    low = system.lower()
    assert "min..max" in low or "range" in low
    # 明确要求参数变异不得越界（编译器会以 PARAM_INVALID 拒绝）
    assert "stay" in low or "within" in low or "inside" in low


# --------------------------------------------------------------------------- #
# 按用途覆写模型（Copilot upgrade Task 2）：copilot 三入口可指定 model=；
# 不指定时 request 形状必须与今天**逐字相同**（离线种子 key 嵌整份 request，
# 多一个 model=None 条目就是全库 miss）。
# --------------------------------------------------------------------------- #
class _CapturingTransport:
    """记录 RecordingLLMClient 真正构造出的 request dict（不联网）。"""

    def __init__(self, content):
        self.requests = []
        self._content = content

    def __call__(self, request):
        self.requests.append(json.loads(json.dumps(request)))
        return {"choices": [{"message": {"content": self._content}}]}


def _rec_client(tmp_path, content, name="rec"):
    tr = _CapturingTransport(content)
    client = RecordingLLMClient(tr, tmp_path / f"{name}.sqlite",
                               model="client-own-model", offline=False)
    return client, tr


def test_text_to_blueprint_without_model_keeps_request_shape_unchanged(tmp_path):
    """model=None（默认）→ request 只有 model/messages/temperature/max_tokens，
    且 model 就是客户端自己的 model（既有离线种子 hash 不动）。"""
    client, tr = _rec_client(tmp_path, json.dumps(_GOOD_LOOM))
    bp_mod.text_to_blueprint("ema cross", REGISTRY, client, compile_fn=_real_compile_fn)
    req = tr.requests[0]
    assert req["model"] == "client-own-model"
    assert set(req) == {"model", "messages", "temperature", "max_tokens"}


def test_text_to_blueprint_model_override_replaces_client_model(tmp_path):
    """model="xopglm52" → 覆写进 request（RecordingLLMClient 的 **params 合并序保证），
    键集合不变（只有 model 的值变了）。"""
    client, tr = _rec_client(tmp_path, json.dumps(_GOOD_LOOM))
    bp_mod.text_to_blueprint("ema cross", REGISTRY, client,
                             compile_fn=_real_compile_fn, model="xopglm52")
    req = tr.requests[0]
    assert req["model"] == "xopglm52"
    assert set(req) == {"model", "messages", "temperature", "max_tokens"}


def test_text_to_blueprint_model_override_applies_to_every_retry(tmp_path):
    """自修复重试的每一次调用都带覆写（不是只有第一次）。"""
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM), json.dumps(_GOOD_LOOM)])
    bp_mod.text_to_blueprint("trade ema crosses", REGISTRY, llm,
                             compile_fn=_real_compile_fn, model="xopglm52")
    assert len(llm.calls) == 2
    assert all(c.get("model") == "xopglm52" for c in llm.calls)


def test_explain_model_override_and_omission(tmp_path):
    client, tr = _rec_client(tmp_path, "narrative", name="explain")
    bp_mod.explain(_GOOD_LOOM, client)
    assert tr.requests[0]["model"] == "client-own-model"
    assert set(tr.requests[0]) == {"model", "messages", "temperature", "max_tokens"}

    client2, tr2 = _rec_client(tmp_path, "narrative", name="explain2")
    bp_mod.explain(_GOOD_LOOM, client2, model="xopglm52")
    assert tr2.requests[0]["model"] == "xopglm52"


def test_optimize_model_override_and_omission(tmp_path):
    mutated = json.loads(json.dumps(_GOOD_LOOM))
    for n in mutated["nodes"]:
        if n["id"] == "atr":
            n["params"]["period"] = 20

    client, tr = _rec_client(tmp_path, json.dumps(mutated), name="opt")
    bp_mod.optimize(_GOOD_LOOM, {"summary": {}}, client, compile_fn=_real_compile_fn)
    assert tr.requests[0]["model"] == "client-own-model"
    assert set(tr.requests[0]) == {"model", "messages", "temperature", "max_tokens"}

    client2, tr2 = _rec_client(tmp_path, json.dumps(mutated), name="opt2")
    bp_mod.optimize(_GOOD_LOOM, {"summary": {}}, client2,
                    compile_fn=_real_compile_fn, model="xopglm52")
    assert tr2.requests[0]["model"] == "xopglm52"


# --------------------------------------------------------------------------- #
# explain 跟随应用语言（Copilot upgrade Task 3）：lang="zh" 加中文指令；
# lang="en" 的系统提示必须与改动前**逐字相同**（下面锁着一份冻结副本）。
# --------------------------------------------------------------------------- #
_FROZEN_EXPLAIN_SYSTEM_EN = (
    "You are a trading-systems tutor. Given a .loom blueprint JSON, explain in plain English\n"
    "what the strategy does: the data it reads, the indicators, the decision logic, how risk is\n"
    "enforced, and how orders are executed. Be concise (a short paragraph). Plain prose only.")


def test_explain_messages_english_prompt_is_byte_identical_to_frozen_copy():
    """英文 explain 系统提示逐字不动（默认 lang 亦然）——冻结副本比对。"""
    default_msgs = prompts_mod.build_explain_messages(_GOOD_LOOM)
    en_msgs = prompts_mod.build_explain_messages(_GOOD_LOOM, "en")
    assert default_msgs[0]["content"] == _FROZEN_EXPLAIN_SYSTEM_EN
    assert en_msgs == default_msgs
    # user 消息也不变（同一份排序 JSON）
    assert json.loads(en_msgs[1]["content"]) == _GOOD_LOOM


def test_explain_messages_zh_instructs_a_short_chinese_paragraph():
    msgs = prompts_mod.build_explain_messages(_GOOD_LOOM, "zh")
    system = msgs[0]["content"]
    assert "中文" in system
    assert "一段话" in system or "简短" in system
    # 英文原文仍在（内容要求不变，只是换语言输出）
    assert _FROZEN_EXPLAIN_SYSTEM_EN in system
    assert system != _FROZEN_EXPLAIN_SYSTEM_EN


def test_explain_threads_lang_through_to_the_llm():
    llm = _SequencedLLM(["解释文本"])
    bp_mod.explain(_GOOD_LOOM, llm, lang="zh")
    system = llm.calls[0]["messages"][0]["content"]
    assert "中文" in system

    llm_en = _SequencedLLM(["narrative"])
    bp_mod.explain(_GOOD_LOOM, llm_en)
    assert llm_en.calls[0]["messages"][0]["content"] == _FROZEN_EXPLAIN_SYSTEM_EN


# --------------------------------------------------------------------------- #
# on_progress 接缝（进度直播 Task 1）：自修复循环整个跑在一次同步 HTTP 请求里，
# 30–60s 内界面一片死寂。加一个**纯观察**回调，在循环的自然节点吐事件；
# 事件词表：attempt / compiling / compile_failed(detail) / compiled(nodes) / bad_json。
# 铁律：观察者不得改变生成行为——回调抛异常照样跑完，on_progress=None 时请求字节
# 与今天逐字相同（离线种子 key 嵌整份 request）。
# --------------------------------------------------------------------------- #
def _events(seen) -> list[str]:
    return [e["event"] for e in seen]


def test_progress_reports_attempt_compiling_compiled_on_first_try():
    """一次到位：attempt → compiling → compiled（带最终节点数，UI 直接显示）。"""
    llm = _SequencedLLM([json.dumps(_GOOD_LOOM)])
    seen = []
    result = bp_mod.text_to_blueprint("ema cross", REGISTRY, llm,
                                      compile_fn=_real_compile_fn, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compiled"]
    assert [e["attempt"] for e in seen] == [1, 1, 1]
    assert seen[-1]["nodes"] == len(result["loom"]["nodes"])


def test_progress_reports_the_self_repair_trail_with_compiler_detail():
    """自修复可见化：首轮 compile_failed 带**喂回 LLM 的那行反馈**，次轮 compiled。"""
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM), json.dumps(_GOOD_LOOM)])
    seen = []
    result = bp_mod.text_to_blueprint("trade ema crosses", REGISTRY, llm,
                                      compile_fn=_real_compile_fn, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compile_failed",
                             "attempt", "compiling", "compiled"]
    failed = seen[2]
    assert failed["attempt"] == 1
    assert "TYPE_MISMATCH" in failed["detail"]
    # detail 与 notes 同源：UI 显示的就是编译器喂回 LLM 的那段（不是另一套措辞）
    assert failed["detail"] in result["notes"][0]
    assert seen[3]["attempt"] == 2


def test_progress_reports_a_non_json_reply_as_bad_json():
    """模型没吐 JSON → bad_json（此轮没得编译，所以不发 compiling）。"""
    llm = _SequencedLLM(["sorry, I cannot", json.dumps(_GOOD_LOOM)])
    seen = []
    bp_mod.text_to_blueprint("ema cross", REGISTRY, llm,
                             compile_fn=_real_compile_fn, on_progress=seen.append)

    assert _events(seen) == ["attempt", "bad_json", "attempt", "compiling", "compiled"]
    assert seen[1]["attempt"] == 1


def test_progress_events_are_emitted_even_when_generation_gives_up():
    """三轮全败：事件照发（UI 看得见失败过程），异常照抛。"""
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM)])
    seen = []
    with pytest.raises(bp_mod.BlueprintGenerationError):
        bp_mod.text_to_blueprint("trade", REGISTRY, llm, compile_fn=_real_compile_fn,
                                 max_retries=3, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compile_failed"] * 3
    assert [e["attempt"] for e in seen if e["event"] == "attempt"] == [1, 2, 3]


def test_generation_error_carries_the_notes_so_far():
    """放弃时异常挂着逐轮轨迹（流式 error 终结帧的 notes-so-far 来源，零改 message）。"""
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM)])
    with pytest.raises(bp_mod.BlueprintGenerationError) as ei:
        bp_mod.text_to_blueprint("trade", REGISTRY, llm, compile_fn=_real_compile_fn)

    assert len(ei.value.notes) == 3
    assert all("compile failed" in n for n in ei.value.notes)
    assert "TYPE_MISMATCH" in str(ei.value)      # message 契约不变


def test_a_throwing_on_progress_never_breaks_generation():
    """观察者不得杀生成：回调每次都炸，自修复循环仍跑完并返回可编译图。"""
    def _boom(_event):
        raise RuntimeError("the UI observer exploded")

    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM), json.dumps(_GOOD_LOOM)])
    result = bp_mod.text_to_blueprint("trade ema crosses", REGISTRY, llm,
                                      compile_fn=_real_compile_fn, on_progress=_boom)

    assert _real_compile_fn(result["loom"]).ok
    assert len(llm.calls) == 2                   # 两轮都跑了（不是第一次就被打断）
    assert result["notes"]


def test_a_throwing_on_progress_never_breaks_optimize():
    def _boom(_event):
        raise RuntimeError("the UI observer exploded")

    mutated = json.loads(json.dumps(_GOOD_LOOM))
    for n in mutated["nodes"]:
        if n["id"] == "atr":
            n["params"]["period"] = 20
    llm = _SequencedLLM([json.dumps(mutated)])
    result = bp_mod.optimize(_GOOD_LOOM, {"summary": {}}, llm,
                             compile_fn=_real_compile_fn, on_progress=_boom)

    assert _real_compile_fn(result["loom"]).ok
    assert "atr" in {c["id"] for c in result["diff"]["changed"]}


def test_on_progress_none_keeps_the_request_bytes_identical(tmp_path):
    """种子守门：观察与否，发给 LLM 的 request 逐字相同（回放 key 嵌整份 request），
    返回的 loom/notes 也一模一样——on_progress 是纯观察，不是新参数进提示。"""
    client, tr = _rec_client(tmp_path, json.dumps(_GOOD_LOOM), name="prog_none")
    quiet = bp_mod.text_to_blueprint("ema cross", REGISTRY, client,
                                     compile_fn=_real_compile_fn)

    client2, tr2 = _rec_client(tmp_path, json.dumps(_GOOD_LOOM), name="prog_watched")
    seen = []
    watched = bp_mod.text_to_blueprint("ema cross", REGISTRY, client2,
                                       compile_fn=_real_compile_fn, on_progress=seen.append)

    assert tr2.requests == tr.requests
    assert set(tr.requests[0]) == {"model", "messages", "temperature", "max_tokens"}
    assert watched == quiet                      # notes 行为不变
    assert seen                                  # 观察者确实拿到了事件（非空对照）


def test_optimize_emits_the_same_progress_vocabulary():
    mutated = json.loads(json.dumps(_GOOD_LOOM))
    for n in mutated["nodes"]:
        if n["id"] == "atr":
            n["params"]["period"] = 20
    llm = _SequencedLLM([json.dumps(mutated)])
    seen = []
    result = bp_mod.optimize(_GOOD_LOOM, {"summary": {}}, llm,
                             compile_fn=_real_compile_fn, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compiled"]
    assert seen[-1]["nodes"] == len(result["loom"]["nodes"])


def test_optimize_progress_reports_failures_and_carries_notes_on_give_up():
    llm = _SequencedLLM([json.dumps(_BAD_BYPASS_LOOM)])
    seen = []
    with pytest.raises(bp_mod.BlueprintGenerationError) as ei:
        bp_mod.optimize(_GOOD_LOOM, {"summary": {}}, llm,
                        compile_fn=_real_compile_fn, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compile_failed"] * 3
    assert "TYPE_MISMATCH" in seen[2]["detail"]
    assert len(ei.value.notes) == 3
