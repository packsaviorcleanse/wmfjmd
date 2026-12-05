# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""Copilot Text-to-Node 后端测试（AlphaLoom T4-B1）。

第三个自修复循环，验证器是**沙箱**而不是编译器：LLM 写节点源码 → node_sandbox 拒
（import 白名单 / while / dunder …）→ {reason, message, lineno} 喂回提示 → 改对。

本文件最较真的一条是**草稿卫生**：``compile_node_source`` 的校验副作用就是注册，
所以 text_to_node 返回后 REGISTRY 里**不能**有这个 type（用户还没点"注册"），而走
用户路径（同一份 source 交给 compile_node_source / POST /api/nodes/custom）才注册。
两个方向都断言，缺一都会让"草稿悄悄污染全局注册表"这个 bug 溜过去。
"""
from __future__ import annotations

import json
import re

import pytest

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册（REGISTRY 满）
from alphaloom.copilot import node_author as na
from alphaloom.graph.types import PinType
from alphaloom.llm.recording import RecordingLLMClient
from alphaloom.nodes.registry import REGISTRY, unregister
from alphaloom.sandbox import node_sandbox as sb
from alphaloom.sandbox.errors import SandboxError
from alphaloom.sandbox.node_sandbox import compile_node_source


@pytest.fixture(autouse=True)
def _clean_registry():
    """每个测试后把新注册的 type 清出进程级 REGISTRY（跨测试污染 / 重复注册）。"""
    before = set(REGISTRY)
    yield
    for k in set(REGISTRY) - before:
        del REGISTRY[k]


_TYPE = "ta_rolling_vol"

# 一份**真能过沙箱**的节点源码（不是占位符——测试全程走真 compile_node_source）。
_GOOD_SOURCE = '''\
import statistics
from alphaloom.graph.types import CostAnnotation, ParamSpec, PinType
from alphaloom.sandbox.node_sandbox import node


@node(type="ta_rolling_vol", category="indicator",
      inputs={"candle": PinType.CANDLE},
      outputs={"value": PinType.SERIES},
      params={"period": ParamSpec(type=int, default=20, min=2)},
      cost=CostAnnotation(llm_calls_per_bar=0, max_tokens_per_call=0,
                          latency_class="fast", deterministic=True))
class RollingVolNode:
    def setup(self, params):
        self.period = int(params.get("period", 20))
        self.window = []

    def on_bar(self, ctx, inputs):
        self.window.append(float(inputs["candle"]["close"]))
        if len(self.window) > self.period:
            self.window = self.window[-self.period:]
        if len(self.window) < self.period:
            return {"value": None}
        return {"value": statistics.pstdev(self.window)}
'''

# 同一个节点，但用 numpy 算标准差 —— 沙箱 import 白名单必拒（reason=import_denied）。
_BAD_IMPORT_SOURCE = (
    _GOOD_SOURCE
    .replace("import statistics\n", "import numpy as np\n", 1)
    .replace("statistics.pstdev(self.window)", "float(np.std(self.window))", 1))

# while 循环（沙箱死禁：while True 逃逸）——第二种违规形态。
_BAD_WHILE_SOURCE = _GOOD_SOURCE.replace(
    "        if len(self.window) > self.period:\n"
    "            self.window = self.window[-self.period:]\n",
    "        while len(self.window) > self.period:\n"
    "            self.window = self.window[1:]\n", 1)


def _fenced(source: str, lang: str = "python") -> str:
    return f"```{lang}\n{source}```"


class _SequencedLLM:
    """按调用序返回预置 content；每次把 messages **拷贝**下来（循环原地 append，
    不拷就只能看到最终态，断不出"反馈进了第 N 轮"）。"""

    def __init__(self, contents):
        self._contents = list(contents)
        self.calls = []

    def chat(self, messages, tools=None, temperature=0.2, **params):
        idx = len(self.calls)
        self.calls.append({"messages": [dict(m) for m in messages],
                           "temperature": temperature, **params})
        return {"choices": [{"message": {
            "content": self._contents[min(idx, len(self._contents) - 1)]}}]}


def _events(seen) -> list[str]:
    return [e["event"] for e in seen]


# --------------------------------------------------------------------------- #
# 一次到位
# --------------------------------------------------------------------------- #
def test_first_try_success_returns_source_type_and_category():
    """LLM 一次写对 → 返回 {source, type, category, notes}，source 真能过沙箱。"""
    llm = _SequencedLLM([_fenced(_GOOD_SOURCE)])

    result = na.text_to_node("rolling volatility of the close", llm)

    assert set(result) == {"source", "type", "category", "notes"}
    assert result["type"] == _TYPE
    assert result["category"] == "indicator"
    assert result["source"].strip() == _GOOD_SOURCE.strip()
    assert result["notes"] and _TYPE in result["notes"][0]
    assert len(llm.calls) == 1
    # 返回的 source 是真货：交给真沙箱能编译（此处顺带注册，fixture 会清）
    assert not isinstance(compile_node_source(result["source"]), SandboxError)


def test_the_draft_is_not_left_registered_but_the_user_path_registers_it():
    """草稿卫生（本任务的核心不变量）。

    生成期沙箱校验的**副作用就是注册**；用户还没点"注册"，草稿绝不能出现在
    REGISTRY（→ GET /api/nodes / 可被连线编译 / 占掉 type 名）。返回后必须干净；
    而把同一份 source 交给用户路径（compile_node_source，即 POST /api/nodes/custom
    的实现）才真正落地。
    """
    llm = _SequencedLLM([_fenced(_GOOD_SOURCE)])

    result = na.text_to_node("rolling volatility of the close", llm)

    assert _TYPE not in REGISTRY, "the draft node leaked into the global REGISTRY"

    user_path = compile_node_source(result["source"])
    assert not isinstance(user_path, SandboxError), getattr(user_path, "message", None)
    assert _TYPE in REGISTRY and REGISTRY[_TYPE].sandboxed is True


def test_a_repaired_draft_is_not_left_registered_either():
    """自修复路径也一样干净（成功那一轮才注册，那一轮也必须撤销）。"""
    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE), _fenced(_GOOD_SOURCE)])

    na.text_to_node("rolling volatility", llm)

    assert _TYPE not in REGISTRY


def test_unregister_removes_only_sandboxed_defs():
    """registry.unregister 的守卫：沙箱节点可删，内置节点绝不可删。"""
    compile_node_source(_GOOD_SOURCE)
    assert _TYPE in REGISTRY

    assert unregister(_TYPE) is True
    assert _TYPE not in REGISTRY
    assert unregister(_TYPE) is False          # 已经不在，二次调用是 no-op

    assert unregister("ema") is False          # 内置节点：拒绝
    assert "ema" in REGISTRY


# --------------------------------------------------------------------------- #
# 沙箱反馈自修复（核心自证）——用真 node_sandbox
# --------------------------------------------------------------------------- #
def test_sandbox_violation_is_fed_back_and_the_next_source_is_accepted():
    """招牌自证：首版 import numpy → 沙箱 import_denied → 拒绝理由进重试提示 →
    第二版纯 python 通过。全程真沙箱，不是假 sandbox_fn。"""
    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE), _fenced(_GOOD_SOURCE)])

    result = na.text_to_node("rolling volatility of the close over a window", llm)

    assert result["type"] == _TYPE
    assert len(llm.calls) == 2

    # 断言只落在**追加的那条反馈 user 消息**上（系统提示本就含 "numpy"/"import"
    # 字样，对整串断言会永远为真、即便反馈路径被删也绿）
    feedback_msgs = [m["content"] for m in llm.calls[1]["messages"]
                     if m["role"] == "user" and "sandbox REJECTED" in m["content"]]
    assert feedback_msgs, "the sandbox rejection never made it into the retry prompt"
    feedback = feedback_msgs[-1]
    assert "[import_denied]" in feedback
    assert "numpy" in feedback

    # notes 与反馈同源（provenance：UI 显示的就是喂回模型的那句）
    assert len(result["notes"]) == 2
    assert "import_denied" in result["notes"][0]
    assert feedback.split("\n")[-1] in result["notes"][0]


def test_the_bad_import_source_is_really_rejected_by_the_real_sandbox():
    """底座自证：坏源码确实被真 compile_node_source 判 import_denied（不是靠 mock）。"""
    err = compile_node_source(_BAD_IMPORT_SOURCE)
    assert isinstance(err, SandboxError)
    assert err.reason == "import_denied"
    assert _TYPE not in REGISTRY          # 被拒的源码一个字节都没执行


def test_a_second_violation_shape_while_loop_also_round_trips():
    """另一种违规形态（while 禁令）同样进反馈并被修好——不是只对 import 生效。"""
    llm = _SequencedLLM([_fenced(_BAD_WHILE_SOURCE), _fenced(_GOOD_SOURCE)])

    result = na.text_to_node("rolling volatility", llm)

    assert result["type"] == _TYPE
    assert "while" in result["notes"][0]


def test_gives_up_after_max_retries_and_carries_the_notes():
    """始终违规 → max_retries 后抛（不无限循环），异常带 message + 逐轮 notes。"""
    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE)])

    with pytest.raises(na.NodeGenerationError) as ei:
        na.text_to_node("rolling volatility", llm, max_retries=3)

    assert len(llm.calls) == 3
    assert "import_denied" in str(ei.value)
    assert len(ei.value.notes) == 3
    assert all("sandbox rejected" in n for n in ei.value.notes)
    assert _TYPE not in REGISTRY


def test_give_up_error_is_the_shared_generation_error_the_stream_worker_catches():
    """复用蓝图那只异常不是偷懒：``_copilot_ndjson_lines`` 只 except 它来产
    generation_failed 终结帧。换类型 = 流式放弃退化成 internal_error。"""
    from alphaloom.copilot.blueprint import BlueprintGenerationError

    assert na.NodeGenerationError is BlueprintGenerationError


# --------------------------------------------------------------------------- #
# 代码块提取：模型的产物是**代码**不是 JSON，复用不了 _extract_json
# --------------------------------------------------------------------------- #
def test_extracts_a_python_fenced_block():
    llm = _SequencedLLM([_fenced(_GOOD_SOURCE)])
    assert na.text_to_node("x", llm)["type"] == _TYPE


def test_extracts_a_bare_fenced_block_without_a_language_tag():
    llm = _SequencedLLM([_fenced(_GOOD_SOURCE, lang="")])
    assert na.text_to_node("x", llm)["type"] == _TYPE


def test_extracts_a_block_wrapped_in_prose():
    reply = ("Sure! Here is the node you asked for.\n\n"
             f"{_fenced(_GOOD_SOURCE)}\n\n"
             "Let me know if you want a different window length.")
    llm = _SequencedLLM([reply])
    assert na.text_to_node("x", llm)["type"] == _TYPE


def test_extracts_unfenced_source_that_starts_with_an_import():
    """模型忘了围栏、正文前有一句说明 —— 从第一行像源码的行起收到底。"""
    reply = f"Here you go:\n\n{_GOOD_SOURCE}"
    llm = _SequencedLLM([reply])
    assert na.text_to_node("x", llm)["type"] == _TYPE


def test_prefers_the_python_block_when_several_fences_are_present():
    """模型先贴一段示例 JSON/shell 再贴源码 —— 认 python 那块，不认第一块。"""
    reply = ('First, the params I chose:\n```json\n{"period": 20}\n```\n'
             f'And the node:\n{_fenced(_GOOD_SOURCE)}\n')
    llm = _SequencedLLM([reply])
    assert na.text_to_node("x", llm)["type"] == _TYPE


def test_recovers_source_from_a_truncated_unclosed_fence():
    """max_tokens 把收尾的 ``` 截掉了：尾巴照收（真截断了让沙箱报 syntax_error，
    比整轮判"没给代码"省一轮）。"""
    llm = _SequencedLLM([f"```python\n{_GOOD_SOURCE}"])
    assert na.text_to_node("x", llm)["type"] == _TYPE


