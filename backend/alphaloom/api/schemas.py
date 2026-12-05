# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# backend/alphaloom/api/schemas.py
from __future__ import annotations
import re
from typing import Annotated, Literal
from pydantic import (BaseModel, ConfigDict, Field, field_validator,
                      model_validator)

# 评估窗口/规模上界（对齐 RunIn 的 int64 溢出防护 + evolve 规模硬锁定）
_TS_MAX = 4_102_444_800_000   # ≤2100 年，防 int64 溢出穿到 sqlite

_INST_RE = re.compile(r"[A-Z0-9-]+")

# train/valid 分割组 id 由前端生成（见 RunIn.split_group）——落库进 params_json、
# 出现在 URL/日志里，故与 _INST_RE 同样收窄字符集（用 fullmatch，不依赖正则引擎
# 的 ^/$ 语义）。
_SPLIT_GROUP_RE = re.compile(r"[A-Za-z0-9_-]+")

PositiveCash = Annotated[float, Field(gt=0, allow_inf_nan=False)]
FeeRate = Annotated[float, Field(ge=0, le=0.1, allow_inf_nan=False)]
SlippageBps = Annotated[float, Field(ge=0, le=1_000, allow_inf_nan=False)]


def _normalize_inst(v: str) -> str:
    """Shared inst sanitizer for MarketFetchIn/MarketImportIn: uppercase then
    restrict to [A-Z0-9-]+ — this string is spliced into the OKX fetch URL
    (fetch path) and used as a sqlite catalog key (both paths), so a stray
    lowercase instrument would silently fork the catalog and free-form
    characters would be a query-injection surface (spec Notes: Safety)."""
    v = v.strip().upper()
    if not _INST_RE.fullmatch(v):
        raise ValueError("inst must match [A-Z0-9-]+ after uppercasing")
    return v


class StrictRequest(BaseModel):
    """Shared wire contract: reject typos and invalid window direction."""

    model_config = ConfigDict(extra="forbid")

    @field_validator("inst", check_fields=False)
    @classmethod
    def _validate_shared_inst(cls, v: str | None) -> str | None:
        return None if v is None else _normalize_inst(v)

    @model_validator(mode="after")
    def _validate_ordered_windows(self):
        for start_name, end_name in (
            ("start_ms", "end_ms"),
            ("train_start_ms", "train_end_ms"),
            ("valid_start_ms", "valid_end_ms"),
        ):
            if not hasattr(self, start_name) or not hasattr(self, end_name):
                continue
            start = getattr(self, start_name)
            end = getattr(self, end_name)
            if start is not None and end is not None and start > end:
                raise ValueError(f"{start_name} must be less than or equal to {end_name}")
        return self

class CompileIn(StrictRequest):
    blueprint: dict
    bar: str = "1m"

class SaveBlueprintIn(StrictRequest):
    blueprint: dict


class RuntimeModeIn(StrictRequest):
    mode: Literal["offline", "live", "none"]

class RunLabelIn(StrictRequest):
    # max_length=120 → pydantic 校验失败自动转 422（既有惯例，见 EvolveIn 的规模上界注释）。
    label: str = Field(max_length=120)

class RunsPruneIn(StrictRequest):
    """POST /api/runs/prune body —— 批量清理只对**终态失败类** run 开放。

    Literal 白名单：completed/stopped/halted 是带报告的证据行，running 是活体——
    这四类都不许进批量删除（逐个 DELETE /api/runs/{id} 才是删证据行的知情路径）。
    白名单外的值由 pydantic 直接 422（既有惯例，见 RuntimeModeIn.mode）；
    min_length=1——空集合的 prune 是无操作请求，多半是前端拼 body 出了错。
    """
    statuses: list[Literal["failed", "interrupted"]] = Field(min_length=1)


