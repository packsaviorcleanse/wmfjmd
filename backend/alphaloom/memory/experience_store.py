# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
"""经验库：按市场状态桶索引的 SQLite 存储 + 市场状态桶派生纯函数（AlphaLoom D3）。

反思闭环的记忆层：平仓后 Reflector 把 {桶, 配置摘要, 结局, 教训} 写进 ExperienceStore；
下一次决策时 ExperienceRetrieve 按**当前市场状态桶**检索历史教训注入决策上下文。

市场状态桶（regime bucket）由 ema 斜率 + atr 派生（纯函数，无 IO/随机）：
- ema 明显上升（斜率超阈值）→ trend_up
- ema 明显下降 → trend_down
- ema 走平 / 数据未 warmup → range（震荡市，保守默认）

桶是经验检索的隔离键——trend_up 学到的教训只在 trend_up 复现时被召回，不跨状态串味。
"""
from __future__ import annotations

import sqlite3
from pathlib import Path

# ema 斜率阈值：|ema - ema_prev| / max(atr,eps) 超过此值才判趋势，否则 range。
# 用 atr 归一化（把斜率换算成"多少个 atr"的移动）使阈值对不同价位/波动尺度稳健。
_SLOPE_ATR_RATIO = 0.10

# aggregate 认可的预测方向（其余值——含 NULL——不计入方向统计）。
_DIRECTIONS = ("bullish", "bearish", "neutral")

# derive_regime_bucket 能产出的全部桶。**不是**桶的封闭枚举——库里可能存着历史/
# 外部写入的其它桶名（浏览层按"开集"对待，见 browse/buckets），这里只是"该总是
# 显示出来的那三个"，好让统计面板在空库上也有稳定的三行而不是一片空白。
REGIME_BUCKETS = ("trend_up", "trend_down", "range")

# 经验表的全部列，**落盘顺序**（_ensure_schema 的建表顺序 + 迁移追加列）。
# browse() 按这个元组取列并组 dict——浏览端点"忠实暴露 store 保存的每一列"的
# 单一真源：日后加列只需在建表 + 这里各加一处。
COLUMNS = ("bucket", "trade_key", "config_summary", "outcome", "pnl",
           "lesson", "ts", "pred_dir")

# 经验库默认落盘路径（repo 根相对）。三个经验族节点的 ``db_path`` 默认值就是它，
# 记忆浏览器也拿它当"默认库"的判据 —— 一处定义，不许各写各的字面量。
DEFAULT_EXPERIENCE_DB = "data/experience.sqlite"


def read_only_uri(db_path) -> str:
    """把一个磁盘路径变成 sqlite 的 ``file:...?mode=ro`` URI（绝对路径，已转义）。

    ``mode=ro`` 是浏览侧的硬保证：连接层面就没有写权限——既不会建库建表（对
    不存在的文件直接报错而不是凭空造一个空库），也不会在别人正在回测写入时
    抢锁破坏对方。``Path.as_uri()`` 负责百分号转义（Windows 盘符 / 空格 / 中文
    路径都安全），故要求绝对路径。
    """
    return Path(db_path).resolve().as_uri() + "?mode=ro"


def derive_regime_bucket(ema, ema_prev, atr) -> str:
    """由 ema 斜率 + atr 派生市场状态桶（纯函数，确定性）。

    - 任一输入缺失（未 warmup）→ range（数据不足不冒进猜趋势）。
    - |ema - ema_prev| 相对 atr 的比值 > 阈值：ema 上升 → trend_up，下降 → trend_down。
    - 否则（ema 走平）→ range。
    """
    if ema is None or ema_prev is None or atr is None:
        return "range"
    atr_f = float(atr)
    if atr_f <= 0:
        return "range"
    slope = float(ema) - float(ema_prev)
    if abs(slope) / atr_f <= _SLOPE_ATR_RATIO:
        return "range"
    return "trend_up" if slope > 0 else "trend_down"


