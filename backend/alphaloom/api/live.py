from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import alphaloom.nodes  # noqa: F401
from alphaloom.api.serialize import sanitize
from alphaloom.backtest.runner import CompileFailed
from alphaloom.brokers.paper import PaperBroker
from alphaloom.data.source import bar_to_ms
from alphaloom.data.provenance import CandleEvidence
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import BlueprintSpec, dumps_loom
from alphaloom.llm.recording import (ReplayMissError, finish_run_tally,
                                     replay_supported, start_run_tally)
from alphaloom.llm.retry import (RetryCancelled, finish_retry_cancellation,
                                 start_retry_cancellation)
from alphaloom.nodes.registry import create_instance
from alphaloom.nodes.trace import strip_trace
from alphaloom.runtime.context import RunContext, RunInfo, SimClock
from alphaloom.runtime.engine import Engine
from alphaloom.runtime.events import BarEvent
from alphaloom.runtime.recorder import Recorder
from alphaloom.sandbox.audit import AuditLog
from alphaloom.graph.types import Stamped


CandleFetcher = Callable[[str, str, int | None, int], list[dict]]


def _acquire_llm_lease(llm) -> bool:
    acquire = getattr(llm, "acquire_lease", None)
    if callable(acquire):
        acquire()
        return True
    return False


def _release_llm_lease(llm, leased: bool) -> None:
    if not leased:
        return
    release = getattr(llm, "release_lease", None)
    if callable(release):
        try:
            release()
        except Exception:
            pass


def _content(response: dict) -> str:
    try:
        return response["choices"][0]["message"]["content"] or ""
    except (KeyError, IndexError, TypeError):
        return ""


def _extract_json(text: str) -> dict | None:
    start = text.find("{")
    if start < 0:
        return None
    depth = 0
    for i in range(start, len(text)):
        ch = text[i]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                try:
                    obj = json.loads(text[start:i + 1])
                except json.JSONDecodeError:
                    return None
                return obj if isinstance(obj, dict) else None
    return None


def _progress_event(ev) -> dict:
    """node_progress 的边界收集器（②）：**扁平**线上形状 {node_id, stage, ts, ...}。

    - 未声明的顶层键（如 short_circuited）原样透传——soak 测试与前端 reducer
      都读扁平键，线上形状不变；
    - 校验失败 **log-and-forward**（打 malformed 标记照发），绝不 raise——
      raise 会被 _safe_sink 静默吞掉，复活「桌面冻结 30 秒」这个钩子要修的 bug。
    """
    if not isinstance(ev, dict):
        return {"type": "node_progress", "mode": "live",
                "malformed": ["not_a_dict"], "raw": str(ev)[:200]}
    out = dict(ev)
    missing = [k for k in ("node_id", "stage", "ts") if k not in ev]
    if missing:
        out["malformed"] = missing
    # 边界字段后写：节点载荷不得冒充其他事件类型
    out["type"] = "node_progress"
    out["mode"] = "live"
    return out


def okx_candle_fetcher(inst: str, bar: str, since_ts: int | None, limit: int = 5) -> list[dict]:
    params = {"instId": inst, "bar": bar, "limit": str(max(1, min(limit, 100)))}
    url = f"https://www.okx.com/api/v5/market/candles?{urlencode(params)}"
    request = Request(url, headers={
        "Accept": "application/json",
        "User-Agent": "AlphaLoom/1.0 live-smoke",
    })
    with urlopen(request, timeout=10) as resp:  # noqa: S310 - fixed public OKX endpoint
        payload = json.loads(resp.read().decode("utf-8"))
    rows = payload.get("data", [])
    candles: list[dict] = []
    for row in rows:
        if len(row) < 6:
            continue
        ts = int(row[0])
        if since_ts is not None and ts <= since_ts:
            continue
        candles.append({
            "ts": ts,
            "open": float(row[1]),
            "high": float(row[2]),
            "low": float(row[3]),
            "close": float(row[4]),
            "volume": float(row[5]),
            **({"confirmed": str(row[8]) == "1"} if len(row) > 8 else {}),
        })
    return sorted(candles, key=lambda c: c["ts"])


