# backend/alphaloom/api/service.py
from __future__ import annotations
import json
import threading
import time
import uuid
import alphaloom.nodes  # noqa: F401
from alphaloom.api.serialize import sanitize
from alphaloom.backtest.runner import run_backtest, CompileFailed
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.graph.model import BlueprintSpec, dumps_loom
from alphaloom.llm.recording import (finish_run_tally, replay_supported,
                                     start_run_tally)
from alphaloom.llm.retry import (RetryCancelled, finish_retry_cancellation,
                                 start_retry_cancellation)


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

class BreakBridge:
    """引擎 on_pause ↔ 外部命令的线程桥。engine 以全节点为断点，桥内过滤。"""

    def __init__(self, user_breakpoints, sink):
        self.user_breakpoints = set(user_breakpoints)
        self.step_mode = False
        self._gate = threading.Event()
        self._sink = sink
        self._stopped = False

    def on_pause(self, node_id, ev, inputs, values=None):
        try:
            if self._stopped:
                return
            if not self.step_mode and node_id not in self.user_breakpoints:
                return
            self._gate.clear()
            if self._stopped:
                return            # stop TOCTOU 闭合：clear 后复检（T2 审查 Important-2）
            self._sink({"type": "paused", "node_id": node_id,
                        "ts": getattr(ev, "ts_close", 0),
                        "inputs": sanitize(_jsonable(inputs)),
                        "values": sanitize(values or {})})
            self._gate.wait()
        except Exception:
            pass  # Carryover 14②：断点桥绝不让异常泄进引擎

    def command(self, cmd):
        if cmd == "step":
            self.step_mode = True
            self._gate.set()
        elif cmd == "resume":
            self.step_mode = False
            self._gate.set()
        elif cmd == "stop":
            self._stopped = True
            self.step_mode = False
            self._gate.set()

    def stopped(self) -> bool:
        return self._stopped

    def set_breakpoints(self, ids) -> None:
        """运行中动态调整断点集合（Fix 3：live sync）。立即对后续 on_pause 调用生效；
        不解除当前正阻塞在 _gate.wait() 的那次暂停——那次暂停已发生，仍需 resume/step 推进。"""
        self.user_breakpoints = set(ids)

    def wants(self, node_id) -> bool:
        """本次 on_pause 会不会真的停？——给 runner 的**廉价前置判定**（B2）。

        断点钩子现在整场常挂（见 _worker），所以这个判定每节点每棒都会被问一次：
        它必须只做一次 set 成员检查，不推事件、不加锁、不分配。它与 on_pause 里
        那三行判断是同一套条件；on_pause 自己仍会复检，故此处只是提前短路，
        判定与真正暂停之间那点时间差最多让某个刚加的断点晚一个节点命中。
        """
        return not self._stopped and (
            self.step_mode or node_id in self.user_breakpoints)

def _jsonable(obj):
    try:
        json.dumps(obj)
        return obj
    except (TypeError, ValueError):
        return repr(obj)

def _safe_sink(sink):
    """sink 是推送路径（WS），它的任何异常都不得影响 run 本身（T2 审查 Important-1）。"""
    def safe(event):
        try:
            sink(event)
        except Exception:
            pass
    return safe

