# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""授权实盘评估的成本估算（"record mode" 的代价面）。

消融 / 进化在 **Live 模式**下跑用户自己的蓝图，就是在烧真配额：每根 bar、每条臂、
每个变异提案都是一次真实网络调用，而录制层（``llm/recording.py``）会把它们**自动**
写进录制库——所以这条路径本身就是"录制模式"，不需要新机制。缺的是**知情同意**：
用户点下去之前得先看见"这一跑大概几次调用、多少输入 token、多久"。

本模块就是那份估算。纯算术：只读编译证书 + 棒数，零 IO、零配额、零 LLM。

诚实性四条铁律（测试锁定）：

1. **消融的 no_rag 臂是否免费，是要逐图判定的条件，不是定律**。它在**招牌蓝图上**
   免费：``no_rag`` 只做图手术旁路 RAG 链，而 committee 的输入引脚只有 candle/atr
   （知识链在它下游），于是每一次请求都与 full 臂逐字相同；录制层是"先查缓存再走
   网络"，同一次跑里 full 臂刚写下的条目正好被 no_rag 命中 → 零新增网络调用。
   （由种子录制实证：见 ``eval/demo_coords.py`` 与 ``scripts/seed_recordings.py``。）

   **但存在把 RAG 改动回灌进提示词的隐蔽通道**：``experience_write`` 落库 →
   ``experience_retrieve`` / ``calibration_retrieve`` 读回 → 喂进某个 LLM 节点的
   输入（如 ``pa_agent.lessons``）。RAG 手术会改变成交行为 → 改变落库内容 →
   改变读回的 lessons → **提示词发散、缓存不再命中**。这条回路在场时 no_rag 是
   要付钱的臂，:func:`_no_rag_is_cache_shadowed` 走编译后的绑定图检测它。

2. **不能定价的东西就不卖**。``param_only=False`` 的进化允许**结构变异**——一个
   patch 就能加进一个 committee（3 次/bar），把 36 次的报价变成几千次。给它开一个
   带数字的"上界"就是骗人，故 :func:`estimate_evolve` 在结构模式下直接抛
   :class:`UnpriceableLiveEval`，端点转成拒绝（不给报价卡）。

3. **进化按上界报**。``param_only=True`` 时上界是真的（``apply_patch`` 拒绝一切
   结构键，节点集合恒等于种子）：每个变异提案最多烧
   1 + :data:`~alphaloom.evolve.lab.MAX_REPAIR_RETRIES` 轮；适应度回测按"孩子全部
   编译通过"算。估算宁可高报也不低报——用户按它做的是"要不要花钱"的决定。

4. **token 只在证书说自己完整时发布**。``input_estimate_complete=False`` 意味着
   某个 LLM 节点没有静态字符估计器，任何数字都只是部分和——报 None，不冒充总量
   （与 :class:`~alphaloom.graph.cost.CostCertificate` 同一教义）。

估算字典形状（前端契约，四个键）::

    {"llm_calls": int,
     "est_input_tokens": {"floor": int, "ceiling": int} | None,
     "est_wall_seconds": {"floor": int, "ceiling": int},
     "basis": str}