class RunIn(StrictRequest):
    blueprint: dict
    inst: str
    bar: str = "1m"
    start_ms: int | None = Field(default=None, ge=0, le=4_102_444_800_000)   # ≤2100 年，防 int64 溢出穿到 sqlite
    end_ms: int | None = Field(default=None, ge=0, le=4_102_444_800_000)
    cash: PositiveCash = 10_000.0
    fee_rate: FeeRate = 0.0005
    # D4：T1 把 slippage_bps 一路穿到 PaperBroker（service.py 靠
    # params.get("slippage_bps", 0) 读取），但从没把它加进这份请求 schema——
    # pydantic 对未声明字段默认 extra="ignore"，前端发了也在这一层被悄悄丢弃，
    # 从未真正到过 run_backtest。这里补上（默认 0，行为对既有调用方零变化）。
    slippage_bps: SlippageBps = 0.0
    breakpoints: list[str] = Field(default_factory=list)
    playback_ms: int = Field(default=15, ge=0, le=30_000)
    ws_wait_ms: int = Field(default=0, ge=0, le=30_000)
    # D3：backtest（默认）| replay（走真实 LLM/录制，加速由 playback_ms 控制）。
    # 两种模式都绑注入的 LLM 客户端——D3 replay 语义先等同 backtest 但确保 LLM 节点能跑。
    mode: Literal["backtest", "replay"] = "backtest"
    # Package 3（train/valid 分割）：把一个 train run 与它的 valid 兄弟**持久**关联起来。
    # 评分侧早已齐备（scorecard 吃 valid_report；EvalLeaderboardIn 有 valid_*_ms），
    # 唯一缺的是"配对"本身没落库。这两个字段必须**声明**才存在——pydantic 默认
    # extra="ignore" 会静默丢弃未声明字段（slippage_bps 的教训，见上）。声明后即随
    # model_dump(exclude={"blueprint"}) → params_json → GET /api/runs/{id}.params。
    # 两者是一个整体（缺一即无法配对），both-or-neither 由 app.py 的 run_start 以
    # 纯字符串 422 兜住（本仓库跨字段校验的既有惯例，见 evolve/ablation 的
    # "blueprint and inst are required"）——放 model_validator 会让 detail 变成
    # 错误列表而非可读字符串。
    split_role: Literal["train", "valid"] | None = None
    split_group: str | None = Field(default=None, max_length=64)

    @field_validator("split_group")
    @classmethod
    def _validate_split_group(cls, v: str | None) -> str | None:
        if v is None:
            return v
        if not _SPLIT_GROUP_RE.fullmatch(v):
            raise ValueError("split_group must match [A-Za-z0-9_-]+")
        return v


class LiveStartIn(StrictRequest):
    blueprint: dict
    inst: str
    bar: str = "1m"
    cash: PositiveCash = 10_000.0
    fee_rate: FeeRate = 0.0005
    poll_ms: int = Field(default=5_000, ge=250, le=300_000)
    analysis: bool = True
    analysis_every: int = Field(default=1, ge=1, le=100)
    context_bars: int = Field(default=30, ge=1, le=120)
    max_bars: int | None = Field(default=None, ge=1, le=10_000)
    fetch_limit: int = Field(default=1, ge=1, le=100)
    closed_only: bool = True
    ws_wait_ms: int = Field(default=0, ge=0, le=30_000)
    # 历史预热播种（默认开）：启动时灌已收盘历史，首根实时棒即决策级。
    # 显式 false = 旧冷启动（预检闸门逐棒兜底），存量测试锁该路径。
    warmup: bool = True


class CopilotBlueprintIn(StrictRequest):
    nl: str = Field(min_length=3, max_length=4000)

    @field_validator("nl")
    @classmethod
    def _reject_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("nl must not be blank")
        return v


class CopilotExplainIn(StrictRequest):
    blueprint: dict
    # 解释跟随应用语言（Studio 的语言开关）。Literal → 未支持的语言由 pydantic
    # 直接 422（既有惯例，见 RuntimeModeIn.mode），不会静默退回英文。
    lang: Literal["en", "zh"] = "en"


class CopilotOptimizeIn(StrictRequest):
    blueprint: dict
    report: dict = Field(default_factory=dict)


class CopilotNodeIn(StrictRequest):
    """POST /api/copilot/node（+ /stream）body —— Text-to-Node 的自然语言需求。

    ``min_length`` 不是形式主义：一次生成是 1–3 轮真金白银的 LLM 调用，"a"/"" 这种
    请求只会烧掉配额再放弃。上界挡住把整篇文档灌进提示（提示词本体是静态的，用户
    这段是唯一可变部分）。空白串靠校验器兜——``min_length`` 数的是字符不是内容。
    校验器**原样返回**（不 strip）：离线回放 key 嵌整份 request，任何规范化都会让
    已提交的种子行 miss。
    """
    nl: str = Field(min_length=3, max_length=4000)

    @field_validator("nl")
    @classmethod
    def _reject_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("nl must not be blank")
        return v


class CustomNodeIn(StrictRequest):
    source: str = Field(min_length=1, max_length=100_000)

    @field_validator("source")
    @classmethod
    def _reject_blank_source(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("source must not be blank")
        return v


class MarketFetchIn(StrictRequest):
    """POST /api/market/fetch body — OKX historical backfill (see okx_backfill.py)."""
    inst: str
    bar: str = "1m"
    max_candles: int = Field(default=1000, ge=1, le=10_000)
    end_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)

    @field_validator("inst")
    @classmethod
    def _validate_inst(cls, v: str) -> str:
        return _normalize_inst(v)


