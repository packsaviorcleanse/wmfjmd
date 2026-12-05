# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
# backend/alphaloom/api/runs_store.py
from __future__ import annotations
import sqlite3
import threading

class RunsStore:
    """run 生命周期注册表。连接串行化（check_same_thread=False + 锁），D2 单进程足够。"""

    def __init__(self, path):
        self._db = sqlite3.connect(str(path), check_same_thread=False)
        self._lock = threading.Lock()
        self._closed = False
        self._ensure_schema(self._db)

    @staticmethod
    def _ensure_schema(conn) -> None:
        """建表 + 旧库列迁移（幂等）——镜像 memory/experience_store.py 的
        _ensure_schema 模式：CREATE TABLE IF NOT EXISTS 覆盖新库，旧库（无
        label 列）靠 ALTER TABLE 补齐，两者共用同一份 DDL 不重复维护。"""
        with conn:   # 事务：成功即 commit
            conn.execute(
                "CREATE TABLE IF NOT EXISTS runs ("
                " run_id TEXT PRIMARY KEY, blueprint_id TEXT, blueprint_json TEXT,"
                " params_json TEXT, status TEXT, report_json TEXT, error TEXT,"
                " recording_path TEXT, created_ms INTEGER, label TEXT)")
            cols = {r[1] for r in conn.execute("PRAGMA table_info(runs)")}
            if "label" not in cols:
                conn.execute("ALTER TABLE runs ADD COLUMN label TEXT")

    def create(self, run_id, blueprint_id, blueprint_json, params_json, created_ms):
        with self._lock:
            self._db.execute(
                "INSERT INTO runs (run_id, blueprint_id, blueprint_json, params_json,"
                " status, report_json, error, recording_path, created_ms, label)"
                " VALUES (?,?,?,?, 'running', NULL, NULL, NULL, ?, NULL)",
                (run_id, blueprint_id, blueprint_json, params_json, created_ms))
            self._db.commit()

    def set_status(self, run_id, status, report_json=None, error=None, recording_path=None):
        with self._lock:
            self._db.execute(
                "UPDATE runs SET status=?,"
                " report_json=COALESCE(?, report_json),"
                " error=COALESCE(?, error),"
                " recording_path=COALESCE(?, recording_path) WHERE run_id=?",
                (status, report_json, error, recording_path, run_id))
            self._db.commit()

    def set_label(self, run_id, label) -> bool:
        """设置/更新 run 的展示标签；run_id 不存在返回 False（供 endpoint 转 404）。"""
        with self._lock:
            cur = self._db.execute(
                "UPDATE runs SET label=? WHERE run_id=?", (label, run_id))
            self._db.commit()
            return cur.rowcount > 0

    def reconcile_orphans(
        self, *, reason: str = "interrupted: process restarted while the run was running"
    ) -> int:
        """回收上次进程残留的 running 行（worker 早已不存在）→ interrupted。

        进程被硬杀（crash/OOM/kill -9/容器重启）时，worker 的 finally/set_status 来不及跑，
        run 行永远停在 'running'。启动时不回收的话：GET /api/runs 一直报告它在跑，
        前端 RunPicker 默认选中它却永远等不到 report。返回回收条数，幂等。
        """
        with self._lock:
            cur = self._db.execute(
                "UPDATE runs SET status='interrupted', error=COALESCE(error, ?)"
                " WHERE status='running'", (reason,))
            self._db.commit()
            return cur.rowcount

    def delete(self, run_id) -> tuple[bool, str | None]:
        """删除一行，返回 (是否真的删了, 该行的 recording_path)。

        recording_path 交还给调用方做**收容检查后的**文件清理（endpoint 层负责
        is_relative_to 判定——store 只管行，不碰文件系统）。行不存在 → (False, None)。
        """
        with self._lock:
            row = self._db.execute(
                "SELECT recording_path FROM runs WHERE run_id=?", (run_id,)).fetchone()
            if row is None:
                return False, None
            self._db.execute("DELETE FROM runs WHERE run_id=?", (run_id,))
            self._db.commit()
            return True, row[0]

    def list_by_status(self, statuses) -> list[dict]:
        """status ∈ statuses 的行（run_id / params_json / recording_path）。

        **只查不删**：批量清理的取舍（哪些行该留——见 app.py prune 端点排除实盘
        会话行）需要读 params_json 才能判定，所以选择在端点层做，store 只负责把
        候选行如实交出来。空集合 → 空表。
        """
        statuses = [str(s) for s in statuses]
        if not statuses:
            return []
        marks = ",".join("?" * len(statuses))
        with self._lock:
            cur = self._db.execute(
                f"SELECT run_id, params_json, recording_path, status FROM runs"
                f" WHERE status IN ({marks}) ORDER BY created_ms, run_id", statuses)
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    def get(self, run_id):
        with self._lock:
            cur = self._db.execute("SELECT * FROM runs WHERE run_id=?", (run_id,))
            row = cur.fetchone()
            if row is None:
                return None
            return dict(zip([c[0] for c in cur.description], row))

    def list(self):
        with self._lock:
            cur = self._db.execute(
                "SELECT run_id, blueprint_id, params_json, status, error, created_ms, label"
                " FROM runs ORDER BY created_ms DESC, run_id")
            cols = [c[0] for c in cur.description]
            return [dict(zip(cols, r)) for r in cur.fetchall()]

    def ping(self) -> bool:
        with self._lock:
            if self._closed:
                return False
            try:
                return self._db.execute("SELECT 1").fetchone() == (1,)
            except sqlite3.Error:
                return False

    def close(self) -> None:
        with self._lock:
            if not self._closed:
                self._closed = True
                self._db.close()