def test_a_reply_with_no_code_at_all_is_reported_and_fed_back():
    """没代码 → bad_source 事件 + 一条"只回一个 python 代码块"的反馈，然后重试。"""
    llm = _SequencedLLM(["Sorry, I cannot help with that.", _fenced(_GOOD_SOURCE)])
    seen = []

    result = na.text_to_node("x", llm, on_progress=seen.append)

    assert result["type"] == _TYPE
    assert _events(seen) == ["attempt", "bad_source", "attempt", "compiling", "compiled"]
    # 持久化 note 必须带 noteTone 的失败关键字（"invalid"），否则重放/刷新后 RepairTrail
    # 把这条失败尝试渲染成中性灰（直播事件是红的——不锁死就会两处色调不一致）。
    assert "no python code block" in result["notes"][0]
    assert "invalid" in result["notes"][0]
    retry_msgs = [m["content"] for m in llm.calls[1]["messages"] if m["role"] == "user"]
    assert any("python code block" in m for m in retry_msgs[1:])


def test_never_gives_up_silently_when_every_reply_is_prose():
    llm = _SequencedLLM(["nope"])
    with pytest.raises(na.NodeGenerationError) as ei:
        na.text_to_node("x", llm)
    assert len(ei.value.notes) == 3


# --------------------------------------------------------------------------- #
# on_progress：与 blueprint 逐字对齐的事件词表（前端复用同一个渲染器）
# --------------------------------------------------------------------------- #
def test_progress_reports_attempt_compiling_compiled_on_first_try():
    """一次到位：attempt → compiling → compiled。``compiled`` 带 **type**（不是
    blueprint 的 nodes 计数——这里只有一个节点，报它的 type 才有用）。"""
    llm = _SequencedLLM([_fenced(_GOOD_SOURCE)])
    seen = []

    na.text_to_node("rolling volatility", llm, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compiled"]
    assert [e["attempt"] for e in seen] == [1, 1, 1]
    assert seen[-1]["type"] == _TYPE
    assert "nodes" not in seen[-1]


def test_progress_reports_the_sandbox_repair_trail_with_the_rejection_detail():
    """自修复可见化：首轮 compile_failed 带**喂回模型的那行拒绝理由**，次轮 compiled。"""
    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE), _fenced(_GOOD_SOURCE)])
    seen = []

    result = na.text_to_node("rolling volatility", llm, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compile_failed",
                             "attempt", "compiling", "compiled"]
    failed = seen[2]
    assert failed["attempt"] == 1
    assert "import_denied" in failed["detail"]
    # detail 与 notes 同源（与 blueprint 同一条契约）
    assert failed["detail"] in result["notes"][0]
    assert seen[3]["attempt"] == 2


