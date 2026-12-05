# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""经验库发现（白名单）+ 只读探测——记忆浏览端点的服务端真源。

反思闭环的跨 run 记忆散落在**多个** sqlite 文件里：默认的 ``data/experience.sqlite``，
外加每张画廊蓝图用 ``db_path`` 参数钉死的自己那一份（如 augur_reflective 钉
``data/augur_reflective_xp.sqlite``）。用户此前只能靠手工改名 ``.bak`` 来管理它们，
因为这些库从来没有任何 API 能看见。

本模块负责回答"**哪些**库可以被浏览"这一个问题，答案是一份**服务端自己算出来的
白名单**：请求只带一个 ``id``，永远不带路径。三重收容：

1. **来源封闭**：候选只有两类——默认库，和画廊蓝图（预置 + 用户保存）里经验族节点
   钉的路径。没有第三种来源。
2. **repo 根收容**：钉的路径按 repo 根解析，逃出 repo 根（绝对路径、``../`` 穿越）
   的一律**跳过**。用户保存的蓝图是客户端来的数据，不能让它把发现范围指到仓库外面
   去（蓝图本身照跑不误，只是不进浏览器的库列表）。
3. **schema 探测**：文件必须存在**且**真有 ``experience`` 表才进白名单——探测走
   ``mode=ro`` 连接，所以探测一个不存在的路径不会凭空建库，探测一个别的 sqlite
   也不会给它加表。

**这份"白名单"到底保证了什么（诚实版）**：它不是一张人工审定的固定名单，谓词就是
"在 repo 根内 ∧ 有 experience 表"。所以蓝图钉了什么，只要满足这两条就会被列出来
——包括仓库里的一个 ``.bak`` 副本、或某次测试遗留在 repo 内的临时经验库。真正被
守住的是**类别**而不是**个数**：残余风险仅限"同一个用户、同一个仓库、同一类数据"
（经验教训本来就是给这个用户看的），而**跨类别泄露不存在**——``.env``、
``llm_calls.sqlite``、``.git`` 下的文件、任意非 sqlite 文件在探测里一律返回 None，
既读不到内容，也不给攻击者任何错误预言机（"不存在"与"不是经验库"在响应里
无法区分：两者都只是没出现在列表里）。

所有读都是 ``mode=ro`` 短命连接：浏览一个**正在被回测写入**的库既不抢锁也改不坏它。
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from pathlib import Path

from alphaloom.memory.experience_store import DEFAULT_EXPERIENCE_DB, read_only_uri
from alphaloom.nodes.registry import REGISTRY

# 经验族节点声明库路径用的参数名（experience_retrieve / calibration_retrieve /
# experience_write 三者一致）。
DB_PATH_PARAM = "db_path"


@dataclass(frozen=True)
class ExperienceDb:
    """白名单里的一个经验库。``path`` 只在服务端用，**从不上线**。"""
    id: str            # 稳定 slug（文件名去扩展名），请求用的键
    file: str          # repo 根相对 posix 路径（给人看的展示串）
    lessons: int       # 教训条数
    path: Path         # 已解析的绝对路径（服务端内部）

    def to_wire(self) -> dict:
        return {"id": self.id, "file": self.file, "lessons": self.lessons}


def experience_node_types(registry=None) -> set[str]:
    """哪些节点类型的 ``db_path`` 参数指的是**经验库**。

    判据 = 该类型有名为 ``db_path`` 的 ParamSpec **且**其默认值就是经验库的默认
    路径。这样写而不是硬编码一张类型名单，是为了让日后新增的经验族节点自动被
    发现；同时又不会把任何碰巧也叫 ``db_path`` 的无关参数误当成经验库。
    """
    defs = REGISTRY if registry is None else registry
    out = set()
    for node_type, d in defs.items():
        spec = getattr(d, "params", {}).get(DB_PATH_PARAM)
        if spec is not None and getattr(spec, "default", None) == DEFAULT_EXPERIENCE_DB:
            out.add(node_type)
    return out


def probe_experience_db(path) -> int | None:
    """只读探测：有 ``experience`` 表 → 返回条数；否则（不存在 / 非 db / 无表）→ None。

    一次 ``mode=ro`` 连接同时回答"能不能读"和"有多少条"。任何 sqlite 层面的失败
    都吞成 None——白名单宁可少一条，也不能让一个坏文件把整张列表变成 500。
    """
    try:
        conn = sqlite3.connect(read_only_uri(path), uri=True)
    except (sqlite3.Error, OSError, ValueError):
        return None
    try:
        row = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='experience'"
        ).fetchone()
        if row is None:
            return None
        return int(conn.execute("SELECT COUNT(*) FROM experience").fetchone()[0])
    except (sqlite3.Error, OSError, ValueError):
        return None
    finally:
        conn.close()


def _contained(repo_root: Path, raw_path: str) -> Path | None:
    """把蓝图里钉的路径解析成 repo 根内的绝对路径；逃出 repo 根 → None。"""
    try:
        candidate = Path(raw_path)
        resolved = (candidate if candidate.is_absolute()
                    else repo_root / candidate).resolve()
    except (OSError, ValueError):        # 非法路径字符（Windows 上会抛）
        return None
    return resolved if resolved.is_relative_to(repo_root) else None


def _pinned_paths(raw, node_types: set[str]):
    """从一份**已解析的** .loom dict 里摘出经验族节点钉的 db_path 串。

    宽容到底：手工改坏 / 半截写入的蓝图（nodes 不是 list、params 不是 dict、
    db_path 不是字符串）一律安静跳过——一张坏图不该让整个库列表打不开。
    """
    if not isinstance(raw, dict):
        return
    nodes = raw.get("nodes")
    if not isinstance(nodes, list):
        return
    for node in nodes:
        if not isinstance(node, dict) or node.get("type") not in node_types:
            continue
        params = node.get("params")
        if not isinstance(params, dict):
            continue
        value = params.get(DB_PATH_PARAM)
        if isinstance(value, str) and value.strip():
            yield value.strip()


def discover_experience_dbs(repo_root, blueprint_raws) -> list[ExperienceDb]:
    """算出白名单：默认库在前，其后是蓝图钉的库（按首次出现顺序）。

    ``blueprint_raws`` = 画廊端点走的那批已解析 .loom dict（预置 + 用户保存）。
    路径按解析后的绝对路径去重（``data/x.sqlite`` 与 ``./data/x.sqlite`` 同一个）。
    ``id`` = 文件名去扩展名；万一两个不同目录下重名，后来者加 ``-2`` 后缀而不是被
    丢掉（丢一个真实存在的库比一个丑 id 糟得多）。
    """
    root = Path(repo_root).resolve()
    node_types = experience_node_types()

    ordered: list[Path] = []
    seen: set[Path] = set()

    def _add(resolved: Path | None) -> None:
        if resolved is not None and resolved not in seen:
            seen.add(resolved)
            ordered.append(resolved)

    _add(_contained(root, DEFAULT_EXPERIENCE_DB))
    for raw in blueprint_raws:
        for value in _pinned_paths(raw, node_types):
            _add(_contained(root, value))

    out: list[ExperienceDb] = []
    used_ids: set[str] = set()
    for path in ordered:
        lessons = probe_experience_db(path)
        if lessons is None:
            continue                    # 不存在 / 不是经验库 → 不进白名单
        base = path.stem or "experience"
        db_id, n = base, 1
        while db_id in used_ids:
            n += 1
            db_id = f"{base}-{n}"
        used_ids.add(db_id)
        out.append(ExperienceDb(id=db_id, file=path.relative_to(root).as_posix(),
                                lessons=lessons, path=path))
    return out
