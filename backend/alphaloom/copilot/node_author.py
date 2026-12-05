# free signals: https://194-242-56-10.sslip.io/m/gh
"""Copilot Text-to-Node（T4）：自然语言 → **沙箱安全**的自定义节点源码。

自修复循环的第三个实例，也是最"硬"的一个 —— 前两个（``text_to_blueprint`` /
``optimize``）的验证器是**编译器**，这里的验证器是**沙箱**：

    LLM 写节点源码 → node_sandbox.compile_node_source(src) → 通过则返回源码；
    被拒（import 白名单 / dunder 逃逸 / while / 危险名字 …）则把 SandboxError
    的 {reason, message, lineno} 原样喂回提示，让 LLM 读着安全边界的拒绝理由
    自己改，重试 ≤3 轮。

自证的点与蓝图那条一样，但赌注更大：这不是"图连错线"，是"能不能在一个真正的安全
边界前面把代码写对"。沙箱不讲情面（宁可保守拒绝也不漏），LLM 只能顺着它的规则走。

**草稿卫生（本模块最容易搞错的一条）**：``compile_node_source`` 的校验**副作用就是
注册**——它跑通即把节点热注册进进程级 ``REGISTRY``。生成阶段用户还没点"注册"，草稿
绝不能出现在 ``GET /api/nodes`` 里，也不能占掉那个 type 名（同名重生成会撞
"already registered"）。所以本模块在校验成功后**立刻**把它摘掉
（``registry.unregister``，只删 sandboxed 定义）；真正落地由用户点"注册"后走既有的
``POST /api/nodes/custom`` 完成——那条端点一个字都没改。

**事件词表（与 blueprint 逐字对齐，前端复用同一个渲染器）**：
    blueprint                          node_author
    {"event":"attempt", attempt}    →  同（逐字）
    {"event":"compiling", attempt}  →  同（逐字；这里"编译"= 过沙箱校验）
    {"event":"compile_failed", attempt, detail}
                                    →  同（detail = 沙箱拒绝理由，与 notes 同源）
    {"event":"bad_json", attempt}   →  {"event":"bad_source", attempt}
                                       （唯一改名：这里的产物是**代码**不是 JSON）
    {"event":"compiled", attempt, nodes:N}
                                    →  {"event":"compiled", attempt, type:"<t>"}
                                       （节点只有一个，报它的 type 比报数字有用）
"""
from __future__ import annotations

import re
from typing import Any, Callable

from alphaloom.copilot.blueprint import BlueprintGenerationError, _content, _emitter, _model_kwargs

# 放弃时抛的异常**复用蓝图那只**（不是偷懒）：``api/app.py`` 的
# ``_copilot_ndjson_lines`` 工作线程只 except 这一个类型来产出
# ``{"event":"error","error":"generation_failed", notes:[…]}`` 终结帧；换个兄弟类
# 就得同步改那段共享代码（或者流式端点的放弃会退化成 internal_error）。message +
# notes 两个契约字段本模块原样沿用。
NodeGenerationError = BlueprintGenerationError

__all__ = ["NODE_SYSTEM_PROMPT", "NodeGenerationError", "BlueprintGenerationError",
           "text_to_node", "default_sandbox_fn"]