class RunService:
    def __init__(self, store, db_path, record_dir, llm=None, max_active_runs: int = 4):
        self.store = store
        self.db_path = db_path
        self.record_dir = record_dir
        # 注入的 RecordingLLMClient（None → D2 行为：LLM 节点缺席时零影响，
        # LLM 节点在场时 on_bar 会因 ctx.llm is None 抛清晰 RuntimeError → run failed）。
        self.llm = llm
        self._threads: dict[str, threading.Thread] = {}
        self._bridges: dict[str, BreakBridge] = {}
        self._lock = threading.Lock()
        self.max_active_runs = max(1, int(max_active_runs))

    def _prune_threads(self) -> None:
        for rid, thread in list(self._threads.items()):
            # ``ident is None`` = 这个线程**还没 start**（start() 先登记再 t.start()）。
            # 只看 is_alive() 会把它当成"已结束"清掉：另一个请求恰在这条缝里调
            # start()，就会把一个刚起跑的 run 从表里抹掉——它的 join() 立刻返回
            # （查不到线程），并发额度也少算一个。本轮并发归因测试实测复现。
            if thread.ident is not None and not thread.is_alive():
                self._threads.pop(rid, None)

    def start(self, bp: BlueprintSpec, params: dict, sink,
              run_id: str | None = None) -> str:
        run_id = run_id or uuid.uuid4().hex[:12]
        bridge = BreakBridge(params.get("breakpoints", []), sink)
        llm_snapshot = None
        llm_leased = False
        with self._lock:
            self._prune_threads()
            if len(self._threads) >= self.max_active_runs:
                raise RuntimeError("too many active runs; wait for one to finish")
            llm_snapshot = self.llm
            llm_leased = _acquire_llm_lease(llm_snapshot)
            try:
                t = threading.Thread(
                    target=self._worker,
                    args=(run_id, bp, params, sink, bridge, llm_snapshot,
                          llm_leased),
                    daemon=True)
                self.store.create(run_id, bp.id, dumps_loom(bp), json.dumps(params),
                                  int(time.time() * 1000))
                self._bridges[run_id] = bridge
                self._threads[run_id] = t
            except BaseException:
                _release_llm_lease(llm_snapshot, llm_leased)
                raise
        try:
            t.start()
        except BaseException:
            with self._lock:
                self._bridges.pop(run_id, None)
                self._threads.pop(run_id, None)
            _release_llm_lease(llm_snapshot, llm_leased)
            self.store.set_status(run_id, "failed", error="worker thread failed to start")
            raise
        return run_id

    def set_llm(self, llm) -> None:
        with self._lock:
            self.llm = llm

    def command(self, run_id, cmd):
        with self._lock:
            bridge = self._bridges.get(run_id)
        if not bridge:
            return
        # dict 形态是 Fix 3 的活体断点同步：{"cmd": "breakpoints", "ids": [...]}；
        # 字符串形态（resume/step/stop）走原有 bridge.command 路径不变。
        if isinstance(cmd, dict):
            if cmd.get("cmd") == "breakpoints":
                bridge.set_breakpoints(cmd.get("ids") or [])
            return
        bridge.command(cmd)

    def join(self, run_id, timeout=None):
        with self._lock:
            t = self._threads.get(run_id)
        if t:
            t.join(timeout)

    def shutdown(self, timeout: float = 65.0) -> bool:
        """Stop every worker and wait before the shared RunsStore is closed."""
        with self._lock:
            bridges = list(self._bridges.values())
            threads = list(self._threads.values())
        for bridge in bridges:
            bridge.command("stop")
        deadline = time.monotonic() + max(0.0, timeout)
        for thread in threads:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            thread.join(remaining)
        return all(not thread.is_alive() for thread in threads)

    def _worker(self, run_id, bp, params, sink, bridge, llm, llm_leased=False):
        sink = _safe_sink(sink)
        sink({"type": "status", "status": "running"})
        source = None
        # 回放溯源（run START）：给**本工作线程**绑一个 tally，此后本线程发出的
        # 每一次 chat 都只记进它。绝不用进程级累计值做差——那会把并发 run 的调用
        # 算到彼此头上（实测 2 路并发各 138 次、快照差法两边都报 276）。
        # 见 llm/recording.py 的"逐 run 回放归因"。
        tally, tally_token = start_run_tally()
        retry_token = start_retry_cancellation(bridge.stopped)
        try:
            source = SQLiteMarketData(self.db_path)
            playback = params.get("playback_ms", 0) / 1000.0
            ws_wait = params.get("ws_wait_ms", 0) / 1000.0
            first = [True]

            def on_bar_event(payload):
                if first[0]:
                    first[0] = False
                    if ws_wait > 0:
                        time.sleep(ws_wait)   # 首个 bar 前给 WS 连接窗口
                if "values" in payload:
                    payload["values"] = sanitize(payload["values"])
                sink({"type": "bar", **payload})
                if playback > 0:
                    time.sleep(playback)

            report = run_backtest(
                bp, source, inst=params["inst"], bar=params["bar"],
                start_ms=params.get("start_ms"), end_ms=params.get("end_ms"),
                initial_cash=params.get("cash", 10_000.0),
                fee_rate=params.get("fee_rate", 0.0005),
                slippage_bps=params.get("slippage_bps", 0),
                record_dir=self.record_dir, run_id=run_id,
                # 断点钩子**整场常挂**（B2），不再看 run 启动时有没有断点。
                # 此前是 want_break=bool(params["breakpoints"]) 门控：0 断点起跑的 run
                # 拿到的是 breakpoints=None + on_pause=None，engine.py 的
                # `if node_id in self.breakpoints and self.on_pause` 两个条件都不成立，
                # 引擎是 run 内的局部对象、事后无人重新武装——于是协议里已有的
                # WS {"cmd":"breakpoints"} / "step" 对这类 run 永远是空命令
                # （bridge 的集合改了，但读它的 on_pause 永远不会被调用）。
                # 成本：命中判定先过 bridge.wants（一次 set 成员检查），未命中
                # 直接返回，不构造 values 快照。实测 ema_cross 9 节点 × 2000 棒、
                # recorder 恒开（即本 worker 的真实配置）：206.7 → 210.0 ms，+1.6%。
                # 少了 pause_filter 则是 43 → 154 ms（+260%）——详见 run_backtest 的
                # pause_filter 说明，那才是"常挂断点"真正的账单所在。
                breakpoints="all",
                on_pause=bridge.on_pause,
                pause_filter=bridge.wants,
                on_bar=on_bar_event,
                llm=llm,   # LLM client snapshot from run start.
                should_stop=bridge.stopped)
            # 终态三分：kill-switch 裁决（halted）> 用户中途 stop（stopped）> 数据
            # 耗尽自然跑完（completed）。stop 只是提前断路 bar 循环、报告照常落库，
            # 此前一律落 completed——120 根停在第 3 根的 run 在历史/对比里冒充满窗
            # 完成。WS {"cmd":"stop"} 与任何 service.command(run_id,"stop") 路径都经
            # bridge，故 bridge.stopped() 即"用户要求停"的唯一真源。
            if report.summary.get("halted"):
                status = "halted"
            elif bridge.stopped():
                status = "stopped"
            else:
                status = "completed"
            # 回放溯源（run END）：本 run 自己的账本并进 summary。客户端不计数
            # （纯剧本 fake / None）→ 键整个缺席——不报告没测量过的 0/0。
            if replay_supported(llm):
                report.summary["replay"] = tally.to_dict()
            payload = {"run_id": report.run_id, "blueprint_id": report.blueprint_id,
                       "bars": report.bars, "summary": sanitize(report.summary),
                       "certificate": report.certificate,
                       "equity_curve": report.equity_curve, "fills": report.fills,
                        "warmup_warning": report.warmup_warning,
                        "asset_manifest": dict(report.asset_manifest),
                        "market_data_manifest": dict(report.market_data_manifest)}
            self.store.set_status(run_id, status, report_json=json.dumps(payload),
                                  recording_path=report.recording_path)
            sink({"type": "done", "status": status, "report": payload})
        except RetryCancelled as exc:
            self.store.set_status(run_id, "stopped", error=str(exc))
            sink({"type": "done", "status": "stopped", "report": None,
                  "reason": str(exc)})
        except CompileFailed as cf:
            self.store.set_status(run_id, "failed",
                                  error=json.dumps([e.to_dict() for e in cf.errors]))
            sink({"type": "error", "message": "compile failed"})
        except Exception as exc:  # Engine 崩溃契约：任何异常 → failed，实例弃用
            self.store.set_status(run_id, "failed", error=str(exc))
            sink({"type": "error", "message": str(exc)})
        finally:
            finish_retry_cancellation(retry_token)
            finish_run_tally(tally_token)     # 归还上下文：run 结束后本线程的调用不再入账
            if source is not None:
                try:
                    source.close()   # T3 复审前瞻：source 连接收尾
                except Exception:
                    pass
            with self._lock:
                self._bridges.pop(run_id, None)
                self._threads.pop(run_id, None)
            _release_llm_lease(llm, llm_leased)
