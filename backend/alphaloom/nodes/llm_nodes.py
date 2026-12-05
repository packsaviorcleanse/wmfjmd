"""LLM 决策类节点（AlphaLoom D3）。

LLMAnalystNode 通过 ``ctx.llm``（RecordingLLMClient）产出决策信号。成本注解如实
（llm_calls_per_bar=1 / deterministic=False / latency_class="llm"，兑现 D1 Carryover 10）；
离线回放走录制层，同 prompt 命中缓存即确定性重放。
"""
from __future__ import annotations

import json

from alphaloom.graph.types import CostAnnotation, ParamSpec, PinType
from alphaloom.llm.parsing import parse_llm_json
from alphaloom.nodes.registry import node
from alphaloom.nodes.trace import envelope
from alphaloom.runtime.events import is_warmup

_VALID_SIDES = ("long", "short", "flat", "hold")

# 英文别名滑笔归一（第一梯队⑤）：此前 "buy"/"Long" 会被精确匹配漏掉而静默 hold——
# 与 pa_agent 修过的「别名静默 hold」同类问题。归一只做词面映射，不改语义。
_SIDE_ALIASES = {
    "long": "long", "buy": "long", "做多": "long",
    "short": "short", "sell": "short", "做空": "short",
    "flat": "flat",
    "hold": "hold", "wait": "hold", "neutral": "hold", "观望": "hold",
}


def _normalize_side(raw) -> str | None:
    if not isinstance(raw, str):
        return None
    return _SIDE_ALIASES.get(raw.strip().lower())