def test_progress_event_names_are_a_subset_of_the_blueprint_vocabulary_plus_bad_source():
    """PIN：前端复用蓝图那套渲染器，所以事件名只允许是 {attempt, compiling,
    compile_failed, compiled} + 唯一改名 bad_json→bad_source。"""
    allowed = {"attempt", "compiling", "compile_failed", "compiled", "bad_source"}
    seen = []
    llm = _SequencedLLM(["prose only", _fenced(_BAD_IMPORT_SOURCE), _fenced(_GOOD_SOURCE)])

    na.text_to_node("x", llm, on_progress=seen.append)

    assert set(_events(seen)) <= allowed
    assert "bad_json" not in _events(seen)


def test_progress_events_are_emitted_even_when_generation_gives_up():
    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE)])
    seen = []

    with pytest.raises(na.NodeGenerationError):
        na.text_to_node("x", llm, max_retries=3, on_progress=seen.append)

    assert _events(seen) == ["attempt", "compiling", "compile_failed"] * 3
    assert [e["attempt"] for e in seen if e["event"] == "attempt"] == [1, 2, 3]


def test_a_throwing_on_progress_never_breaks_generation():
    """观察者杀不了生成：回调每次都炸，自修复循环仍跑完并返回可用源码。"""
    def _boom(_event):
        raise RuntimeError("the UI observer exploded")

    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE), _fenced(_GOOD_SOURCE)])

    result = na.text_to_node("x", llm, on_progress=_boom)

    assert result["type"] == _TYPE
    assert len(llm.calls) == 2
    assert _TYPE not in REGISTRY


