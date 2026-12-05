# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# backend/alphaloom/api/app.py
from __future__ import annotations
import asyncio
import json
import logging
import math
import os
import queue
import re
import sqlite3
import tempfile
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated
from fastapi import (FastAPI, HTTPException, Query, Request, WebSocket,
                     WebSocketDisconnect)
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from starlette.background import BackgroundTask
import alphaloom.nodes  # noqa: F401
from alphaloom.api.runs_store import RunsStore
from alphaloom.api.schemas import (CompileIn, CopilotBlueprintIn, CopilotExplainIn,
                                   CopilotNodeIn, CopilotOptimizeIn,
                                   CustomNodeIn, EvalAblationIn,
                                   EvalFidelityIn, EvalLeaderboardIn, EvalScorecardIn,
                                   EvolveIn, LiveStartIn, MarketDeleteIn, MarketFetchIn,
                                   MarketImportIn, RunIn, RunLabelIn, RunsPruneIn,
                                   RuntimeModeIn, SaveBlueprintIn)
from alphaloom.api.serialize import sanitize
from alphaloom.api.live import LiveAnalysisStore, LiveService, _normalize_candle
from alphaloom.api.memory_rag import discover_experience_dbs
from alphaloom.api.service import RunService
from alphaloom.copilot import blueprint as copilot
from alphaloom.copilot import node_author
from alphaloom.data.source import bar_to_ms
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import dumps_loom, loads_loom
from alphaloom.graph.types import ParamSpec, UNSET, resolve_widget
from alphaloom.knowledge.corpus import default_corpus
from alphaloom.llm.recording import ReplayMissError
from alphaloom.memory.experience_store import (REGIME_BUCKETS, ExperienceStore,
                                               read_only_uri)
from alphaloom.nodes.registry import REGISTRY, unregister
from alphaloom.runtime.recorder import from_json
from alphaloom.sandbox.errors import SandboxError
from alphaloom.sandbox.node_sandbox import compile_node_source

try:
    from openai import OpenAIError
    _OPENAI_ERROR_TYPES = (OpenAIError,)
except Exception:  # pragma: no cover - openai is optional in some test installs
    _OPENAI_ERROR_TYPES = ()

_BARS = ["1m", "3m", "5m", "15m", "30m", "1H", "2H", "4H", "6H", "12H", "1D"]
_TS_MAX = 4_102_444_800_000
# 实时事件重放日志上限：保留最新 _CAP 条，超出 _SLACK 才批量裁剪（摊销左移开销）。
# 20k 约合 5s 轮询下一整天的等待事件——重连重建桌面绰绰有余。
_LIVE_EVENT_LOG_CAP = 20_000
_LIVE_EVENT_LOG_SLACK = 1_000
_WS_QUEUE_CAP = 2_048
_TERMINAL_LOG_REGISTRY_CAP = 100
_LAST_LLM_CONFIG_ERROR: str | None = None
# create_app 未显式给 repo_root 时的兜底：backend/alphaloom/api/app.py → 仓库根。
# 生产入口（serve.py）显式传，测试传 tmp_path 造的合成仓库。
_REPO_ROOT = Path(__file__).resolve().parents[3]
# 记忆浏览：单页默认 / 上限条数（上限是响应体大小的闸门，客户端数字一律夹紧）。
_LESSONS_LIMIT_DEFAULT = 100
_LESSONS_LIMIT_MAX = 500
# 知识库列表的摘要长度（约 200 字，超出加省略号）。
_DOC_PREVIEW_CHARS = 200


def _append_capped(log: list, event, cap: int, slack: int) -> None:
    """把 event 追加进重放日志，超出 cap+slack 才批量裁掉最旧的一段。

    保留**尾部**（丢最旧）：刷新后重连靠这份日志重放重建桌面，长跑会话要的是
    最新状态，不是最初 cap 条——旧实现丢最新会让重连停在会话开头。带 slack
    批量裁剪，把每事件 O(n) 的列表左移摊销成每 slack 条一次。"""
    log.append(event)
    if len(log) > cap + slack:
        del log[: len(log) - cap]


# —— 录制库概览的进程级缓存（浏览器实测：Eval 每次挂载 6–8 s）——
#
# 聚合本身已经不吃内存了（SQL 侧 GROUP BY），但**每次调用**仍要把 1.5 GB 的
# request_json blob 从盘上过一遍：实测首调 7.9 s、紧接着重复调用 5.6 s，零缓存。
# Eval 页每次挂载打一次，于是每进一次 Eval 就转 6–8 s 并占住一个线程池 worker。
#
# 所以：算一次，缓存住，用一把**便宜的钥匙**判新鲜度而不是重算。钥匙实测
# （真实 1.5 GB 库，mode=ro）：
#     SELECT COUNT(*)                0.70 ms   ← 走 hash 主键索引，不碰 blob
#     os.stat(主库 + -wal/-shm)      0.02 ms
#     完整聚合（要缓存的那件事）     6522 ms
# 即钥匙比它守护的计算便宜约 9000 倍。
#
# 为什么是"行数 + 文件统计"这对组合而不是单一信号：
#   - COUNT(*) 抓插入/删除；
#   - 文件尺寸/mtime 抓"行数没变但内容变了"（INSERT OR REPLACE 覆盖同 hash、
#     或种子重建先删后插恰好回到同样的行数）；
#   - **-wal 伴生文件必须一起看**：WAL 模式下新提交先落在 -wal 里，主库文件的
#     mtime 可以纹丝不动——只看主库就会漏掉刚录进来的调用（正是这个缓存最不能
#     出的错）。
# 钥匙从**库本身**取（而不是进程内的写计数器），所以别的进程写进来的录制
# （seed 脚本、另一个 app 实例）同样会让缓存失效。
_SUMMARY_CACHE: dict[str, tuple[tuple, dict]] = {}
_SUMMARY_CACHE_LOCK = threading.Lock()
_SUMMARY_CACHE_MAX = 8          # 按库路径分桶；运行时通常只有 1 个，测试会有多个


def _recordings_cache_key(path: Path):
    """录制库的廉价新鲜度指纹；库不存在/读不了/没有 llm_calls 表 → None。"""
    parts: list = []
    for candidate in (path, Path(str(path) + "-wal"), Path(str(path) + "-shm")):
        try:
            st = candidate.stat()
            parts += [st.st_size, st.st_mtime_ns]
        except OSError:
            parts += [-1, -1]          # 不存在也是一种状态（伴生文件会来会走）
    try:
        conn = sqlite3.connect(read_only_uri(path), uri=True)
    except (sqlite3.Error, OSError, ValueError):
        return None
    try:
        parts.append(conn.execute("SELECT COUNT(*) FROM llm_calls").fetchone()[0])
    except sqlite3.Error:
        return None                    # 不是录制库（无 llm_calls 表）
    finally:
        conn.close()
    return tuple(parts)


def _aggregate_recordings(path: Path) -> dict:
    """**贵的那一步**：整表按 model 聚合 → {"total", "by_model"}。

    聚合在 SQL 里做（``json_extract`` + ``GROUP BY``），Python 侧只落地每个 model
    一行——内存与语料规模无关（见 recordings_summary 端点文档串）。剩下的成本是
    SQLite 必须把每行的 request_json 读过一遍，那是这个 schema 下不可避免的，
    因此调用方负责缓存它（``_SUMMARY_CACHE``），而不是每次请求都付一遍。
    ``model`` 键缺失/为空的历史行归入 "unknown" 桶——如实计数，不静默丢弃。
    """
    conn = sqlite3.connect(read_only_uri(path), uri=True)
    try:
        rows = conn.execute(
            "SELECT json_extract(request_json, '$.model') AS model, COUNT(*)"
            " FROM llm_calls GROUP BY model").fetchall()
    finally:
        conn.close()
    by_model: dict[str, int] = {}
    total = 0
    for model, count in rows:
        key = str(model) if model else "unknown"
        by_model[key] = by_model.get(key, 0) + int(count)
        total += int(count)
    return {"total": total, "by_model": by_model}


def _contained_file(root, path_str) -> Path | None:
    """``path_str`` 解析后若落在 ``root`` 之内 → 绝对路径；否则/无法解析 → None。

    删除路径的**唯一**收容判据（录制文件清理与用户蓝图删除共用一份实现，镜像
    api/memory_rag.py 的 ``_contained``）。为什么必须 resolve 之后再判：
    ``Path.unlink()`` 作用在解析后的目标上——一个摆在 user_bp/ 里、指向仓库外
    的软链接，若只检查"链接本身在目录里"，删掉的是**链接的目标**。
    """
    try:
        resolved = Path(path_str).resolve()
        return resolved if resolved.is_relative_to(Path(root).resolve()) else None
    except (OSError, ValueError):        # 非法路径字符（Windows 上会抛）
        return None


def _is_live_session(params_json: str | None) -> bool:
    """这一行是实盘会话吗？——判据是 params_json 的 ``mode == "live"``。

    实盘会话与回测 run 共用同一张 runs 表且**没有区分列**，这是唯一可用的种类
    标记（LiveParams.to_dict 恒写 mode="live"；RunIn 的回测默认是 "backtest"）。
    读不出来 → False（保守：不因一行坏数据把批量清理变成空操作）。
    """
    if not params_json:
        return False
    try:
        parsed = json.loads(params_json)
    except (TypeError, ValueError):
        return False
    return isinstance(parsed, dict) and parsed.get("mode") == "live"


def _parse_frozen_blueprint(blueprint_json: str | None):
    """runs.blueprint_json → dict，任何读不出来的情况一律 None（B1）。

    这一列是"精确重跑"的唯一真源：run 启动时 dumps_loom 冻结的那份图。读侧必须
    比写侧宽容——旧行是 NULL、手工/迁移过的库可能存进半截字符串或一个标量，而
    run 的 status/report 与这些无关，不该被一行脏数据连坐成 500。
    sanitize 与 report 路径同规格：NaN/Infinity 落地成 null，响应保持严格 JSON。
    """
    if not blueprint_json:
        return None
    try:
        parsed = json.loads(blueprint_json)
    except (TypeError, ValueError):     # JSONDecodeError 是 ValueError 的子类
        return None
    return sanitize(parsed) if isinstance(parsed, dict) else None


_NDJSON = "application/x-ndjson"
# 流式响应头：反代（nginx 等）默认会缓冲上游响应体，把"边跑边出"整段憋到最后一次性
# 下发——生产上直播就悄悄退化成和同步端点一样的 30–60s 空白。这个头是关掉它的行业
# 约定（nginx/Traefik 都认）。
_STREAM_HEADERS = {"X-Accel-Buffering": "no"}
# 未预期异常的对外文案：异常原文可能带 sqlite 路径 / base_url / 密钥片段，同步孪生
# 端点这时是一个不带 detail 的裸 500，流式这边照同一标准——真相只进服务端日志。
_INTERNAL_ERROR_MESSAGE = (
    "the Copilot run failed unexpectedly; see the server log for details")

_log = logging.getLogger(__name__)


def _llm_error_detail(exc: Exception) -> tuple[int, dict] | None:
    """已知 LLM 传输故障 → (status, detail)；不认识的异常 → None（照常上抛）。

    单一真相源：同步端点把它抛成 HTTPException，流式端点把 detail 直接当 error
    终结帧的负载（响应头早已发出，改不了状态码了）——两条路径的错误分类与文案
    因此天然一致。
    """
    if isinstance(exc, ReplayMissError):
        return 422, {
            "error": "offline_replay_miss",
            "message": str(exc),
            "hint": "Switch to Live mode, or record this exact Copilot prompt before using offline replay."}
    if _OPENAI_ERROR_TYPES and isinstance(exc, _OPENAI_ERROR_TYPES):
        return 502, {
            "error": "llm_connection_failed",
            "message": str(exc),
            "hint": "The LLM client is configured, but the server could not reach the provider."}
    return None


def _copilot_ndjson_lines(run):
    """把一次 on_progress 式 Copilot 生成跑成 NDJSON 行流。``run(on_progress) -> dict``。

    自修复循环是**一次**长同步调用（LLM → compile → 反馈 → 重试，30–60s），所以把它
    塞进 daemon 工作线程，用 stdlib queue 把进度事件递回来（``on_progress=q.put``
    本身就是线程安全的投递）；本生成器只负责排水与序列化，事件一到就 yield 一行 ——
    真·边跑边出，不是攒完再一次性吐。

    终结帧恒有其一：成功 {"event": "done", **result}；失败 {"event": "error", ...}
    （生成放弃时带 notes-so-far）。哨兵关闭队列，所以流一定会结束。

    客户端中途断开：生成器被丢弃，工作线程**继续跑到自然结束**（daemon，不阻塞进程
    退出）——它只写自己的队列，无外部副作用，最多白烧这一次已经在途的调用；强行掐断
    反而会把 LLM 客户端/录制库停在半路。

    （为什么这里是模块级函数而不是端点里的闭包：Starlette 的 TestClient 会把响应体
    整段跑完再交付——"边跑边出" 在 ASGI 测试客户端层面根本观察不到。把这段接缝暴露
    出来，测试才能直接断言"生成还没结束就已经拿到第一行"。）

    已知边界（本演示可接受，规模化前要修）：Starlette 对同步迭代器逐项走
    ``iterate_in_threadpool``，所以**每条在途的流会占住 anyio 那 40 个共享线程池令牌
    里的一个**，且一占就是整场生成（30–60s，大半时间阻塞在 ``events.get()``）。几十
    条并发流就能把令牌吃光，饿到别的同步路由。真要放量：给流式路由配专属
    ``anyio.CapacityLimiter``（或把排水改成 async 队列 + 线程只做生成），别继续共用
    默认线程池。
    """
    events: queue.Queue = queue.Queue()
    finished = object()

    def worker():
        try:
            # "event" 放在展开**之后**：契约键必须压过负载，结果字典里万一冒出一个
            # 同名键也不能把 done 帧改姓（今天两个生成函数都不会返回它，是防御）。
            events.put({**run(events.put), "event": "done"})
        except copilot.BlueprintGenerationError as exc:
            events.put({"event": "error", "error": "generation_failed",
                        "message": str(exc), "notes": list(getattr(exc, "notes", []))})
        except Exception as exc:  # noqa: BLE001 - 任何故障都必须变成一个终结帧
            known = _llm_error_detail(exc)
            if known is None:
                # 未预期异常：原文只进日志，上线的是固定文案（见 _INTERNAL_ERROR_MESSAGE）
                _log.exception("copilot stream failed unexpectedly")
            events.put({"event": "error",
                        **(known[1] if known else
                           {"error": "internal_error",
                            "message": _INTERNAL_ERROR_MESSAGE})})
        finally:
            events.put(finished)

    threading.Thread(target=worker, daemon=True).start()
    while True:
        item = events.get()
        if item is finished:
            return
        yield json.dumps(item, ensure_ascii=False) + "\n"


