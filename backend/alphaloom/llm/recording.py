"""Record/replay layer over any transport (AlphaLoom D3).

Every request is canonicalized (sorted-keys JSON) and hashed; responses are
stored in SQLite. Cache hit -> no network. offline=True -> cache miss raises
ReplayMissError instead of calling the transport.
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from alphaloom.llm.client import Transport


class ReplayMissError(Exception):
    """Offline mode requested a call that was never recorded."""


class _InFlightCall:
    """One process-wide live request shared for the same database and key."""

    __slots__ = ("done", "error")

    def __init__(self) -> None:
        self.done = threading.Event()
        self.error: BaseException | None = None


# Runtime-mode switches can temporarily leave more than one client connected to
# the same recording database while existing runs drain. Single-flight must
# therefore be process-wide, not merely per RecordingLLMClient instance.
_IN_FLIGHT_LOCK = threading.Lock()
_IN_FLIGHT: dict[tuple[str, str], _InFlightCall] = {}


# --------------------------------------------------------------------------- #
# 逐 run 回放归因（per-run replay attribution）
#
# **为什么不能用累计计数器做差**（本轮评审的 BLOCKING 修复）：``cache_hits`` /
# ``cache_misses`` 是**进程级**累计值，而整个进程共用**一个** LLM 客户端句柄
# （app.state.llm）。start/end 快照相减只在"全程只有这一个 run 在调 LLM"时才对
# ——而并发恰恰是本产品自带的功能（max_active_runs=4、实盘会话一跑几小时、
# 期间还能跑回测/消融/Copilot）。实测：两个并发 run 各真调 138 次，快照差法给
# **两个 276**（正好 2×）；4 路并发就是 4×；实盘会话会把它整个窗口内别人的调用
# 全部吞进自己的徽章。徽章的文案是"这个 run 的 LLM 调用"，那就是在说谎。
#
# 正确做法是在**源头**归因：每个 run 在自己的工作线程里绑一个 tally，
# ``chat()`` 每次命中/未中就地给"当前上下文的那个 tally"记一笔。线程各有自己的
# contextvar 上下文（新线程不继承父线程的值），所以 run A 的调用永远进不了
# run B 的账——无论它们怎么交错。累计计数器原样保留（录制闭环测试与
# ``recording_count`` 之外的既有用法都还在用它）。
#
# 已知边界（诚实记录）：run 若自己再 spawn 子线程去调 LLM，子线程拿不到父线程
# 的 tally（contextvars 的线程语义），那部分调用只进累计值——**少记不多记**，
# 宁可漏也绝不把别人的账算到你头上。当前引擎在 run 自己的线程里跑完全部节点，
# 无此情形。
# --------------------------------------------------------------------------- #
class ReplayTally:
    """一个 run 自己的命中/未中账本（只被绑定它的那个线程读写）。"""

    __slots__ = ("cache_hits", "cache_misses")

    def __init__(self) -> None:
        self.cache_hits = 0
        self.cache_misses = 0

    def to_dict(self) -> dict:
        return {"cache_hits": self.cache_hits, "cache_misses": self.cache_misses}


_RUN_TALLY: ContextVar[ReplayTally | None] = ContextVar(
    "alphaloom_run_replay_tally", default=None)


def start_run_tally() -> tuple[ReplayTally, object]:
    """给**当前上下文**绑一个新 tally，返回 (tally, token)。

    工作线程在 run 开始时调用，在 ``finally`` 里用 token 调
    :func:`finish_run_tally` 归还——run 结束后本线程再有任何调用都不该记进它。
    """
    tally = ReplayTally()
    return tally, _RUN_TALLY.set(tally)


def finish_run_tally(token) -> None:
    try:
        _RUN_TALLY.reset(token)
    except ValueError:        # token 来自别的上下文（不该发生）——绝不因此杀 run
        pass


@contextmanager
def replay_tally():
    """``with replay_tally() as tally:`` —— :func:`start_run_tally` 的语法糖。"""
    tally, token = start_run_tally()
    try:
        yield tally
    finally:
        finish_run_tally(token)


def _bump_tally(field: str) -> None:
    tally = _RUN_TALLY.get()
    if tally is not None:
        setattr(tally, field, getattr(tally, field) + 1)


def replay_supported(client) -> bool:
    """这个客户端是否真的在计数（= 录制客户端）。

    False 时调用方必须**整个省略** replay 键：一个纯剧本 fake 的 tally 永远是
    0/0，报上去就是在报一个从未测量过的数字。
    """
    return isinstance(getattr(client, "cache_hits", None), int) and \
        isinstance(getattr(client, "cache_misses", None), int)


class RecordingLLMClient:
    def __init__(
        self,
        transport: Transport,
        db_path: Path,
        model: str,
        offline: bool | None = None,
    ):
        self._transport = transport
        self.model = model
        if offline is None:
            offline = os.environ.get("ALPHALOOM_OFFLINE", "") == "1"
        self.offline = offline
        # provenance counters: how many chats replayed from cache vs hit the
        # real endpoint — surfaced per run so the UI can say WHY a run was instant
        self.cache_hits = 0
        self.cache_misses = 0
        # where the recordings live — GET /api/recordings/summary reads THIS path
        # (the app's own client), never a client-supplied one
        self.db_path = Path(db_path)
        self._db_identity = str(self.db_path.resolve())
        # Existing offline evidence is immutable. A missing path is still
        # created as an empty store so the API can return its explicit
        # ``recording_seed_missing`` diagnosis instead of failing at startup.
        self._readonly = bool(self.offline and self.db_path.is_file())
        if self._readonly:
            uri = f"{self.db_path.resolve().as_uri()}?mode=ro"
            self._conn = sqlite3.connect(
                uri, uri=True, check_same_thread=False)
        else:
            self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._lock = threading.Lock()
        # A configured live client is not the same thing as a reachable
        # provider.  The header and Connections page consume this state so
        # they never promote "credentials loaded" into a false "Ready" claim.
        # Cache hits deliberately do not change it: replay proves the local
        # recording store, not the external endpoint.
        self._provider_reachability = {
            "state": "offline" if self.offline else "unchecked",
            "checked_at": None,
            "error_type": None,
        }
        self._leases = 0
        self._active_calls = 0
        self._retired = False
        self._closed = False
        # ——— WAL 是刻意的，别"修"回去（评审裁定，2026-07-30）———
        #
        # **要治什么**：录制库同时被"长读"和"短写"访问。GET /api/recordings/summary
        # 要聚合整张表（真实库 1.5 GB / 6987 行，实测 ~6 s 都在 SQLite 里读 blob），
        # 离线回放也会长时间持有读连接。默认 rollback journal 下这类读持住 SHARED
        # 锁，而此刻恰好 cache-miss 的 live 调用在 INSERT 时撞上 sqlite3 默认的
        # 5 s busy_timeout → OperationalError "database is locked" →
        # **一条用户已经真金白银付过费的 LLM 响应当场丢失**（评审实测 5.55 s 复现）。
        # WAL 下读者读快照、写者照写，这条竞态在机制上消失。
        #
        # **为什么只对非 offline 客户端设**：offline=True 的客户端从不写（命中即读、
        # 未命中直接抛 ReplayMissError），既不需要 WAL，也不该有副作用——因为
        # journal_mode 是**落在数据库文件头字节 18/19 上的持久改动**，还会在库旁边
        # 生出 -wal/-shm 伴生文件。离线回放随手打开一个库就把它就地改格式，是不请
        # 自来的写操作。竞态本来就只发生在 live 录制路径上，pragma 就只放在那里。
        #
        # **入库的种子产物保持 rollback**：``data/demo_llm_calls.sqlite`` 是 git 里的
        # committed artifact。种子固化流程（scripts/seed_recordings.py 的
        # ``finalize_committed_artifact``）在 hash 进索引之前会 checkpoint 并转回
        # rollback，并断言文件头是 1/1——所以"运行时用 WAL"与"入库产物是 rollback"
        # 两件事同时成立，互不矛盾。工作副本因为跑过 app/测试而处于 WAL 是预期的，
        # 不是 bug（-wal/-shm 已进 .gitignore）。
        #
        # 失败（网络盘/只读介质等）不致命：退回默认 journal，行为与旧版一致。
        if not self.offline:
            try:
                self._conn.execute("PRAGMA journal_mode=WAL")
            except sqlite3.Error:                   # pragma: no cover - 平台相关
                pass
        if not self._readonly:
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS llm_calls ("
                " hash TEXT PRIMARY KEY, request_json TEXT NOT NULL,"
                " response_json TEXT NOT NULL, created_at TEXT NOT NULL)"
            )
            self._conn.commit()

    def close(self) -> None:
        """关闭底层连接。

        种子固化要用（scripts/seed_recordings.py）：把库转回 rollback journal
        需要**独占**访问，录制客户端的连接还开着就会 "database is locked"。
        关闭后本客户端不可再用（chat 会抛 ProgrammingError）——这是终结操作。
        """
        with self._lock:
            if not self._closed:
                self._closed = True
                self._retired = True
                self._conn.close()

    def acquire_lease(self) -> None:
        """Keep this client alive for the lifetime of one run/session."""
        with self._lock:
            if self._retired or self._closed:
                raise RuntimeError("LLM client is no longer accepting new work")
            self._leases += 1

    def release_lease(self) -> None:
        with self._lock:
            if self._leases <= 0:
                raise RuntimeError("unbalanced LLM client lease release")
            self._leases -= 1
            self._close_if_idle_locked()

    def retire(self) -> None:
        """Stop accepting work and close after captured users drain."""
        with self._lock:
            self._retired = True
            self._close_if_idle_locked()

    def _close_if_idle_locked(self) -> None:
        if (self._retired and not self._closed
                and self._leases == 0 and self._active_calls == 0):
            self._closed = True
            self._conn.close()

    def recording_count(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) FROM llm_calls").fetchone()
        return int(row[0]) if row else 0

    def provider_reachability(self) -> dict[str, Any]:
        """Return a secret-free snapshot of the last real transport attempt."""
        with self._lock:
            return dict(self._provider_reachability)

    def _mark_provider(self, state: str, error: BaseException | None = None) -> None:
        if self.offline:
            return
        checked_at = None if state in {"unchecked", "checking"} else \
            datetime.now(timezone.utc).isoformat(timespec="seconds")
        with self._lock:
            self._provider_reachability = {
                "state": state,
                "checked_at": checked_at,
                # Class name only: enough to distinguish network/rate/auth
                # failures without reflecting provider payloads or secrets.
                "error_type": type(error).__name__ if error is not None else None,
            }

    @staticmethod
    def _key(request: dict[str, Any]) -> str:
        canonical = json.dumps(request, sort_keys=True, ensure_ascii=False)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        temperature: float = 0.2,
        **params: Any,
    ) -> dict[str, Any]:
        # Short synchronous endpoints do not hold a service lease. Count each
        # call so a runtime-mode switch can retire the client without closing
        # its SQLite connection underneath a request already in flight.
        with self._lock:
            # A run/session that already owns a lease may keep calling after a
            # mode switch. No-lease callers cannot start new work on a retired
            # handle.
            if self._closed or (self._retired and self._leases == 0):
                raise RuntimeError("LLM client is no longer accepting new work")
            self._active_calls += 1
        try:
            return self._chat(messages, tools=tools, temperature=temperature,
                              **params)
        finally:
            with self._lock:
                self._active_calls -= 1
                self._close_if_idle_locked()

    def _chat(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        temperature: float = 0.2,
        **params: Any,
    ) -> dict[str, Any]:
        temperature = float(temperature)  # int/float must hash to the same replay key
        request: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": temperature,
            **params,
        }
        if tools is not None:
            request["tools"] = tools
        key = self._key(request)
        with self._lock:
            row = self._conn.execute(
                "SELECT response_json FROM llm_calls WHERE hash = ?", (key,)
            ).fetchone()
            if row:
                self.cache_hits += 1  # counters share the lock: chat() is a concurrent API
        if row:
            _bump_tally("cache_hits")   # 逐 run 归因：只记进**本线程**那个 run 的账
            return json.loads(row[0])
        if self.offline:
            # 文案诚实性：这一层从来没有 "record mode" 这个开关——录制是 live
            # 模式（offline=False）的自动副作用，每次 miss 打完 transport 就落库。
            # 旧文案让用户去找一个不存在的模式；说清真实出路即可。
            raise ReplayMissError(
                f"no recorded response for request hash {key}; "
                "run it against the live endpoint to record it"
            )
        flight_key = (self._db_identity, key)
        with _IN_FLIGHT_LOCK:
            flight = _IN_FLIGHT.get(flight_key)
            leader = flight is None
            if leader:
                flight = _InFlightCall()
                _IN_FLIGHT[flight_key] = flight

        if not leader:
            # A failed paid call is shared as the same failure. Followers must
            # not immediately create a retry storm and multiply quota usage.
            flight.done.wait()
            if flight.error is not None:
                self._mark_provider("degraded", flight.error)
                raise flight.error
            stored = self._recorded_response(key)
            if stored is None:  # defensive: a successful leader must commit
                raise RuntimeError(
                    f"recording single-flight completed without response {key}")
            self._record_cache_hit()
            return json.loads(stored)

        try:
            # A different connection may have committed between our first read
            # and process-wide flight registration. Recheck before spending.
            stored = self._recorded_response(key)
            if stored is not None:
                self._record_cache_hit()
                return json.loads(stored)

            with self._lock:
                self.cache_misses += 1
            _bump_tally("cache_misses")
            self._mark_provider("checking")
            try:
                response = self._transport(request)
            except BaseException as exc:
                self._mark_provider("degraded", exc)
                raise
            self._mark_provider("reachable")
            request_json = json.dumps(request, ensure_ascii=False)
            response_json = json.dumps(response, ensure_ascii=False)

            with self._lock:
                # Evidence is immutable by request hash. INSERT OR IGNORE also
                # protects consistency if another process races us: return the
                # canonical stored response, never an unreplayable answer.
                self._conn.execute(
                    "INSERT OR IGNORE INTO llm_calls "
                    "(hash, request_json, response_json, created_at) VALUES (?, ?, ?, ?)",
                    (
                        key,
                        request_json,
                        response_json,
                        datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    ),
                )
                self._conn.commit()
                row = self._conn.execute(
                    "SELECT response_json FROM llm_calls WHERE hash = ?", (key,)
                ).fetchone()
            if row is None:  # pragma: no cover - SQLite invariant guard
                raise RuntimeError(f"recording commit lost response {key}")
            return json.loads(row[0])
        except BaseException as exc:
            flight.error = exc
            raise
        finally:
            with _IN_FLIGHT_LOCK:
                _IN_FLIGHT.pop(flight_key, None)
                flight.done.set()

    def _recorded_response(self, key: str) -> str | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT response_json FROM llm_calls WHERE hash = ?", (key,)
            ).fetchone()
        return row[0] if row else None

    def _record_cache_hit(self) -> None:
        with self._lock:
            self.cache_hits += 1
        _bump_tally("cache_hits")