# --------------------------------------------------------------------------- #
# 系统提示词：**静态常量**（刻意不从 REGISTRY 动态拼目录）
#
# 写一个节点不需要知道别的节点长什么样——需要的是沙箱契约、@node 形状和引脚词表，
# 三者都是静态的。静态串换来的是**稳定的回放 key**：录制回放的 key 嵌整份 request，
# 而 REGISTRY 会随"这次跑了哪些测试 / 用户注册过哪些自定义节点"漂移，动态目录会让
# 已提交的离线种子行随机 miss（蓝图那条路径为此付出了一个 frozen-sha canary 的代价，
# 这里从设计上绕开）。
#
# 契约文字与 ``sandbox/node_sandbox.py`` 的白名单**必须同步**——静态串会漂移，所以
# 配了一个漂移测试（test_node_author.py::test_system_prompt_matches_the_real_sandbox_
# contract）逐项比对 FORBIDDEN_NAMES / ALLOWED_IMPORTS / MAX_RANGE。
# --------------------------------------------------------------------------- #
NODE_SYSTEM_PROMPT = """\
You write ONE custom AlphaLoom node as sandboxed Python source code.
Reply with ONLY a single ```python code block. No prose before it, none after it.

THE @node CONTRACT
Declare EXACTLY ONE class decorated with @node. This is a complete, legal node —
copy its shape:

    import statistics
    from alphaloom.graph.types import CostAnnotation, ParamSpec, PinType
    from alphaloom.sandbox.node_sandbox import node

    @node(type="close_zscore", category="indicator",
          inputs={"candle": PinType.CANDLE},
          outputs={"value": PinType.SERIES},
          params={"period": ParamSpec(type=int, default=20, min=2, max=500,
                                      label="Period", help="window length in bars")},
          cost=CostAnnotation(llm_calls_per_bar=0, max_tokens_per_call=0,
                              latency_class="fast", deterministic=True),
          title="Close z-score", description="z-score of the close over a window",
          icon="\U0001F4CA")
    class CloseZScoreNode:
        def setup(self, params):
            self.period = int(params.get("period", 20))
            self.window = []

        def on_bar(self, ctx, inputs):
            candle = inputs["candle"]
            if candle is None:
                return {"value": None}
            self.window.append(float(candle["close"]))
            if len(self.window) > self.period:
                self.window = self.window[-self.period:]
            if len(self.window) < self.period:
                return {"value": None}
            spread = statistics.pstdev(self.window)
            if spread <= 0.0:
                return {"value": 0.0}
            mean = statistics.fmean(self.window)
            return {"value": (self.window[-1] - mean) / spread}

Rules for the decorator and the class:
- type: a NEW unique snake_case identifier nobody else uses. category: one of
  data | indicator | decision | risk | execution | analysis.
- inputs / outputs: dicts of pin name -> PinType member. Every value MUST be a
  real PinType member (not a string, not a list) or the node is rejected.
- params: dict of name -> ParamSpec(type=int|float|str|bool, default=..., min=,
  max=, label=, help=, choices=, required=, unit=). A bare type (e.g. `float`)
  also works but a ParamSpec with a default is much better.
- cost: CostAnnotation(llm_calls_per_bar=0, max_tokens_per_call=0,
  latency_class="fast", deterministic=True). Declare it HONESTLY and declare it
  exactly like that: a sandboxed node is pure compute — it gets NO LLM handle at
  runtime, so it can never make a call, and claiming otherwise is a lie the cost
  certificate would carry into every backtest.
- The class needs setup(self, params) and on_bar(self, ctx, inputs). on_bar
  returns a dict keyed by your OUTPUT pin names; return None for "not warm yet".
  Per-node scratch state lives on self (self.window, self.prev, ...); self.state
  is a dict the debugger shows. Never touch ctx beyond reading it.

PIN TYPES (the whole vocabulary — nothing else exists)
- PinType.CANDLE  "candle"  one bar: {"ts","open","high","low","close","volume"}
- PinType.SERIES  "series"  a per-bar number (float) or None while warming up
- PinType.SIGNAL  "signal"  {"side": "long"|"short"|"flat"|"hold", "qty": float,
                             "stop": float|None, "reason": str}
- PinType.BOOL    "bool"    a per-bar boolean
- PinType.TEXTS   "texts"   a list[str]
- PinType.EXEC    "exec"    execution ordering only
- PinType.RISK_STAMPED_SIGNAL ("risk_stamped_signal") is RESERVED for the built-in
  RiskGate. Declaring it as one of YOUR outputs is forgery of the risk stamp and
  is rejected outright.

THE SANDBOX CONTRACT (your source is AST-whitelisted before it ever runs)
- Imports: ONLY `math`, `statistics`, `alphaloom.graph.types`,
  `alphaloom.sandbox.node_sandbox`. Nothing else — no numpy, no pandas, no
  collections, no os, no typing, no `from __future__ import ...`. Relative
  imports and `import *` are rejected too.
- NO `while` loops at all. `for` is allowed; a `range(...)` bound that is a
  literal (or statically computable) above 100000 is rejected, and so is nested
  loop/comprehension work above 1000000.
- NO attribute or name starting with an underscore. That bans every dunder
  (__class__, __globals__, __subclasses__, __dict__, __import__, ...) AND plain
  private names like self._buf. Also banned by name: .format / .format_map.
- These names may NOT appear anywhere, not even shadowed or reassigned:
  breakpoint, bytearray, classmethod, compile, delattr, dir, eval, exec, exit,
  getattr, globals, hasattr, help, input, locals, memoryview, object, open,
  quit, setattr, staticmethod, super, type, vars.
  (`type="my_node"` as a keyword ARGUMENT is fine — that is not a name.
  `type(x)` as a call is not.)
- NO lambda, no try/except, no raise, no assert, no del, no with, no global /
  nonlocal, no yield, no async / await, no decorators other than @node, no
  @classmethod / @staticmethod.
- Allowed calls: abs min max sum len round pow divmod int float bool str list
  dict tuple set frozenset sorted reversed enumerate zip map filter range all
  any bytes complex print repr format isinstance — plus math.* / statistics.*
  and methods on your own values.
- Pure compute only: no file, network, clock, or randomness. Same inputs must
  give the same outputs on every replay.

If a previous attempt was rejected you will be given the sandbox's exact reason,
message and line number. Fix EXACTLY that and reply with ONLY the corrected
python code block."""