def _serialize_param(spec: ParamSpec) -> dict:
    """Serialize a ParamSpec to a JSON-compatible dict with all schema fields."""
    out = {
        "type": spec.type.__name__,
        "widget": resolve_widget(spec),
        "required": spec.required,
        "advanced": spec.advanced,
        "unit": spec.unit,
        "label": spec.label,
        "help": spec.help,
        "min": spec.min, "max": spec.max, "step": spec.step,
        "choices": [{"value": c.value, "label": c.label} for c in spec.choices],
    }
    if spec.default is not UNSET:
        out["default"] = spec.default
    return out


def _build_llm_client(llm_db, mode: str | None = None):
    """从 env 构建生产 RecordingLLMClient：LLMConfig.from_env + openai_transport
    + with_retry（429 退避），offline 跟 ALPHALOOM_OFFLINE。未显式传 llm_db 时，
    live 写 data/llm_calls.sqlite，offline 只读式回放 data/demo_llm_calls.sqlite。

    构建失败（如非 offline 且缺 .env 配置）返回 None——LLM 节点缺席的 D1/D2 蓝图照跑，
    LLM 节点在场时 ctx.llm is None 会抛清晰 RuntimeError → run failed（不崩服务）。
    """
    from alphaloom.llm.client import LLMConfig, LLMConfigError, openai_transport
    from alphaloom.llm.recording import RecordingLLMClient
    from alphaloom.llm.retry import with_retry
    global _LAST_LLM_CONFIG_ERROR
    _LAST_LLM_CONFIG_ERROR = None
    try:
        force_offline = None
        if mode == "offline":
            force_offline = True
        elif mode == "live":
            force_offline = False
        cfg = LLMConfig.from_env(
            offline=force_offline,
            dotenv_override=(mode == "live"))
    except LLMConfigError as exc:
        _LAST_LLM_CONFIG_ERROR = str(exc)
        return None   # 未配置 .env 且非 offline —— 无 LLM 客户端（LLM 节点会 run failed）
    offline_effective = (
        force_offline if force_offline is not None
        else os.environ.get("ALPHALOOM_OFFLINE", "") == "1")
    if llm_db is not None:
        db = Path(llm_db)
    else:
        db = Path("data") / (
            "demo_llm_calls.sqlite" if offline_effective
            else "llm_calls.sqlite")
    db.parent.mkdir(parents=True, exist_ok=True)
    transport = with_retry(openai_transport(cfg))
    return RecordingLLMClient(
        transport, db, model=cfg.model, offline=offline_effective)


def _retire_llm_client(client) -> None:
    if client is None:
        return
    retire = getattr(client, "retire", None)
    close = getattr(client, "close", None)
    try:
        if callable(retire):
            retire()
        elif callable(close):
            close()
    except Exception:
        # Mode switching and shutdown must not strand the whole API because a
        # third-party/test client has a broken finalizer.
        pass

def _doc_preview(text: str, limit: int = _DOC_PREVIEW_CHARS) -> str:
    """文档摘要：丢掉 markdown 标题行（标题另有字段），空白压平，截到 limit 字。"""
    body = "\n".join(ln for ln in text.splitlines()
                     if not ln.lstrip().startswith("#"))
    flat = " ".join(body.split())
    if len(flat) <= limit:
        return flat
    return flat[:limit] + "…"