def _content(response: dict) -> str:
    """从 OpenAI 兼容响应里取出 assistant 文本内容。"""
    try:
        return response["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        return ""


_SYSTEM = (
    "You are {persona}, a disciplined trading analyst. Read the latest candle and ATR, "
    "then decide. Reply with ONLY a JSON object: "
    '{{"side": "long|short|flat|hold", "rationale": "<one sentence>", '
    '"confidence": <0..1 float>}}. No prose outside the JSON.'
)


@node(
    type="llm_analyst",
    category="decision",
    inputs={"candle": PinType.CANDLE, "atr": PinType.SERIES},
    outputs={"signal": PinType.SIGNAL},
    params={"persona": ParamSpec(type=str, default="an analyst",
                                 label={"zh": "人设", "en": "Persona"}),
            "atr_mult": ParamSpec(type=float, default=2.0, min=0,
                                  label={"zh": "ATR 倍数", "en": "ATR mult"})},
    trace_kind="llm_parse",     # node_trace 信封（②）：validation=解析元数据，payload 空
    cost=CostAnnotation(
        llm_calls_per_bar=1,
        max_tokens_per_call=512,
        latency_class="llm",
        deterministic=False,   # 诚实：调 LLM 就不是确定性（D1 Carryover 10）
    ),
    title={"zh": "LLM 分析师", "en": "LLM Analyst"}, icon="💬",
)
class LLMAnalystNode:
    """人格化 LLM 分析师：每根 bar 调一次 LLM 产出 side/stop/rationale/confidence/citations。"""

    # 每棒输入字符区间（⑥）：system 由 params 精确装配；user 是 4 个数值字段的
    # 排序 JSON——[40, 220] 是数字位数变化的工程界（floor: atr=null 短数字；
    # ceiling: 四个 17 位浮点 + 键名）。
    @classmethod
    def estimate_input_chars_per_bar(cls, params):
        system = _SYSTEM.format(persona=str(dict(params or {}).get("persona", "an analyst")))
        return {"floor": len(system) + 40, "ceiling": len(system) + 220}

    def setup(self, params):
        self.persona = str(params.get("persona", "an analyst"))
        self.atr_mult = float(params.get("atr_mult", 2.0))

    def _hold(self, rationale="hold"):
        return {"signal": {"side": "hold", "qty": 0.0, "stop": None, "reason": rationale,
                           "rationale": rationale, "confidence": 0.0, "citations": []}}

    def on_bar(self, ctx, inputs):
        # 预热播种棒：本节点无跨棒状态，直接静默观望——绝不调模型。
        if is_warmup(ctx):
            return self._hold("warmup seeding (no LLM call)")
        if ctx.llm is None:
            raise RuntimeError(
                "no LLM client bound; run via the service or pass llm= to run_backtest")
        candle, atr = inputs["candle"], inputs["atr"]
        close = float(candle["close"])
        system = _SYSTEM.format(persona=self.persona)
        user = json.dumps({
            "close": close, "high": float(candle["high"]), "low": float(candle["low"]),
            "atr": None if atr is None else float(atr),
        }, sort_keys=True)
        messages = [{"role": "system", "content": system},
                    {"role": "user", "content": user}]
        response = ctx.llm.chat(messages, temperature=0.2, max_tokens=512)
        if ctx.audit is not None:
            ctx.audit.record(
                tool="llm_chat",
                params={"node": getattr(self, "node_id", "llm_analyst"),
                        "persona": self.persona},
                data_max_ts=int(candle["ts"]),
                note="llm_analyst decision",
            )

        parsed, parse_meta = parse_llm_json(_content(response))
        side = _normalize_side(parsed.get("side")) if isinstance(parsed, dict) else None
        if parsed is None or side not in _VALID_SIDES:
            hold = self._hold("parse failed")
            # 为什么 hold：类别 a/d + 修复记录——挂 node_trace 信封（②，新 run 不再写 parse 键）
            hold["signal"]["node_trace"] = envelope("llm_parse", parse_meta, {})
            return hold

        rationale = str(parsed.get("rationale", ""))
        try:
            confidence = float(parsed.get("confidence", 0.0))
        except (TypeError, ValueError):
            confidence = 0.0

        stop = None
        if side in ("long", "short") and atr is not None:
            atr_f = float(atr)
            stop = close - self.atr_mult * atr_f if side == "long" else close + self.atr_mult * atr_f

        return {"signal": {
            "side": side, "qty": 0.0, "stop": stop, "reason": rationale,
            "rationale": rationale, "confidence": confidence, "citations": [],
            "node_trace": envelope("llm_parse", parse_meta, {}),
        }}


# --------------------------------------------------------------------------- #
# Committee 节点：策略师 → 风控官 → 主席（三角色扇出 + 结构化 JSON 交接 + 表决）
# --------------------------------------------------------------------------- #

_STRATEGIST_SYSTEM = (
    "You are {persona}, the committee's strategist. Read the latest candle and ATR, "
    "then propose a trade. Reply with ONLY a JSON object: "
    '{{"side": "long|short|flat|hold", "rationale": "<one sentence>", '
    '"confidence": <0..1 float>}}. No prose outside the JSON.'
)

_RISK_SYSTEM = (
    "You are {persona}, the committee's risk officer. You are given the strategist's "
    "proposal as JSON. Scrutinize it for risk. Reply with ONLY a JSON object: "
    '{{"veto": <true|false>, "concern": "<one sentence>", '
    '"confidence": <0..1 float>}}. Set veto=true to block the trade outright. '
    "No prose outside the JSON."
)

_CHAIR_SYSTEM = (
    "You are {persona}, the committee chair. You are given the strategist's proposal "
    "and the risk officer's assessment as JSON. Synthesize the final decision. "
    "If the risk officer vetoed, you MUST return side=hold. Reply with ONLY a JSON "
    'object: {{"side": "long|short|flat|hold", "rationale": "<one sentence>", '
    '"confidence": <0..1 float>}}. No prose outside the JSON.'
)

_DEFAULT_PERSONAS = {
    "strategist": "a disciplined strategist",
    "risk": "a conservative risk officer",
    "chair": "an impartial chair",
}


@node(
    type="committee",
    category="decision",
    inputs={"candle": PinType.CANDLE, "atr": PinType.SERIES},
    outputs={"signal": PinType.SIGNAL},
    params={
        "atr_mult": ParamSpec(type=float, default=2.0, min=0,
                              label={"zh": "ATR 倍数", "en": "ATR mult"}),
        # 消融开关（D4-T4）：跳过 LLM 风控官"软护栏"（策略师 → 主席两角色）。
        # RiskGate"硬护栏"由类型系统强制、无法被消融（见 eval/ablation.py）。
        # 由 ablation.py 参数手术注入——须在 schema 里声明，否则编译期
        # unknown-key 检查会拒掉消融生成的 committee 蓝图。
        "skip_risk_officer": ParamSpec(type=bool, default=False, advanced=True,
                                       label={"zh": "跳过风控官(消融)", "en": "Skip risk officer (ablation)"}),
        # opt-in 趋势上下文窗口，setup() 读取；默认 0 → market blob 字节不变
        # （已提交的 agent_committee 录制照常回放，见 test_context_window_default_zero…）。
        "context_window": ParamSpec(type=int, default=0, min=0, advanced=True,
                                    label={"zh": "上下文窗口", "en": "Context window"}),
        # 可选人格/提示词覆盖（每角色一份）：UNSET——setup() 的 fallback 是模块常量
        # _DEFAULT_PERSONAS[...] / _STRATEGIST_SYSTEM 等，schema 不得声明具体默认值
        # （no-drift 测试只比对 concrete default，UNSET 参数天然跳过比对）。
        "strategist_persona": ParamSpec(type=str, widget="textarea", advanced=True,
                                        label={"zh": "策略师人设", "en": "Strategist persona"}),
        "risk_persona": ParamSpec(type=str, widget="textarea", advanced=True,
                                  label={"zh": "风控人设", "en": "Risk persona"}),
        "chair_persona": ParamSpec(type=str, widget="textarea", advanced=True,
                                   label={"zh": "主席人设", "en": "Chair persona"}),
        "strategist_prompt": ParamSpec(type=str, widget="textarea", advanced=True,
                                       label={"zh": "策略师 prompt", "en": "Strategist prompt"}),
        "risk_prompt": ParamSpec(type=str, widget="textarea", advanced=True,
                                 label={"zh": "风控 prompt", "en": "Risk prompt"}),
        "chair_prompt": ParamSpec(type=str, widget="textarea", advanced=True,
                                  label={"zh": "主席 prompt", "en": "Chair prompt"}),
    },
    trace_kind="committee_roles",   # node_trace 信封（②）：payload.roles 带角色标签
    cost=CostAnnotation(
        llm_calls_per_bar=3,   # 三角色各一次（策略师/风控官/主席）
        max_tokens_per_call=512,
        latency_class="llm",
        deterministic=False,   # 调 LLM → 非确定性（D1 Carryover 10）
    ),
    title={"zh": "委员会", "en": "Committee"},
    description={"zh": "多角色 LLM 委员会", "en": "Multi-role LLM committee"}, icon="⚖️",
)
class CommitteeNode:
    """委员会决策：策略师提案 → 风控官表决(可 veto) → 主席合成终案。

    结构化 JSON 交接——每角色输出 JSON，下游角色的 user prompt 里含上游 JSON。
    风控官 veto → 主席终案强制 side=hold。任一角色坏 JSON → 整体回退 hold
    （rationale 指明哪个角色 parse 失败）。输出 signal 挂 node_trace 信封：
    payload.roles=[{role: strategist|risk|chair, ...角色JSON}]（②起带角色标签，
    skip_risk_officer 臂不再靠位置猜角色），validation=按角色前缀累计的解析元数据。

    ``skip_risk_officer=True``（消融臂，D4-T4）：跳过风控官——每 bar 2 次调用、
    主席只读策略师 JSON、trace 两项、无 veto 可能。cost 注解维持 3 次/bar 的
    **静态上界**（成本证书是编译期注解，不随参数收窄；只许高估不许低估）。
    """

    def setup(self, params):
        self.atr_mult = float(params.get("atr_mult", 2.0))
        self.skip_risk_officer = bool(params.get("skip_risk_officer", False))
        self.strategist_persona = str(
            params.get("strategist_persona", _DEFAULT_PERSONAS["strategist"]))
        self.risk_persona = str(
            params.get("risk_persona", _DEFAULT_PERSONAS["risk"]))
        self.chair_persona = str(
            params.get("chair_persona", _DEFAULT_PERSONAS["chair"]))
        self.strategist_prompt = str(params.get("strategist_prompt", _STRATEGIST_SYSTEM))
        self.risk_prompt = str(params.get("risk_prompt", _RISK_SYSTEM))
        self.chair_prompt = str(params.get("chair_prompt", _CHAIR_SYSTEM))
        # opt-in trend context: feed the strategist the last N closes + trend so it
        # isn't reasoning off a single candle. Default 0 → market blob byte-identical
        # to before → committed agent_committee recordings still replay (no hash drift).
        self.context_window = int(params.get("context_window", 0))
        self._recent: list[float] = []

    def _hold(self, rationale, roles):
        return {"signal": {
            "side": "hold", "qty": 0.0, "stop": None, "reason": rationale,
            "rationale": rationale, "confidence": 0.0, "citations": [],
            "node_trace": envelope("committee_roles", self._parse_meta,
                                   {"roles": roles}),
        }}

    def _ask(self, ctx, system, user, *, role, ts):
        messages = [{"role": "system", "content": system},
                    {"role": "user", "content": user}]
        response = ctx.llm.chat(messages, temperature=0.2, max_tokens=512)
        if ctx.audit is not None:
            ctx.audit.record(
                tool=f"committee:{role}",
                params={"node": getattr(self, "node_id", "committee"), "role": role},
                data_max_ts=ts,
                note=f"committee {role} turn",
            )
        obj, meta = parse_llm_json(_content(response))
        # 按角色累计修复记录/失败类别（挂 signal.parse 供 UI/审计）
        self._parse_meta["repairs"] += [f"{role}:{r}" for r in meta["repairs"]]
        if meta["category"] and not self._parse_meta["category"]:
            self._parse_meta["category"] = meta["category"]
        return obj

    def on_bar(self, ctx, inputs):
        candle, atr = inputs["candle"], inputs["atr"]
        close = float(candle["close"])
        ts = int(candle["ts"])
        atr_val = None if atr is None else float(atr)
        self._parse_meta = {"category": None, "repairs": []}   # 每 bar 重置

        mkt = {"close": close, "high": float(candle["high"]),
               "low": float(candle["low"]), "atr": atr_val}
        if self.context_window > 0:
            self._recent.append(round(close, 2))
            if len(self._recent) > self.context_window:
                self._recent = self._recent[-self.context_window:]
            first = self._recent[0]
            chg = (close - first) / first * 100.0 if first else 0.0
            mkt["recent_closes"] = self._recent
            mkt["trend_pct"] = round(chg, 3)
            mkt["trend"] = "up" if chg > 0.3 else "down" if chg < -0.3 else "flat"
        # 预热播种棒：上面已把收盘价计入 context_window 状态，到此为止——
        # 三个角色一次都不许调。放在 _recent 维护之后，预热结束时委员会
        # 拿到的趋势上下文与冷启动逐棒喂出来的完全一致。
        if is_warmup(ctx):
            return self._hold("warmup seeding (no LLM call)", [])
        if ctx.llm is None:
            raise RuntimeError(
                "no LLM client bound; run via the service or pass llm= to run_backtest")
        market = json.dumps(mkt, sort_keys=True)

        # --- 角色 1：策略师（读 candle+atr → 提案） ---
        strat_sys = self.strategist_prompt.format(persona=self.strategist_persona)
        strat_json = self._ask(ctx, strat_sys, market, role="strategist", ts=ts)
        strat_side = _normalize_side(strat_json.get("side")) if isinstance(strat_json, dict) else None
        if not isinstance(strat_json, dict) or strat_side not in _VALID_SIDES:
            return self._hold("strategist parse failed", [])
        strat_json["side"] = strat_side   # 别名归一后回写，下游角色读到规范值
        roles = [{**strat_json, "role": "strategist"}]   # 标签后写：模型自带 role 键不得顶掉

        # --- 角色 2：风控官（读策略师 JSON → veto/收紧） ---
        # 消融开关（skip_risk_officer，D4-T4）：跳过该角色——LLM 风控官是可被消融
        # 实验拆除做对照的"软护栏"；RiskGate"硬护栏"由类型系统强制，消融不掉
        # （旁路它的图编译必 TYPE_MISMATCH，见 eval/ablation.py + 测试锁定）。
        risk_json = None
        veto = False
        if not self.skip_risk_officer:
            risk_sys = self.risk_prompt.format(persona=self.risk_persona)
            risk_user = json.dumps(
                {"market": json.loads(market), "strategist": strat_json}, sort_keys=True)
            risk_json = self._ask(ctx, risk_sys, risk_user, role="risk", ts=ts)
            if not isinstance(risk_json, dict) or "veto" not in risk_json:
                return self._hold("risk officer parse failed", roles)
            veto = bool(risk_json.get("veto"))
            roles.append({**risk_json, "role": "risk"})

        # --- 角色 3：主席（读策略师[+风控官]JSON → 合成终案） ---
        chair_sys = self.chair_prompt.format(persona=self.chair_persona)
        chair_payload = {"strategist": strat_json}
        if risk_json is not None:
            chair_payload["risk_officer"] = risk_json
        chair_user = json.dumps(chair_payload, sort_keys=True)
        chair_json = self._ask(ctx, chair_sys, chair_user, role="chair", ts=ts)
        chair_side = _normalize_side(chair_json.get("side")) if isinstance(chair_json, dict) else None
        if not isinstance(chair_json, dict) or chair_side not in _VALID_SIDES:
            return self._hold("chair parse failed", roles)
        chair_json["side"] = chair_side
        roles.append({**chair_json, "role": "chair"})

        # 风控官 veto → 终案强制 hold（尊重否决，不信主席嘴）
        if veto:
            return self._hold(
                f"risk officer vetoed: {risk_json.get('concern', '')}".strip(), roles)

        side = chair_side
        if side not in ("long", "short"):
            # 主席自选 flat/hold：无 stop
            rationale = str(chair_json.get("rationale", ""))
            try:
                confidence = float(chair_json.get("confidence", 0.0))
            except (TypeError, ValueError):
                confidence = 0.0
            return {"signal": {
                "side": side, "qty": 0.0, "stop": None, "reason": rationale,
                "rationale": rationale, "confidence": confidence, "citations": [],
                "node_trace": envelope("committee_roles", self._parse_meta,
                                       {"roles": roles}),
            }}

        rationale = str(chair_json.get("rationale", ""))
        try:
            confidence = float(chair_json.get("confidence", 0.0))
        except (TypeError, ValueError):
            confidence = 0.0

        stop = None
        if atr_val is not None:
            stop = close - self.atr_mult * atr_val if side == "long" \
                else close + self.atr_mult * atr_val

        return {"signal": {
            "side": side, "qty": 0.0, "stop": stop, "reason": rationale,
            "rationale": rationale, "confidence": confidence, "citations": [],
            "node_trace": envelope("committee_roles", self._parse_meta,
                                   {"roles": roles}),
        }}