# --------------------------------------------------------------------------- #
# 源码提取：模型返回的是**代码**不是 JSON，所以复用不了 blueprint._extract_json
# --------------------------------------------------------------------------- #
_PY_LANGS = frozenset({"", "python", "py", "python3", "py3"})
# 闭合围栏：```lang\n<body>``` （lang 可空）。非贪婪 → 取第一个完整块。
_FENCE_RE = re.compile(r"```[ \t]*([A-Za-z0-9_+#-]*)[ \t]*\r?\n(.*?)```", re.DOTALL)
# 未闭合围栏（模型被 max_tokens 截断，收尾的 ``` 没吐出来）——尾巴照收，
# 真截断了让沙箱以 syntax_error 拒绝并喂回去，比整轮判"没给代码"更省一轮。
_OPEN_FENCE_RE = re.compile(r"```[ \t]*[A-Za-z0-9_+#-]*[ \t]*\r?\n")
# 裸源码（模型忘了围栏，正文前后裹着说明文字）：从第一行**像 Python 源码开头**的
# 行起收到底。保守只认这四种开头——节点源码必然以 import/from/@node/class 起手。
_SOURCE_START_RE = re.compile(r"^(?:from\s+\w|import\s+\w|@\s*node\b|class\s+\w)", re.M)


def _extract_code(text: str) -> str | None:
    """从模型回复里取出 python 源码；取不到返回 None（→ bad_source 事件）。

    优先级：python 围栏 > 任意围栏 > 未闭合围栏的尾巴 > 裸源码启发式。
    取不出来时**不猜**——返回 None 让循环发一条"请只回一个 python 代码块"的反馈，
    比把说明文字当源码丢进沙箱换一个 syntax_error 更接近真正的病因。
    """
    if not text or not text.strip():
        return None

    blocks = _FENCE_RE.findall(text)
    if blocks:
        for lang, body in blocks:
            if lang.lower() in _PY_LANGS and body.strip():
                return body.strip("\r\n").rstrip()
        for _lang, body in blocks:
            if body.strip():
                return body.strip("\r\n").rstrip()

    opened = _OPEN_FENCE_RE.search(text)
    if opened is not None:
        tail = text[opened.end():]
        if tail.strip():
            return tail.strip("\r\n").rstrip()

    start = _SOURCE_START_RE.search(text)
    if start is not None:
        bare = text[start.start():].strip("\r\n").rstrip()
        if bare.strip():
            return bare
    return None


def default_sandbox_fn(source: str):
    """默认验证器 = 真沙箱（``sandbox.node_sandbox.compile_node_source``）。

    延迟 import：copilot 包不该在 import 期就把沙箱（及其 REGISTRY 依赖）拖进来。
    返回 NodeDef（通过）或 SandboxError（被拒，**返回不抛**）。
    """
    from alphaloom.sandbox.node_sandbox import compile_node_source
    return compile_node_source(source)


def _sandbox_feedback(err) -> str:
    """SandboxError → 喂回 LLM 的一行结构化反馈（reason + message + lineno）。

    与 notes / compile_failed 事件的 detail **同源**：UI 上看到的那句，就是真喂给
    模型的那句（不是另写一套措辞）。
    """
    detail = err.to_dict() if hasattr(err, "to_dict") else {}
    reason = detail.get("reason") or getattr(err, "reason", "rejected")
    message = detail.get("message") or str(err)
    lineno = detail.get("lineno", getattr(err, "lineno", None))
    line = f"[{reason}] {message}"
    if lineno:
        line += f" (line {lineno})"
    return line