@dataclass
class LiveParams:
    inst: str
    bar: str = "1m"
    cash: float = 10_000.0
    fee_rate: float = 0.0005
    poll_ms: int = 5_000
    analysis: bool = True
    analysis_every: int = 1
    context_bars: int = 30
    max_bars: int | None = None
    fetch_limit: int = 1
    closed_only: bool = True
    ws_wait_ms: int = 0
    # 历史预热播种（默认开）：启动时灌 max(全图 min_bars, context_bars) 根已收盘
    # 历史进引擎（warmup 棒，LLM 节点静默积累），首根实时收盘棒即决策级——
    # 否则 PA 在 15m 上要空等 5 小时才够 20 根。测试冷启动路径时显式传 false。
    warmup: bool = True

    @classmethod
    def from_dict(cls, d: dict) -> "LiveParams":
        return cls(
            inst=str(d["inst"]),
            bar=str(d.get("bar", "1m")),
            cash=float(d.get("cash", 10_000.0)),
            fee_rate=float(d.get("fee_rate", 0.0005)),
            poll_ms=max(250, int(d.get("poll_ms", 5_000))),
            analysis=bool(d.get("analysis", True)),
            analysis_every=max(1, int(d.get("analysis_every", 1))),
            context_bars=max(1, min(int(d.get("context_bars", 30)), 120)),
            max_bars=(None if d.get("max_bars") is None else max(1, int(d.get("max_bars")))),
            fetch_limit=max(1, min(int(d.get("fetch_limit", 1)), 100)),
            closed_only=bool(d.get("closed_only", True)),
            ws_wait_ms=max(0, int(d.get("ws_wait_ms", 0))),
            warmup=bool(d.get("warmup", True)),
        )

    def to_dict(self) -> dict:
        return {
            "inst": self.inst,
            "bar": self.bar,
            "cash": self.cash,
            "fee_rate": self.fee_rate,
            "poll_ms": self.poll_ms,
            "analysis": self.analysis,
            "analysis_every": self.analysis_every,
            "context_bars": self.context_bars,
            "max_bars": self.max_bars,
            "fetch_limit": self.fetch_limit,
            "closed_only": self.closed_only,
            "ws_wait_ms": self.ws_wait_ms,
            "warmup": self.warmup,
            "mode": "live",
        }


class LiveAnalysisStore:
    def __init__(self, path, *, readonly: bool = False):
        self.path = str(path)
        self.readonly = readonly
        self._db = None
        self._closed = False

    def _conn(self):
        if self._db is None:
            if self.readonly:
                uri = Path(self.path).resolve().as_uri() + "?mode=ro"
                self._db = sqlite3.connect(
                    uri, uri=True, check_same_thread=False)
            else:
                self._db = sqlite3.connect(self.path, check_same_thread=False)
                self._db.execute(
                    "CREATE TABLE IF NOT EXISTS live_analysis ("
                    " session_id TEXT, event_idx INTEGER, bar_ts INTEGER,"
                    " prompt_hash TEXT, model TEXT, input_json TEXT,"
                    " output_json TEXT, created_ms INTEGER,"
                    " PRIMARY KEY (session_id, event_idx))")
                self._db.commit()
        return self._db

    def record(self, session_id: str, event_idx: int, bar_ts: int, *,
               prompt_hash: str, model: str | None, input_summary: dict,
               output: dict) -> dict:
        if self.readonly:
            raise RuntimeError("read-only live analysis store cannot record")
        row = {
            "session_id": session_id,
            "event_idx": event_idx,
            "bar_ts": bar_ts,
            "prompt_hash": prompt_hash,
            "model": model,
            "input_summary": sanitize(input_summary),
            "output": sanitize(output),
            "created_ms": int(time.time() * 1000),
        }
        self._conn().execute(
            "INSERT OR REPLACE INTO live_analysis VALUES (?,?,?,?,?,?,?,?)",
            (
                session_id,
                event_idx,
                bar_ts,
                prompt_hash,
                model,
                json.dumps(row["input_summary"], ensure_ascii=False),
                json.dumps(row["output"], ensure_ascii=False),
                row["created_ms"],
            ),
        )
        self._conn().commit()
        return row

    def list(self, session_id: str, limit: int = 200) -> list[dict]:
        try:
            rows = self._conn().execute(
                "SELECT session_id, event_idx, bar_ts, prompt_hash, model, input_json,"
                " output_json, created_ms FROM live_analysis WHERE session_id=?"
                " ORDER BY event_idx DESC LIMIT ?",
                (session_id, max(1, min(int(limit), 2000))),
            ).fetchall()
        except sqlite3.OperationalError as exc:
            if self.readonly and "no such table" in str(exc).lower():
                return []
            raise
        out = []
        for sid, idx, ts, h, model, inp, out_json, created_ms in rows:
            out.append({
                "session_id": sid,
                "event_idx": idx,
                "bar_ts": ts,
                "prompt_hash": h,
                "model": model,
                "input_summary": json.loads(inp),
                "output": json.loads(out_json),
                "created_ms": created_ms,
            })
        return list(reversed(out))

    def close(self) -> None:
        if self._closed:
            return
        if self._db is not None:
            if not self.readonly:
                self._db.commit()
            self._db.close()
        self._closed = True