``basis`` 是一句自述出处的人话：算式怎么来的、延迟区间是谁测的、token 比率是哪次
实测——用户看得见依据才谈得上"知情"。
"""
from __future__ import annotations

import math

from alphaloom.evolve.lab import MAX_REPAIR_RETRIES
from alphaloom.graph.cost import TOKEN_RATIO_BASIS, TOKENS_PER_CHAR

# 单次实盘评估的调用上限（授权也不给过）。2000 次 × 6-15 s/次 ≈ 3.3-8.3 小时：
# 这两条端点是**同步** def 端点（FastAPI 丢线程池、直接返回报告，没有 RunService
# 的异步进度/取消通道），跑几小时的请求必然先被浏览器/反代的 HTTP 超时掐断，
# 用户拿不到报告却已经把配额烧光了——这是"授权"也无法兑现的承诺。故超限直接
# 422 拒绝并建议缩小窗口，而不是接下一个注定拿不回结果的活。
LIVE_EVAL_CALL_CAP = 2000

# 单次 LLM 调用的墙钟区间（秒）。实测出处见 LATENCY_BASIS —— 探针实测
# min 4.5 / avg 6.6 / max 14.0 s，这里取 [6, 15] 作为"平均量级 ~ 最坏量级"的
# 标注区间（floor 用 avg 而非 min：估算是给用户做预算的，不是给自己贴金的）。
CALL_SECONDS_FLOOR = 6
CALL_SECONDS_CEILING = 15
LATENCY_BASIS = (
    "6-15 s per LLM call; measured by the 5m stability probe (xfyun "
    "astron-code-latest via the project transport with_retry, n=5: min 4.5s, "
    "avg 6.6s, max 14.0s - docs/project-status.md)")

# 可能与 full 臂逐字同请求的臂（**条件成立时**才免费，见 _no_rag_is_cache_shadowed）。
CACHE_SHADOWED_ARMS = frozenset({"no_rag"})

# RAG 改动回灌提示词的隐蔽通道：写库节点 + 读库节点，读出的内容进了某个 LLM 节点。
EXPERIENCE_WRITE_TYPES = frozenset({"experience_write"})
EXPERIENCE_READ_TYPES = frozenset({"experience_retrieve", "calibration_retrieve"})

_NO_RAG_FREE_NOTE = (
    "the no_rag arm is not counted: it only bypasses the RAG chain downstream of "
    "the LLM node(s), so its requests are byte-identical to the full arm's and hit "
    "the recording cache written moments earlier in the same run (zero extra "
    "network calls)")
_NO_RAG_PAID_NOTE = (
    "the no_rag arm IS counted: this blueprint feeds an experience store "
    "(experience_write -> experience/calibration_retrieve) back into an LLM node's "
    "inputs, so removing the RAG chain changes trading behaviour, which changes "
    "what is written and read back, which changes the prompts - the cache cannot "
    "shadow this arm")


class UnpriceableLiveEval(Exception):
    """这一跑的实盘成本无法诚实地设上界——拒绝报价（端点转成拒绝，不给报价卡）。

    卖点在于**不卖没法定价的东西**：一个带数字但可能差两个数量级的"上界"，比
    干脆说"算不出来"危险得多——用户是照着那个数字掏钱的。
    """


def _llm_node_ids(compiled) -> set[str]:
    """图里真正调 LLM 的节点 id。

    真源是成本证书的 ``est_input_chars_per_bar``——``build_certificate`` 只把
    ``llm_calls_per_bar > 0`` 的节点放进这个 dict（缺钩子的记 None，键仍在），
    所以它的键集恰好是 LLM 节点集，且已是**子图展开后**的口径。
    """
    cert = getattr(compiled, "certificate", None)
    return set(getattr(cert, "est_input_chars_per_bar", {}) or {})


def _no_rag_is_cache_shadowed(compiled) -> bool:
    """no_rag 臂的请求是否必然与 full 臂逐字相同（→ 全部命中缓存，不花钱）。

    只有一种已知的反例通道：``experience_write`` 把成交结果落库，
    ``experience_retrieve`` / ``calibration_retrieve`` 把它读回来，读回的内容
    （沿绑定图）流进了某个 LLM 节点的输入。此时 RAG 手术改变成交 → 改变库内容
    → 改变提示词，缓存必然落空。检测走编译结果的 ``bindings``（展开后的真实
    接线），而不是原始 loom——子图里藏着同样的回路也照样算。

    招牌 ``agent_committee.loom`` 里 ``xp.lessons`` **没有接出去**（committee 无
    lessons 引脚），回路不闭合 → 仍是免费臂，与种子录制一致。
    """
    types = {nid: getattr(spec, "type", None)
             for nid, spec in (getattr(compiled, "nodes", {}) or {}).items()}
    if not any(t in EXPERIENCE_WRITE_TYPES for t in types.values()):
        return True
    llm_ids = _llm_node_ids(compiled)
    if not llm_ids:
        return True
    # 绑定表是 {dst: [InputBinding(dst_port, src_node, ...)]} —— 反转成前向邻接。
    forward: dict[str, set[str]] = {}
    for dst, bindings in (getattr(compiled, "bindings", {}) or {}).items():
        for b in bindings:
            forward.setdefault(b.src_node, set()).add(dst)
    seen: set[str] = set()
    stack = [nid for nid, t in types.items() if t in EXPERIENCE_READ_TYPES]
    while stack:
        nid = stack.pop()
        if nid in seen:
            continue
        seen.add(nid)
        if nid in llm_ids:
            return False               # 读库内容进了 LLM 节点 → 回路闭合
        stack.extend(forward.get(nid, ()))
    return True


def effective_arms(arms, *, no_rag_is_shadowed: bool = True) -> list[str]:
    """要真花钱的臂（按传入顺序；影子臂只在条件成立时剔除）。"""
    if not no_rag_is_shadowed:
        return list(arms)
    return [a for a in arms if a not in CACHE_SHADOWED_ARMS]


def _calls_per_bar(compiled) -> int:
    cert = getattr(compiled, "certificate", None)
    return int(getattr(cert, "llm_calls_per_bar", 0) or 0)


def _wall_seconds(llm_calls: int) -> dict:
    return {"floor": llm_calls * CALL_SECONDS_FLOOR,
            "ceiling": llm_calls * CALL_SECONDS_CEILING}


def _token_interval(compiled, evaluated_bars: int) -> tuple[dict | None, str]:
    """证书的每棒输入字符区间 × 被评估棒数 × 证书自己的换算比率。

    返回 ``(区间 | None, basis 片段)``。证书 partial（某 LLM 节点没有静态字符
    估计器）→ ``None`` + 一句说明——部分和不冒充总量。
    """
    cert = getattr(compiled, "certificate", None)
    if cert is None or not getattr(cert, "input_estimate_complete", False):
        return None, ("input tokens not published: the compile certificate's "
                      "per-bar input-char estimate is partial (an LLM node has no "
                      "static estimator), and a partial sum must never masquerade "
                      "as the total")
    per_node = getattr(cert, "est_input_chars_per_bar", {}) or {}
    chars_floor = sum(int(v["floor"]) for v in per_node.values() if v)
    chars_ceiling = sum(int(v["ceiling"]) for v in per_node.values() if v)
    interval = {
        "floor": math.floor(chars_floor * evaluated_bars * TOKENS_PER_CHAR),
        "ceiling": math.ceil(chars_ceiling * evaluated_bars * TOKENS_PER_CHAR),
    }
    basis = (f"input tokens {interval['floor']}-{interval['ceiling']} = certificate "
             f"est_input_chars_per_bar [{chars_floor}, {chars_ceiling}] chars/bar x "
             f"{evaluated_bars} evaluated bars x "
             f"{getattr(cert, 'token_ratio_basis', TOKEN_RATIO_BASIS)}")
    return interval, basis


def estimate_ablation(compiled, bars: int, arms) -> dict:
    """消融一次实盘跑的成本估算。

    ``compiled`` 是编译结果（带成本证书）；``bars`` 是窗口内的棒数；``arms``
    是端点预筛后的臂名序列（见 :func:`effective_arms` 的缓存影子规则）。
    """
    bars = max(0, int(bars))
    shadowed = _no_rag_is_cache_shadowed(compiled)
    eff = effective_arms(arms, no_rag_is_shadowed=shadowed)
    calls_per_bar = _calls_per_bar(compiled)
    evaluated_bars = bars * len(eff)
    llm_calls = calls_per_bar * evaluated_bars
    tokens, token_basis = _token_interval(compiled, evaluated_bars)
    parts = [
        f"{llm_calls} live LLM calls = {calls_per_bar} call(s)/bar (compile "
        f"certificate) x {bars} bars x {len(eff)} effective arm(s) "
        f"{eff or '[]'} of {list(arms)}",
    ]
    if "no_rag" in arms:
        parts.append(_NO_RAG_FREE_NOTE if shadowed else _NO_RAG_PAID_NOTE)
    parts.append(token_basis)
    parts.append(LATENCY_BASIS)
    return {
        "llm_calls": llm_calls,
        "est_input_tokens": tokens,
        "est_wall_seconds": _wall_seconds(llm_calls),
        "basis": "; ".join(parts),
    }


def estimate_evolve(seed_compiled, train_bars: int, valid_bars: int,
                    population: int, generations: int, *, param_only: bool) -> dict:
    """进化一次实盘跑的成本估算（上界）。**只有 param_only 模式可定价。**

    ``param_only=False``（``EvolveIn`` 的默认值！）允许结构变异：一个 patch 就能
    往图里加一个 committee（3 次/bar），此后每一代的每一次适应度回测都按新造价
    计费——种子证书的 ``llm_calls_per_bar`` 对孩子毫无约束力，"上界"这个词在这里
    是假的。既然定不出上界就不定价：直接抛 :class:`UnpriceableLiveEval`。
    ``param_only=True`` 时 :func:`~alphaloom.evolve.lab.apply_patch` 拒绝一切结构
    键（节点集合与种子逐位相同），下面的算式才真是上界。

    两项相加：

    - **变异算子**：``population × generations`` 个提案，每个最多
      ``1 + MAX_REPAIR_RETRIES`` 次 chat（编译失败回喂自修复）。种子是否确定性
      都要付这笔——变异算子本身就是 LLM。
    - **适应度回测**：只有 LLM 种子才有。``lab.evolve`` 跑种子 1 次 train、每个
      编译通过的孩子 1 次 train、冠军 1 次 valid，故上界
      ``calls/bar × ((1 + children) × train_bars + valid_bars)``。确定性种子
      （``llm_calls_per_bar == 0``）此项为 0。

    token 一律 None：变异提示词（蓝图 JSON + 节点目录）没有静态字符估计，证书
    只覆盖蓝图内的 LLM 节点——发布任何数字都是拿部分和冒充总量。
    """
    if not param_only:
        raise UnpriceableLiveEval(
            "structural evolution can add LLM nodes mid-run, so its live cost "
            "cannot be bounded; run with param_only=true (priced ceiling) or use "
            "the offline demo")
    train_bars = max(0, int(train_bars))
    valid_bars = max(0, int(valid_bars))
    children = max(0, int(population)) * max(0, int(generations))
    per_proposal = 1 + MAX_REPAIR_RETRIES
    mutation_calls = children * per_proposal

    calls_per_bar = _calls_per_bar(seed_compiled)
    backtest_bars = (1 + children) * train_bars + valid_bars
    backtest_calls = calls_per_bar * backtest_bars
    llm_calls = mutation_calls + backtest_calls

    basis = "; ".join([
        f"{llm_calls} live LLM calls (ceiling) = mutation operator "
        f"{mutation_calls} ({children} proposals = population {population} x "
        f"{generations} generations, each up to {per_proposal} calls: 1 + "
        f"MAX_REPAIR_RETRIES compile-repair rounds)",
        f"fitness backtests {backtest_calls} = {calls_per_bar} call(s)/bar (seed "
        f"compile certificate) x ({1 + children} train runs covering "
        f"{train_bars} bars each + 1 winner valid run of {valid_bars} bars)",
        "input tokens not published: the mutation-operator prompt (blueprint JSON "
        "+ node catalog) has no static char estimate, so any figure would be a "
        "partial sum masquerading as the total",
        LATENCY_BASIS,
    ])
    return {
        "llm_calls": llm_calls,
        "est_input_tokens": None,
        "est_wall_seconds": _wall_seconds(llm_calls),
        "basis": basis,
    }


def count_bars(source, inst: str, bar: str,
               start_ms: int | None = None, end_ms: int | None = None) -> int:
    """窗口内的棒数——**绝不为了计数把 candle 全量拉进内存**。

    优先用行情源的 ``count_candles``（SQLite 实现是一条 COUNT 查询）；
    :class:`~alphaloom.data.source.DataSource` 抽象只保证 ``iter_candles``，
    所以对没有快路径的实现退回逐条计数（仍不建列表）。
    """
    fast = getattr(source, "count_candles", None)
    if callable(fast):
        return int(fast(inst, bar, start_ms, end_ms))
    return sum(1 for _ in source.iter_candles(inst, bar, start_ms, end_ms))