def create_app(*, db_path, runs_db, record_dir, blueprints_dir, user_blueprints_dir,
               frontend_dist, llm_client=None, llm_db=None, live_fetcher=None,
               market_fetch_page=None, repo_root=None) -> FastAPI:
    Path(record_dir).mkdir(parents=True, exist_ok=True)
    store = RunsStore(runs_db)
    # 上次进程若被硬杀，run 行会永远停在 'running'（worker 的 finally 没跑）。
    # 装配时立刻回收成 interrupted，否则前端 RunPicker 默认选中一个永远等不到
    # report 的 run，Evidence/Eval 就永远是空白页。
    store.reconcile_orphans()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        # startup：兜底抓 event loop（D2-T4：sink 从后台线程用
        # loop.call_soon_threadsafe 推事件，需要一个 running loop 句柄）。这是兜底——
        # 真正服务某 WS 连接时，ws_run handler 内会用连接期的 running loop 覆盖它
        # （TestClient 每个 websocket_connect 起独立 portal/新 loop ≠ 此 startup loop，
        # 那处覆盖是死锁修复的关键，不能删；uvicorn 生产单 loop 下二者等价无害）。
        app.state.loop = asyncio.get_running_loop()
        yield
        # Workers own RunsStore/recording connections. Stop and join them before
        # closing shared state; the transport timeout bounds a call already in
        # flight while retry waits are cancelled immediately.
        drained = await asyncio.gather(
            asyncio.to_thread(service.shutdown, 65.0),
            asyncio.to_thread(live_service.shutdown, 65.0),
        )
        _retire_llm_client(app.state.llm)
        if all(drained):
            store.close()
        else:  # pragma: no cover - requires a transport that violates timeout
            _log.error(
                "shutdown deadline expired; leaving RunsStore open for workers")

    app = FastAPI(title="AlphaLoom API", lifespan=lifespan)

    @app.middleware("http")
    async def _request_observability(request: Request, call_next):
        incoming = request.headers.get("X-Request-ID", "")
        request_id = (
            incoming if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", incoming)
            else uuid.uuid4().hex)
        request.state.request_id = request_id
        started = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            _log.exception(
                "request failed method=%s path=%s request_id=%s",
                request.method, request.url.path, request_id)
            raise
        duration_ms = (time.perf_counter() - started) * 1000.0
        response.headers["X-Request-ID"] = request_id
        _log.info(
            "request completed method=%s path=%s status=%s duration_ms=%.1f "
            "request_id=%s",
            request.method, request.url.path, response.status_code,
            duration_ms, request_id)
        return response

    # I2：沙箱节点触发的 LLM 剥离逃逸拦截 → 干净 422（带解释），不是通用 500。
    # offline 下含"偷调 ctx.llm 的沙箱节点"的蓝图会走进回测、on_bar 里访问被剥夺
    # 的 ctx.llm → SandboxEscapeError。集中转 422 解释性响应（Layer 1 生效的证据，
    # 而非裸 500）。
    @app.exception_handler(RequestValidationError)
    async def _request_validation_handler(_request, exc):
        # JSON forbids NaN/Infinity, but permissive clients can still send
        # them. Pydantic rejects the value; sanitize its echoed input so the
        # intended 422 response cannot itself fail JSON serialization.
        errors = [{key: value for key, value in error.items() if key != "ctx"}
                  for error in exc.errors()]
        return JSONResponse(status_code=422,
                            content={"detail": sanitize(errors)})

    from alphaloom.runtime.engine import SandboxEscapeError as _SandboxEscapeError

    @app.exception_handler(_SandboxEscapeError)
    async def _sandbox_escape_handler(_request, exc):
        return JSONResponse(
            status_code=422,
            content={"error": "sandbox_escape",
                     "message": f"a sandboxed node attempted a forbidden capability: "
                                f"{exc}. Sandbox nodes are stripped of the LLM handle; "
                                "this blueprint cannot be evaluated."})

    app.state.store = store
    # LLM 注入接缝：预构建 llm_client（测试注入 fake transport 的 RecordingLLMClient）优先；
    # 否则从 env 构建生产客户端（offline 跟 ALPHALOOM_OFFLINE）。构建失败则 None。
    if llm_client is None:
        llm_client = _build_llm_client(llm_db)
    app.state.llm = llm_client
    service = RunService(store=store, db_path=db_path, record_dir=record_dir, llm=llm_client)
    live_service = LiveService(store=store, db_path=db_path, record_dir=record_dir,
                               llm=llm_client, candle_fetcher=live_fetcher)
    user_dir = Path(user_blueprints_dir)
    user_dir.mkdir(parents=True, exist_ok=True)
    # 经验库发现的收容根：蓝图里钉的相对 db_path 按它解析，逃出它的一律不进白名单。
    repo_root_path = (Path(repo_root) if repo_root is not None else _REPO_ROOT).resolve()
    app.state.repo_root = repo_root_path
    app.state.service = service
    app.state.live_service = live_service
    app.state.ws_queues = {}          # run_id -> list[asyncio.Queue]（Task 4 消费）
    app.state.event_log = {}          # run_id -> list[event]（重放缓冲，20k 上限）
    app.state.live_ws_queues = {}     # session_id -> list[asyncio.Queue]
    app.state.live_event_log = {}     # session_id -> list[event]
    app.state.loop = None             # lifespan startup 兜底抓；ws_run 内按连接覆盖

    app.state.event_lock = threading.RLock()

    def _put_latest(q: asyncio.Queue, event: dict) -> None:
        """Bound slow-client memory while preserving the newest state."""
        try:
            q.put_nowait(event)
            return
        except asyncio.QueueFull:
            pass
        try:
            q.get_nowait()
        except asyncio.QueueEmpty:
            pass
        marked = dict(event)
        marked["stream_gap"] = True
        try:
            q.put_nowait(marked)
        except asyncio.QueueFull:
            pass

    def _evict_terminal_logs(logs: dict, queues: dict) -> None:
        if len(logs) <= _TERMINAL_LOG_REGISTRY_CAP:
            return
        for key in list(logs):
            if len(logs) <= _TERMINAL_LOG_REGISTRY_CAP:
                break
            log = logs.get(key) or []
            if queues.get(key) or not log:
                continue
            if log[-1].get("type") in ("done", "error"):
                logs.pop(key, None)

    def _publish(logs: dict, queues: dict, key: str, event: dict) -> None:
        with app.state.event_lock:
            log = logs.setdefault(key, [])
            _append_capped(log, event, _LIVE_EVENT_LOG_CAP,
                           _LIVE_EVENT_LOG_SLACK)
            subscribers = list(queues.get(key, []))
            if event.get("type") in ("done", "error"):
                _evict_terminal_logs(logs, queues)
        loop = app.state.loop
        if loop is not None:
            for q in subscribers:
                loop.call_soon_threadsafe(_put_latest, q, event)

    def _stored_terminal_event(row: dict) -> dict | None:
        status = row.get("status")
        if status == "running":
            return None
        if status in ("failed", "interrupted"):
            return {"type": "error", "status": status,
                    "message": row.get("error") or status}
        report = None
        if row.get("report_json"):
            try:
                report = json.loads(row["report_json"])
            except (TypeError, json.JSONDecodeError):
                report = None
        return {"type": "done", "status": status, "report": report}

    def _forget_stream(key: str) -> None:
        with app.state.event_lock:
            app.state.event_log.pop(key, None)
            app.state.live_event_log.pop(key, None)
            app.state.ws_queues.pop(key, None)
            app.state.live_ws_queues.pop(key, None)

    def _sink_for(run_id):
        def sink(event):
            _publish(app.state.event_log, app.state.ws_queues, run_id, event)
        return sink

    def _live_sink_for(session_id):
        def sink(event):
            _publish(app.state.live_event_log, app.state.live_ws_queues,
                     session_id, event)
        return sink

    @app.get("/api/nodes")
    def nodes():
        out = []
        for d in REGISTRY.values():
            if d.category == "test":
                continue
            out.append({"type": d.type, "category": d.category,
                        "inputs": {k: v.value for k, v in d.inputs.items()},
                        "outputs": {k: v.value for k, v in d.outputs.items()},
                        "params": {k: _serialize_param(v) for k, v in d.params.items()},
                        "cost": d.cost.__dict__,
                        # 来源标记：True = 经 /api/nodes/custom 沙箱热注册（不受信）。
                        # 服务端早就按它区别对待（引擎给受限 ctx、守门层不信其成本证书
                        # 自证），但这个事实此前**从没上过线**——面板只能靠"这次会话里
                        # 我注册过谁"猜，刷新一次就忘光，重启后连自己注册的节点都不再
                        # 打沙箱标。序列化它，前端的沙箱 chip 才有权威真源。
                        "sandboxed": d.sandboxed,
                        # node_trace 信封声明（②）：前端凭 trace_kind 认权威生产者
                        "trace_kind": d.trace_kind,
                        "stages": list(d.stages),
                        "title": d.title, "description": d.description, "icon": d.icon})
        return sorted(out, key=lambda x: (x["category"], x["type"]))

    def _copilot_model(llm):
        """Per-purpose model override for the Copilot endpoints (env LLM_COPILOT_MODEL).

        Takes the client the caller ALREADY captured — deliberately not a re-read of
        app.state.llm. Sync endpoints run in a threadpool, so a concurrent
        POST /api/runtime-mode landing between `llm = _require_llm()` and this call
        would otherwise resolve the override against a *different* (live) client and
        stamp it onto the captured OFFLINE one: a guaranteed replay miss. One client,
        one decision.

        Applied ONLY in live mode: a replay key is the hash of the whole request
        including "model", so overriding the model offline would miss every committed
        demo seed. offline / no-client -> None (no kwarg at all, request shape
        byte-identical to the recordings). Returns the id in effect, or None.
        """
        # getattr default True = conservative: a handle that does not even declare
        # `.offline` is treated as replay-unsafe, so no override leaks onto it.
        # (Also the honest answer for test doubles — a bare Mock() would otherwise
        # report a truthy `.offline` attribute it never actually implements.)
        if llm is None or getattr(llm, "offline", True):
            return None
        return os.environ.get("LLM_COPILOT_MODEL") or None

    def _status_payload():
        # Honest runtime mode for the header readout: is the LLM handle a
        # zero-quota offline replay, a live real endpoint, or absent entirely?
        llm = app.state.llm
        if llm is None:
            mode = "none"          # no LLM configured — deterministic blueprints only
        elif getattr(llm, "offline", False):
            mode = "offline"       # committed recordings, zero network, zero quota
        else:
            mode = "live"          # real endpoint — real calls burn real quota
        # copilot_model: the per-purpose override actually in effect right now
        # (null unless live AND LLM_COPILOT_MODEL is set) — the header must not
        # claim a model the Copilot is not really calling.
        if mode == "none":
            reachability = {"state": "not_configured", "checked_at": None,
                            "error_type": None}
        elif mode == "offline":
            reachability = {"state": "offline", "checked_at": None,
                            "error_type": None}
        else:
            provider_status = getattr(llm, "provider_reachability", None)
            reachability = provider_status() if callable(provider_status) else {
                "state": "unchecked", "checked_at": None, "error_type": None}
        return {"llm_mode": mode, "model": getattr(llm, "model", None),
                "copilot_model": _copilot_model(llm),
                "llm_reachability": reachability}

    @app.get("/api/status")
    def status():
        return _status_payload()

    @app.get("/api/health")
    def health():
        """Readiness probe for launchers and local deployment supervision."""
        components = {
            "runs_store": {"ok": store.ping()},
            "market_store": {"ok": False},
            "record_dir": {"ok": Path(record_dir).is_dir()},
        }
        market_path = Path(db_path)
        if market_path.is_file():
            try:
                with sqlite3.connect(read_only_uri(market_path), uri=True) as conn:
                    conn.execute("SELECT 1").fetchone()
                components["market_store"]["ok"] = True
            except (sqlite3.Error, OSError, ValueError):
                pass
        llm = app.state.llm
        recording_path = getattr(llm, "db_path", None)
        components["llm"] = {
            "ok": llm is None or recording_path is None
                  or Path(recording_path).is_file(),
            "mode": _status_payload()["llm_mode"],
            "reachability": _status_payload()["llm_reachability"],
        }
        ready = all(item["ok"] for key, item in components.items()
                    if key != "llm")
        payload = {"status": "ok" if ready else "not_ready",
                   "components": components}
        return JSONResponse(status_code=200 if ready else 503, content=payload)

    @app.post("/api/runtime-mode")
    def runtime_mode(body: RuntimeModeIn):
        if body.mode == "none":
            llm = None
        else:
            llm = _build_llm_client(llm_db, mode=body.mode)
            if llm is None:
                if body.mode == "live":
                    raise HTTPException(
                        422,
                        _LAST_LLM_CONFIG_ERROR
                        or "live mode requires LLM_BASE_URL, LLM_API_KEY, and "
                           "LLM_MODEL in the server .env or environment")
                raise HTTPException(
                    422,
                    "offline replay mode could not create a recording client")
        previous = app.state.llm
        app.state.llm = llm
        app.state.service.set_llm(llm)
        app.state.live_service.set_llm(llm)
        if previous is not llm:
            _retire_llm_client(previous)
        return _status_payload()

    @app.get("/api/recordings/summary")
    def recordings_summary():
        """录制库只读概览：{total, by_model, db_path_basename}。

        路径来源封闭：优先当前 llm 客户端自述的 db_path（RecordingLLMClient 在
        构造时记下它），否则退回装配期的 llm_db 约定（None → data/llm_calls.sqlite）。
        **请求不携带任何路径**，客户端给的
        路径永远不会被打开。读走 mode=ro 短命连接（与记忆浏览端点同款）：不存在
        的库不会被凭空建出来——库缺席/不可读/无表一律诚实返回 {total: 0,
        by_model: {}}。basename 只给显示用，绝不回传全路径。

        **两件事合起来这条端点才可用**：

        1. **聚合在 SQL 里做**（``json_extract`` + ``GROUP BY``，见
           :func:`_aggregate_recordings`）。为了三个整数而
           ``SELECT request_json ... fetchall()`` + 逐行 json.loads，在真实的
           data/llm_calls.sqlite（1.5 GB / 6987 行）上实测把进程 RSS 从 20 MB
           抬到 1646 MB。现在 Python 侧只落地每个 model 一行。
        2. **结果缓存在进程里**（见 :data:`_SUMMARY_CACHE`）。只修内存不够：浏览器
           实测首调 7.9 s、**紧接着的重复调用 5.6 s**——SQLite 每次都得把 1.5 GB
           的 blob 过一遍。Eval 页每次挂载打一次，于是每进一次 Eval 就转 6–8 s，
           还占住一个线程池 worker 整整那么久。

        新鲜度是硬要求：**刚录进来的调用必须出现在下一次响应里**。缓存因此不按
        时间过期，而是比对一把便宜的钥匙（行数 + 主库/-wal 文件统计，实测 0.7 ms
        对 6.5 s）；钥匙一变就重算。库缺席/不可读/无表 → 诚实返回
        {total: 0, by_model: {}}，且不进缓存。
        """
        path = getattr(app.state.llm, "db_path", None)
        if path is None:
            path = Path(llm_db) if llm_db is not None else Path("data") / "llm_calls.sqlite"
        path = Path(path)
        out = {"total": 0, "by_model": {}, "db_path_basename": path.name}
        key = _recordings_cache_key(path)
        if key is None:
            return out                       # 库不存在/不可读/无表 → 诚实空概览
        cache_id = str(path)
        with _SUMMARY_CACHE_LOCK:
            cached = _SUMMARY_CACHE.get(cache_id)
            if cached is not None and cached[0] == key:
                return {**out, **cached[1]}
        # 慢聚合在锁外跑：并发请求最坏各算一次，但绝不会互相堵在锁上等 6 秒。
        agg = _aggregate_recordings(path)
        with _SUMMARY_CACHE_LOCK:
            # 存的是**算之前**取的那把钥匙：若期间有新写入，下次取到的钥匙必与它
            # 不同 → 重算。宁可多算一次，绝不发陈旧数字。
            _SUMMARY_CACHE[cache_id] = (key, agg)
            while len(_SUMMARY_CACHE) > _SUMMARY_CACHE_MAX:
                _SUMMARY_CACHE.pop(next(iter(_SUMMARY_CACHE)))
        return {**out, **agg}

    @app.post("/api/compile")
    def compile_ep(body: CompileIn):
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        try:
            bp = loads_loom(json.dumps(body.blueprint))
        except (ValueError, KeyError, TypeError) as exc:
            return {"ok": False, "errors": [{"code": "PARAM_INVALID",
                                             "message": f"bad loom: {exc}",
                                             "node_id": None, "port": None,
                                             "fix_hint": None}],
                    "certificate": None, "order": []}
        r = compile_blueprint(bp, bars_per_day=86_400_000 // bar_to_ms(body.bar))
        return {"ok": r.ok, "errors": [e.to_dict() for e in r.errors],
                "certificate": sanitize(r.certificate.to_dict()) if r.certificate else None,
                "order": r.order,
                # 非致命一致性提示（③）：如窗口参数 < 节点预热期
                "warnings": [w.to_dict() for w in r.warnings]}

    def _iter_blueprints(include_user: bool = True):
        folders = [("preset", Path(blueprints_dir))]
        if include_user:
            folders.append(("user", user_dir))
        for src, folder in folders:
            if not folder.exists():
                continue
            for f in sorted(folder.glob("*.loom")):
                try:
                    raw = json.loads(f.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                yield src, f, raw

    @app.get("/api/blueprints")
    def blueprints_list():
        out = []
        seen = set()
        for src, _f, raw in _iter_blueprints():
            bp_id = raw.get("id")
            if not bp_id or bp_id in seen:
                continue
            seen.add(bp_id)
            out.append({"id": bp_id, "name": raw.get("name", bp_id),
                        "meta": raw.get("meta", {}), "source": src})
        return out

    @app.get("/api/blueprints/{bp_id}")
    def blueprint_get(bp_id: str):
        for _src, _f, raw in _iter_blueprints():
            if raw.get("id") == bp_id:
                return raw
        raise HTTPException(404, "blueprint not found")

    @app.post("/api/blueprints")
    def blueprint_save(body: SaveBlueprintIn):
        try:
            bp = loads_loom(json.dumps(body.blueprint))
        except (ValueError, KeyError, TypeError) as exc:
            raise HTTPException(422, f"bad loom: {exc}")
        slug = re.sub(r"[^a-z0-9_-]", "", bp.id.lower())[:64]
        if not slug:
            raise HTTPException(422, "blueprint id yields empty slug")
        preset_ids = {raw.get("id") for _src, _f, raw in _iter_blueprints(include_user=False)}
        if slug in preset_ids:
            raise HTTPException(
                409,
                f"blueprint id {slug!r} is reserved by a preset; choose a new id")
        data = dict(body.blueprint, id=slug)
        data.setdefault("schema_version", 1)
        (user_dir / f"{slug}.loom").write_text(
            json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        return {"id": slug}

    @app.delete("/api/blueprints/{bp_id}")
    def blueprint_delete(bp_id: str):
        """删除一张**用户**蓝图（user_dir 里的文件）。预置 → 422 preset_immutable。

        寻址与 GET 同源：按 ``_iter_blueprints`` 的 raw id 匹配，**从不拿 bp_id 拼
        路径**——被删的是 glob 在 user_dir 里真实枚举到的那个文件，路径穿越对此
        结构性免疫（穿越形状的 id 只会 404）。解析后仍复核 is_relative_to（与
        api/memory_rag.py 同一套收容纪律）：symlink/手工摆放的越界文件宁可 404
        也绝不 unlink 到 user_dir 之外。preset 目录先于 user 枚举，故与预置同 id
        的用户文件也会先命中 preset → 拒绝（与 GET 的取值顺序一致）。
        """
        for src, f, raw in _iter_blueprints():
            if raw.get("id") != bp_id:
                continue
            if src == "preset":
                raise HTTPException(
                    422, {"error": "preset_immutable",
                          "message": f"blueprint {bp_id!r} is a bundled preset; "
                                     "presets cannot be deleted"})
            resolved = _contained_file(user_dir, f)
            if resolved is None:
                # 目录里的软链接指向外部：unlink 会删掉**链接的目标**（见
                # _contained_file）。宁可 404 也绝不删到 user_dir 之外。
                raise HTTPException(404, "blueprint not found")
            try:
                resolved.unlink()
            except OSError:
                raise HTTPException(404, "blueprint not found")
            return {"deleted": bp_id}
        raise HTTPException(404, "blueprint not found")

    @app.get("/api/market/candles")
    def candles(
        inst: Annotated[str, Query(pattern=r"^[A-Z0-9-]+$")],
        bar: str = "1m",
        start: Annotated[int | None, Query(ge=0, le=_TS_MAX)] = None,
        end: Annotated[int | None, Query(ge=0, le=_TS_MAX)] = None,
        limit: Annotated[int, Query(ge=1, le=5000)] = 1000,
    ):
        if bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        if start is not None and end is not None and start > end:
            raise HTTPException(422, "start must be less than or equal to end")
        from alphaloom.data.sqlite_source import SQLiteMarketData
        src = SQLiteMarketData(db_path)
        try:
            rows = []
            for c in src.iter_candles(inst, bar, start, end):
                rows.append(c)
                if len(rows) >= limit:
                    break
            return rows
        finally:
            src.close()

    @app.get("/api/market/catalog")
    def market_catalog():
        from alphaloom.data.sqlite_source import SQLiteMarketData
        src = SQLiteMarketData(db_path)
        try:
            return src.catalog()
        finally:
            src.close()

    @app.get("/api/market/datasets")
    def market_datasets():
        """Inventory of EXACTLY what is stored: one row per (inst, bar) group
        physically present in `candles`. Unlike /api/market/catalog — which
        also synthesizes derived windows (5m/1H/...) from a 1m base — this
        never lists anything that isn't real rows, because it is the target
        list for /api/market/delete."""
        from alphaloom.data.sqlite_source import SQLiteMarketData
        src = SQLiteMarketData(db_path)
        try:
            return {"datasets": src.dataset_summaries()}
        finally:
            src.close()

    @app.post("/api/market/fetch")
    def market_fetch(body: MarketFetchIn):
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        from alphaloom.data.okx_backfill import OkxApiError, backfill as run_backfill
        from alphaloom.data.sqlite_source import SQLiteMarketData
        src = SQLiteMarketData(db_path)
        try:
            try:
                return run_backfill(src, body.inst, body.bar,
                                    max_candles=body.max_candles, end_ms=body.end_ms,
                                    fetch_page=market_fetch_page)
            except OkxApiError as exc:
                # OKX answered with an error envelope — surface it honestly, never
                # as a green {inserted: 0}. 51001 "Instrument ID doesn't exist" is
                # the classic typo'd inst (a charset-valid fake symbol) → user
                # error 422 naming the inst; any other OKX code is upstream → 502.
                if exc.code == "51001":
                    raise HTTPException(422, f"OKX: {exc.msg} ({body.inst})")
                raise HTTPException(502, f"OKX error {exc.code}: {exc.msg}")
            except Exception as exc:  # noqa: BLE001 - OKX/network errors → clean 502
                raise HTTPException(502, f"OKX fetch failed: {exc}")
        finally:
            src.close()

    @app.post("/api/market/import")
    def market_import(body: MarketImportIn):
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        # Hard validation matrix (spec §2), naming the first bad row: plain
        # string HTTPException detail, never a structured pydantic error list
        # — see MarketCandleRow's docstring for why (NaN/Infinity would crash
        # Starlette's own JSONResponse renderer if echoed back raw).
        prev_ts: int | None = None
        bar_ms = bar_to_ms(body.bar)
        for i, row in enumerate(body.candles):
            for name in ("open", "high", "low", "close"):
                value = getattr(row, name)
                if not math.isfinite(value) or value <= 0:
                    raise HTTPException(
                        422, f"row {i}: {name} must be a finite, positive number")
            if row.vol is not None and (not math.isfinite(row.vol) or row.vol < 0):
                raise HTTPException(422, f"row {i}: vol must be a finite, non-negative number")
            if row.high < row.low:
                raise HTTPException(422, f"row {i}: high must be >= low")
            if not (row.low <= row.open <= row.high):
                raise HTTPException(422, f"row {i}: open must be within [low, high]")
            if not (row.low <= row.close <= row.high):
                raise HTTPException(422, f"row {i}: close must be within [low, high]")
            if row.ts % bar_ms != 0:
                raise HTTPException(
                    422, f"row {i}: ts must align to the {body.bar} candle grid")
            if prev_ts is not None and row.ts <= prev_ts:
                raise HTTPException(
                    422, f"row {i}: ts must be strictly increasing "
                        f"(got {row.ts} after {prev_ts})")
            if prev_ts is not None and (row.ts - prev_ts) % bar_ms != 0:
                raise HTTPException(
                    422, f"row {i}: timestamp spacing must be a multiple of {body.bar}")
            prev_ts = row.ts

        from alphaloom.data.sqlite_source import SQLiteMarketData
        # Wire shape uses "vol" (spec §2); the store's candle dict shape uses
        # "volume" (sqlite_source.insert_candles) — map here, default 0.0.
        candles = [
            {"ts": row.ts, "open": row.open, "high": row.high, "low": row.low,
             "close": row.close, "volume": row.vol if row.vol is not None else 0.0}
            for row in body.candles
        ]
        src = SQLiteMarketData(db_path)
        try:
            return src.insert_candles(body.inst, body.bar, candles)
        finally:
            src.close()

    @app.post("/api/market/delete")
    def market_delete(body: MarketDeleteIn):
        """Delete an exact stored dataset (one (inst, bar) group); 404 if it
        holds no rows. Derived catalog windows for an inst vanish
        automatically when its 1m base is deleted — catalog synthesizes them
        from 1m on every call, so there is nothing extra to clean up. Past
        run REPORTS are frozen and unaffected, but a RERUN over deleted data
        will find nothing — that is honest behavior, not a bug. A backtest
        concurrently replaying this dataset iterates on its own connection
        and just sees fewer rows (single-user local app; no locking)."""
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        from alphaloom.data.sqlite_source import SQLiteMarketData
        src = SQLiteMarketData(db_path)
        try:
            deleted = src.delete_candles(body.inst, body.bar)
        finally:
            src.close()
        if deleted == 0:
            raise HTTPException(404, f"no such dataset: {body.inst} {body.bar}")
        return {"deleted": deleted}

    # —— 记忆与 RAG 可见性（T6）：经验库浏览 + 知识库浏览，全部只读 GET ——
    #
    # 反思闭环的跨 run 记忆（ExperienceStore 的教训）和 RAG 语料此前在产品上
    # **完全不可见**：没有 API、没有界面，用户只能手工轮换 .bak 文件来管理经验库。
    # 这五条端点是记忆/知识面板的服务端契约。两条不变量：
    #
    # 1. **客户端的路径永远不会被打开。** ``db`` 是一个 id，在服务端自建的白名单
    #    （见 api/memory_rag.py）里查表；未知 id 一律 404，不会退化成一次文件打开。
    # 2. **浏览不可能弄坏正在跑的库。** 每次读都是短命 ``mode=ro`` 连接
    #    （ExperienceStore(read_only=True)），既不建库不补 schema，也不与正在写入
    #    的回测抢锁。
    def _experience_dbs():
        """当前白名单（每次请求重算）。

        重算而非装配期缓存是故意的：用户会在服务跑着的时候轮换 .bak、Studio 会保存
        新蓝图钉新库——缓存一次就等于把浏览器钉死在启动那一刻的世界。代价只是
        walk 一个几文件的目录 + 每库一次 COUNT。
        """
        return discover_experience_dbs(
            repo_root_path, (raw for _src, _f, raw in _iter_blueprints()))

    def _experience_db_or_404(db_id: str):
        for entry in _experience_dbs():
            if entry.id == db_id:
                return entry
        raise HTTPException(
            404, f"unknown experience db id: {db_id!r}. Call "
                 "GET /api/experience/dbs for the ids that can be browsed "
                 "(the id is a slug, never a path).")

    def _read_or_404(entry, read):
        """``read(只读 store)`` 的结果；库在**发现与读取之间**消失 → 404 而非 500。

        白名单是每次请求现算的，但探测与真正的读之间仍有一条窄缝——而"手工把
        .bak 换来换去"恰恰是本功能要服务的工作流：用户完全可能在浏览器发出请求
        的同一秒把库改名走。那一刻 ``mode=ro`` 连接会抛 OperationalError，裸露出去
        就是一个没人看得懂的 500。这里翻译成"这个库刚刚不在了，刷新列表"——与
        "从来没有这个 id" 同为 404，因为对客户端而言结论一样：这个 id 现在读不了。
        整个读取过程（stats 要开好几条连接）都在保护范围内。
        """
        try:
            return read(ExperienceStore(entry.path, read_only=True))
        except sqlite3.Error:
            raise HTTPException(
                404, f"experience db {entry.id!r} ({entry.file}) is no longer "
                     "readable — it was rotated or removed since the list was "
                     "built. Refresh with GET /api/experience/dbs.")

    @app.get("/api/experience/dbs")
    def experience_dbs():
        """可浏览的经验库白名单：默认 data/experience.sqlite + 画廊蓝图钉的每一个。

        只列**存在且真有 experience 表**的文件（探测走只读连接，不会凭空建库）。
        ``id`` 是稳定 slug（文件名去扩展名），后面三条端点用它寻址；``file`` 是
        repo 根相对路径，仅供显示。发现规则与收容边界见 api/memory_rag.py。
        """
        return {"dbs": [e.to_wire() for e in _experience_dbs()]}

    @app.get("/api/experience/lessons")
    def experience_lessons(db: str, bucket: str | None = None,
                           limit: int = _LESSONS_LIMIT_DEFAULT):
        """某个经验库的教训列表，最新在前，含 store 保存的**每一列**。

        ``bucket`` 按开集处理：不认识的桶名返回空表而不是 422（桶名原则上可扩展，
        轮换回来的旧库也可能带别的桶名——浏览器不该对数据的取值范围下断言）。
        ``limit`` 夹紧到 [1, 500]（响应结构里回声实际生效的值）。
        """
        entry = _experience_db_or_404(db)
        limit = max(1, min(int(limit), _LESSONS_LIMIT_MAX))
        rows = _read_or_404(entry, lambda s: s.browse(bucket=bucket, limit=limit))
        return {"db": entry.id, "bucket": bucket, "limit": limit,
                "lessons": sanitize(rows)}

    @app.get("/api/experience/stats")
    def experience_stats(db: str):
        """按桶的校准统计——**逐字**是 ExperienceStore.aggregate() 的输出。

        每个桶一份 ``{bullish|bearish|neutral: {n, hits, rate}}``，评分数学只在
        store 里一份实现（这里不新增任何计算，见 CalibrationRetrieveNode 用的是
        同一个 aggregate）。桶集合 = 库里实际出现过的桶 ∪ REGIME_BUCKETS
        （后者恒在，空库也有稳定的三行）。
        """
        def _stats(s):
            buckets = sorted(set(REGIME_BUCKETS) | set(s.buckets()))
            return {b: sanitize(s.aggregate(bucket=b)) for b in buckets}

        entry = _experience_db_or_404(db)
        return {"db": entry.id, "buckets": _read_or_404(entry, _stats)}

    @app.get("/api/knowledge/docs")
    def knowledge_docs():
        """RAG 语料清单。

        **``id`` 就是 citation 携带的溯源键。** 检索节点发出的每条 citation 形如
        ``"<doc_id>: <段落片段>"``（nodes/rag_nodes.py 的 ``_format_citation``），
        所以前端把一个 citation chip 解析成文档只需：按第一个 ``": "`` 切分，取左
        半边，即为本清单里的 ``id``，再拿它请求 ``/api/knowledge/docs/{id}`` 取全文。
        （citation 里的 chunk 是段落原文本身，不带独立的 chunk 号——溯源粒度是
        "哪篇文档 + 哪一段的文字"，不是 ``doc#chunk`` 这种复合键。）
        """
        corpus = default_corpus()
        docs = []
        for doc_id in corpus.doc_ids():
            text = corpus.doc(doc_id) or ""
            docs.append({"id": doc_id, "title": corpus.title(doc_id),
                         "chars": len(text), "preview": _doc_preview(text)})
        return {"docs": docs}

    @app.get("/api/knowledge/docs/{doc_id}")
    def knowledge_doc(doc_id: str):
        """一篇语料全文（markdown 原文，标题行保留）。

        查表是进程内 dict 命中，**输入永远不参与拼路径**——所以这条端点对路径穿越
        免疫是**结构性**的，不靠任何字符串过滤：未知 id 就是未知 id，一律 404。
        """
        corpus = default_corpus()
        text = corpus.doc(doc_id)
        if text is None:
            raise HTTPException(
                404, f"unknown knowledge doc id: {doc_id!r}. Call "
                     "GET /api/knowledge/docs for the available ids (an id is "
                     "the prefix a citation carries before its first ': ').")
        return {"id": doc_id, "title": corpus.title(doc_id), "text": text}

    @app.post("/api/runs")
    def run_start(body: RunIn):
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        # train/valid 分割链接是一个整体：只有 role 无从配对（不知道兄弟是谁），
        # 只有 group 无从判定这半是 train 还是 valid。跨字段校验按本仓库惯例落在
        # handler 里、报纯字符串 422（对齐 evolve/ablation 的
        # "blueprint and inst are required (or set demo=true)"）。
        if (body.split_role is None) != (body.split_group is None):
            raise HTTPException(
                422, "split_role and split_group must be provided together "
                     "(a train/valid run must say both which half it is and "
                     "which group it belongs to)")
        try:
            bp = loads_loom(json.dumps(body.blueprint))
        except (ValueError, KeyError, TypeError) as exc:
            raise HTTPException(422, {"errors": [{"code": "PARAM_INVALID",
                                                  "message": str(exc)}]})
        r = compile_blueprint(bp, bars_per_day=86_400_000 // bar_to_ms(body.bar))
        if not r.ok:
            raise HTTPException(422, {"errors": [e.to_dict() for e in r.errors]})
        params = body.model_dump(exclude={"blueprint"})
        import uuid as _uuid
        run_id = _uuid.uuid4().hex[:12]          # 两段式：先定 run_id 再构造 sink
        try:
            service.start(bp, params, sink=_sink_for(run_id), run_id=run_id)
        except RuntimeError as exc:
            raise HTTPException(429, str(exc))
        return {"run_id": run_id}

    @app.post("/api/live")
    def live_start(body: LiveStartIn):
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        try:
            bp = loads_loom(json.dumps(body.blueprint))
        except (ValueError, KeyError, TypeError) as exc:
            raise HTTPException(422, {"errors": [{"code": "PARAM_INVALID",
                                                  "message": str(exc)}]})
        r = compile_blueprint(bp, bars_per_day=86_400_000 // bar_to_ms(body.bar))
        if not r.ok:
            raise HTTPException(422, {"errors": [e.to_dict() for e in r.errors]})
        import uuid as _uuid
        session_id = _uuid.uuid4().hex[:12]
        params = body.model_dump(exclude={"blueprint"})
        try:
            app.state.live_service.start(
                bp, params, sink=_live_sink_for(session_id), session_id=session_id)
        except RuntimeError as exc:
            raise HTTPException(429, str(exc))
        return {"session_id": session_id, "run_id": session_id}

    @app.get("/api/live/preview-candles")
    def live_preview_candles(
        inst: Annotated[str, Query(pattern=r"^[A-Z0-9-]+$")],
        bar: str = "1m",
        limit: Annotated[int, Query(ge=1, le=500)] = 120,
        closed_only: bool = True,
    ):
        if bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        try:
            rows = app.state.live_service.candle_fetcher(inst, bar, None, limit)
            candles = sorted((_normalize_candle(row) for row in rows),
                             key=lambda row: row["ts"])
            if closed_only:
                candles = [row for row in candles if row.get("confirmed", True)]
            candles = candles[:limit]
        except Exception as exc:
            message = str(exc).strip() or exc.__class__.__name__
            raise HTTPException(502, f"OKX preview fetch failed: {message}")

        # Preview is deliberately read-only.  A GET must never mutate the
        # historical corpus used by backtests, especially because OKX can
        # include the currently-forming candle (confirmed=false).
        return candles

    @app.post("/api/live/{session_id}/stop")
    def live_stop(session_id: str):
        stopped = app.state.live_service.command(session_id, "stop")
        if not stopped and not app.state.live_service.has(session_id):
            raise HTTPException(404, "live session not found")
        return {"session_id": session_id, "status": "stopping" if stopped else "not_active"}

    @app.get("/api/live/{session_id}/analysis")
    def live_analysis(
        session_id: str,
        limit: Annotated[int, Query(ge=1, le=2000)] = 200,
    ):
        row = store.get(session_id)
        if row is None or not row["recording_path"]:
            raise HTTPException(404, "live session or recording not found")
        recording = _contained_file(record_dir, row["recording_path"])
        if recording is None or not recording.is_file():
            raise HTTPException(404, "live session recording file not found")
        analysis = LiveAnalysisStore(recording, readonly=True)
        try:
            return analysis.list(session_id, limit=limit)
        finally:
            analysis.close()

    @app.get("/api/runs")
    def runs_list():
        return store.list()

    @app.get("/api/runs/{run_id}")
    def run_get(run_id: str):
        row = store.get(run_id)
        if row is None:
            raise HTTPException(404, "run not found")
        out = {"run_id": row["run_id"], "status": row["status"],
               # 刷新续跑要据此载回**会话自己的**蓝图（而非默认蓝图）——此前漏带，
               # 前端拿不到就掉回默认，蓝图与运行中的会话不符（2026-07-12 实测）。
               "blueprint_id": row["blueprint_id"],
               # 冻结蓝图（B1）：blueprint_id 只能取回**当前**蓝图，Studio 改一笔参数
               # 历史 run 就不可复现了；blueprint_json 早已随 run 落库（runs_store.create），
               # 此前被白名单挡在响应外，于是"精确重跑"在任何 API 上都做不到。
               # 只上 run_get 不上 /api/runs 列表：列表是运行历史轨，每行塞一份 loom
               # 是纯粹的载荷膨胀（列表 SELECT 本就不取该列）。
               # 旧行（NULL）与脏行（非法 JSON / 非对象）一律降级为 null——一行坏数据
               # 不该让整个 run 读不出来（status/report 才是主要内容）。
               "blueprint": _parse_frozen_blueprint(row["blueprint_json"]),
               "params": json.loads(row["params_json"] or "{}"),
               "error": row["error"]}
        if row["report_json"]:
            out["report"] = sanitize(json.loads(row["report_json"]))
        return out

    @app.post("/api/runs/{run_id}/label")
    def run_set_label(run_id: str, body: RunLabelIn):
        if not store.set_label(run_id, body.label):
            raise HTTPException(404, "run not found")
        return {"ok": True}

    def _remove_recording(path_str) -> bool:
        """收容检查后删除一个 run 的录制文件；真的删了才返回 True。

        与 api/memory_rag.py 同一套 is_relative_to 纪律：runs 行的 recording_path
        是服务端自己写的，但**库是可以被手工/迁移改过的数据**——一条被改成
        ``C:/anything`` 的行绝不能让 DELETE 变成任意文件删除。解析后的路径必须
        落在 record_dir 之内才动手；不在（或文件不存在、或删除失败）→ False，
        行删除照旧（文件清理是尽力而为的附带品，不是行删除的前置条件）。
        """
        if not path_str:
            return False
        candidate = _contained_file(record_dir, path_str)
        if candidate is None:
            return False
        try:
            removed = False
            for target in (candidate,
                           Path(str(candidate) + "-wal"),
                           Path(str(candidate) + "-shm")):
                if target.is_file():
                    target.unlink()
                    removed = True
            return removed
        except OSError:
            return False

    @app.delete("/api/runs/{run_id}")
    def run_delete(run_id: str):
        """删除一个终态 run（行 + 收容检查后的录制文件）。

        running → 409 ``run_active``：停下来是客户端的活（stop/等待终态），DELETE
        不做隐式 stop——删一个活体会让 worker 的 finally 对着已删除的行写终态。
        """
        row = store.get(run_id)
        if row is None:
            raise HTTPException(404, "run not found")
        if row["status"] == "running":
            raise HTTPException(
                409, {"error": "run_active",
                      "message": "this run is still running; stop it (or wait for "
                                 "a terminal status) before deleting it"})
        deleted, rec_path = store.delete(run_id)
        if not deleted:                       # get 与 delete 之间被并发删掉
            raise HTTPException(404, "run not found")
        _forget_stream(run_id)
        return {"deleted": run_id, "recording_removed": _remove_recording(rec_path)}

    @app.post("/api/runs/prune")
    def runs_prune(body: RunsPruneIn):
        """批量清理失败类终态**回测** run。

        两道边界，都写在这里因为两道都能悄悄毁证据：

        1. **状态**：只许 {failed, interrupted} 的子集（RunsPruneIn 的 Literal
           白名单，越界 422）——带报告的证据行（completed/stopped/halted）与活体
           （running）不许一把梭。
        2. **种类**：**实盘会话行一律跳过**。实盘会话与回测 run 共用同一张 runs
           表（live.py 的 store.create），表上没有任何列能区分二者——于是一个描述
           "清理失败的回测"的按钮会连带删掉被 kill-switch 熔断/被进程重启打断的
           实盘会话，连同它们的 live_<id>.sqlite 分析库（那是不可再生的实盘证据）。
           判据取 params_json 的 ``mode == "live"``（LiveParams.to_dict 恒写它），
           读不出来的行按"不是实盘"处理（保守：宁可删一个坏行，不漏删的代价是
           它永远留着）。

        响应如实报告发生了什么：``deleted_count`` / ``deleted``（真被删的 id）/
        ``skipped_live_sessions``（因第 2 条被留下的条数）。
        """
        deleted: list[str] = []
        skipped_live = 0
        for row in store.list_by_status(body.statuses):
            if _is_live_session(row["params_json"]):
                skipped_live += 1
                continue
            removed, rec_path = store.delete(row["run_id"])
            if removed:
                deleted.append(row["run_id"])
                _forget_stream(row["run_id"])
                _remove_recording(rec_path)
        return {"deleted_count": len(deleted), "deleted": deleted,
                "skipped_live_sessions": skipped_live}

    @app.get("/api/runs/{run_id}/trace")
    def run_trace(
        run_id: str,
        node_id: str | None = None,
        event_idx: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=2000)] = 200,
    ):
        row = store.get(run_id)
        if row is None or not row["recording_path"]:
            raise HTTPException(404, "run or recording not found")
        recording = _contained_file(record_dir, row["recording_path"])
        if recording is None or not recording.is_file():
            raise HTTPException(404, "run recording file not found")
        db = sqlite3.connect(read_only_uri(recording), uri=True)
        q = "SELECT run_id, event_idx, ts, node_id, inputs_json, outputs_json FROM node_io WHERE run_id=?"
        args: list = [run_id]
        if node_id:
            q += " AND node_id=?"; args.append(node_id)
        if event_idx is not None:
            q += " AND event_idx=?"; args.append(event_idx)
        # 尾窗语义（②修复）：旧实现 ORDER BY event_idx ASC LIMIT N 永远取**最早**
        # 的 N 行——桌面每棒重拉 trace，约 133 棒（1200/9节点行）后只见开局、
        # 「最新决策」冻结在半程。改取尾窗再反转，响应仍按升序（消费者契约不变；
        # 总行数 ≤ limit 时结果与旧实现完全一致）。
        q += " ORDER BY event_idx DESC, rowid DESC LIMIT ?"
        args.append(limit)
        try:
            rows = db.execute(q, args).fetchall()[::-1]
        except sqlite3.DatabaseError as exc:
            raise HTTPException(
                409, {"error": "evidence_unavailable",
                      "message": f"recording cannot be read: {exc}"})
        finally:
            db.close()
        out = []
        for r_id, idx, ts, nid, ij, oj in rows:
            out.append({"event_idx": idx, "ts": ts, "node_id": nid,
                        "inputs": sanitize(_decode(ij)), "outputs": sanitize(_decode(oj))})
        return out

    @app.get("/api/runs/{run_id}/evidence")
    def run_evidence_export(run_id: str):
        """Return one self-contained SQLite snapshot, including committed WAL data."""
        row = store.get(run_id)
        if row is None or not row["recording_path"]:
            raise HTTPException(404, "run or recording not found")
        if row["status"] == "running":
            raise HTTPException(
                409, {"error": "evidence_incomplete",
                      "message": "stop the run or wait for a terminal status before export"})
        recording = _contained_file(record_dir, row["recording_path"])
        if recording is None or not recording.is_file():
            raise HTTPException(404, "run recording file not found")

        export_root = Path(record_dir).resolve()
        export_root.mkdir(parents=True, exist_ok=True)
        handle, export_path_str = tempfile.mkstemp(
            prefix=f"alphaloom-{run_id}-", suffix="-evidence.sqlite",
            dir=export_root)
        os.close(handle)
        export_path = Path(export_path_str)
        source = None
        destination = None
        try:
            source = sqlite3.connect(read_only_uri(recording), uri=True)
            destination = sqlite3.connect(export_path)
            source.backup(destination)
            destination.commit()
            # ``backup`` copies the source header's WAL mode. Convert the
            # downloaded artifact to rollback-journal mode so the one .sqlite
            # file is genuinely sufficient when opened elsewhere.
            destination.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            destination.execute("PRAGMA journal_mode=DELETE")
            destination.commit()
        except sqlite3.DatabaseError as exc:
            try:
                export_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise HTTPException(
                409, {"error": "evidence_unavailable",
                      "message": f"recording snapshot failed: {exc}"})
        finally:
            if destination is not None:
                destination.close()
            if source is not None:
                source.close()

        return FileResponse(
            export_path,
            media_type="application/vnd.sqlite3",
            filename=f"alphaloom-{run_id}-evidence.sqlite",
            headers={"X-AlphaLoom-Evidence-Status": str(row["status"])},
            background=BackgroundTask(export_path.unlink, missing_ok=True),
        )

    def _decode(text):
        d = from_json(text)
        return {k: ({"as_of": v.as_of, "value": v.value}
                    if hasattr(v, "as_of") else v) for k, v in d.items()}

    def _require_llm():
        llm = app.state.llm
        if llm is None:
            raise HTTPException(
                503, "no LLM client configured; set LLM_BASE_URL/LLM_API_KEY/LLM_MODEL "
                     "in .env or ALPHALOOM_OFFLINE=1 with recorded calls")
        return llm

    def _raise_llm_http_error(exc: Exception):
        known = _llm_error_detail(exc)
        if known is None:
            raise exc
        raise HTTPException(known[0], known[1])

    # —— Copilot 元 Agent 端点（Text-to-Blueprint / explain / optimize）——
    # 三者都用**本次请求已捕获的那个客户端**解析 per-purpose 模型覆写
    # （_copilot_model(llm)，不重读 app.state.llm——见其 docstring 的 runtime-mode
    # 竞态）：live 时用 LLM_COPILOT_MODEL（如 GLM-5.2 = xopglm52），offline/none 时
    # 传 None 以保住离线种子回放（replay key 嵌整份 request 含 model）。
    @app.post("/api/copilot/blueprint")
    def copilot_blueprint(body: CopilotBlueprintIn):
        llm = _require_llm()
        try:
            # text_to_blueprint 自带 default_compile_fn（真 compile_blueprint）+ 自修复循环
            return copilot.text_to_blueprint(body.nl, REGISTRY, llm,
                                             model=_copilot_model(llm))
        except copilot.BlueprintGenerationError as exc:
            raise HTTPException(422, {"error": "generation_failed", "message": str(exc)})
        except Exception as exc:  # noqa: BLE001 - known transport failures become API errors
            _raise_llm_http_error(exc)

    @app.post("/api/copilot/explain")
    def copilot_explain(body: CopilotExplainIn):
        llm = _require_llm()
        try:
            return {"explanation": copilot.explain(body.blueprint, llm,
                                                   lang=body.lang,
                                                   model=_copilot_model(llm))}
        except Exception as exc:  # noqa: BLE001 - known transport failures become API errors
            _raise_llm_http_error(exc)

    @app.post("/api/copilot/optimize")
    def copilot_optimize(body: CopilotOptimizeIn):
        llm = _require_llm()
        try:
            return copilot.optimize(body.blueprint, body.report, llm, defs=REGISTRY,
                                    model=_copilot_model(llm))
        except copilot.BlueprintGenerationError as exc:
            raise HTTPException(422, {"error": "generation_failed", "message": str(exc)})
        except Exception as exc:  # noqa: BLE001 - known transport failures become API errors
            _raise_llm_http_error(exc)

    # —— Copilot 进度直播（NDJSON）——
    # 自修复循环整个跑在一次同步请求里（30–60s 界面一片死寂）。上面两个 JSON 端点
    # 契约一字不动（旧客户端零影响），这里加一对流式孪生：copilot 模块的 on_progress
    # 事件一条一行实时吐出，最后一行是 done（负载与孪生端点的 JSON 逐字相同）或
    # error。请求体 schema 与各自的孪生端点共用同一个模型。排水/线程/终结帧见
    # _copilot_ndjson_lines。
    @app.post("/api/copilot/blueprint/stream")
    def copilot_blueprint_stream(body: CopilotBlueprintIn):
        # 模型覆写在**进工作线程前**用本请求捕获的客户端解析一次（与孪生端点同一个
        # 函数、同一条竞态理由，见 _copilot_model 的 docstring）。
        llm = _require_llm()
        model = _copilot_model(llm)
        return StreamingResponse(
            _copilot_ndjson_lines(lambda on_progress: copilot.text_to_blueprint(
                body.nl, REGISTRY, llm, model=model, on_progress=on_progress)),
            media_type=_NDJSON, headers=_STREAM_HEADERS)

    @app.post("/api/copilot/optimize/stream")
    def copilot_optimize_stream(body: CopilotOptimizeIn):
        llm = _require_llm()
        model = _copilot_model(llm)
        return StreamingResponse(
            _copilot_ndjson_lines(lambda on_progress: copilot.optimize(
                body.blueprint, body.report, llm, defs=REGISTRY, model=model,
                on_progress=on_progress)),
            media_type=_NDJSON, headers=_STREAM_HEADERS)

    # —— Copilot Text-to-Node（T4）：自然语言 → 沙箱安全的节点源码 ——
    # 与上面两条自修复路径同构，只是验证器换成了**沙箱**（node_sandbox）：被拒的
    # {reason, message, lineno} 喂回提示重试 ≤3 轮。模型覆写 / 错误分类 / NDJSON
    # 排水全部复用同一套（_copilot_model / _llm_error_detail / _copilot_ndjson_lines）。
    #
    # **这两条端点只产草稿，不注册**：text_to_node 在沙箱校验成功后立刻撤销注册副作用
    # （registry.unregister），所以生成完 GET /api/nodes 里看不到它。用户点"注册"时前端
    # 把 source 发给既有的 POST /api/nodes/custom —— 那条端点一个字都没动，仍是唯一
    # 真正写 REGISTRY 的入口（沙箱伪造盖章 / bad_pin_type 等接缝防线也只在那里生效一次）。
    @app.post("/api/copilot/node")
    def copilot_node(body: CopilotNodeIn):
        llm = _require_llm()
        try:
            return node_author.text_to_node(body.nl, llm, model=_copilot_model(llm))
        except copilot.BlueprintGenerationError as exc:
            # notes 进 detail（兄弟端点当年没带，流式那边靠 error 帧补）：非流式调用方
            # 拿不到过程事件，放弃时这串逐轮轨迹是它唯一能显示的"试了什么、卡在哪"。
            raise HTTPException(422, {"error": "generation_failed", "message": str(exc),
                                      "notes": list(getattr(exc, "notes", []))})
        except Exception as exc:  # noqa: BLE001 - known transport failures become API errors
            _raise_llm_http_error(exc)

    @app.post("/api/copilot/node/stream")
    def copilot_node_stream(body: CopilotNodeIn):
        llm = _require_llm()
        model = _copilot_model(llm)
        return StreamingResponse(
            _copilot_ndjson_lines(lambda on_progress: node_author.text_to_node(
                body.nl, llm, model=model, on_progress=on_progress)),
            media_type=_NDJSON, headers=_STREAM_HEADERS)

    # —— 评估 / 进化端点（D4-T6）——
    #
    # 同步执行（plain def → FastAPI 自动丢线程池，不阻塞事件循环，与既有 def 端点
    # 同款）。数据量锁定小规模（离线 ≤400 bar 数秒级；消融 ≤3 臂、进化 pop≤4/gen≤3），
    # 走 RunService 异步只会徒增复杂度；同步直接返回报告是本 demo 的正解。
    #
    # 配额守门（LLM 蓝图离线安全）：含 LLM 节点的蓝图（编译证书 llm_calls_per_bar>0）
    # 会在每根 bar / 每臂 / 每孩子调 LLM——非 offline 客户端跑它就烧真配额。因此
    # LLM 蓝图仅在 llm 客户端 offline（录制回放 / 本地剧本，零配额）时放行，否则 409。
    # 纯确定性蓝图（llm_calls_per_bar==0）无此风险，无条件放行（连 llm=None 也照跑）。
    def _compile_or_422(bp, bar):
        r = compile_blueprint(bp, bars_per_day=86_400_000 // bar_to_ms(bar))
        if not r.ok:
            raise HTTPException(422, {"errors": [e.to_dict() for e in r.errors]})
        return r

    def _has_sandbox_node(compiled) -> bool:
        """蓝图是否含任何沙箱热注册（不受信）的节点类型。守门不信任沙箱节点的
        成本证书自证——沙箱节点可声明 llm_calls_per_bar=0 却运行期偷调 LLM（C1）。
        虽运行期受限 ctx 已根治偷调，此处按"可能烧配额"兜底拒绝，防未来同类信任
        缺口（深度防御，C1 修复 #2）。"""
        for spec in getattr(compiled, "nodes", {}).values():
            d = REGISTRY.get(getattr(spec, "type", None))
            if d is not None and getattr(d, "sandboxed", False):
                return True
        return False

    def _needs_llm(compiled) -> bool:
        cert = getattr(compiled, "certificate", None)
        if cert is not None and getattr(cert, "llm_calls_per_bar", 0) > 0:
            return True
        # 兜底：含沙箱节点即不信任其零 LLM 自证（证书信任根在沙箱节点在场时失效）。
        return _has_sandbox_node(compiled)

    def _llm_quota_safe() -> bool:
        """当前 llm 客户端是否零配额安全（offline 录制回放 / 本地剧本）。"""
        return getattr(app.state.llm, "offline", False) is True

    def _guard_demo_recordings():
        count_fn = getattr(app.state.llm, "recording_count", None)
        if callable(count_fn) and count_fn() == 0:
            raise HTTPException(
                422,
                {"error": "recording_seed_missing",
                 "message": "offline demo mode needs recorded LLM calls, but the "
                            "configured recording database is empty. Run "
                            "scripts/seed_recordings.py to generate the demo seed "
                            "recordings (it drives a local fake transport - it "
                            "never touches the network)."})

    def _guard_llm_blueprint(compiled):
        """LLM 蓝图（或含不受信沙箱节点的蓝图）须 offline 客户端；否则 409
        （不烧真配额，评估拒绝跑）。

        **排行榜的守门就是这一条，逐字未变**（授权实盘评估只改造消融/进化两条
        端点——见 :func:`_guard_live_eval`）：排行榜的蓝图条目没有独立的成本口径
        （三基线零 LLM、蓝图项只是并排跑一次回测），给它单开一条授权通道只会
        多一处要维护的花钱路径。

        **已知后续（实盘验证发现，已建 chip）**：曾以为"先去消融里授权跑一次同
        坐标，回来排行榜就能离线重放"——实盘验证证明这条路两头都不通：

        1. 本守门**不看缓存**：live 模式下它在任何一次调用之前就 409，哪怕每一次
           调用都必然命中刚录下的条目，也没机会去试。
        2. 录制键含 ``model`` 字段：live 录的是 astron-code-latest、offline 客户端
           查的是 spark-x1——提示词逐字相同，键仍然对不上，offline 永远重放不了
           live 的录制。

        因此 miss 文案只指向**真正可达**的出路（仅基线 / 去消融·进化块评估这张
        蓝图），绝不许诺排行榜本身会变得可重放。真正的修法（守门改成缓存感知，
        或给排行榜也接 authorize_live）是独立的一批活。
        """
        if _needs_llm(compiled) and not _llm_quota_safe():
            reason = ("an untrusted sandbox-registered node (its zero-LLM cost "
                      "certificate is not trusted)" if _has_sandbox_node(compiled)
                      else "LLM node(s)")
            raise HTTPException(
                409, f"blueprint contains {reason}; evaluation refuses to run it "
                     "against live quota. Provide recorded calls and set "
                     "ALPHALOOM_OFFLINE=1 (offline replay), or inject an offline "
                     "LLM client. Deterministic built-in-only blueprints run freely.")

    def _guard_live_eval(compiled, *, authorize: bool, estimate,
                         llm_unconditional: bool = False,
                         quoted: int | None = None):
        """授权实盘评估的握手闸门（**只用于 /api/eval/ablation 与 /api/evolve**）。

        Live 模式下跑这两条端点就是在烧真配额——而录制层（``llm/recording.py``）
        本来就会把每一次真实调用写进录制库，所以"录制模式"不需要新机制，缺的是
        **知情同意**。分支：

        - **零 LLM 需求** → 直接放行（确定性蓝图连 llm=None 也照跑，现状不变）。
        - **offline 客户端** → 直接放行（零配额回放，现状不变）。
        - **含沙箱节点** → 退回 :func:`_guard_llm_blueprint` 的平坦 409，
          **不提供授权通道**。理由：沙箱节点的成本证书整体不受信（它可以声明
          ``llm_calls_per_bar=0`` 却在运行期偷调），于是"这一跑要花多少"根本
          算不出来——拿一个不可信的数字去换用户的授权，比不给授权更坏。
        - **无 LLM 客户端** → 平坦 409（授权也执行不了，见下方注释）。
        - **定不出价**（``UnpriceableLiveEval``，如结构变异进化）→ 拒绝：未授权
          409、已授权 422，两者都是 ``live_eval_unpriceable`` 且**不带 estimate**
          ——给一张数字可能差两个数量级的报价卡，比说"算不出来"危险得多。
        - **live + 未授权** → 409 ``authorization_required`` + 估算；
          **live + 已授权** → 估算超 ``LIVE_EVAL_CALL_CAP`` 则 422 拒绝；
          客户端回声的 ``quoted`` 与新估算不符则再来一次 409（数据变了，旧报价
          作废）；否则放行（真跑 = 真录）。

        ``estimate`` 是**惰性**回调（要数窗口棒数，得先开行情源），只在真正走到
        授权分支时才调。``llm_unconditional=True`` 给进化用：即便种子确定性，
        变异算子每个孩子仍要调一次 LLM。
        """
        from alphaloom.eval.live_cost import LIVE_EVAL_CALL_CAP, UnpriceableLiveEval
        if not (llm_unconditional or _needs_llm(compiled)):
            return
        if _llm_quota_safe():
            return
        if _has_sandbox_node(compiled):
            _guard_llm_blueprint(compiled)     # 必抛：平坦 409，无授权通道
            return                             # pragma: no cover - 上一行恒抛
        if app.state.llm is None:
            # 根本没有 LLM 客户端（.env 未配置 → _build_llm_client 返回 None）：
            # 授权也无从执行，且没有客户端就没有录制层——批准一件做不成的事比
            # 拒绝更糟。保持旧的平坦 409（老代码此路同样是 409）。
            raise HTTPException(
                409, "no LLM client is configured, so this evaluation can neither "
                     "run against live quota nor be authorized. Configure LLM "
                     "credentials for Live mode, or provide recorded calls and set "
                     "ALPHALOOM_OFFLINE=1 for offline replay.")
        try:
            est = estimate()
        except UnpriceableLiveEval as exc:
            # 拒绝报价 = 拒绝这一跑。**不带 estimate 键**：前端只对可解析的报价
            # 弹确认卡，这里应当走普通错误展示——没有数字可给，就别装作有。
            raise HTTPException(
                422 if authorize else 409,
                {"error": "live_eval_unpriceable", "message": str(exc)})
        if not authorize:
            raise HTTPException(
                409,
                {"error": "authorization_required",
                 # 文案诚实性（audit W1）：录制键含 model——live 录的是 live 模型、
                 # offline 查的是 spark-x1，offline 永远重放不了 live 的录制（见
                 # _guard_llm_blueprint 文档串第 2 点）。真实经济学：缓存查在网络
                 # 之前，live 模式重跑同坐标逐键命中、几乎不烧新配额。
                 "message": "this evaluation would run against live LLM quota. "
                            "Review the estimate below and re-send with "
                            "authorize_live=true to authorize it; the calls are "
                            "recorded as they happen, so re-running the same "
                            "evaluation in live mode replays them from the "
                            "cache before touching the network and is nearly "
                            "free.",
                 "estimate": est})
        if est["llm_calls"] > LIVE_EVAL_CALL_CAP:
            raise HTTPException(
                422,
                {"error": "live_eval_too_large",
                 "message": f"the authorized evaluation needs {est['llm_calls']} "
                            f"live LLM calls, over the {LIVE_EVAL_CALL_CAP}-call "
                            "cap for a single synchronous request. Shrink the "
                            "window (fewer bars) or the scale, then authorize "
                            "again.",
                 "estimate": est})
        if quoted is not None and int(quoted) != est["llm_calls"]:
            # 报价回声不符：用户是照着**旧数字**点的同意，而窗口内的行情在这中间
            # 变了（导入/删除数据集、开区间窗口涨了新棒）。旧同意对新价格无效，
            # 重新握手——授权是对一个具体数字的授权，不是一张空白支票。
            raise HTTPException(
                409,
                {"error": "authorization_required",
                 "message": f"the estimate changed since you were quoted: you "
                            f"authorized {int(quoted)} live LLM calls, this window "
                            f"now needs {est['llm_calls']} (the market data for it "
                            "changed). Review the fresh estimate and authorize "
                            "again.",
                 "estimate": est})

    def _eval_source():
        from alphaloom.data.sqlite_source import SQLiteMarketData
        return SQLiteMarketData(db_path)

    def _load_demo_blueprint(basename: str):
        """按文件名从预置 blueprints_dir 加载 demo 蓝图（消融/进化 demo 预设服务端硬用）。

        坐标真源是 ``eval.demo_coords`` 的 ``*_BLUEPRINT_ID``（文件基名，与 seed 录制
        逐字同源）。找不到即 500——这是部署缺文件的运维错误，不该静默成回放 miss。
        """
        f = Path(blueprints_dir) / f"{basename}.loom"
        if not f.exists():
            raise HTTPException(
                500, f"demo blueprint {basename!r} missing from presets; "
                     "offline demo preset cannot run")
        return loads_loom(f.read_text(encoding="utf-8"))

    @app.post("/api/eval/fidelity")
    def eval_fidelity(body: EvalFidelityIn):
        """保真度阶梯 L0-L3（回测测谎仪，零 LLM 配额）：从一个已有落库报告的 run 取
        fills + 同窗 candles 在四档成交模型下重放。闸门看证据不看状态：completed /
        halted / stopped 只要 report_json 在（成交序列可重放）都放行——halted（
        kill-switch）与用户中途 stop 的 run 恰恰最需要测谎仪。run 不存在 → 404、
        无落库报告（running/failed/interrupted）→ 409。"""
        from alphaloom.eval.fidelity import fidelity_ladder
        row = store.get(body.run_id)
        if row is None:
            raise HTTPException(404, "run not found")
        if not row["report_json"]:
            raise HTTPException(
                409, f"run status is {row['status']!r} with no recorded report; "
                     "fidelity ladder needs a recorded fill sequence to replay")
        report = json.loads(row["report_json"])
        fills = report.get("fills", [])
        params = json.loads(row["params_json"] or "{}")
        inst = params.get("inst")
        bar = params.get("bar", "1m")
        src = _eval_source()
        try:
            candles = list(src.iter_candles(inst, bar, params.get("start_ms"),
                                            params.get("end_ms")))
        finally:
            src.close()
        ladder = fidelity_ladder(fills, candles, initial_cash=body.initial_cash,
                                 fee_rate=body.fee_rate, slippage_bps=body.slippage_bps)
        return sanitize(ladder.to_dict())

    @app.post("/api/eval/scorecard")
    def eval_scorecard(body: EvalScorecardIn):
        """蓝图记分卡：把前端已算好的证据碎片（run 报告 / 保真度阶梯 / 消融）聚合成
        权威综合分。**评分数学只在后端一份实现**（tanh 压缩 / 四权重 / 缺证据保守分），
        前端绝不重实现以防与诚实评分口径漂移——故设此端点（纯数值零 LLM）。
        train_report 缺失 → 422（scorecard 的唯一硬性输入）。"""
        from alphaloom.eval.scorecard import scorecard
        try:
            card = scorecard(body.train_report, body.valid_report,
                             ladder=body.ladder, cost_cert=body.cost_cert,
                             ablation=body.ablation)
        except (ValueError, TypeError) as exc:
            raise HTTPException(422, str(exc))
        return sanitize(card.to_dict())

    @app.post("/api/eval/leaderboard")
    def eval_leaderboard(body: EvalLeaderboardIn):
        """基线排行榜：buy-hold / 默认参数 / 随机三基线 + 可选指定蓝图，同窗对比。
        指定蓝图含 LLM 节点且非 offline → 409（守门）。基线纯确定性零 LLM。
        offline 蓝图在任意窗口回放 miss 时与 ablation/evolve 同款翻译成干净 422
        {"error":"replay_miss",...}——不是 500 栈（基线本身零 LLM，永不 miss）。

        ``stored_run_id``（owner 裁决 E / 审计 id42 选项 A）：把**被评估的那个 run
        自己的落库报告**当一行放上榜，零回测、零配额、无 409/回放 miss 闸门。行上
        带 ``from_stored_run`` 溯源标（它是全榜唯一不是当下重算的行）；坐标/经济学
        与本次请求不符 → 422 ``stored_run_mismatch``（取舍理由见
        :func:`_stored_run_mismatches` 上方注释）。默认（不传）行为逐字未变。"""
        from alphaloom.eval.leaderboard import (baseline_buy_hold,
                                                baseline_ema_default,
                                                baseline_random, leaderboard)
        from alphaloom.llm.recording import ReplayMissError
        if body.bar not in _BARS:
            raise HTTPException(422, f"bar must be one of {_BARS}")
        has_valid = body.valid_start_ms is not None or body.valid_end_ms is not None
        src = _eval_source()
        try:
            def _pair(fn_or_bp, *, is_bp=False, name=None, bp=None):
                train = _run_eval_backtest(bp, src, body) if is_bp else fn_or_bp(
                    src, body.inst, body.bar, body.start_ms, body.end_ms,
                    initial_cash=body.initial_cash, fee_rate=body.fee_rate)
                valid = None
                if has_valid:
                    valid = (_run_eval_backtest(bp, src, body, valid=True) if is_bp
                             else fn_or_bp(src, body.inst, body.bar,
                                           body.valid_start_ms, body.valid_end_ms,
                                           initial_cash=body.initial_cash,
                                           fee_rate=body.fee_rate))
                return {"name": name, "kind": "baseline" if not is_bp else "blueprint",
                        "train_report": train, "valid_report": valid}

            entries = [
                _pair(baseline_buy_hold, name="baseline_buy_hold"),
                _pair(baseline_ema_default, name="baseline_ema_default"),
                _pair(baseline_random, name="baseline_random"),
            ]
            if body.blueprint is not None:
                try:
                    bp = loads_loom(json.dumps(body.blueprint))
                except (ValueError, KeyError, TypeError) as exc:
                    raise HTTPException(422, f"bad loom: {exc}")
                # 缓存盲守门（已知后续，见 _guard_llm_blueprint 的"已知后续"）：
                # live 模式下这里在任何一次调用之前就 409，即便调用全都会命中缓存。
                _guard_llm_blueprint(_compile_or_422(bp, body.bar))
                entries.append(_pair(None, is_bp=True, name=body.blueprint_name, bp=bp))
            if body.stored_run_id is not None:
                entries.append(_stored_run_entry(body, has_valid=has_valid))
            elif body.stored_valid_run_id is not None:
                raise HTTPException(
                    422, "stored_valid_run_id needs stored_run_id: the valid slot "
                         "cannot be filled from a stored run while the train slot "
                         "is computed — the two halves of one row must come from "
                         "the same pairing.")
            board = leaderboard(entries)
        except ReplayMissError as exc:
            raise HTTPException(
                422, {"error": "replay_miss",
                      "message": f"offline replay miss: {exc}. There is no recording "
                                 "for this blueprint entry and window, and the "
                                 "leaderboard has no live-authorization path of its "
                                 "own — so it cannot record one either. Run it without "
                                 "the blueprint for the three zero-LLM baselines, or "
                                 "evaluate this blueprint in the ablation / evolution "
                                 "blocks, which do support authorized live runs."})
        finally:
            src.close()
        return sanitize(board.to_dict())

    # ── 排行榜的"已落库 run"行（owner 裁决 E / 审计 id42 选项 A）────────────────
    # 为什么窗口/经济学不符时**拒绝**而不是"接受并打标"（裁决把这个取舍留给实现）：
    # 排行榜的全部意义是"同窗同经济学的对照"，行指标是一个可排序的 return_pct。
    # 一行用别的窗口/别的资金量/别的费率量出来的收益率，与其余行放进同一次
    # `rows.sort()` 就不是"带警告的对照"，而是一个**看起来可比的假排名**——把它
    # 渲染出来只会让用户读出一个不存在的结论。能被精确检出的不可比就该在入口挡掉，
    # 并把两边的数值都交回给调用方（前端据此提议"把窗口调回该 run 的"）。
    # 唯一**接受并打标**的不可比是检不出来的那一类：这一行不是当下重算的，若引擎/
    # 数据/成交模型自那次 run 起变过，它与对手是两套代码量出来的——那就是行上
    # `from_stored_run` 溯源标存在的理由（无法消除，只能如实标注）。
    _STORED_RUN_SLIPPAGE_BPS = 0.0   # 本端点自己的成交假设（基线与 _run_eval_backtest 都不加滑点）

    def _stored_run_row(run_id: str):
        row = store.get(run_id)
        if row is None:
            raise HTTPException(404, f"stored run {run_id!r} not found")
        if not row["report_json"]:
            raise HTTPException(
                409, f"stored run {run_id!r} has status {row['status']!r} with no "
                     "recorded report; a leaderboard row needs that run's own "
                     "stored report (nothing is recomputed for it)")
        return row, json.loads(row["report_json"]), json.loads(row["params_json"] or "{}")

    def _stored_run_mismatches(row, params, body, *, valid: bool) -> list[dict]:
        """这个已落库 run 与本次请求的坐标/经济学有哪些**可精确检出的**不符。"""
        slot = "valid" if valid else "train"
        want_start = body.valid_start_ms if valid else body.start_ms
        want_end = body.valid_end_ms if valid else body.end_ms
        out: list[dict] = []

        def _cmp(field, stored, requested):
            if stored != requested:
                out.append({"field": field, "slot": slot,
                            "stored": stored, "requested": requested})

        def _num(v):
            return None if v is None else float(v)

        _cmp("inst", params.get("inst"), body.inst)
        _cmp("bar", params.get("bar"), body.bar)
        _cmp("start_ms", params.get("start_ms"), want_start)
        _cmp("end_ms", params.get("end_ms"), want_end)
        _cmp("cash", _num(params.get("cash")), float(body.initial_cash))
        _cmp("fee_rate", _num(params.get("fee_rate")), float(body.fee_rate))
        _cmp("slippage_bps", _num(params.get("slippage_bps") or 0.0),
             _STORED_RUN_SLIPPAGE_BPS)
        if params.get("mode") == "live":
            # 实盘会话没有窗口（开放式、跟真实时钟走）：它的 start_ms/end_ms 缺席，
            # 恰好会与"整段数据"请求的 None/None 假装相等——必须显式挡掉。
            out.append({"field": "mode", "slot": slot,
                        "stored": "live", "requested": "backtest"})
        if row["status"] != "completed":
            # halted / stopped 的报告是**窗口前缀**（熔断棒或用户 stop 那根就收束，
            # 见 brokers/paper.py halt()）。参数逐字相同也不代表跑过同样多的棒，
            # 那样的 return_pct 与跑满全窗的基线不是同一个量。
            out.append({"field": "status", "slot": slot,
                        "stored": row["status"], "requested": "completed"})
        return out

    def _stored_run_entry(body, *, has_valid: bool) -> dict:
        """{name, kind, train_report, valid_report, from_stored_run…} —— 零回测。

        `leaderboard()` 早就吃这个形状（entry 里放的就是报告），此前只有配对助手
        `_pair` 坚持"必须现算"。这里把已落库报告直接交给它。
        """
        if has_valid and body.stored_valid_run_id is None:
            raise HTTPException(
                422, {"error": "stored_run_needs_valid_sibling",
                      "message": "this board has a validation window, so every row "
                                 "is ranked on its valid segment. Pass "
                                 "stored_valid_run_id (the run's train/valid "
                                 "sibling) so the stored row is ranked on the same "
                                 "window, or drop valid_start_ms/valid_end_ms to "
                                 "rank the whole board in-sample.",
                      "stored_run_id": body.stored_run_id})
        if not has_valid and body.stored_valid_run_id is not None:
            raise HTTPException(
                422, {"error": "stored_valid_run_without_window",
                      "message": "stored_valid_run_id was given but this board has "
                                 "no validation window (valid_start_ms/valid_end_ms "
                                 "are both unset), so there is no valid slot to "
                                 "fill.",
                      "stored_run_id": body.stored_run_id})

        row, report, params = _stored_run_row(body.stored_run_id)
        mismatches = _stored_run_mismatches(row, params, body, valid=False)
        valid_report = None
        if body.stored_valid_run_id is not None:
            vrow, valid_report, vparams = _stored_run_row(body.stored_valid_run_id)
            mismatches += _stored_run_mismatches(vrow, vparams, body, valid=True)
        if mismatches:
            fields = ", ".join(sorted({m["field"] for m in mismatches}))
            raise HTTPException(
                422, {"error": "stored_run_mismatch",
                      "message": f"the stored run does not match this board's "
                                 f"coordinates ({fields}), so its numbers are not "
                                 f"comparable with rows computed on this window — "
                                 f"nothing was run. Reset the window/economics to "
                                 f"the run's own, or drop stored_run_id and rank "
                                 f"the blueprint by re-running it.",
                      "mismatches": mismatches,
                      "stored_run_id": body.stored_run_id})

        label = (row["label"] or "").strip()
        name = body.stored_run_name or label or f"run {body.stored_run_id}"
        return {"name": name, "kind": "blueprint",
                "train_report": report, "valid_report": valid_report,
                "from_stored_run": body.stored_run_id,
                "from_stored_valid_run": body.stored_valid_run_id}

    def _run_eval_backtest(bp, src, body, *, valid=False):
        from alphaloom.backtest.runner import run_backtest
        start = body.valid_start_ms if valid else body.start_ms
        end = body.valid_end_ms if valid else body.end_ms
        return run_backtest(bp, src, inst=body.inst, bar=body.bar,
                            start_ms=start, end_ms=end,
                            initial_cash=body.initial_cash, fee_rate=body.fee_rate,
                            llm=app.state.llm)

    @app.post("/api/eval/ablation")
    def eval_ablation(body: EvalAblationIn):
        """委员会消融三臂（护栏价值量化）：full / no_risk_officer / no_rag。

        offline 客户端：零配额回放，行为一字未变（空录制库的 ReplayMissError →
        干净 422，不是 500 栈）。Live 客户端：走**授权握手**——先 409 交回一份
        成本估算，用户带 ``authorize_live=true`` 重发才真跑（跑的同时录制层自动
        落库，此后 **live 模式**重跑同坐标先命中缓存、几乎不烧新配额；录制键含
        model，offline 客户端固定 spark-x1、对不上 live 录制键，**不是**离线重放
        ——见 :func:`_guard_llm_blueprint` 文档串）。见 :func:`_guard_live_eval`。
        """
        from alphaloom.eval.ablation import DEFAULT_ARMS, committee_ablation
        from alphaloom.eval import demo_coords as _dc
        from alphaloom.eval.live_cost import count_bars, estimate_ablation
        from alphaloom.llm.recording import ReplayMissError
        # demo=True：离线 demo 预设——服务端硬用规范 demo 坐标（demo_coords，与种子录制
        # 逐字同源），忽略请求体 blueprint/inst/窗口，杜绝前端传错 → 离线命中种子回放。
        if body.demo:
            _guard_demo_recordings()
            bp = _load_demo_blueprint(_dc.DEMO_ABLATION_BLUEPRINT_ID)
            inst, bar = _dc.DEMO_INST, _dc.DEMO_BAR
            start_ms, end_ms = _dc.DEMO_ABLATION_START_MS, _dc.DEMO_ABLATION_END_MS
        else:
            if body.blueprint is None or body.inst is None:
                raise HTTPException(422, "blueprint and inst are required (or set demo=true)")
            if body.bar not in _BARS:
                raise HTTPException(422, f"bar must be one of {_BARS}")
            try:
                bp = loads_loom(json.dumps(body.blueprint))
            except (ValueError, KeyError, TypeError) as exc:
                raise HTTPException(422, f"bad loom: {exc}")
            inst, bar = body.inst, body.bar
            start_ms, end_ms = body.start_ms, body.end_ms
        compiled = _compile_or_422(bp, bar)
        # 只跑蓝图实际支持的臂（无 committee → no_risk_officer 无对象；无 RAG →
        # no_rag 无对象）。arm_blueprint 对缺席目标抛 ValueError，此处预筛以给
        # 干净的 4xx（而非在 committee_ablation 里炸出 500）。臂表也是成本估算的
        # 输入（几条臂就是几份配额）。
        types = {n.type for n in bp.nodes}
        arms = [a for a in DEFAULT_ARMS
                if a == "full"
                or (a == "no_risk_officer" and "committee" in types)
                or (a == "no_rag" and "require_citations" in types)]
        # **先判"这研究根本做不了"，再谈授权**：没有 committee 可消融的蓝图无论
        # 花多少钱都跑不出消融研究，先给用户报价再让他签字、签完才说"其实做不了"
        # 是纯粹的浪费（也是一次白给的授权）。
        if "no_risk_officer" not in arms:
            raise HTTPException(
                422, "blueprint has no committee node to ablate; the ablation "
                     "study needs a committee (soft-guardrail) to remove")
        src = _eval_source()
        try:
            _guard_live_eval(
                compiled, authorize=body.authorize_live,
                quoted=body.quoted_llm_calls,
                estimate=lambda: estimate_ablation(
                    compiled, count_bars(src, inst, bar, start_ms, end_ms), arms))
            rep = committee_ablation(
                bp, src, inst=inst, bar=bar, start_ms=start_ms,
                end_ms=end_ms, llm=app.state.llm, arms=tuple(arms),
                initial_cash=body.initial_cash, fee_rate=body.fee_rate,
                # 臂 run 落库（missing-UI B）：payload 里的臂 run_id 此前是死链
                # ——GET /api/runs/{arm_run_id} 恒 404。无条件传 store：每臂按
                # 真 run 落库（label "ablation:<arm>"、params 带 source+坐标、
                # 不写新录制文件），深链与 fidelity 从此都能吃到臂证据。
                runs_store=store)
        except ReplayMissError as exc:
            raise HTTPException(
                422, {"error": "replay_miss",
                      "message": f"offline replay miss: {exc}. There is no recording "
                                 "for this blueprint and window; switch to Live mode "
                                 "and authorize the evaluation (the Eval page shows a "
                                 "cost estimate first), or run the offline demo "
                                 "preset instead."})
        except ValueError as exc:
            raise HTTPException(422, str(exc))
        finally:
            src.close()
        return sanitize(rep.to_dict())

    @app.post("/api/evolve")
    def evolve_ep(body: EvolveIn):
        """进化实验室：LLM 变异算子 + 编译守门 + 谱系树。规模超限 → 422（pydantic +
        evolve 内 ValueError 双保险）。

        配额面：变异算子每个孩子都调一次 LLM，**种子确定性也照调**——所以 Live
        模式下这条端点无论蓝图如何都要走授权握手（旧代码在此处是一条无条件 409，
        现在并进 :func:`_guard_live_eval` 的同一条路径：先给估算，授权后真跑真录）。
        """
        from alphaloom.evolve.lab import evolve
        from alphaloom.eval import demo_coords as _dc
        from alphaloom.eval.live_cost import count_bars, estimate_evolve
        from alphaloom.llm.recording import ReplayMissError
        # demo=True：离线 demo 预设——服务端硬用规范 demo 坐标（demo_coords，与种子录制
        # 逐字同源），忽略请求体 blueprint/inst/窗口/规模，杜绝前端传错 → 命中种子回放。
        if body.demo:
            _guard_demo_recordings()
            bp = _load_demo_blueprint(_dc.DEMO_EVOLVE_BLUEPRINT_ID)
            inst, bar = _dc.DEMO_INST, _dc.DEMO_BAR
            train_window, valid_window = _dc.DEMO_EVOLVE_TRAIN, _dc.DEMO_EVOLVE_VALID
            population, generations = _dc.DEMO_EVOLVE_POPULATION, _dc.DEMO_EVOLVE_GENERATIONS
            param_only = _dc.DEMO_EVOLVE_PARAM_ONLY
            # 变异算子系统提示内嵌节点目录 —— demo 录制是对**内置节点目录**录的（seed
            # 脚本只 import alphaloom.nodes，无自定义/无测试夹具节点）。运行期若多注册过
            # 自定义（sandboxed）节点、或进程内混入测试夹具（category=="test"）节点，全局
            # REGISTRY 目录字符串会变 → 变异请求 hash 变 → 种子录制 miss。demo 回放固定
            # 用与录制同源的内置子集（排除 sandboxed 与 test 类），稳定命中。
            evolve_defs = {t: d for t, d in REGISTRY.items()
                           if not getattr(d, "sandboxed", False)
                           and getattr(d, "category", None) != "test"}
        else:
            if body.blueprint is None or body.inst is None:
                raise HTTPException(422, "blueprint and inst are required (or set demo=true)")
            if body.bar not in _BARS:
                raise HTTPException(422, f"bar must be one of {_BARS}")
            try:
                bp = loads_loom(json.dumps(body.blueprint))
            except (ValueError, KeyError, TypeError) as exc:
                raise HTTPException(422, f"bad loom: {exc}")
            inst, bar = body.inst, body.bar
            train_window = (body.train_start_ms, body.train_end_ms)
            valid_window = (body.valid_start_ms, body.valid_end_ms)
            population, generations = body.population, body.generations
            param_only = body.param_only
            evolve_defs = None    # 非 demo：用全局 REGISTRY（现状，含自定义节点）
        compiled = _compile_or_422(bp, bar)
        src = _eval_source()
        try:
            # llm_unconditional=True：变异算子每个孩子一次 chat，与种子是否含 LLM
            # 节点无关——确定性种子的估算只是很小，不是零。
            _guard_live_eval(
                compiled, authorize=body.authorize_live, llm_unconditional=True,
                quoted=body.quoted_llm_calls,
                estimate=lambda: estimate_evolve(
                    compiled,
                    count_bars(src, inst, bar, train_window[0], train_window[1]),
                    count_bars(src, inst, bar, valid_window[0], valid_window[1]),
                    population, generations, param_only=param_only))
            g = evolve(bp, src, inst=inst, bar=bar,
                       train_window=train_window, valid_window=valid_window,
                       llm=app.state.llm, population=population,
                       generations=generations, param_only=param_only,
                       initial_cash=body.initial_cash, fee_rate=body.fee_rate,
                       defs=evolve_defs)
        except ReplayMissError as exc:
            raise HTTPException(
                422, {"error": "replay_miss",
                      "message": f"offline replay miss: {exc}. There is no recording "
                                 "for this seed blueprint and window; switch to Live "
                                 "mode and authorize the evolution (the Eval page "
                                 "shows a cost estimate first), or run the offline "
                                 "demo preset instead."})
        except ValueError as exc:                 # 规模超限 / 窗口重叠 → 422
            raise HTTPException(422, str(exc))
        finally:
            src.close()
        return sanitize(g.to_dict())

    # —— Text-to-Node 沙箱注册（AST 白名单，热注册进全局 REGISTRY）——
    # 命名空间假设（单用户，D4 Carryover）：REGISTRY 是进程级全局，注册的自定义
    # 节点跨请求/跨 create_app 实例/跨用户可见——本端点无 session 隔离。AlphaLoom
    # 当前是单用户本地/演示部署，此语义可接受（详见 nodes/registry.py 模块 docstring）。
    # 多用户生产部署需按 session/租户命名空间注册（D4 Carryover：并入沙箱资源限额批次）。
    @app.post("/api/nodes/custom")
    def custom_node(body: CustomNodeIn):
        result = compile_node_source(body.source)
        if isinstance(result, SandboxError):
            raise HTTPException(422, result.to_dict())   # {reason, message, lineno}
        return {"type": result.type, "category": result.category}

    @app.delete("/api/nodes/custom/{node_type}")
    def custom_node_delete(node_type: str):
        """把一个沙箱热注册的自定义节点移出进程级 REGISTRY。

        registry.unregister 的 sandboxed-only 守卫是唯一真源（内置节点是进程
        不变量，删了会让后续所有编译 KeyError）——这里只负责把它的两种拒绝
        翻译成可读的 HTTP 语义：不存在 → 404；内置 → 422 builtin_immutable。
        删除后同名 type 可经 POST /api/nodes/custom 用新源码重新注册（此前
        "already registered" 让改一版自定义节点必须重启进程）。已有蓝图/正在
        跑的 run 持有的是各自的实例快照，不受注册表变化影响；后续对含该类型
        蓝图的编译会如实报未知节点。
        """
        d = REGISTRY.get(node_type)
        if d is None:
            raise HTTPException(404, f"unknown node type: {node_type!r}")
        if not d.sandboxed:
            raise HTTPException(
                422, {"error": "builtin_immutable",
                      "message": f"node type {node_type!r} is a built-in; only "
                                 "sandbox-registered custom nodes can be deleted"})
        unregister(node_type)          # 守卫复核在 registry 里（sandboxed-only）
        return {"deleted": node_type}

    # —— WS（SPA 路由之前）——
    @app.websocket("/ws/runs/{run_id}")
    async def ws_run(ws: WebSocket, run_id: str):
        await ws.accept()
        # sink 从后台线程用 loop.call_soon_threadsafe 推事件——必须指向真正服务本连接的
        # loop。TestClient 每个 websocket_connect 起独立 portal/新 loop（≠startup 的 loop），
        # 故在此捕获运行中 loop；uvicorn 生产单 loop 下等价无害。
        app.state.loop = asyncio.get_running_loop()
        stored_row = store.get(run_id)
        if stored_row is None:
            await ws.close(code=4404)
            return
        q: asyncio.Queue = asyncio.Queue(maxsize=_WS_QUEUE_CAP)
        with app.state.event_lock:
            app.state.ws_queues.setdefault(run_id, []).append(q)
            replay_events = list(app.state.event_log.get(run_id, []))
        try:
            replay_has_terminal = False
            for ev in replay_events:
                await ws.send_text(json.dumps(ev, default=repr, ensure_ascii=False))  # 重放
                # 重放到终态即收线（与队列分支的 break 同义）：run_id 每次 POST 新生成、
                # 不复用，故日志里 done/error 之后不会再有事件，继续等队列只会挂一条
                # 永远等不到喂食的空闲连接。.get 而非 [] ——畸形日志事件不该 500 掉握手。
                # 显式 close：ASGI 端点返回本身不发关闭帧，不主动挂断就只是把空转从
                # 服务端挪到客户端。finally 仍会跑到，队列照常摘除。
                if ev.get("type") in ("done", "error"):
                    replay_has_terminal = True
                    await ws.close()
                    return
            terminal = _stored_terminal_event(stored_row)
            if terminal is not None and not replay_has_terminal:
                await ws.send_text(json.dumps(
                    terminal, default=repr, ensure_ascii=False))
                await ws.close()
                return
            while True:
                recv = asyncio.create_task(ws.receive_json())
                pull = asyncio.create_task(q.get())
                done_set, pending = await asyncio.wait(
                    {recv, pull}, return_when=asyncio.FIRST_COMPLETED)
                for t in pending:
                    t.cancel()
                if recv in done_set:
                    try:
                        msg = recv.result()
                    except Exception:
                        break
                    cmd = msg.get("cmd")
                    if cmd in ("resume", "step", "stop"):
                        service.command(run_id, cmd)
                    elif cmd == "breakpoints":
                        service.command(run_id, msg)   # 活体断点同步：整包（含 ids）转给 bridge
                if pull in done_set:
                    ev = pull.result()
                    await ws.send_text(json.dumps(ev, default=repr, ensure_ascii=False))
                    if ev["type"] in ("done", "error"):
                        break
        except WebSocketDisconnect:
            pass
        finally:
            with app.state.event_lock:
                subscribers = app.state.ws_queues.get(run_id, [])
                if q in subscribers:
                    subscribers.remove(q)
                if not subscribers:
                    app.state.ws_queues.pop(run_id, None)

    @app.websocket("/ws/live/{session_id}")
    async def ws_live(ws: WebSocket, session_id: str):
        await ws.accept()
        app.state.loop = asyncio.get_running_loop()
        stored_row = store.get(session_id)
        if not app.state.live_service.has(session_id):
            await ws.close(code=4404)
            return
        q: asyncio.Queue = asyncio.Queue(maxsize=_WS_QUEUE_CAP)
        with app.state.event_lock:
            app.state.live_ws_queues.setdefault(session_id, []).append(q)
            replay_events = list(app.state.live_event_log.get(session_id, []))
        try:
            replay_has_terminal = False
            for ev in replay_events:
                await ws.send_text(json.dumps(ev, default=repr, ensure_ascii=False))
                # 重连一个已结束的会话：重放完终态就收线。LiveService.has() 会为
                # 早已结束的 session 放行（回落到 store.get），旧实现于是重放完
                # done/error 后掉进 `while True` 等一个死 worker 的队列——双端各挂
                # 一条空闲连接直到标签页关闭。session_id 是每次 POST 新 uuid4，
                # 终态之后不会再有事件，故一见终态即挂断。显式 close：ASGI 端点返回
                # 本身不发关闭帧，不主动挂断只是把空转从服务端挪到客户端。
                # .get 而非 [] ——畸形日志事件不该 500 掉握手。
                if ev.get("type") in ("done", "error"):
                    replay_has_terminal = True
                    await ws.close()
                    return                       # finally 仍会跑到，队列照常摘除
            terminal = (_stored_terminal_event(stored_row)
                        if stored_row is not None else None)
            if terminal is not None and not replay_has_terminal:
                await ws.send_text(json.dumps(
                    terminal, default=repr, ensure_ascii=False))
                await ws.close()
                return
            while True:
                recv = asyncio.create_task(ws.receive_json())
                pull = asyncio.create_task(q.get())
                done_set, pending = await asyncio.wait(
                    {recv, pull}, return_when=asyncio.FIRST_COMPLETED)
                for t in pending:
                    t.cancel()
                if recv in done_set:
                    try:
                        msg = recv.result()
                    except Exception:
                        break
                    if msg.get("cmd") == "stop":
                        app.state.live_service.command(session_id, "stop")
                if pull in done_set:
                    ev = pull.result()
                    await ws.send_text(json.dumps(ev, default=repr, ensure_ascii=False))
                    if ev["type"] in ("done", "error"):
                        break
        except WebSocketDisconnect:
            pass
        finally:
            with app.state.event_lock:
                subscribers = app.state.live_ws_queues.get(session_id, [])
                if q in subscribers:
                    subscribers.remove(q)
                if not subscribers:
                    app.state.live_ws_queues.pop(session_id, None)

    # SPA fallback（/api /ws 之外）
    @app.get("/{path:path}", include_in_schema=False)
    def spa(path: str):
        dist = Path(frontend_dist)
        if path.startswith(("api/", "ws/")):
            raise HTTPException(404)
        dist_root = dist.resolve()
        candidate = (dist / path).resolve()
        # 收容检查：编码穿越（%2F/%2e）在 uvicorn 解码后会以字面 ../ 到达这里（T3 审查 Critical-1）
        if path and candidate.is_file() and candidate.is_relative_to(dist_root):
            return FileResponse(candidate)
        index = dist / "index.html"
        if index.is_file():
            return FileResponse(index, headers={"Cache-Control": "no-store"})
        return JSONResponse({"hint": "frontend not built; run npm run build"}, status_code=200)

    return app