class ExperienceStore:
    """按市场状态桶索引的经验库（SQLite，data/experience.sqlite）。

    幂等键 (bucket, trade_key)：同一笔平仓的反思写多次只留一行（UPSERT），
    避免引擎重放 / 重复触发把同一教训灌爆库。

    ``read_only=True``（浏览模式）：连接走 ``mode=ro`` URI，且**不建目录、不建库、
    不补 schema**——给 API 的只读浏览端点用，浏览一个**正在被回测写入**的库既不会
    抢锁也不可能改坏它。此模式下 :meth:`write` 直接抛错；检索/聚合/浏览照常，但
    库必须已存在且已有 experience 表（浏览端点在放进白名单前会先探测）。
    """

    def __init__(self, db_path, *, read_only: bool = False):
        self.db_path = str(db_path)
        self.read_only = bool(read_only)
        if self.read_only:
            # 只读浏览：一个字节都不碰磁盘（连父目录都不建）——"打开浏览器"
            # 绝不该有副作用。
            return
        parent = Path(self.db_path).parent
        if str(parent) and parent != Path("."):
            parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self):
        # 每次调用开一条**短命**连接并显式关闭：节点从不显式 close()，长命连接会
        # 泄漏句柄——Windows 上还会锁住 db 文件破坏测试 teardown（评审 PLAUSIBLE 修）。
        # 每次都顺手补一遍 schema（见 _ensure_schema）：db 文件可能被外部轮换
        # （用户手工重命名/删除来保存实验现场）——不补的话下一条连接会看到一个
        # 空/全新文件，查询直接 "no such table: experience" 报死（run
        # b70a0981bdbc 的死因）。CREATE TABLE IF NOT EXISTS 全程幂等，per-call
        # 跑一遍足够便宜。
        if self.read_only:
            # 只读连接同样短命（同一条理由：Windows 句柄不能悬着），但**不补
            # schema**——mode=ro 上跑 DDL 会直接 "attempt to write a readonly
            # database"，而且补 schema 恰恰是这个模式要避免的副作用。
            return sqlite3.connect(read_only_uri(self.db_path), uri=True)
        conn = sqlite3.connect(self.db_path)
        self._ensure_schema(conn)
        return conn

    @staticmethod
    def _ensure_schema(conn) -> None:
        """建表 + 索引 + 旧库列迁移（幂等）——_init_db 与每次 _connect() 共用
        的唯一实现，不重复 SQL。"""
        with conn:   # 事务：成功即 commit
            conn.execute(
                """CREATE TABLE IF NOT EXISTS experience (
                       bucket         TEXT NOT NULL,
                       trade_key      TEXT NOT NULL,
                       config_summary TEXT NOT NULL,
                       outcome        TEXT NOT NULL,
                       pnl            REAL NOT NULL,
                       lesson         TEXT NOT NULL,
                       ts             INTEGER,
                       pred_dir       TEXT,
                       PRIMARY KEY (bucket, trade_key)
                   )"""
            )
            # 旧库迁移：无 ts 列则补上（旧行 ts=NULL，走祖父条款）
            cols = {r[1] for r in conn.execute("PRAGMA table_info(experience)")}
            if "ts" not in cols:
                conn.execute("ALTER TABLE experience ADD COLUMN ts INTEGER")
            if "pred_dir" not in cols:
                conn.execute("ALTER TABLE experience ADD COLUMN pred_dir TEXT")
            conn.execute(
                "CREATE INDEX IF NOT EXISTS idx_bucket ON experience(bucket)")

    def _init_db(self):
        # _connect() 本身已经 _ensure_schema()；这里只是让 __init__ 时就把文件/
        # 表建出来（早失败、早可见），不重复 DDL。
        self._connect().close()

    def write(self, *, bucket: str, trade_key: str, config_summary: str,
              outcome: str, pnl: float, lesson: str,
              ts: int | None = None, pred_dir: str | None = None) -> None:
        """写一条经验；(bucket, trade_key) 已存在则覆盖（幂等）。

        ``ts`` = 这条教训**因果上可用**的最早数据时刻（通常是平仓/评估棒的时钟戳）。
        ``pred_dir`` = 预测反思的被评估方向（bullish/bearish/neutral），供 aggregate
        按方向聚合命中率；committee 的 pnl 反思不带此字段 → NULL（不计入方向统计）。"""
        if self.read_only:
            raise RuntimeError(
                "this ExperienceStore was opened read-only (browsing mode); "
                "it cannot write lessons")
        conn = self._connect()
        try:
            with conn:
                conn.execute(
                    """INSERT INTO experience
                           (bucket, trade_key, config_summary, outcome, pnl, lesson, ts, pred_dir)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(bucket, trade_key) DO UPDATE SET
                           config_summary=excluded.config_summary,
                           outcome=excluded.outcome,
                           pnl=excluded.pnl,
                           lesson=excluded.lesson,
                           ts=excluded.ts,
                           pred_dir=excluded.pred_dir""",
                    (bucket, trade_key, config_summary, outcome, float(pnl), lesson,
                     None if ts is None else int(ts),
                     None if pred_dir is None else str(pred_dir)),
                )
        finally:
            conn.close()

    def retrieve(self, *, bucket: str, top_k: int = 5,
                 as_of: int | None = None) -> list[dict]:
        """按桶检索最近 top_k 条经验（隔离键：只返回该桶的经验）。

        排序：rowid 降序（最近写入优先）——最新教训权重更高。
        ``as_of`` 非空时只返回 ts ≤ as_of 的教训（因果过滤：回测在 1 月的棒上
        读不到 3 月交易蒸馏的教训）。旧行 ts=NULL 走**祖父条款**（视为无时间、
        仍可见）——新写入全部带戳，往后因果成立；此让步在保真度台账有记。"""
        conn = self._connect()
        try:
            if as_of is None:
                rows = conn.execute(
                    """SELECT bucket, trade_key, config_summary, outcome, pnl, lesson
                           FROM experience WHERE bucket = ?
                           ORDER BY rowid DESC LIMIT ?""",
                    (bucket, int(top_k)),
                ).fetchall()
            else:
                rows = conn.execute(
                    """SELECT bucket, trade_key, config_summary, outcome, pnl, lesson
                           FROM experience
                           WHERE bucket = ? AND (ts IS NULL OR ts <= ?)
                           ORDER BY rowid DESC LIMIT ?""",
                    (bucket, int(as_of), int(top_k)),
                ).fetchall()
        finally:
            conn.close()
        cols = ("bucket", "trade_key", "config_summary", "outcome", "pnl", "lesson")
        return [dict(zip(cols, r)) for r in rows]

    def browse(self, *, bucket: str | None = None, limit: int = 100) -> list[dict]:
        """浏览用列表：**全列**、最新在前（rowid 降序），可选按桶过滤。

        与 :meth:`retrieve` 的分工：retrieve 是**注入决策上下文**的检索（只取
        lesson 需要的几列、必须带桶隔离键、有 as-of 因果过滤）；browse 是**给人看
        的**（记忆浏览器要看到 store 保存的每一列，包括 ts/pred_dir/outcome/pnl
        才能判断一条教训可不可信），所以不做因果过滤——人不在回测的时间线里。

        ``bucket=None`` = 全部桶。桶按**开集**处理：库里存着什么桶名就能查什么，
        不认识的桶名返回空表而不是报错（旧库/外部写入可能带别的桶名）。
        """
        cols = ", ".join(COLUMNS)
        conn = self._connect()
        try:
            if bucket is None:
                rows = conn.execute(
                    f"SELECT {cols} FROM experience ORDER BY rowid DESC LIMIT ?",
                    (int(limit),)).fetchall()
            else:
                rows = conn.execute(
                    f"SELECT {cols} FROM experience WHERE bucket = ? "
                    "ORDER BY rowid DESC LIMIT ?",
                    (str(bucket), int(limit))).fetchall()
        finally:
            conn.close()
        return [dict(zip(COLUMNS, r)) for r in rows]

    def buckets(self) -> list[str]:
        """库中**实际出现过**的桶名（升序去重）。开集：可能含 REGIME_BUCKETS 之外的值。"""
        conn = self._connect()
        try:
            rows = conn.execute(
                "SELECT DISTINCT bucket FROM experience ORDER BY bucket").fetchall()
        finally:
            conn.close()
        return [r[0] for r in rows]

    def aggregate(self, *, bucket: str, as_of: int | None = None) -> dict:
        """按预测方向聚合某桶的命中率（as-of 因果过滤，与 retrieve 一致）。

        返回 {"bullish": {"n","hits","rate"}, "bearish": {...}, "neutral": {...}}——
        恒含三键（无样本则 n=0, rate=0.0）。pred_dir 为 NULL 或非三方向的行
        （旧库 / committee verdict）不计入任何方向。``as_of`` 非空时只统计
        ts ≤ as_of 的行（旧行 ts=NULL 走祖父条款，仍可见）。"""
        conn = self._connect()
        try:
            if as_of is None:
                rows = conn.execute(
                    "SELECT pred_dir, outcome FROM experience WHERE bucket = ?",
                    (bucket,)).fetchall()
            else:
                rows = conn.execute(
                    """SELECT pred_dir, outcome FROM experience
                           WHERE bucket = ? AND (ts IS NULL OR ts <= ?)""",
                    (bucket, int(as_of))).fetchall()
        finally:
            conn.close()
        agg = {d: {"n": 0, "hits": 0, "rate": 0.0} for d in _DIRECTIONS}
        for pred_dir, outcome in rows:
            if pred_dir not in agg:
                continue
            agg[pred_dir]["n"] += 1
            if outcome == "pred_hit":
                agg[pred_dir]["hits"] += 1
        for d in _DIRECTIONS:
            n = agg[d]["n"]
            agg[d]["rate"] = (agg[d]["hits"] / n) if n > 0 else 0.0
        return agg