@dataclass
class LiveSessionState:
    session_id: str
    stop: threading.Event = field(default_factory=threading.Event)
    thread: threading.Thread | None = None


class LiveService:
    def __init__(self, *, store, db_path, record_dir, llm=None,
                 candle_fetcher: CandleFetcher | None = None,
                 max_active_sessions: int = 3):
        self.store = store
        self.db_path = db_path
        self.record_dir = Path(record_dir)
        self.llm = llm
        self.candle_fetcher = candle_fetcher or okx_candle_fetcher
        self.max_active_sessions = max(1, int(max_active_sessions))
        self._sessions: dict[str, LiveSessionState] = {}
        self._lock = threading.Lock()

    def set_llm(self, llm) -> None:
        with self._lock:
            self.llm = llm

    def has(self, session_id: str) -> bool:
        with self._lock:
            return session_id in self._sessions or self.store.get(session_id) is not None

    def _prune(self) -> None:
        for sid, state in list(self._sessions.items()):
            if (state.thread is not None and state.thread.ident is not None
                    and not state.thread.is_alive()):
                self._sessions.pop(sid, None)

    def start(self, bp: BlueprintSpec, params: dict, sink,
              session_id: str | None = None) -> str:
        live_params = LiveParams.from_dict(params)
        session_id = session_id or uuid.uuid4().hex[:12]
        state = LiveSessionState(session_id=session_id)
        llm_snapshot = None
        llm_leased = False
        with self._lock:
            self._prune()
            if len(self._sessions) >= self.max_active_sessions:
                raise RuntimeError("too many active live sessions; stop one first")
            llm_snapshot = self.llm
            llm_leased = _acquire_llm_lease(llm_snapshot)
            try:
                self.store.create(session_id, bp.id, dumps_loom(bp),
                                  json.dumps(live_params.to_dict()),
                                  int(time.time() * 1000))
                thread = threading.Thread(
                    target=self._worker,
                    args=(session_id, bp, live_params, sink, state.stop,
                          llm_snapshot, llm_leased),
                    daemon=True,
                )
                state.thread = thread
                self._sessions[session_id] = state
            except BaseException:
                _release_llm_lease(llm_snapshot, llm_leased)
                raise
        try:
            thread.start()
        except BaseException:
            with self._lock:
                self._sessions.pop(session_id, None)
            _release_llm_lease(llm_snapshot, llm_leased)
            self.store.set_status(
                session_id, "failed", error="worker thread failed to start")
            raise
        return session_id

    def command(self, session_id: str, cmd: str) -> bool:
        if cmd != "stop":
            return False
        with self._lock:
            state = self._sessions.get(session_id)
        if state:
            state.stop.set()
            return True
        return False

    def shutdown(self, timeout: float = 65.0) -> bool:
        """Stop every paper-live session and wait for evidence to flush."""
        with self._lock:
            states = list(self._sessions.values())
        for state in states:
            state.stop.set()
        deadline = time.monotonic() + max(0.0, timeout)
        for state in states:
            thread = state.thread
            if thread is None:
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            thread.join(remaining)
        return all(state.thread is None or not state.thread.is_alive()
                   for state in states)

    def _worker(self, session_id: str, bp: BlueprintSpec, params: LiveParams,
                sink, stop: threading.Event, llm, llm_leased=False):
        sink = _safe_sink(sink)
        source = None
        recorder = None
        analysis_store = None
        # 回放溯源（session START）：与 api/service.py 同一套逐 run 归因。实盘
        # 会话一跑几小时，期间用户照样跑回测/消融/Copilot——快照差法会把那几小时
        # 里**所有人**的调用都算进这个会话的徽章。tally 绑在本工作线程上下文，
        # 只有本会话自己的调用能记进来。
        tally, tally_token = start_run_tally()
        retry_token = start_retry_cancellation(stop.is_set)
        try:
            sink({"type": "status", "status": "starting", "mode": "live"})
            bar_ms = bar_to_ms(params.bar)
            compiled = compile_blueprint(bp, bars_per_day=86_400_000 // bar_ms)
            if not compiled.ok:
                raise CompileFailed(compiled.errors)

            source = SQLiteMarketData(self.db_path)
            candle_evidence = CandleEvidence(inst=params.inst, bar=params.bar)
            rec_path = str(self.record_dir / f"live_{session_id}.sqlite")
            recorder = Recorder(rec_path)
            analysis_store = LiveAnalysisStore(rec_path)
            # 录制文件从第一根 bar 起就存在，run 行必须立刻指向它：否则
            # GET /api/runs/{id}/trace 在整个实时会话期间 404（"run or recording not
            # found"），前端 getTrace 的 .catch 静默吞掉，PA 证据卡片永远出不来。
            self.store.set_status(session_id, "running", recording_path=rec_path)
            broker = PaperBroker(initial_cash=params.cash, fee_rate=params.fee_rate)
            ctx = RunContext(clock=SimClock(), run_id=session_id,
                             broker=broker, recorder=recorder,
                             run_info=RunInfo(inst=params.inst, bar=params.bar,
                                              mode="live"))
            ctx.llm = llm
            ctx.audit = AuditLog()
            # 慢节点（pa_agent 一次 on_bar 两次巨型 LLM 调用，实测 ~30s）在阻塞期间
            # 通过这个钩子播报它正在跑哪一阶段，否则 UI 在整个决策窗口里一动不动。
            # 边界校验走 _progress_event：log-and-forward，绝不 raise 进 _safe_sink。
            ctx.progress = lambda ev: sink(_progress_event(ev))
            instances = {nid: create_instance(spec) for nid, spec in compiled.nodes.items()}
            engine = Engine(compiled, instances, ctx)
            latest_outputs: dict[str, dict] = {}

            def after_node(node_id, outputs):
                latest_outputs[node_id] = sanitize(_unstamp(outputs))

            engine.after_node = after_node
            seen_ts: set[int] = set()
            last_ts: int | None = None
            # 缺口自陈的锚点（审计 A）：**只**记实时段处理过的最后一根，与 last_ts
            # 分开。last_ts 同时承担抓取游标，预热播种也会推它——拿它当锚点会把
            # "播种窗末根 → 首根实时棒"这个接缝误报成缺口。预热棒不驱动 broker、
            # 不入权益曲线、不计 bars（见播种注释），故它之前不存在"实时证据的洞"：
            # 首根实时棒永不带缺口字段。
            last_live_ts: int | None = None
            bars = 0
            fills_seen = 0
            recent: list[dict] = []
            first = True
            limit_reached = False
            halt_seen = False
            fetch_errors = 0

            # ── 历史预热播种：一次抓取灌满全图预热期 ──
            # 冷启动的 PA 要空等 min_bars 根实时收盘（15m×20=5小时）才够决策级，
            # 期间 UI 只有"数据不足"占位。这里启动时抓全图所需深度（见
            # _graph_seed_depth）根**已收盘**历史，以 warmup 棒灌进引擎：确定性
            # 节点（ema/atr）正常预热，LLM 节点静默积累（is_warmup 闸门保证零调用），
            # 不驱动 broker（权益曲线只记实时段）、不计入 bars。首根实时收盘棒
            # 即发起真分析。抓取失败只降级回冷启动——预检闸门仍兜底，不杀会话。
            if params.warmup:
                needed = _graph_seed_depth(instances, compiled.certificate,
                                           params.context_bars)
                warmup_n = min(_WARMUP_FETCH_CAP, needed)
                warmup_status = {"type": "status", "status": "warmup",
                                 "mode": "live", "target_bars": warmup_n}
                if needed > warmup_n:
                    # OKX 单次抓取上限截断：诚实播报缺口，别让 target_bars 假装是全部
                    warmup_status["capped_from"] = needed
                sink(warmup_status)
                try:
                    history = self.candle_fetcher(
                        params.inst, params.bar, None,
                        min(_WARMUP_FETCH_CAP, warmup_n + 2))
                except Exception as exc:
                    history = []
                    sink({"type": "status", "status": "warmup_fetch_failed",
                          "mode": "live", "message": str(exc)})
                window = [
                    _normalize_candle(c)
                    for c in sorted(history, key=lambda row: int(row["ts"]))
                    if _is_confirmed(c)
                ][-warmup_n:]
                seeded, seeded_last_ts = _step_warmup_window(
                    engine, source, params, bar_ms, window, stop, seen_ts, recent,
                    broker, candle_evidence)
                if seeded_last_ts is not None:
                    last_ts = seeded_last_ts
                recent = recent[-params.context_bars:]
                recorder.flush()
                # 只播**实际步进入引擎**的前缀（seeded，非 window）：stop 可能落在
                # 播种循环中途（启动即可 stop，抓取又是阻塞网络 I/O），若照 window
                # 全量播报，事件会宣称播了从未 engine.step/入库的 K 线，前端全 merge
                # 进图表但 trace 只有已步进那几根——事件与证据永久打架（评审确认）。
                if seeded:
                    sink({"type": "warmup", "mode": "live", "bars": len(seeded),
                          "from_ts": int(seeded[0]["ts"]),
                          "to_ts": int(seeded[-1]["ts"]),
                          "candles": sanitize(seeded)})

            # 预热棒上的熔断也算熔断（评审：两个循环的 halted 检查必须一致）。
            # kill_switch 没有 is_warmup 闸门，max_drawdown_pct=0（schema 允许）
            # 在第一根预热棒就翻上 halted；此前只有主循环看 broker.halted，于是
            # 会话先宣称 "running"、再多步一整根实时棒（LLM 图上就是一整个决策
            # 窗口的付费调用，且 broker 早已在拒单）才终结。现在与主循环逐字同构：
            # 一见熔断即播一次 halted 状态（带原因），绝不再宣称 running、不再多
            # 步一根；终态由下方三分裁决为 "halted"。
            if broker.halted:
                sink({"type": "status", "status": "halted", "mode": "live",
                      "reason": broker.halt_reason})
                halt_seen = True
            else:
                sink({"type": "status", "status": "running", "mode": "live"})
            while not (stop.is_set() or halt_seen):
                try:
                    fetch_limit = max(params.fetch_limit, 2) if params.closed_only else params.fetch_limit
                    candles = self.candle_fetcher(params.inst, params.bar, last_ts,
                                                  fetch_limit)
                except Exception as exc:
                    fetch_errors += 1
                    if fetch_errors > 5:
                        raise
                    delay_ms = min(params.poll_ms * (2 ** (fetch_errors - 1)), 30_000)
                    sink({
                        "type": "status",
                        "status": "retrying",
                        "mode": "live",
                        "attempt": fetch_errors,
                        "message": str(exc),
                        "next_retry_ms": delay_ms,
                    })
                    if stop.wait(delay_ms / 1000.0):
                        break
                    continue
                if fetch_errors:
                    sink({"type": "status", "status": "running", "mode": "live",
                          "message": "live fetch recovered"})
                    fetch_errors = 0
                fetched_new_candles = [
                    c for c in sorted(candles, key=lambda row: row["ts"])
                    if int(c["ts"]) not in seen_ts
                    and (last_ts is None or int(c["ts"]) > last_ts)
                ]
                new_candles = [
                    c for c in fetched_new_candles
                    if not params.closed_only or _is_confirmed(c)
                ][:params.fetch_limit]
                if not new_candles:
                    if params.closed_only and fetched_new_candles:
                        latest = fetched_new_candles[-1]
                        sink({
                            "type": "status",
                            "status": "waiting_closed_candle",
                            "mode": "live",
                            "message": "Latest OKX candle is still forming; waiting for confirmation.",
                            "latest_ts": int(latest["ts"]),
                            "candle_status": _candle_status(latest),
                            "next_retry_ms": params.poll_ms,
                        })
                    if params.max_bars is not None and bars >= params.max_bars:
                        break
                    if stop.wait(params.poll_ms / 1000.0):
                        break
                    continue
                for candle in new_candles:
                    if stop.is_set():
                        break
                    if first and params.ws_wait_ms:
                        if stop.wait(params.ws_wait_ms / 1000.0):
                            break
                    first = False
                    candle = _normalize_candle(candle)
                    # 缺口自陈（审计 A）：抓取停顿长过一根 bar 之后，停顿期间收盘
                    # 的那几根被**永久跳过**（下方 `> last_ts` 过滤 + fetch_limit
                    # 不回补积压，okx_candle_fetcher 也没有回补游标）。恢复后的
                    # 第一根棒把这段洞说出来，否则桌面画出一条连续权益曲线，而它
                    # 底下的证据是断的。无缺口 → 三个键一律缺席（见 _gap_fields）。
                    gap = _gap_fields(last_live_ts, int(candle["ts"]), bar_ms)
                    seen_ts.add(int(candle["ts"]))
                    last_ts = int(candle["ts"])
                    last_live_ts = int(candle["ts"])
                    candle_evidence.add(candle)
                    source.insert_candles(params.inst, params.bar, [candle])
                    broker.on_bar(candle)
                    engine.step(BarEvent(candle, bar_ms))
                    recorder.flush()
                    recent.append(candle)
                    recent = recent[-params.context_bars:]
                    new_fills = [f.__dict__ for f in broker.fills[fills_seen:]]
                    fills_seen = len(broker.fills)
                    payload = {
                        "type": "bar",
                        "mode": "live",
                        "idx": bars,
                        "ts": candle["ts"],
                        "candle": candle,
                        "close": candle["close"],
                        "equity": broker.equity(),
                        "active": compiled.order,
                        "fills": sanitize(new_fills),
                        "candle_status": _candle_status(candle),
                        **gap,
                    }
                    sink(payload)
                    if params.analysis and bars % params.analysis_every == 0:
                        analysis = self._analyze(
                            session_id=session_id,
                            event_idx=bars,
                            candle=candle,
                            recent=recent,
                            bp=bp,
                            compiled_order=compiled.order,
                            latest_outputs=latest_outputs,
                            broker=broker,
                            llm=llm,
                            store=analysis_store,
                        )
                        if analysis is not None:
                            sink({"type": "analysis", **analysis})
                    bars += 1
                    # 熔断浮出（missing-UI A）：PaperBroker.halt() 会在会话中途把
                    # halted/halt_reason 翻上，但此前 worker 从不看它——会话表面
                    # "running"、实际拒单，桌面对熔断毫无感知。逐棒检查：一旦熔断
                    # 即播一次 halted 状态事件（带原因），随后与 stop 同路终结循环
                    # （报告照常落库；终态由下方三分裁决为 "halted"）。
                    # B③ 之后此处的语义与回测**逐字相同**：halt() 已在这一根以收盘价
                    # 平掉持仓（tag="halt_close"，该腿已随上面的 new_fills 切片播出），
                    # 所以这一根的 broker.equity() 即终值、这一根即最后一根（"终值"指
                    # equity()／net_pnl，**不是** equity_curve 的末点：那一点由
                    # broker.on_bar 在 engine.step 之前追加、是结算前的盯市值，口径见
                    # PaperBroker.on_bar 末尾的裁决注释）。回测侧的对应 break
                    # 见 backtest/runner.py 主循环末尾的 `if broker.halted:`——同一个
                    # halt 在两个 surface 上停在同一根，且终值都已实现（无未平残仓）。
                    if broker.halted:
                        sink({"type": "status", "status": "halted", "mode": "live",
                              "reason": broker.halt_reason})
                        halt_seen = True
                        break
                    if params.max_bars is not None and bars >= params.max_bars:
                        limit_reached = True
                        break
                if limit_reached or halt_seen:
                    break

            # 终态三分（与 api/service.py 的回测 worker 同一优先级）：kill-switch
            # 裁决（halted）> 用户中途 stop（stopped）> 自然跑完（completed）。
            # store 词表早有 halted（回测侧在用），live 侧此前从不落它。
            if broker.halted:
                status = "halted"
            elif stop.is_set() and not limit_reached:
                status = "stopped"
            else:
                status = "completed"
            summary = sanitize(broker.summary())
            # 报告自述本次成交假设（对齐 backtest/runner.py，审计 59）。paper-live
            # 与无摩擦撮合同构（这里恒 0.0），但键**必须在场**：live run 与回测 run
            # 同表同勾选框可比，缺键会让对比表把「两次 run 用了不同成交模型」这一
            # 行整条隐掉。取 broker 上的真值而非字面 0.0——真加了滑点旋钮时这行不撒谎。
            summary["slippage_bps"] = broker.slippage_bps
            # 回放溯源（session END）：本会话自己的账本；无计数器 → 键缺席。
            if replay_supported(llm):
                summary["replay"] = tally.to_dict()
            report = {
                "run_id": session_id,
                "blueprint_id": bp.id,
                "bars": bars,
                "summary": summary,
                "certificate": sanitize(compiled.certificate.to_dict()),
                "equity_curve": broker.equity_curve,
                "fills": [f.__dict__ for f in broker.fills],
                "mode": "live",
                # 资产指纹：**编译那一刻磁盘上**的 prompt/知识包版本（sha256）。
                # 不等于本次 run 用掉的字节——进程缓存与 prompt 覆盖参数会分叉，
                # 边界见 graph/compiler.py CompileResult.asset_manifest（审计 56）。
                "asset_manifest": dict(compiled.asset_manifest),
                "market_data_manifest": candle_evidence.manifest(),
            }
            self.store.set_status(session_id, status, report_json=json.dumps(report),
                                  recording_path=rec_path)
            # done 帧带终态（missing-UI A）：与刚落库的 status 同源同值——此前
            # done 帧不带终态，前端只能拿 stop 与否去猜 stopped/completed，对
            # halted 一无所知。
            sink({"type": "done", "status": status, "report": report})
        except RetryCancelled as exc:
            self.store.set_status(session_id, "stopped", error=str(exc))
            sink({"type": "done", "status": "stopped", "report": None,
                  "reason": str(exc)})
        except CompileFailed as cf:
            self.store.set_status(
                session_id, "failed",
                error=json.dumps([e.to_dict() for e in cf.errors]))
            sink({"type": "error", "message": "compile failed"})
        except Exception as exc:  # noqa: BLE001 - live thread must report and die cleanly
            self.store.set_status(session_id, "failed", error=str(exc))
            sink({"type": "error", "message": str(exc)})
        finally:
            finish_retry_cancellation(retry_token)
            finish_run_tally(tally_token)     # 归还上下文（见 session START 注释）
            for obj in (recorder, analysis_store, source):
                if obj is not None:
                    try:
                        obj.close()
                    except Exception:
                        pass
            with self._lock:
                self._sessions.pop(session_id, None)
            _release_llm_lease(llm, llm_leased)

    def _analyze(self, *, session_id: str, event_idx: int, candle: dict,
                 recent: list[dict], bp: BlueprintSpec, compiled_order: Iterable[str],
                 latest_outputs: dict[str, dict], broker: PaperBroker, llm,
                 store: LiveAnalysisStore | None) -> dict | None:
        if llm is None or store is None:
            return None
        input_summary = _analysis_input_summary(
            candle=candle,
            recent=recent,
            bp=bp,
            compiled_order=list(compiled_order),
            latest_outputs=latest_outputs,
            broker=broker,
        )
        messages = [
            {"role": "system", "content": (
                "You are AlphaLoom's live trading analyst sidecar. You explain the "
                "running blueprint; you never create orders or bypass RiskGate. "
                "Reply with ONLY JSON containing market_state, current_gate, "
                "risk_reason, suggestion, confidence."
            )},
            {"role": "user", "content": json.dumps(input_summary, sort_keys=True,
                                                   ensure_ascii=False)},
        ]
        prompt_hash = hashlib.sha256(
            json.dumps(messages, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        try:
            response = llm.chat(messages, temperature=0.1, max_tokens=500)
            text = _content(response)
            output = _extract_json(text) or {
                "market_state": "unparsed",
                "current_gate": "unknown",
                "risk_reason": "LLM output was not valid JSON",
                "suggestion": text[:500],
                "confidence": 0.0,
            }
        except ReplayMissError as exc:
            output = {
                "market_state": "offline replay miss",
                "current_gate": "analysis skipped",
                "risk_reason": str(exc),
                "suggestion": "Switch to live LLM mode or record this sidecar prompt.",
                "confidence": 0.0,
            }
        row = store.record(
            session_id,
            event_idx,
            int(candle["ts"]),
            prompt_hash=prompt_hash,
            model=getattr(llm, "model", None),
            input_summary=input_summary,
            output=output,
        )
        return row


def _analysis_input_summary(*, candle: dict, recent: list[dict], bp: BlueprintSpec,
                            compiled_order: list[str],
                            latest_outputs: dict[str, dict],
                            broker: PaperBroker) -> dict:
    equity = broker.equity()
    curve = [v for _, v in broker.equity_curve] or [broker.initial_cash]
    peak = max(curve) if curve else broker.initial_cash
    drawdown = (peak - equity) / peak if peak else 0.0
    risk_nodes = [n.id for n in bp.nodes if "risk" in n.type or n.type == "position_sizer"]
    reflection_nodes = [
        n.id for n in bp.nodes
        if "reflect" in n.type or "experience" in n.type or "memory" in n.type
    ]
    # 剥离 trace 键（②）：多 KB 的 node_trace 信封否则整包进侧栏分析 prompt，
    # 每次分析调用都在为它付 token。侧栏只需要 side/reason/risk 等决策面。
    # 注意：这会改变侧栏 prompt 字节 → 旧的侧栏录制回放 miss（优雅降级为
    # "offline replay miss" 卡片）；信封迁移本身已不可避免地改了这些字节，
    # 同一窗口一次付清，live 模式跑一遍即重录。
    # 端口值是 _unstamp 的 {as_of, value} 包装——trace 键在 value **里面**，
    # 剥离必须穿透包装（tier-2 终审抓的空转：对包装层剥离一个键都碰不到）。
    def _slim(val):
        if isinstance(val, dict) and set(val) == {"as_of", "value"} \
                and isinstance(val["value"], dict):
            return {**val, "value": strip_trace(val["value"])}
        return strip_trace(val) if isinstance(val, dict) else val

    slim_outputs = {
        nid: {port: _slim(val) for port, val in (outs or {}).items()}
        for nid, outs in latest_outputs.items()
    }
    return {
        "blueprint": {"id": bp.id, "name": bp.name},
        "bar": candle,
        "recent_candles": recent[-30:],
        "compiled_order": compiled_order,
        "node_outputs": slim_outputs,
        "risk_outputs": {nid: slim_outputs.get(nid) for nid in risk_nodes},
        "reflection_memory": {nid: slim_outputs.get(nid) for nid in reflection_nodes},
        "position": broker.position().__dict__,
        "fills": [f.__dict__ for f in broker.fills[-5:]],
        "closed_trades": broker.closed_trades[-5:],
        "equity": equity,
        "drawdown": drawdown,
    }


_WARMUP_FETCH_CAP = 100   # OKX /market/candles 单次最多返回 100 根


def _graph_seed_depth(instances, certificate, floor: int) -> int:
    """全图需要预热多少根，首根实时棒才等同"已充分预热的回测"。

    取最大：证书 warmup_bars（=max min_bars，指标/闸门预热，如 ema period）、
    任一节点保留的上下文窗口深度（pa_agent.context_bars / committee
    .context_window——直接读 setup 后已归一的实例属性）、侧栏分析窗 floor。
    只用 params.context_bars（侧栏窗，默认 30）会让 pa_agent（出厂 context_bars
    =100）的首根实时棒 prompt 只有 31 行历史、与回测不一致——评审确认。"""
    depths = [int(certificate.warmup_bars), int(floor)]
    for inst in instances.values():
        d = getattr(inst, "context_bars", None)
        if d is None:
            d = getattr(inst, "context_window", 0)
        depths.append(int(d or 0))
    return max(depths)


def _gap_fields(prev_live_ts: int | None, ts: int, bar_ms: int) -> dict:
    """实时证据缺口自陈（审计 A）：本根与上一根**实时**棒之间被永久跳过了几根。

    契约（前端 liveSession reducer 按此累积常驻披露）：
    - `gap_before`  int ≥ 1  —— 被跳过的 bar 根数；
    - `gap_from_ts` int(ms)  —— 第一根缺失 bar 的桶起点（含）；
    - `gap_to_ts`   int(ms)  —— 最后一根缺失 bar 的桶起点（含）；
    - 无缺口 → **三个键全部缺席**（不放恒在的 0/null：缺口是例外事件，恒在的
      零值会让"这一根没有缺口"和"这个后端不报缺口"在线上形状里无从区分，且
      每根 bar 都为一个几乎永远不发生的事件付载荷）。

    判据是名义 bar 间隔：`(ts - prev) // bar_ms - 1`。前提是交易所的收盘棒连续
    （OKX 永续合约如此）；真出现"该根本就不存在"的品种时这里会把它算成缺口，
    那是宁可多说一句、不可少说一句的一侧。
    """
    if prev_live_ts is None or bar_ms <= 0:
        return {}
    missing = (int(ts) - int(prev_live_ts)) // int(bar_ms) - 1
    if missing <= 0:
        return {}
    return {
        "gap_before": int(missing),
        "gap_from_ts": int(prev_live_ts) + int(bar_ms),
        "gap_to_ts": int(ts) - int(bar_ms),
    }


def _step_warmup_window(engine, source, params, bar_ms, window, stop,
                        seen_ts, recent, broker=None,
                        candle_evidence: CandleEvidence | None = None
                        ) -> tuple[list[dict], int | None]:
    """把预热窗口逐棒步进入引擎，返回 (实际步进的前缀, 最后一根 ts)。

    stop 每棒检查、可中途置位（会话启动即可停，warmup 抓取又是阻塞网络 I/O）。
    `broker.halted` 也每棒检查、与主循环同位置（步进之后）：kill_switch 没有
    is_warmup 闸门，熔断可以落在预热棒上，那之后继续灌整个播种窗等于给一个已
    熔断的组合接着记账（评审：两个循环的 halted 检查必须一致）。
    **只返回真正 engine.step 过的前缀**——warmup WS 事件据此播报，绝不宣称
    从未入引擎/入库的 K 线（否则前端图表与录制 trace 打架，评审确认）。
    seen_ts/recent 就地修改，与调用点共享。"""
    seeded: list[dict] = []
    last_ts: int | None = None
    for candle in window:
        if stop.is_set():
            break
        ts = int(candle["ts"])
        seen_ts.add(ts)
        last_ts = ts
        if candle_evidence is not None:
            candle_evidence.add(candle, warmup=True)
        source.insert_candles(params.inst, params.bar, [candle])
        engine.step(BarEvent(candle, bar_ms, warmup=True))
        recent.append(candle)
        seeded.append(candle)
        if broker is not None and broker.halted:
            break
    return seeded, last_ts


def _normalize_candle(candle: dict) -> dict:
    out = {
        "ts": int(candle["ts"]),
        "open": float(candle["open"]),
        "high": float(candle["high"]),
        "low": float(candle["low"]),
        "close": float(candle["close"]),
        "volume": float(candle["volume"]),
    }
    if "confirmed" in candle:
        out["confirmed"] = _is_confirmed(candle)
    return out


def _is_confirmed(candle: dict) -> bool:
    value = candle.get("confirmed", True)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "closed"}
    return bool(value)


def _candle_status(candle: dict) -> str:
    return "closed" if _is_confirmed(candle) else "forming"


def _unstamp(obj):
    if isinstance(obj, Stamped):
        return {"as_of": obj.as_of, "value": _unstamp(obj.value)}
    if isinstance(obj, dict):
        return {k: _unstamp(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_unstamp(v) for v in obj]
    return obj


def _safe_sink(sink):
    def safe(event):
        try:
            sink(event)
        except Exception:
            pass
    return safe
