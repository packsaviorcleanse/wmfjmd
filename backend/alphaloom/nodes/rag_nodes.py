# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""RAG 检索类节点（AlphaLoom D3）。

KnowledgeRetrieveNode：BM25 检索自撰知识库，产 citations（cost 0 deterministic True，
不调 LLM——检索是纯计算）。RequireCitationsNode：强制引用软约定门控，citations 空则把
交易信号降级 hold（未经知识库背书的交易不放行；hold/flat 本就不交易，原样透传）。
"""
from __future__ import annotations

from alphaloom.graph.types import CostAnnotation, ParamSpec, PinType
from alphaloom.knowledge.corpus import default_corpus as _corpus
from alphaloom.memory.experience_store import (
    DEFAULT_EXPERIENCE_DB as _DEFAULT_EXPERIENCE_DB, ExperienceStore,
    derive_regime_bucket, _DIRECTIONS as _CALIB_DIRECTIONS)
from alphaloom.nodes.registry import node
from alphaloom.nodes.trace import strip_trace

# 语料库全局缓存：加载一次复用（纯只读，不含随机/网络）。缓存本身已上提到
# knowledge.corpus.default_corpus()，好让知识浏览端点与检索节点共用同一个实例
# （本模块的 _corpus 就是它的别名，调用点一字未改）。


@node(
    type="knowledge_retrieve",
    category="rag",
    inputs={"candle": PinType.CANDLE, "query": PinType.SERIES},
    outputs={"citations": PinType.SERIES},
    params={"query": ParamSpec(type=str, default="",
                               label={"zh": "查询词", "en": "Query"},
                               help={"zh": "留空则用运行时 query 引脚", "en": "leave blank to rely on the runtime query pin"}),
            "top_k": ParamSpec(type=int, default=3, min=1,
                               label={"zh": "返回条数", "en": "Top K"})},
    optional_inputs={"query"},
    cost=CostAnnotation(
        llm_calls_per_bar=0,
        max_tokens_per_call=0,
        latency_class="fast",
        deterministic=True,   # 检索是纯计算：同 query 同结果，不触发 llm 审计红线
    ),
    title={"zh": "知识检索", "en": "Knowledge Retrieve"},
    description={"zh": "BM25 检索自撰知识库，产出带溯源的引用片段",
                 "en": "BM25 search over the built-in knowledge corpus; outputs sourced citations"},
    icon="🔍",
)
class KnowledgeRetrieveNode:
    """BM25 检索自撰知识库，命中文档片段作为 citations 输出。

    运行时 ``query`` 输入引脚（若非 None）覆盖静态 ``query`` param，供下游动态检索。
    每条 citation 形如 ``"<doc_id>: <段落前若干字>"``，携带 doc_id 溯源。
    """

    def setup(self, params):
        self.query = str(params.get("query", ""))
        self.top_k = int(params.get("top_k", 3))

    def on_bar(self, ctx, inputs):
        # 运行时 query 输入优先于静态 param（下游可动态传 query）
        runtime_query = inputs.get("query")
        query = runtime_query if runtime_query else self.query
        hits = _corpus().search(query, top_k=self.top_k)
        citations = [_format_citation(h) for h in hits]
        return {"citations": citations}


def _format_citation(hit) -> str:
    snippet = hit.text.strip()
    if len(snippet) > 160:
        snippet = snippet[:160].rstrip() + "…"
    return f"{hit.doc_id}: {snippet}"


@node(
    type="require_citations",
    category="rag",
    inputs={"signal": PinType.SIGNAL, "citations": PinType.SERIES},
    outputs={"signal": PinType.SIGNAL},
    optional_inputs={"citations"},
    title={"zh": "引用门", "en": "Cite Gate"},
    description={"zh": "交易信号必须携带非空引用才放行", "en": "Trade signals must carry citations to pass"},
    icon="📎",
    cost=CostAnnotation(
        llm_calls_per_bar=0,
        max_tokens_per_call=0,
        latency_class="fast",
        deterministic=True,
    ),
)
class RequireCitationsNode:
    """强制引用软约定门控：交易信号（long/short）必须携带非空 citations 才放行。

    ``citations`` 输入 pin 可选（画布连 ``knowledge_retrieve.citations`` 即组合成
    检索背书门——正向放行的可达路径）：pin 非 None 时合流进 ``sig["citations"]``
    再判门；pin 悬空（未连接 → None）时退回只看 signal 自带 citations。
    citations 空的 long/short → 降级 hold（未经知识库背书的交易不允许）。
    hold/flat 本就不交易 → 不受约束，原样透传。这是 D3 软约定 + 测试锁的形态；
    D4 可升级为编译期 RAG 盖章类型（见 D3 Carryover 4）。
    """

    def setup(self, params):
        pass

    def on_bar(self, ctx, inputs):
        # 拷贝剥离 trace 键（②终审补漏）：cite_gate 是透传门不是 trace 生产者——
        # 不剥的话 committee 蓝图里信封仍被 cite_gate.in/out + 下游重复录制 ~5×/棒。
        sig = strip_trace(inputs["signal"])
        cites_in = inputs.get("citations")
        if cites_in is not None:
            # 画布接进来的检索结果：合并进 signal 自带 citations（双方溯源都保留）
            pin_cites = (list(cites_in) if isinstance(cites_in, (list, tuple))
                         else [cites_in])
            sig["citations"] = list(sig.get("citations") or []) + pin_cites
        side = sig.get("side")
        citations = sig.get("citations") or []
        if side in ("long", "short") and not citations:
            sig["side"] = "hold"
            sig["qty"] = 0.0
            sig["stop"] = None
            sig["reason"] = "blocked: trade requires non-empty citations"
        return {"signal": sig}


# --------------------------------------------------------------------------- #
# 经验库 RAG：ExperienceRetrieve（按市场状态桶检索历史教训注入决策上下文）
# --------------------------------------------------------------------------- #

@node(
    type="experience_retrieve",
    category="rag",
    inputs={"candle": PinType.CANDLE, "ema": PinType.SERIES, "atr": PinType.SERIES},
    outputs={"lessons": PinType.TEXTS},
    params={"db_path": ParamSpec(type=str, default=_DEFAULT_EXPERIENCE_DB, advanced=True,
                                 label={"zh": "经验库路径", "en": "Experience DB"}),
            "top_k": ParamSpec(type=int, default=3, min=1,
                               label={"zh": "返回条数", "en": "Top K"})},
    cost=CostAnnotation(
        llm_calls_per_bar=0,
        max_tokens_per_call=0,
        latency_class="fast",
        # 不调 LLM（故无录制回放需求）→ deterministic 保持 True。
        deterministic=True,
        # 但**同桶不同结果**：旧注释"同桶同结果"是假的（owner 裁决 E/id53）。
        # 库是跨 run 共享的可变 SQLite：ExperienceWriteNode 以 (bucket, trade_key)
        # 写入，而 trade_key 含**每 run 的平仓序号**（nodes/reflection.py），所以
        # 换个资金量/窗口重跑同一蓝图会插入**新行**而不是 UPSERT 覆盖；本节点的
        # `ORDER BY rowid DESC LIMIT top_k` 于是把后来那次 run 的教训排到 top_k 头部。
        # as_of 因果过滤只按数据 ts 挡未来函数，挡不住"另一次 run 在同一窗口里写的行"。
        # 故本节点的输出依赖 run 之外的可变状态 → 上证书的 external_state_nodes。
        external_state=True,
    ),
    title={"zh": "经验检索", "en": "Experience Retrieve"},
    description={"zh": "按当前市场状态桶检索历史教训，注入决策上下文",
                 "en": "Retrieve past lessons by current market-regime bucket"},
    icon="📚",
)
class ExperienceRetrieveNode:
    """按当前市场状态桶（ema 斜率+atr 派生）检索经验库，产 lessons 注入决策上下文。

    只需 ``ema`` + ``atr`` 两个引脚（画布上均有真实产出）——**上一根 ema 由节点自身
    用 ``self.state`` 记住**，不需要画布提供 ``ema_prev`` 这种无产出源的引脚（否则记忆
    检索在真实蓝图上连不通）。记忆开关的"开"侧：画布连了本节点 → 下游拿到历史教训；
    不连 → lessons pin 悬空（None）。
    """

    def setup(self, params):
        self.db_path = str(params.get("db_path") or _DEFAULT_EXPERIENCE_DB)
        self.top_k = int(params.get("top_k", 3))
        self._store = ExperienceStore(self.db_path)
        self.state.setdefault("ema_prev", None)

    def on_bar(self, ctx, inputs):
        ema = inputs.get("ema")
        ema_prev = self.state.get("ema_prev")
        self.state["ema_prev"] = ema
        bucket = derive_regime_bucket(ema=ema, ema_prev=ema_prev, atr=inputs.get("atr"))
        # as-of 因果过滤：只召回本棒之前产生的教训——否则回测在 1 月的棒上
        # 能读到共享库里 3 月交易蒸馏的经验（未来函数，复核 CONFIRMED）。
        as_of = int(inputs["candle"]["ts"])
        hits = self._store.retrieve(bucket=bucket, top_k=self.top_k, as_of=as_of)
        return {"lessons": [h["lesson"] for h in hits]}


# --------------------------------------------------------------------------- #
# 经验库校准 RAG：CalibrationRetrieve（按桶×预测方向聚合命中率，产一条校准文本）
# --------------------------------------------------------------------------- #

# 校准建议档位：某方向 n≥min_samples 且命中<弱线 → 提醒提高门槛；>强线 → 可信。
_WEAK_RATE = 0.40
_STRONG_RATE = 0.60


@node(
    type="calibration_retrieve",
    category="rag",
    inputs={"candle": PinType.CANDLE, "ema": PinType.SERIES, "atr": PinType.SERIES},
    outputs={"lessons": PinType.TEXTS},
    params={"db_path": ParamSpec(type=str, default=_DEFAULT_EXPERIENCE_DB, advanced=True,
                                 label={"zh": "经验库路径", "en": "Experience DB"}),
            "min_samples": ParamSpec(type=int, default=5, min=1,
                                     label={"zh": "最小样本", "en": "Min samples"})},
    cost=CostAnnotation(
        llm_calls_per_bar=0,
        max_tokens_per_call=0,
        latency_class="fast",
        deterministic=True,   # 不调 LLM（无录制回放需求）
        # 旧注释"纯聚合检索"暗示纯函数——是假的（owner 裁决 E/id53）：聚合的**底表**
        # 是跨 run 共享的可变经验库，同桶同 as_of 的命中率会随别的 run 写入而变，
        # 于是校准文本、Augur 提示字节、回放键跟着变。理由同 experience_retrieve。
        external_state=True,
    ),
    title={"zh": "校准检索", "en": "Calibration Retrieve"},
    description={"zh": "按桶×预测方向聚合历史命中率，产一条校准文本",
                 "en": "Aggregate hit-rate by bucket x direction into one calibration note"},
    icon="🧭",
)
class CalibrationRetrieveNode:
    """按当前市场状态桶聚合 桶×预测方向 的历史命中率，产**一条校准文本**注入决策
    上下文（取代 experience_retrieve 的 top_k 原始 lesson——统计规律 > 零散轶事）。

    与 ExperienceRetrieveNode 同输入/同输出 pin，可直接替换 → pa.lessons。
    ``ema_prev`` 由本节点 self.state 记住；``as_of=candle.ts`` 复用因果过滤。"""

    def setup(self, params):
        self.db_path = str(params.get("db_path") or _DEFAULT_EXPERIENCE_DB)
        self.min_samples = int(params.get("min_samples", 5))
        self._store = ExperienceStore(self.db_path)
        self.state.setdefault("ema_prev", None)

    def on_bar(self, ctx, inputs):
        ema = inputs.get("ema")
        ema_prev = self.state.get("ema_prev")
        self.state["ema_prev"] = ema
        bucket = derive_regime_bucket(ema=ema, ema_prev=ema_prev, atr=inputs.get("atr"))
        as_of = int(inputs["candle"]["ts"])
        agg = self._store.aggregate(bucket=bucket, as_of=as_of)
        return {"lessons": [_format_calibration(bucket, agg, self.min_samples)]}


def _format_calibration(bucket: str, agg: dict, min_samples: int) -> str:
    """把 aggregate 结果格式化成一条给 Augur 读的校准文本（含各方向命中率 + 建议）。
    样本不足（方向总数 < min_samples）→ 冷启动串，不给强建议（防对少数点过拟合）。"""
    dir_total = sum(agg[d]["n"] for d in _CALIB_DIRECTIONS)
    if dir_total < min_samples:
        return (f"Calibration @ {bucket}: still calibrating "
                f"({dir_total} next-bar calls logged so far) — "
                "no reliable per-direction stats yet.")
    cells = []
    for d in _CALIB_DIRECTIONS:
        s = agg[d]
        if s["n"] == 0:
            cells.append(f"{d} n/a (0)")
        else:
            cells.append(f"{d} {round(s['rate'] * 100)}% ({s['hits']}/{s['n']})")
    weak = [d for d in _CALIB_DIRECTIONS
            if agg[d]["n"] >= min_samples and agg[d]["rate"] < _WEAK_RATE]
    strong = [d for d in _CALIB_DIRECTIONS
              if agg[d]["n"] >= min_samples and agg[d]["rate"] > _STRONG_RATE]
    if weak:
        advice = (f"Your {', '.join(weak)} reads in {bucket} have been near "
                  f"coin-flip or worse — demand stronger confirmation before "
                  f"calling {'/'.join(weak)} here.")
    elif strong:
        advice = (f"Your {', '.join(strong)} reads in {bucket} have held up — "
                  "you can trust them more here.")
    else:
        advice = (f"No direction stands out in {bucket}; treat directional "
                  "calls with normal caution.")
    return (f"Calibration @ {bucket} ({dir_total} next-bar calls logged here):\n"
            f"  {' · '.join(cells)}\n  → {advice}")


# --------------------------------------------------------------------------- #
# 经验库写入：ExperienceWrite（由 Reflector verdict 驱动落库，幂等）
# --------------------------------------------------------------------------- #

@node(
    type="experience_write",
    category="reflection",
    inputs={"verdict": PinType.SERIES},
    outputs={"written": PinType.BOOL},
    params={"db_path": ParamSpec(type=str, default=_DEFAULT_EXPERIENCE_DB, advanced=True,
                                 label={"zh": "经验库路径", "en": "Experience DB"})},
    cost=CostAnnotation(
        llm_calls_per_bar=0,
        max_tokens_per_call=0,
        latency_class="fast",
        deterministic=True,   # 不调 LLM；本节点自己的输出（written）不读库
        # 旧注释"落库是确定性副作用"只说对了一半：写入本身对**同一** verdict 幂等
        # （(bucket, trade_key) UPSERT），但 trade_key 含每 run 的平仓序号，所以换
        # 资金量/窗口重跑会插入新行——这个节点正是"经验库可变"这件事的**来源**，
        # 它让**后续**含检索节点的 run 不再可复现（owner 裁决 E/id53）。
        # 不设 external_state：本节点的输出不依赖库内容，被它污染的是别的图，而那些
        # 图的证书会自己列出检索节点（边界见 graph/cost.py external_state_nodes）。
    ),
    title={"zh": "经验写入", "en": "Experience Write"},
    description={"zh": "由 Reflector verdict 驱动落库，幂等写入经验库",
                 "en": "Persist reflector verdicts into the experience store (idempotent)"},
    icon="✍️",
)
class ExperienceWriteNode:
    """收 Reflector 的 verdict → 写经验库（按桶）。verdict None（无平仓那根）→ no-op。

    幂等由 ExperienceStore 的 (bucket, trade_key) 主键 UPSERT 兜底——同一笔平仓
    反思重复触发也只留一行。
    """

    def setup(self, params):
        self.db_path = str(params.get("db_path") or _DEFAULT_EXPERIENCE_DB)
        self._store = ExperienceStore(self.db_path)

    def on_bar(self, ctx, inputs):
        verdict = inputs.get("verdict")
        if not verdict:
            return {"written": False}
        self._store.write(
            bucket=verdict["bucket"],
            trade_key=verdict["trade_key"],
            pred_dir=verdict.get("pred_dir"),   # v2：贯通预测方向（committee verdict 无此键→None）
            config_summary=verdict.get("config_summary", ""),
            outcome=verdict["verdict"],
            pnl=float(verdict.get("pnl", 0.0)),
            lesson=verdict.get("lesson", ""),
            # 因果戳：教训在本棒（平仓棒）之后才可被召回——回测在更早的棒上
            # 检索不到它（experience_store 的 as-of 过滤）。
            ts=int(getattr(ctx.clock, "now", 0)),
        )
        return {"written": True}