# --------------------------------------------------------------------------- #
# 模型覆写 / request 形状稳定（离线种子 key 嵌整份 request）
# --------------------------------------------------------------------------- #
class _CapturingTransport:
    def __init__(self, content):
        self.requests = []
        self._content = content

    def __call__(self, request):
        self.requests.append(json.loads(json.dumps(request)))
        return {"choices": [{"message": {"content": self._content}}]}


def _rec_client(tmp_path, content, name="rec"):
    tr = _CapturingTransport(content)
    return RecordingLLMClient(tr, tmp_path / f"{name}.sqlite",
                              model="client-own-model", offline=False), tr


def test_without_model_override_the_request_shape_is_the_copilot_standard(tmp_path):
    """model=None → **一个键都不加**：request 恰好 {model, messages, temperature,
    max_tokens}，model 就是客户端自己的（与 blueprint/optimize 同形，回放 key 稳定）。"""
    client, tr = _rec_client(tmp_path, _fenced(_GOOD_SOURCE))

    na.text_to_node("rolling volatility", client)

    req = tr.requests[0]
    assert set(req) == {"model", "messages", "temperature", "max_tokens"}
    assert req["model"] == "client-own-model"
    assert req["temperature"] == 0.2


def test_model_override_replaces_the_client_model_on_every_attempt(tmp_path):
    llm = _SequencedLLM([_fenced(_BAD_IMPORT_SOURCE), _fenced(_GOOD_SOURCE)])

    na.text_to_node("x", llm, model="xopglm52")

    assert len(llm.calls) == 2
    assert all(c.get("model") == "xopglm52" for c in llm.calls)