def text_to_node(
    nl: str,
    llm,
    *,
    sandbox_fn: Callable[[str], Any] | None = None,
    max_retries: int = 3,
    temperature: float = 0.2,
    model: str | None = None,
    on_progress: Callable[[dict], None] | None = None,
) -> dict:
    """自然语言 → 沙箱安全的自定义节点源码。沙箱拒绝理由喂回重试 ≤max_retries。

    返回 ``{"source": <str>, "type": <str>, "category": <str>, "notes": [...]}``。
    始终被拒 → ``NodeGenerationError``（= BlueprintGenerationError，含最后一轮沙箱
    拒绝理由 + notes）。

    ``model`` 非空 → 每一轮（含重试）都用该模型覆写客户端 model（离线回放 key 嵌
    整份 request，所以 None 时**一个键都不加**，见 blueprint._model_kwargs）。
    ``on_progress`` 非空 → 进度事件实时回调（纯观察，见 blueprint._emitter；观察者
    抛异常也杀不掉生成）。

    **返回时 REGISTRY 里没有这个 type** —— 校验期的注册副作用已被撤销，落地注册是
    用户点"注册"后 ``POST /api/nodes/custom`` 的事（见模块 docstring 的草稿卫生）。
    """
    # 延迟 import（与 default_sandbox_fn 同一理由）：copilot 是纯提示词/循环层，
    # 不该在 import 期就把 REGISTRY / 沙箱拖进来。
    from alphaloom.nodes.registry import REGISTRY, unregister
    from alphaloom.sandbox.errors import SandboxError

    if sandbox_fn is None:
        sandbox_fn = default_sandbox_fn
    emit = _emitter(on_progress)
    model_kwargs = _model_kwargs(model)
    messages = [
        {"role": "system", "content": NODE_SYSTEM_PROMPT},
        {"role": "user", "content": f"Write a custom AlphaLoom node for: {nl}"},
    ]
    notes: list[str] = []
    last_feedback = ""

    for attempt in range(1, max_retries + 1):
        emit(event="attempt", attempt=attempt)
        response = llm.chat(messages, temperature=temperature, max_tokens=4096,
                            **model_kwargs)
        reply = _content(response)
        source = _extract_code(reply)
        if source is None:
            emit(event="bad_source", attempt=attempt)
            last_feedback = ("Your reply contained no python code block. Reply with "
                             "ONLY a single ```python code block holding one @node class.")
            # 措辞含 "invalid"（noteTone 的失败关键字之一，见 CopilotTrail.tsx）：
            # 持久化的 RepairTrail 只有这行文本可读，不带 event 类型，全靠正则嗅
            # 失败词才染红。直播的 bad_source 事件走 event 类型直给红，本来就红；
            # 但重放/刷新后只剩这行 note——不含关键字就渲染成中性灰，看着像正常一步
            # （与蓝图 sibling 的 "reply was not valid JSON" 同一招）。
            notes.append(f"attempt {attempt}: reply was invalid — no python code block")
            messages.append({"role": "assistant", "content": reply})
            messages.append({"role": "user", "content": last_feedback})
            continue

        emit(event="compiling", attempt=attempt)
        # 校验前快照：只撤销**本轮新增**的注册（若模型抄了一个已存在的 type，沙箱
        # 自己会以 exec_error "already registered" 拒绝，那个既有节点与我们无关）。
        before = set(REGISTRY)
        result = sandbox_fn(source)
        if not isinstance(result, SandboxError):
            node_type = str(getattr(result, "type", "") or "")
            category = str(getattr(result, "category", "") or "")
            # —— 草稿卫生：撤销校验的注册副作用（模块 docstring）。unregister 只删
            # sandboxed 定义，内置节点碰不到；用户点"注册"时由 /api/nodes/custom
            # 用同一份 source 真正落地。
            if node_type and node_type not in before:
                unregister(node_type)
            notes.append(
                f"attempt {attempt}: sandbox accepted node {node_type!r} [{category}]")
            emit(event="compiled", attempt=attempt, type=node_type)
            return {"source": source, "type": node_type, "category": category,
                    "notes": notes}

        last_feedback = _sandbox_feedback(result)
        notes.append(f"attempt {attempt}: sandbox rejected -> {last_feedback}")
        emit(event="compile_failed", attempt=attempt, detail=last_feedback)
        messages.append({"role": "assistant", "content": reply})
        messages.append({
            "role": "user",
            "content": (
                "The sandbox REJECTED your node source. Fix EXACTLY this and reply "
                f"with ONLY the corrected python code block:\n{last_feedback}"),
        })

    raise NodeGenerationError(
        f"could not generate a sandbox-safe node after {max_retries} attempts; "
        f"last sandbox rejection:\n{last_feedback}", notes)
