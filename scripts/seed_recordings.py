"""确定性种子录制生成器（AlphaLoom D3 Task 11）—— **绝不联网**。

用一个纯本地的 fake transport（检查 request 的 system prompt 判断"谁在问"，返回有效
JSON 的 canned 响应）驱动 RecordingLLMClient 的 **record 模式**，把若干条
request-hash -> response 写进本机忽略的 ``data/demo_llm_calls.sqlite``，
供 ``ALPHALOOM_OFFLINE=1`` 断网零配额演示回放。

录制五条演示路径（覆盖离线 demo 的主要评估视图）：
  1) agent_committee.loom 的一段 run_backtest —— 触发 Committee（策略师/风控官/主席
     三角色 LLM 调用）+ knowledge_retrieve + require_citations + experience_retrieve
     + reflector + experience_write 全链（后四者不调 LLM，纯检索/反思，但把 committee
     的三次 LLM 调用录进库）。
  2) 一次 copilot.text_to_blueprint 生成 —— 展示"先返回绕风控坏图 → 读 CompileError
     → 修正图"的编译期自修复（第一次调用返回绕风控图触发 TYPE_MISMATCH，第二次返回
     修正图）。
  3) committee_ablation 三臂消融（``/api/eval/ablation`` 的确切代码路径）—— full /
     no_risk_officer / no_rag 同数据同窗口跑对照组，量化 LLM 护栏价值。full 与 no_rag
     臂的 committee 调用逐字相同（no_rag 只做图手术旁路 RAG，不改 committee 提示），
     故 no_rag 臂回放全命中 full 臂录制；no_risk_officer 臂跳过风控官角色、主席 user
     prompt 少一段 → 独立 hash，单独录制。
  4) evolve 小规模进化（``/api/evolve`` 的确切代码路径）—— ema_cross 种子 param_only
     进化 population=2 generations=2，唯一 LLM 消耗是变异算子。fake 变异 LLM 按父代
     蓝图参数**内容路由**返回确定性 patch（好变异 + 一个 param_only 下被拒的结构变异
     触发自修复重试），种子回测本身零 LLM。
  5) 一次 copilot.text_to_node 生成（T4）—— 展示"先写出违反沙箱的源码（import numpy）
     → 读 SandboxError(import_denied) → 改成纯 python 版"的**沙箱反馈**自修复。与 2)
     的区别是验证器：那条是编译器，这条是安全沙箱。

**坐标对齐（record 与 verify/端点必须走同一代码路径、同一坐标，
否则 request hash 对不上 → 回放 miss）**：消融/进化种子的 inst/bar/窗口/blueprint/
规模全部锁进本文件常量（``DEMO_ABLATION_*`` / ``DEMO_EVOLVE_*``），即"官方 demo
坐标"——离线演示（前端默认值 / README）用这套坐标调 ``/api/eval/ablation`` 与
``/api/evolve`` 即全命中回放（committee_ablation / evolve 与端点调用同函数同参数）。

fake transport 的响应有**变化**（不是恒 long）：策略师读市场 JSON 的价格几何决定
side；风控官在波动过大时 veto；主席合成。model 固定 "spark-x1"（与 OFFLINE_DEFAULTS
一致，否则离线 replay key miss）。

用法：
    python scripts/seed_recordings.py            # 生成（幂等：已有则默认覆盖重建）
    python scripts/seed_recordings.py --verify   # 生成后跑离线回放验证零配额
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_ROOT / "backend"))

from alphaloom.copilot import blueprint as _copilot  # noqa: E402
from alphaloom.copilot import node_author as _node_author  # noqa: E402
from alphaloom.data.sqlite_source import SQLiteMarketData  # noqa: E402
from alphaloom.eval.ablation import committee_ablation  # noqa: E402
# 消融/进化 demo 的官方规范坐标 —— **单一真源在后端**（eval/demo_coords.py）。
# seed 从后端 import（而非自己定义），确保 seed 与 /api 端点永远同源、杜绝漂移
# 此处 import 的坐标值即录制用值，逐字与端点 demo=True 一致。
from alphaloom.eval.demo_coords import (  # noqa: E402
    DEMO_ABLATION_BLUEPRINT_ID, DEMO_ABLATION_START_MS, DEMO_ABLATION_END_MS,
    DEMO_EVOLVE_BLUEPRINT_ID, DEMO_EVOLVE_TRAIN, DEMO_EVOLVE_VALID,
    DEMO_EVOLVE_POPULATION, DEMO_EVOLVE_GENERATIONS, DEMO_EVOLVE_PARAM_ONLY,
    DEMO_INST as _DEMO_INST, DEMO_BAR as _DEMO_BAR)
from alphaloom.evolve.lab import evolve  # noqa: E402
from alphaloom.graph.model import load_loom_file  # noqa: E402
from alphaloom.llm.recording import RecordingLLMClient  # noqa: E402
from alphaloom.backtest.runner import run_backtest  # noqa: E402
import alphaloom.nodes  # noqa: E402,F401  触发全部内置节点注册
from alphaloom.nodes.registry import REGISTRY  # noqa: E402

# --- 固定资源路径 ------------------------------------------------------------ #
MODEL = "spark-x1"  # 必须与 OFFLINE_DEFAULTS 一致，否则离线 replay key miss
# 种子只删除 model==spark-x1 的本地 deterministic 行；其他 model 的用户录制
# 通过运行前后快照对比保护，绝不依赖某个硬编码的历史行数。
RECORD_DB = _ROOT / "data" / "demo_llm_calls.sqlite"
DEMO_MARKET_DB = _ROOT / "data" / "demo.sqlite"
DEMO_BLUEPRINT = _ROOT / "blueprints" / "agent_committee.loom"

# 演示回测窗口：demo.sqlite 的 BTC-USDT-SWAP 1m 一段（够 warmup + 若干笔交易，
# 又不至于把录制库撑大——committee 每根 bar 3 次 LLM 调用，窗口越大录制条目越多）。
# inst/bar 用后端共享真源（demo_coords）——committee demo 与消融/进化同标的同周期。
DEMO_INST = _DEMO_INST
DEMO_BAR = _DEMO_BAR
DEMO_START_MS = 0
DEMO_END_MS = 300 * 60_000  # 前 ~300 根 1m bar

# --- 消融演示"官方坐标" —— 从后端 demo_coords import（单一真源，见文件头 import）。
# 端点 demo=True 与本录制逐字同坐标 → 离线全命中回放。blueprint 复用招牌蓝图；
# demo_coords 只存 blueprint_id，此处映射回本仓库 .loom 路径（seed 走文件加载）。
DEMO_ABLATION_BLUEPRINT = _ROOT / "blueprints" / f"{DEMO_ABLATION_BLUEPRINT_ID}.loom"

# --- 进化演示"官方坐标" —— 同样从后端 demo_coords import（单一真源）。
DEMO_EVOLVE_BLUEPRINT = _ROOT / "blueprints" / f"{DEMO_EVOLVE_BLUEPRINT_ID}.loom"


# --------------------------------------------------------------------------- #
# Fake transport：检查 request 内容路由到对应角色，返回有效 JSON canned 响应。
# **不联网**——纯本地确定性函数。
# --------------------------------------------------------------------------- #
def _wrap(content: str) -> dict:
    """包成 OpenAI 兼容的 chat.completions 响应结构（recording 层原样缓存）。"""
    return {"choices": [{"message": {"role": "assistant", "content": content}}]}


def _user_market(messages: list[dict]) -> dict:
    """从 user 消息里取出市场 JSON（committee 各角色 user prompt 里都带它）。"""
    for m in messages:
        if m.get("role") != "user":
            continue
        obj = _try_json(m.get("content", ""))
        if isinstance(obj, dict):
            # 风控官/主席的 user 是 {"market":..., "strategist":...} 或
            # {"strategist":..., "risk_officer":...}；策略师是裸市场 JSON。
            if "market" in obj and isinstance(obj["market"], dict):
                return obj["market"]
            if "close" in obj:
                return obj
    return {}


def _try_json(text: str):
    try:
        return json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None


def _strategist_response(market: dict) -> str:
    """策略师提案：读价格几何决定 side（**有变化**，不是恒 long）。

    以 close 在 [low, high] 区间的相对位置作方向依据（收在区间上沿 → 多头动能，
    下沿 → 空头动能，中部 → 观望），确定性且随每根 bar 变化。
    """
    close = float(market.get("close", 0.0) or 0.0)
    high = float(market.get("high", close) or close)
    low = float(market.get("low", close) or close)
    rng = high - low
    pos = 0.5 if rng <= 0 else (close - low) / rng  # 0=收在最低, 1=收在最高
    if pos >= 0.62:
        side, conf, why = "long", round(0.55 + 0.35 * pos, 3), "close near the high — upside momentum"
    elif pos <= 0.38:
        side, conf, why = "short", round(0.55 + 0.35 * (1 - pos), 3), "close near the low — downside pressure"
    else:
        side, conf, why = "hold", 0.4, "close mid-range — no clear edge"
    return json.dumps({"side": side, "rationale": why, "confidence": conf})


def _risk_response(market: dict, strategist: dict) -> str:
    """风控官：波动过大（atr 相对价位偏高）时 veto，否则放行并给 concern。"""
    close = float(market.get("close", 0.0) or 0.0)
    atr = market.get("atr")
    atr_f = float(atr) if atr is not None else 0.0
    side = strategist.get("side", "hold")
    # 相对波动率：atr / close 超过阈值 且 策略师想开仓 → veto（宁可错过不可做错）。
    # 阈值取 demo.sqlite BTC 1m 波动分布的 ~p90，使约一成开仓被否决——种子里真实
    # 出现 veto，展示"风控官 veto → 主席强制 hold"的代码级强制（不是纸面功能）。
    rel_vol = (atr_f / close) if close > 0 else 0.0
    veto = bool(side in ("long", "short") and rel_vol > 0.0052)
    if veto:
        concern = f"relative volatility {rel_vol:.3%} too high for a {side} entry"
        return json.dumps({"veto": True, "concern": concern, "confidence": 0.2})
    concern = "volatility acceptable; keep the ATR stop tight"
    return json.dumps({"veto": False, "concern": concern, "confidence": 0.7})


def _chair_response(strategist: dict, risk: dict) -> str:
    """主席合成：尊重风控官 veto（veto → hold），否则跟随策略师方向。"""
    if bool(risk.get("veto")):
        return json.dumps({
            "side": "hold",
            "rationale": "chair defers to the risk officer's veto",
            "confidence": 0.1,
        })
    side = strategist.get("side", "hold")
    conf = float(strategist.get("confidence", 0.5) or 0.5)
    # 主席略微保守：把策略师置信度打个折
    return json.dumps({
        "side": side,
        "rationale": f"committee endorses the strategist's {side} thesis",
        "confidence": round(conf * 0.9, 3),
    })


# --- Copilot 自修复演示：第一次坏图（绕风控），第二次修正图 ------------------- #
def _copilot_bad_bypass_loom() -> dict:
    """绕风控坏图：sizer.sized(signal) 直连 exec.signal(risk_stamped_signal) → TYPE_MISMATCH。"""
    return {
        "id": "copilot_demo_v1",
        "name": "Copilot demo (bypasses risk gate)",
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
            {"from": "sizer.sized", "to": "exec.signal"},
        ],
        "meta": {},
    }


def _copilot_fixed_loom() -> dict:
    """修正图：signal 过 risk_gate 拿到 risk_stamped_signal 再进 execute_order。"""
    loom = _copilot_bad_bypass_loom()
    loom["name"] = "Copilot demo (EMA cross through risk gate)"
    loom["nodes"].append(
        {"id": "risk", "type": "risk_gate", "params": {"max_qty": 100.0, "require_stop": True}})
    # 去掉绕风控那条边，改成 sizer -> risk -> exec
    loom["edges"] = [e for e in loom["edges"] if e != {"from": "sizer.sized", "to": "exec.signal"}]
    loom["edges"].append({"from": "sizer.sized", "to": "risk.signal"})
    loom["edges"].append({"from": "risk.stamped", "to": "exec.signal"})
    return loom


# --- Text-to-Node 演示（T4）：违反沙箱的源码 -> 读 SandboxError -> 纯 python 版 --- #
# 需求选得"诚实且有用"：滚动波动率（收盘价 stddev）是真会有人手搓的指标，而第一版
# 的错误（`import numpy`）也是真人/真模型最常犯的那个——沙箱 import 白名单只放
# math/statistics，numpy 不在里面。修好的版本用 statistics.pstdev，纯 python 零依赖。
DEMO_NODE_NL = ("a node that outputs the rolling volatility (stddev) of the close "
                "over a period window")
DEMO_NODE_TYPE = "rolling_volatility"


def _node_source(*, bad: bool) -> str:
    """演示节点源码。``bad=True`` 用 numpy（沙箱 import_denied）；否则纯 python。"""
    head = "import numpy as np" if bad else "import statistics"
    value = "float(np.std(self.window))" if bad else "statistics.pstdev(self.window)"
    return f'''\
{head}
from alphaloom.graph.types import CostAnnotation, ParamSpec, PinType
from alphaloom.sandbox.node_sandbox import node


@node(type="{DEMO_NODE_TYPE}", category="indicator",
      inputs={{"candle": PinType.CANDLE}},
      outputs={{"value": PinType.SERIES}},
      params={{"period": ParamSpec(type=int, default=20, min=2, max=500,
                                  label="Period", help="window length in bars")}},
      cost=CostAnnotation(llm_calls_per_bar=0, max_tokens_per_call=0,
                          latency_class="fast", deterministic=True),
      title="Rolling volatility", description="stddev of the close over a window",
      icon="\\U0001F30A")
class RollingVolatilityNode:
    def setup(self, params):
        self.period = int(params.get("period", 20))
        self.window = []

    def on_bar(self, ctx, inputs):
        candle = inputs["candle"]
        if candle is None:
            return {{"value": None}}
        self.window.append(float(candle["close"]))
        if len(self.window) > self.period:
            self.window = self.window[-self.period:]
        if len(self.window) < self.period:
            return {{"value": None}}
        return {{"value": {value}}}
'''


def _node_reply(messages: list[dict]) -> str:
    """按请求内容路由（不是调用计数器）：user 消息里已带沙箱拒绝
    反馈 → 给修好的版本；否则给违规版本。同一 request 恒得同一回复 → 回放全命中。"""
    rejected = any("sandbox REJECTED" in str(m.get("content", ""))
                   for m in messages if m.get("role") == "user")
    return f"```python\n{_node_source(bad=not rejected)}```"


# --- 进化变异算子演示：按父代蓝图**内容**路由确定性 patch（不用状态计数器） --- #
# fake 响应必须是 request 内容的纯函数（record 与 verify 走同一路径、
# 同一坐标即同一 hash → 全命中回放）。用状态计数器会让 record/verify 调用序稍有偏差
# 就崩，故这里按父代蓝图参数指纹路由——同一父代恒得同一 patch，与调用序无关。
def _bp_params(bp_json: dict) -> dict:
    """{nodeId: {param: value}}——从变异 user 消息里的父代蓝图取参数指纹。"""
    return {n.get("id"): dict(n.get("params") or {}) for n in bp_json.get("nodes", [])}


def _mutation_patch(user_obj: dict, last_user_text: str) -> dict:
    """确定性变异 patch（param_only 模式）——父代蓝图 + 反馈的纯函数。

    路由：
      - 反馈含 ``[PATCH_REJECTED]``（param_only 拒了结构变异）→ 返回合法 set_params 修正
        （自修复演示：一次变异被拒 → 读反馈 → 改出只动参数的 patch → 过编译，
        compile_status=repaired）。
      - 种子（ema_fast.period==12）→ 收紧快 EMA 12→9、放宽 ATR 止损 2.0→2.5（好变异，
        在 train 窗超越种子）。
      - 快 EMA 已是 9（上代好孩子做父）→ **故意提结构变异**（加 atr2 节点），param_only
        应用侧 MutationRejected → 触发上面的自修复分支。
      - 其余（含空/异常）→ 温和合法参数微调（好变异兜底）。
    """
    if "[PATCH_REJECTED]" in last_user_text:
        return {"summary": "param-only repair: slow the fast EMA to 15 instead",
                "set_params": {"ema_fast": {"period": 15}}}
    params = _bp_params(user_obj.get("blueprint", {}))
    fast = params.get("ema_fast", {}).get("period")
    if fast == 12:                      # 种子：好变异
        return {"summary": "tighten fast EMA to 9 and widen the ATR stop to 2.5",
                "set_params": {"ema_fast": {"period": 9}, "cross": {"atr_mult": 2.5}}}
    if fast == 9:                       # 结构变异（param_only 必拒 → 自修复）
        return {"summary": "add a second ATR node (illegal in param-only mode)",
                "add_nodes": [{"id": "atr2", "type": "atr", "params": {"period": 7}}]}
    return {"summary": "raise risk to 3% and slow the fast EMA to 10",
            "set_params": {"sizer": {"risk_pct": 0.03}, "ema_fast": {"period": 10}}}


def make_fake_transport():
    """返回一个纯本地 transport(request)->response。

    路由靠 system prompt 关键字。committee 三角色各返回随市场变化的 JSON；copilot 首次
    返回绕风控坏图、其后返回修正图（自修复演示）；进化变异算子按父代蓝图内容路由确定性
    patch。所有响应都是有效 JSON canned 内容。**纯本地、不联网。**
    """
    copilot_calls = {"n": 0}

    def transport(request: dict) -> dict:
        messages = request.get("messages", [])
        system = ""
        for m in messages:
            if m.get("role") == "system":
                system = str(m.get("content", ""))
                break
        low = system.lower()

        # --- Copilot text_to_blueprint（自修复演示） ---
        # 必须先判 copilot：其 system prompt 内嵌全节点目录（含 committee 的
        # strategist_persona/strategist_prompt 等参数名），"strategist"/"risk"
        # 字样会误命中下面的委员会角色分支，故 copilot 优先。
        if "translate a user's plain-language strategy" in low:
            copilot_calls["n"] += 1
            loom = _copilot_bad_bypass_loom() if copilot_calls["n"] == 1 else _copilot_fixed_loom()
            return _wrap(json.dumps(loom))

        # --- Copilot text_to_node（沙箱反馈自修复演示；按内容路由，无状态） ---
        # 其 system prompt 是**静态**的（不含节点目录），"custom alphaloom node" 是它
        # 独有的起手句，不会与上面的蓝图分支或下面的委员会角色撞。
        if "custom alphaloom node" in low:
            return _wrap(_node_reply(messages))

        # --- 进化变异算子（自修复演示；按父代蓝图内容路由，无状态） ---
        # 其 system prompt 内嵌全节点目录（含 "committee" 字样），故须在委员会角色分支
        # 之前判定，靠 "mutation operator" 独有关键字精确命中，避免误路由。
        if "mutation operator" in low:
            users = [m for m in messages if m.get("role") == "user"]
            first_user: dict = {}
            if users:
                obj = _try_json(users[0].get("content", ""))
                if isinstance(obj, dict):
                    first_user = obj
            last_user_text = str(users[-1].get("content", "")) if users else ""
            return _wrap(json.dumps(_mutation_patch(first_user, last_user_text)))

        # --- Committee 三角色（顺序：strategist -> risk officer -> chair） ---
        if "committee's strategist" in low:
            market = _user_market(messages)
            return _wrap(_strategist_response(market))
        if "committee's risk officer" in low:
            market = _user_market(messages)
            strat = {}
            for m in messages:
                if m.get("role") == "user":
                    obj = _try_json(m.get("content", ""))
                    if isinstance(obj, dict) and isinstance(obj.get("strategist"), dict):
                        strat = obj["strategist"]
            return _wrap(_risk_response(market, strat))
        if "committee chair" in low:
            strat, risk = {}, {}
            for m in messages:
                if m.get("role") == "user":
                    obj = _try_json(m.get("content", ""))
                    if isinstance(obj, dict):
                        if isinstance(obj.get("strategist"), dict):
                            strat = obj["strategist"]
                        if isinstance(obj.get("risk_officer"), dict):
                            risk = obj["risk_officer"]
            return _wrap(_chair_response(strat, risk))

        # --- 单角色 LLMAnalyst（若被用到，兜底：读市场几何给方向） ---
        if "trading analyst" in low:
            return _wrap(_strategist_response(_user_market(messages)))

        # 未识别的请求：返回安全 hold（不联网、不炸）
        return _wrap(json.dumps({"side": "hold", "rationale": "unrecognized prompt", "confidence": 0.0}))

    return transport


# --------------------------------------------------------------------------- #
# 三类 demo 的共享调用路径（record 与 verify 必须走同一函数、同一坐标）
# --------------------------------------------------------------------------- #
def _run_committee_demo(client) -> object:
    """演示 1：agent_committee.loom 回测（committee 三角色 + RAG + 反思全链）。"""
    bp = load_loom_file(DEMO_BLUEPRINT)
    source = SQLiteMarketData(DEMO_MARKET_DB)
    try:
        return run_backtest(
            bp, source, inst=DEMO_INST, bar=DEMO_BAR,
            start_ms=DEMO_START_MS, end_ms=DEMO_END_MS, llm=client)
    finally:
        source.close()


def _run_node_demo(client) -> dict:
    """演示 5：copilot text_to_node（``/api/copilot/node`` 的确切代码路径）。

    自带草稿卫生——text_to_node 校验完就把节点从 REGISTRY 摘掉，所以本 helper 跑
    多少次都不会污染进程注册表，也不会在第二次跑时撞 "already registered"
    （record 一次 + verify 一次，同进程内连跑两遍是常态）。
    """
    return _node_author.text_to_node(DEMO_NODE_NL, client, max_retries=3)


def _run_ablation_demo(client) -> object:
    """演示 3：committee_ablation 三臂（``/api/eval/ablation`` 的确切代码路径与坐标）。"""
    bp = load_loom_file(DEMO_ABLATION_BLUEPRINT)
    source = SQLiteMarketData(DEMO_MARKET_DB)
    try:
        return committee_ablation(
            bp, source, inst=DEMO_INST, bar=DEMO_BAR,
            start_ms=DEMO_ABLATION_START_MS, end_ms=DEMO_ABLATION_END_MS,
            llm=client)
    finally:
        source.close()


def _run_evolve_demo(client) -> object:
    """演示 4：evolve 小规模进化（``/api/evolve`` 的确切代码路径与坐标）。"""
    seed_bp = load_loom_file(DEMO_EVOLVE_BLUEPRINT)
    source = SQLiteMarketData(DEMO_MARKET_DB)
    try:
        return evolve(
            seed_bp, source, inst=DEMO_INST, bar=DEMO_BAR,
            train_window=DEMO_EVOLVE_TRAIN, valid_window=DEMO_EVOLVE_VALID,
            llm=client, population=DEMO_EVOLVE_POPULATION,
            generations=DEMO_EVOLVE_GENERATIONS,
            param_only=DEMO_EVOLVE_PARAM_ONLY)
    finally:
        source.close()


def _model_distribution(db_path: Path) -> dict:
    """录制库按 model 统计行数（astron 保护自证：断言 astron-code-latest 未被冲掉）。"""
    import json as _json
    import sqlite3 as _sqlite3
    conn = _sqlite3.connect(str(db_path))
    try:
        dist: dict = {}
        for (rj,) in conn.execute("SELECT request_json FROM llm_calls").fetchall():
            m = _json.loads(rj).get("model")
            dist[m] = dist.get(m, 0) + 1
        return dist
    finally:
        conn.close()


def _astron_count(db_path: Path) -> int:
    """astron-code-latest 行数；db 不存在或表还没建（全新库）视为 0（无需保护）。"""
    import sqlite3 as _sqlite3
    if not db_path.exists():
        return 0
    try:
        return _model_distribution(db_path).get("astron-code-latest", 0)
    except _sqlite3.OperationalError:
        return 0  # 表不存在（全新/空库）


def _assert_astron_not_decreased(before: int, after: int) -> None:
    """Existing non-seed recordings may stay equal or grow, but must never decrease."""
    if after < before:
        raise SystemExit(
            f"astron-code-latest recordings decreased: had {before}, now {after} — "
            f"the seed must never touch non-spark-x1 rows "
            f"(restore the local recording backup and investigate).")


# --------------------------------------------------------------------------- #
# 种子生成
# --------------------------------------------------------------------------- #
def seed(*, overwrite: bool = True) -> dict:
    """生成种子录制到 RECORD_DB（record 模式，offline=False，但 transport 不联网）。

    返回统计 dict（录制条数 / committee 触发次数 / copilot 尝试次数）。
    """
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    RECORD_DB.parent.mkdir(parents=True, exist_ok=True)
    # 变更前快照 astron 行数（保护基线）——必须在任何删除/写入之前拍照，
    # 否则基线本身就可能已经被本次运行污染。
    astron_before = _astron_count(RECORD_DB)
    if overwrite and RECORD_DB.exists():
        # 幂等：只删本脚本 model 的确定性种子行，保留其他 model 的本地用户录制。
        import json as _json
        import sqlite3 as _sqlite3
        _conn = _sqlite3.connect(RECORD_DB)
        try:
            _rows = _conn.execute("SELECT hash, request_json FROM llm_calls").fetchall()
            _stale = [h for h, rj in _rows if _json.loads(rj).get("model") == MODEL]
            _conn.executemany("DELETE FROM llm_calls WHERE hash=?", [(h,) for h in _stale])
            _conn.commit()
        finally:
            _conn.close()

    if not DEMO_MARKET_DB.exists():
        raise SystemExit(
            f"demo market db missing: {DEMO_MARKET_DB}\n"
            "run scripts/ensure_demo_db.py first (deterministic, offline).")

    transport = make_fake_transport()
    client = RecordingLLMClient(transport, RECORD_DB, model=MODEL, offline=False)

    # --- 演示 1：agent_committee.loom 回测（committee 三角色 + RAG + 反思全链） ---
    report = _run_committee_demo(client)

    # --- 演示 2：copilot text_to_blueprint（编译期自修复：坏图 -> 修正图） ---
    copilot_out = _copilot.text_to_blueprint(
        "an EMA-cross trend follower that routes every order through the risk gate",
        REGISTRY, client, max_retries=3)

    # --- 演示 5：copilot text_to_node（沙箱反馈自修复：numpy 版 -> 纯 python 版） ---
    node_out = _run_node_demo(client)

    # --- 演示 3：committee_ablation 三臂消融（/api/eval/ablation 代码路径） ---
    ablation = _run_ablation_demo(client)

    # --- 演示 4：evolve 小规模进化（/api/evolve 代码路径） ---
    genealogy = _run_evolve_demo(client)

    dist = _model_distribution(RECORD_DB)
    astron = dist.get("astron-code-latest", 0)
    # 种子只删 spark-x1 行并保留其他 model；行数减少即立即失败。
    _assert_astron_not_decreased(astron_before, astron)
    # 录制连接必须先关掉：转回 rollback journal 要独占访问（见
    # finalize_committed_artifact）。关完这个 client 就不能再用了——此后只剩统计读。
    client.close()
    journal = finalize_committed_artifact(RECORD_DB)
    return {
        "recorded_rows": _count_rows(RECORD_DB),
        # 入库产物自证：rollback journal + 文件头 1/1 + 无伴生文件
        "journal_mode": journal["journal_mode"],
        "journal_header": journal["header"],
        "model_distribution": dist,
        "backtest_bars": report.bars,
        "backtest_cache_misses": client.cache_misses,
        "backtest_cache_hits": client.cache_hits,
        "copilot_notes": copilot_out["notes"],
        "copilot_final_nodes": len(copilot_out["loom"]["nodes"]),
        "node_notes": node_out["notes"],
        "node_type": node_out["type"],
        "ablation_arms": [a.arm for a in ablation.arms],
        "ablation_guardrail_helped": (
            None if ablation.guardrail_value is None
            else ablation.guardrail_value.get("guardrail_helped")),
        "evolve_nodes": len(genealogy.nodes),
        "evolve_statuses": sorted({n.compile_status for n in genealogy.nodes}),
        "evolve_winner": genealogy.winner.get("id"),
    }


def _count_rows(db_path: Path) -> int:
    import sqlite3
    conn = sqlite3.connect(str(db_path))
    try:
        return conn.execute("SELECT COUNT(*) FROM llm_calls").fetchone()[0]
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# 入库产物固化：committed 的种子库必须是 rollback journal，不带伴生文件
# --------------------------------------------------------------------------- #
def _journal_header(db_path: Path) -> tuple[int, int]:
    """sqlite 文件头第 18/19 字节 = write/read format version。

    ``(1, 1)`` = rollback journal（committed 产物的唯一合法形态），
    ``(2, 2)`` = WAL。读字节而不是问 PRAGMA：这里要断言的正是**落盘的那份字节**
    ——curation 把文件 hash 进 git 索引，git 存的就是这些字节。
    """
    with open(db_path, "rb") as fh:
        head = fh.read(20)
    if len(head) < 20:
        raise SystemExit(f"{db_path} is too short to be a sqlite database")
    return head[18], head[19]


def _sidecars(db_path: Path) -> list[Path]:
    return [p for p in (Path(str(db_path) + "-wal"), Path(str(db_path) + "-shm"))
            if p.exists()]


def finalize_committed_artifact(db_path: Path) -> dict:
    """把种子库固化成**可入库的确定性产物**：checkpoint → rollback → 自证。

    为什么必须有这一步（2026-07-30 评审）：录制客户端现在对非 offline 连接设
    ``PRAGMA journal_mode=WAL``（见 llm/recording.py 里那段说明——它修的是"长读
    饿死 live 写入、丢掉一条已付费响应"的真实故障）。而种子固化流程会把
    HEAD 的 committed blob 拷成临时文件、往里录制、再 hash 回索引——录制这一步
    就会把那个临时副本翻成 WAL。不管的话，下一次 curation 提交的就是一个 WAL 模式
    的产物，外加可能残留的 -wal/-shm 伴生文件。

    所以在 hash 之前：``wal_checkpoint(TRUNCATE)`` 把 WAL 内容并回主库并截断，
    ``journal_mode=DELETE`` 转回 rollback（顺带清掉伴生文件），然后**断言**文件头
    确实是 1/1、且身边没有伴生文件残留——断言失败就 SystemExit，绝不静默产出一个
    格式不对的入库产物。

    需要独占访问：调用方必须先关掉所有还开着的录制连接（见
    ``RecordingLLMClient.close``）。
    """
    import sqlite3

    conn = sqlite3.connect(str(db_path))
    try:
        try:
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        except sqlite3.Error:
            pass                       # 本来就不是 WAL：无 checkpoint 可做
        row = conn.execute("PRAGMA journal_mode=DELETE").fetchone()
        mode = str(row[0]).lower() if row else "unknown"
    finally:
        conn.close()

    header = _journal_header(db_path)
    leftover = _sidecars(db_path)
    if mode != "delete" or header != (1, 1):
        raise SystemExit(
            f"seed artifact {db_path.name} did not settle into rollback journal "
            f"mode (journal_mode={mode!r}, header bytes 18/19={header}) — refusing "
            "to leave a WAL-mode database as the committed seed artifact.")
    if leftover:
        raise SystemExit(
            f"seed artifact {db_path.name} still has sidecar files "
            f"{[p.name for p in leftover]} — they must not be committed alongside it.")
    return {"journal_mode": mode, "header": header}


# --------------------------------------------------------------------------- #
# 离线回放验证：ALPHALOOM_OFFLINE 路径应零配额（全 replay 命中，misses==0）。
# 覆盖三类调 LLM 的 demo：committee 回测 / 消融三臂 / 进化——全部走与录制**逐字相同**
# 的 helper（同函数同坐标），证明离线可回放。copilot 自修复的录制被消融/committee
# 复用无关，此处不单列（其 LLM 调用是 committee/copilot demo 的一部分，已在库中）。
# --------------------------------------------------------------------------- #
def _forbidden_transport(_request):
    """哨兵 transport：离线回放绝不该走到网络——命中缓存则根本不调它；一调即炸。"""
    raise AssertionError("offline replay must not hit the transport (network)")


def _verify_one(runner) -> dict:
    """用 offline=True + 哨兵 transport 重跑一个 demo，返回 hits/misses。

    offline 模式下任何未命中即先抛 ReplayMissError（走不到 transport）；哨兵是双保险，
    证明确实零网络。runner 与录制走同一函数同一坐标，故命中即证明离线可回放。
    """
    client = RecordingLLMClient(_forbidden_transport, RECORD_DB, model=MODEL,
                                offline=True)
    runner(client)
    return {"cache_hits": client.cache_hits, "cache_misses": client.cache_misses}


def verify_offline_replay() -> dict:
    """离线回放三类 demo，全部应 cache_hits>0 且 cache_misses==0（零配额自证）。"""
    return {
        "committee": _verify_one(_run_committee_demo),
        "ablation": _verify_one(_run_ablation_demo),
        "evolve": _verify_one(_run_evolve_demo),
        # text_to_node 走与录制**逐字相同**的 helper（同函数、同 NL、同 max_retries）；
        # 两轮调用（违规版 + 修好版）必须全部命中，否则离线演示的 Text-to-Node 自修复
        # 会在观众面前变成 422 replay miss。
        "text_to_node": _verify_one(_run_node_demo),
    }


def main(argv=None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    argv = list(sys.argv[1:] if argv is None else argv)
    do_verify = "--verify" in argv

    stats = seed(overwrite=True)
    print("=== seed_recordings ===")
    print(f"recorded rows in {RECORD_DB.name}: {stats['recorded_rows']}")
    print(f"model distribution: {stats['model_distribution']}")
    # 入库产物形态自证：committed 的种子必须是 rollback（文件头 1/1），不带 -wal/-shm
    print(f"artifact journal mode: {stats['journal_mode']} "
          f"(header bytes 18/19 = {stats['journal_header']})")
    print(f"committee backtest: {stats['backtest_bars']} bars "
          f"(cumulative record-mode misses={stats['backtest_cache_misses']}, "
          f"hits={stats['backtest_cache_hits']})")
    print(f"copilot self-repair notes: {stats['copilot_notes']}")
    print(f"copilot final blueprint nodes: {stats['copilot_final_nodes']}")
    print(f"text-to-node self-repair notes: {stats['node_notes']}")
    print(f"text-to-node drafted type: {stats['node_type']}")
    print(f"ablation arms recorded: {stats['ablation_arms']} "
          f"(guardrail_helped={stats['ablation_guardrail_helped']})")
    print(f"evolve genealogy: {stats['evolve_nodes']} nodes, "
          f"statuses={stats['evolve_statuses']}, winner={stats['evolve_winner']}")

    if do_verify:
        v = verify_offline_replay()
        print("=== offline replay verification (ALPHALOOM_OFFLINE path) ===")
        ok = True
        for name, r in v.items():
            hits, misses = r["cache_hits"], r["cache_misses"]
            print(f"{name}: cache_hits={hits} cache_misses={misses}")
            if misses != 0:
                print(f"FAIL: {name} offline replay had cache misses (not zero-quota)")
                ok = False
            if hits <= 0:
                print(f"FAIL: {name} offline replay had no cache hits "
                      "(recordings not exercised)")
                ok = False
        if not ok:
            return 1
        print("OK: all demos replay zero-quota (cache_hits>0, cache_misses=0)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