def test_on_progress_none_keeps_the_request_bytes_identical(tmp_path):
    """观察与否，发给 LLM 的 request 逐字相同、返回值一模一样（纯观察接缝）。"""
    quiet_client, quiet_tr = _rec_client(tmp_path, _fenced(_GOOD_SOURCE), name="quiet")
    quiet = na.text_to_node("rolling volatility", quiet_client)

    watched_client, watched_tr = _rec_client(tmp_path, _fenced(_GOOD_SOURCE), name="watched")
    seen = []
    watched = na.text_to_node("rolling volatility", watched_client, on_progress=seen.append)

    assert watched_tr.requests == quiet_tr.requests
    assert watched == quiet
    assert seen


# --------------------------------------------------------------------------- #
# 系统提示词：静态 + 与真沙箱契约同步
# --------------------------------------------------------------------------- #
def test_system_prompt_is_static_and_registry_independent():
    """刻意不含节点目录：目录随"跑了哪些测试 / 注册过哪些自定义节点"漂移，会让
    已提交的离线种子随机 miss。静态串 → 回放 key 稳定（无需 frozen-sha canary）。"""
    prompt = na.NODE_SYSTEM_PROMPT
    before = prompt
    compile_node_source(_GOOD_SOURCE)          # 往 REGISTRY 里塞一个新节点
    assert na.NODE_SYSTEM_PROMPT == before     # 提示词一个字节都不动
    # 也不含蓝图目录的招牌记号（那是另一条路径的东西）
    assert "NODE CATALOG" not in prompt


def test_system_prompt_matches_the_real_sandbox_contract():
    """漂移守门：静态提示词里的规则必须与 node_sandbox 的白名单逐项对上。

    静态串换来稳定回放 key，代价是它会随沙箱收紧而**悄悄过时**——教给 LLM 一份
    过期契约 = 每次生成白烧一轮修复。这条测试就是那个代价的对冲。
    """
    prompt = na.NODE_SYSTEM_PROMPT

    for module in sorted(sb.ALLOWED_IMPORTS):
        assert module in prompt, f"import allowlist entry {module!r} missing from prompt"

    plain_forbidden = sorted(n for n in sb.FORBIDDEN_NAMES if not n.startswith("__"))
    missing = [n for n in plain_forbidden
               if not re.search(rf"\b{re.escape(n)}\b", prompt)]
    assert not missing, f"forbidden names missing from the prompt: {missing}"

    assert str(sb.MAX_RANGE) in prompt
    assert str(sb.MAX_LOOP_WORK) in prompt

    for pin in PinType:
        assert pin.value in prompt, f"PinType {pin.value!r} missing from the prompt"

    low = prompt.lower()
    for rule in ("while", "dunder", "underscore", "lambda", "try", "risk_stamped_signal"):
        assert rule in low, f"sandbox rule {rule!r} not taught"
    # 成本证书必须诚实申报（沙箱节点运行期拿不到 LLM 句柄）
    assert "llm_calls_per_bar=0" in prompt and "deterministic=True" in prompt


def test_system_prompt_example_node_is_itself_sandbox_legal():
    """提示词里那个"照抄这个形状"的例子必须是**真的**能过沙箱的节点。

    教一个自己都通不过校验的例子，是最贵的一种谎：模型会照抄，然后每次都被拒。
    这里把例子从提示词里抠出来交给真沙箱跑一遍。
    """
    block = re.search(r"\n    import statistics\n(?:    .*\n|\n)+", na.NODE_SYSTEM_PROMPT)
    assert block, "the @node example block moved — update this test with it"
    example = "\n".join(
        line[4:] if line.startswith("    ") else line
        for line in block.group(0).strip("\n").split("\n"))

    result = compile_node_source(example)

    assert not isinstance(result, SandboxError), getattr(result, "message", None)
    assert result.type == "close_zscore"
    assert result.outputs == {"value": PinType.SERIES}
    assert result.cost.llm_calls_per_bar == 0 and result.cost.deterministic is True


def test_system_prompt_demands_a_single_python_code_block():
    prompt = na.NODE_SYSTEM_PROMPT
    assert "```python" in prompt
    assert "ONLY" in prompt
    assert "EXACTLY ONE class" in prompt