class MarketCandleRow(StrictRequest):
    """One CSV/import candle row. `vol` (not `volume`) matches the wire/spec
    shape §2; the import endpoint maps it to the store's `volume` key.

    Deliberately lenient here (no gt=0/allow_inf_nan=False Field constraints):
    a pydantic ValidationError echoes the raw offending `input` back in its
    error list, and Starlette's default JSONResponse renderer calls
    `json.dumps(..., allow_nan=False)` — so a NaN/Infinity price would crash
    the *error response itself* into an unhandled 500 instead of a clean 422.
    The value-level matrix (finite & positive prices, high>=low, strictly
    increasing ts) is enforced by hand in app.py's market_import handler,
    which raises plain string HTTPException(422, "row N: ...") detail —
    matching this file's existing bar-validation convention and never
    embedding a raw non-finite float in the JSON response."""
    ts: int = Field(ge=0, le=_TS_MAX)
    open: float
    high: float
    low: float
    close: float
    vol: float | None = None


class MarketImportIn(StrictRequest):
    """POST /api/market/import body — CSV-parsed candle import (spec §2)."""
    inst: str
    bar: str = "1m"
    candles: list[MarketCandleRow] = Field(min_length=1, max_length=100_000)

    @field_validator("inst")
    @classmethod
    def _validate_inst(cls, v: str) -> str:
        return _normalize_inst(v)


class MarketDeleteIn(StrictRequest):
    """POST /api/market/delete body — exact-dataset delete target.

    Same inst rules as MarketFetchIn/MarketImportIn (`_normalize_inst`):
    lowercase input must hit the same catalog key it was stored under.
    `bar` is deliberately required (no "1m" default) — this endpoint is
    destructive, and a body that forgot `bar` silently deleting the 1m
    base would be a data-loss footgun. Bar-set membership is checked in
    app.py against _BARS, matching every other market endpoint.
    """
    inst: str
    bar: str

    @field_validator("inst")
    @classmethod
    def _validate_inst(cls, v: str) -> str:
        return _normalize_inst(v)


# --------------------------------------------------------------------------- #
# 评估 / 进化端点请求模型（D4-T6）
# --------------------------------------------------------------------------- #
class EvalFidelityIn(StrictRequest):
    """保真度阶梯：从一个已完成 run 取 fills+candles 重放（零 LLM）。

    ``slippage_bps`` 是 L3 的**压力**滑点，独立于（且叠加于）run 自身滑点——
    后者已嵌入 fills 成交价；勿为"对齐"把它设成 run 的 bps（会重复计）。
    """
    run_id: str
    initial_cash: PositiveCash = 10_000.0
    fee_rate: FeeRate = 0.0005
    slippage_bps: SlippageBps = 5.0


class EvalLeaderboardIn(StrictRequest):
    """基线排行榜：三基线 + 可选指定蓝图，同窗对比。

    ``stored_run_id`` / ``stored_valid_run_id``（owner 裁决 E / 审计 id42 选项 A）：
    把**已落库 run 自己的报告**当一行放上榜，不跑任何回测。修的是"被评估的那个
    run 不在排行榜上"——此前要把它放上来，用户必须知道它的蓝图在画廊里、选中它、
    再付一次重跑的钱，而那次重跑是**另一个** run（另一个 run_id、无分割配对、无
    成交记录），LLM 蓝图还会撞上 409/回放 miss 根本跑不成。

    代价如实标注：这一行是全榜唯一**不是当下重算**的行（引擎/数据/成交模型自那次
    run 起若有变动，它与对手是两套代码量出来的），故行上带 ``from_stored_run``
    溯源标；且窗口/经济学与本次请求不符时端点 422 拒绝而不是悄悄混排（判据见
    app.py ``_stored_run_entry``）。
    """
    inst: str
    bar: str = "1m"
    start_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    end_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    valid_start_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    valid_end_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    blueprint: dict | None = None      # 可选：额外把这张蓝图放上榜（须零 LLM 或 offline）
    blueprint_name: str = "blueprint"
    initial_cash: PositiveCash = 10_000.0
    fee_rate: FeeRate = 0.0005
    # 预先算好的一行：已落库 run 的报告（train 槽），零回测、零配额。
    # 默认 None → 端点行为与此前逐字一致（基线-only 仍是默认，测试锁定）。
    stored_run_id: str | None = Field(default=None, max_length=64)
    # 分割配对的 valid 槽（run R 的兄弟）。本榜有验证窗时必须给（否则这一行会用
    # 样本内数字与别人的验证窗数字同表排序）；本榜没有验证窗时不许给。
    stored_valid_run_id: str | None = Field(default=None, max_length=64)
    # 行名（默认取 run 的 label，没有 label 就用 "run <id>"）。
    stored_run_name: str | None = Field(default=None, max_length=120)


class EvalAblationIn(StrictRequest):
    """委员会消融：三臂图手术，量化护栏价值（LLM 蓝图须 offline 回放）。

    ``demo=True``：离线 demo 预设——端点**忽略请求体其他坐标**，改用后端规范 demo
    坐标（``eval.demo_coords``：招牌 committee 蓝图 + 固定 50-bar 窗），命中种子录制的
    确定性回放（离线零配额可渲染消融表）。``demo=False``（默认）：用请求坐标（真实/在线）。
    """
    blueprint: dict | None = None      # demo=True 时忽略；demo=False 时必填
    inst: str | None = None            # demo=True 时忽略；demo=False 时必填
    bar: str = "1m"
    start_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    end_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    initial_cash: PositiveCash = 10_000.0
    fee_rate: FeeRate = 0.0005
    demo: bool = False
    # 授权实盘评估（record mode）：Live 模式下跑 LLM 蓝图会烧真配额，端点默认 409
    # 并附一份成本估算；用户看过估算后带 authorize_live=True 重发即真跑（录制是
    # live 模式的自动副作用）。**默认 False 是硬性的**——省略该字段的老客户端
    # 永远不可能在无人知情的情况下烧掉配额。
    authorize_live: bool = False
    # 报价回声（防"同意漂移"）：把 409 里那份估算的 llm_calls 原样带回来。服务端
    # 重新估算，若与回声不符（窗口内的行情在用户看报价的这段时间变了——导入/删除
    # 数据集、开区间窗口涨了新棒）→ 再来一次 409 带新报价。授权是对**一个具体
    # 数字**的授权，不是空白支票。省略 = 老客户端行为不变（不校验）。
    quoted_llm_calls: int | None = Field(default=None, ge=0)


class EvalScorecardIn(StrictRequest):
    """蓝图记分卡：前端把已算好的证据碎片拼成权威综合分（评分实现只在后端一份）。

    train_report/valid_report 可为 BacktestReport 形状 {summary, certificate,...} 或
    裸 summary dict；ladder/ablation 为对应 to_dict()；cost_cert 显式给或从
    train_report.certificate 自动取。
    """
    train_report: dict
    valid_report: dict | None = None
    ladder: dict | None = None
    cost_cert: dict | None = None
    ablation: dict | None = None


class EvolveIn(StrictRequest):
    """进化实验室：LLM 变异算子 + 编译守门 + 谱系树（规模硬锁定）。

    ``demo=True``：离线 demo 预设——端点**忽略请求体其他坐标/规模**，改用后端规范
    demo 坐标（``eval.demo_coords``：ema_cross 种子 + 固定 train/valid 窗 + pop=2/gen=2/
    param_only），命中种子录制的确定性回放（离线零配额可渲染谱系树）。``demo=False``
    （默认）：用请求坐标（真实/在线）。
    """
    blueprint: dict | None = None      # demo=True 时忽略；demo=False 时必填
    inst: str | None = None            # demo=True 时忽略；demo=False 时必填
    bar: str = "1m"
    train_start_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    train_end_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    valid_start_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    valid_end_ms: int | None = Field(default=None, ge=0, le=_TS_MAX)
    # 规模硬锁定（与 evolve.lab 的 MAX_POPULATION/MAX_GENERATIONS 一致）——pydantic
    # 层先挡明显超限（422），evolve 内部再兜一层 ValueError（转 422）。
    population: int = Field(default=4, ge=1, le=4)
    generations: int = Field(default=3, ge=1, le=3)
    param_only: bool = False
    initial_cash: PositiveCash = 10_000.0
    fee_rate: FeeRate = 0.0005
    demo: bool = False
    # 授权实盘评估（record mode）：同 EvalAblationIn.authorize_live。进化即便种子
    # 确定性也要授权——变异算子本身每个孩子都调一次 LLM。注意 **param_only=False
    # （本模型的默认值）在 Live 模式下不可定价**：结构变异能凭空加进 LLM 节点，
    # 端点直接拒绝（live_eval_unpriceable），不给报价。
    authorize_live: bool = False
    quoted_llm_calls: int | None = Field(default=None, ge=0)   # 同 EvalAblationIn
