# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""Missing-UI A/B：生命周期删除端点（runs / blueprints / 自定义节点）。

锁定三组契约：
- DELETE /api/runs/{id} + POST /api/runs/prune：行删除 + **收容检查后的**录制文件
  清理（recording_path 是库数据，被改到 record_dir 之外的一律不 unlink——行照删、
  文件不动）；running 行 409 run_active（停下来是客户端的活）；prune 只收
  failed/interrupted（其余 422，pydantic Literal 白名单）。
- DELETE /api/blueprints/{id}：只删 user 目录里的用户蓝图；预置 422
  preset_immutable；寻址按 raw id 匹配 glob 枚举出的文件、从不拿 id 拼路径——
  穿越形状的 id 结构性 404。
- DELETE /api/nodes/custom/{type}：包装 registry.unregister（sandboxed-only 守卫）；
  内置 422 builtin_immutable、未知 404；删除后同名 type 可用新源码重新注册
  （此前 "already registered" 意味着改一版自定义节点必须重启进程）。
"""
import json
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.nodes.registry import REGISTRY
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture()
def client(tmp_path):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    db.insert_candles("BTC-USDT-SWAP", "1m", gen_candles(120, seed=7, trend=0.001))
    db.close()
    rec_dir = tmp_path / "rec"          # record_dir 独立子目录：收容边界要能被跨越测试
    rec_dir.mkdir()
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=rec_dir,
                     blueprints_dir=REPO / "blueprints",
                     user_blueprints_dir=tmp_path / "user_bp",
                     frontend_dist=tmp_path / "no_dist")
    return TestClient(app)


def _loom():
    return json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))


def _complete_run(client) -> str:
    r = client.post("/api/runs", json={"blueprint": _loom(), "inst": "BTC-USDT-SWAP",
                                       "bar": "1m", "playback_ms": 0})
    assert r.status_code == 200, r.text
    run_id = r.json()["run_id"]
    for _ in range(150):
        row = client.get(f"/api/runs/{run_id}").json()
        if row["status"] != "running":
            break
        time.sleep(0.1)
    assert row["status"] == "completed", row.get("error")
    return run_id


# =========================================================================== #
# DELETE /api/runs/{run_id}
# =========================================================================== #
def test_delete_completed_run_removes_row_and_recording(client, tmp_path):
    run_id = _complete_run(client)
    rec = tmp_path / "rec" / f"run_{run_id}.sqlite"
    assert rec.is_file()                        # 回测 run 的录制文件真实存在

    r = client.delete(f"/api/runs/{run_id}")
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": run_id, "recording_removed": True}
    assert client.get(f"/api/runs/{run_id}").status_code == 404      # 行没了
    assert not rec.exists()                                          # 文件也没了
    assert run_id not in {row["run_id"] for row in client.get("/api/runs").json()}


def test_delete_running_run_409_run_active(client):
    store = client.app.state.store
    store.create("still-live", "ema_cross_v1", "{}",
                 json.dumps({"inst": "BTC-USDT-SWAP", "bar": "1m"}), 0)
    r = client.delete("/api/runs/still-live")
    assert r.status_code == 409, r.text
    assert r.json()["detail"]["error"] == "run_active"
    assert store.get("still-live") is not None       # 行原封不动


def test_delete_unknown_run_404(client):
    assert client.delete("/api/runs/no-such-run").status_code == 404


def test_delete_run_never_unlinks_recording_outside_record_dir(client, tmp_path):
    """收容边界：recording_path 是**库数据**——被手工/迁移改到 record_dir 之外的
    路径绝不能让 DELETE 变成任意文件删除。行照删，越界文件一个字节不动。"""
    run_id = _complete_run(client)
    outside = tmp_path / "outside_secret.sqlite"     # record_dir(tmp/rec) 之外
    outside.write_text("KEEP-ME", encoding="utf-8")
    client.app.state.store.set_status(run_id, "completed",
                                      recording_path=str(outside))

    r = client.delete(f"/api/runs/{run_id}")
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": run_id, "recording_removed": False}
    assert outside.read_text(encoding="utf-8") == "KEEP-ME"          # 越界文件安然
    assert client.get(f"/api/runs/{run_id}").status_code == 404      # 行仍被删


# =========================================================================== #
# POST /api/runs/prune
# =========================================================================== #
def _backtest_params():
    return json.dumps({"inst": "BTC-USDT-SWAP", "bar": "1m", "mode": "backtest"})


def _live_params():
    return json.dumps({"inst": "BTC-USDT-SWAP", "bar": "1m", "mode": "live"})


def test_prune_deletes_only_failed_and_interrupted(client, tmp_path):
    keep_id = _complete_run(client)
    store = client.app.state.store
    dead_rec = tmp_path / "rec" / "run_f1.sqlite"
    dead_rec.write_text("stale recording", encoding="utf-8")
    store.create("f1", "bp", "{}", _backtest_params(), 1)
    store.set_status("f1", "failed", error="boom", recording_path=str(dead_rec))
    store.create("i1", "bp", "{}", _backtest_params(), 2)
    store.set_status("i1", "interrupted", error="restart")

    r = client.post("/api/runs/prune", json={"statuses": ["failed", "interrupted"]})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["deleted_count"] == 2
    assert set(body["deleted"]) == {"f1", "i1"}      # 如实报告删了哪几行
    assert body["skipped_live_sessions"] == 0
    assert store.get("f1") is None and store.get("i1") is None
    assert not dead_rec.exists()                     # 失败行的录制残骸一并清理
    assert store.get(keep_id)["status"] == "completed"   # completed 行不受牵连

    r2 = client.post("/api/runs/prune", json={"statuses": ["failed", "interrupted"]})
    assert r2.json()["deleted_count"] == 0           # 幂等：没得删就是 0


def test_prune_status_selection_is_honored(client):
    """statuses=["failed"] 只删 failed —— interrupted 行一根汗毛都不许动。"""
    store = client.app.state.store
    store.create("f_only", "bp", "{}", _backtest_params(), 1)
    store.set_status("f_only", "failed", error="boom")
    store.create("i_only", "bp", "{}", _backtest_params(), 2)
    store.set_status("i_only", "interrupted", error="restart")

    r = client.post("/api/runs/prune", json={"statuses": ["failed"]})
    assert r.status_code == 200, r.text
    assert r.json()["deleted"] == ["f_only"]
    assert store.get("f_only") is None
    assert store.get("i_only")["status"] == "interrupted"

    r2 = client.post("/api/runs/prune", json={"statuses": ["interrupted"]})
    assert r2.json()["deleted"] == ["i_only"]
    assert store.get("i_only") is None


def test_prune_never_touches_live_session_rows(client, tmp_path):
    """实盘会话与回测 run 共用同一张表且无区分列——"清理失败的回测"绝不能顺手
    删掉被熔断/被重启打断的实盘会话，连同它不可再生的 live_<id>.sqlite 分析库。"""
    store = client.app.state.store
    live_rec = tmp_path / "rec" / "live_sess1.sqlite"
    live_rec.write_text("live analysis evidence", encoding="utf-8")
    store.create("sess1", "bp", "{}", _live_params(), 1)
    store.set_status("sess1", "interrupted", error="restart",
                     recording_path=str(live_rec))
    store.create("sess2", "bp", "{}", _live_params(), 2)
    store.set_status("sess2", "failed", error="okx down")
    store.create("bt1", "bp", "{}", _backtest_params(), 3)
    store.set_status("bt1", "failed", error="boom")

    r = client.post("/api/runs/prune", json={"statuses": ["failed", "interrupted"]})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["deleted"] == ["bt1"]                # 只有回测行被删
    assert body["deleted_count"] == 1
    assert body["skipped_live_sessions"] == 2        # 如实报告"留下了两条实盘会话"
    assert store.get("sess1")["status"] == "interrupted"
    assert store.get("sess2")["status"] == "failed"
    assert live_rec.read_text(encoding="utf-8") == "live analysis evidence"
    assert store.get("bt1") is None


def test_prune_rejects_non_failure_statuses_422(client):
    keep_id = _complete_run(client)
    for bad in (["completed"], ["running"], ["stopped"], ["halted"],
                ["banana"], [], ["failed", "completed"]):
        r = client.post("/api/runs/prune", json={"statuses": bad})
        assert r.status_code == 422, (bad, r.text)
    # 一次非法请求都没有删过任何行
    assert client.get(f"/api/runs/{keep_id}").status_code == 200


# =========================================================================== #
# DELETE /api/blueprints/{bp_id}
# =========================================================================== #
def test_delete_user_blueprint_removes_file(client, tmp_path):
    preset = client.get("/api/blueprints/ema_cross_v1").json()
    saved = client.post("/api/blueprints",
                        json={"blueprint": dict(preset, id="deleteme1", name="d")})
    assert saved.status_code == 200, saved.text
    bp_id = saved.json()["id"]
    file = tmp_path / "user_bp" / f"{bp_id}.loom"
    assert file.is_file()

    r = client.delete(f"/api/blueprints/{bp_id}")
    assert r.status_code == 200, r.text
    assert r.json() == {"deleted": bp_id}
    assert not file.exists()
    assert client.get(f"/api/blueprints/{bp_id}").status_code == 404
    assert bp_id not in {b["id"] for b in client.get("/api/blueprints").json()}


def test_delete_preset_blueprint_refused_422(client):
    r = client.delete("/api/blueprints/ema_cross_v1")
    assert r.status_code == 422, r.text
    assert r.json()["detail"]["error"] == "preset_immutable"
    assert client.get("/api/blueprints/ema_cross_v1").status_code == 200  # 预置健在


def test_contained_file_predicate_rejects_escapes(tmp_path):
    """删除路径的收容判据（``_contained_file``）本身的直接覆盖。

    它是**载荷性**的：``unlink()`` 作用在**解析后**的目标上，所以判定必须发生在
    resolve 之后——否则一个摆在目录里、指向仓库外的软链接会让删除落到链接的
    目标身上。（软链接的端到端用例见下一个测试，需要 Windows 上的创建权限。）
    """
    from alphaloom.api.app import _contained_file

    root = tmp_path / "root"
    (root / "sub").mkdir(parents=True)
    inside = root / "sub" / "ok.loom"
    inside.write_text("{}", encoding="utf-8")
    outside = tmp_path / "outside.loom"
    outside.write_text("{}", encoding="utf-8")

    assert _contained_file(root, inside) == inside.resolve()
    assert _contained_file(root, str(inside)) == inside.resolve()
    assert _contained_file(root, outside) is None
    assert _contained_file(root, root / ".." / "outside.loom") is None
    assert _contained_file(root, root / "sub" / ".." / ".." / "outside.loom") is None
    # 不存在的路径照样按收容规则判（存在性不是这道闸门的职责）
    assert _contained_file(root, root / "nope.loom") == (root / "nope.loom").resolve()
    assert _contained_file(root, tmp_path / "nope.loom") is None


def test_delete_blueprint_refuses_symlink_escaping_user_dir(client, tmp_path):
    """user_bp/ 里的软链接指向目录外的 .loom：必须 404，且**目标文件仍在**。

    没有这道 resolve-then-contain 判定，unlink 删掉的是链接的目标——一个仓库外
    的真实文件。（Windows 上创建软链接需要开发者模式/管理员；无权限时跳过。）
    """
    outside = tmp_path / "precious.loom"
    outside.write_text(json.dumps({"id": "linked_bp", "name": "p", "nodes": [],
                                   "edges": [], "meta": {}}), encoding="utf-8")
    link = tmp_path / "user_bp" / "linked_bp.loom"
    link.parent.mkdir(parents=True, exist_ok=True)
    try:
        link.symlink_to(outside)
    except (OSError, NotImplementedError):
        pytest.skip("symlink creation is not permitted on this host "
                    "(Windows needs Developer Mode or admin)")

    r = client.delete("/api/blueprints/linked_bp")
    assert r.status_code == 404, r.text
    assert outside.is_file()                    # 链接的目标绝不能被删掉
    assert outside.read_text(encoding="utf-8")  # 内容完好


def test_delete_traversal_shaped_blueprint_id_refused(client, tmp_path):
    """穿越免疫是结构性的：删除目标只能是 glob 在两个目录里枚举出的文件，
    bp_id 从不参与拼路径。目录外的 .loom（哪怕 id 完全匹配）根本不可寻址。"""
    outside = tmp_path / "evil.loom"
    outside.write_text(json.dumps({"id": "evil_outside", "name": "e",
                                   "nodes": [], "edges": [], "meta": {}}),
                       encoding="utf-8")
    for evil in ("evil_outside", "..%2Fevil", "%2e%2e%2fevil.loom", "no-such-bp"):
        r = client.delete(f"/api/blueprints/{evil}")
        assert r.status_code in (404, 405), (evil, r.status_code)
    assert outside.is_file()                         # 目录外文件一个都没被碰


# =========================================================================== #
# DELETE /api/nodes/custom/{type}
# =========================================================================== #
_SANDBOX_SRC = '''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="indicator",
      inputs={{"candle": PinType.CANDLE}}, outputs={{"value": PinType.SERIES}},
      cost=CostAnnotation(llm_calls_per_bar=0, deterministic=True))
class ScaleNode:
    def setup(self, params):
        pass
    def on_bar(self, ctx, inputs):
        return {{"value": float(inputs["candle"]["close"]) * {mult}}}
'''


def test_custom_node_register_delete_reregister_roundtrip(client):
    tp = f"scale_{uuid.uuid4().hex[:8]}"
    try:
        r1 = client.post("/api/nodes/custom",
                         json={"source": _SANDBOX_SRC.format(tp=tp, mult="2.0")})
        assert r1.status_code == 200, r1.text
        assert r1.json()["type"] == tp
        assert tp in {n["type"] for n in client.get("/api/nodes").json()}

        rd = client.delete(f"/api/nodes/custom/{tp}")
        assert rd.status_code == 200, rd.text
        assert rd.json() == {"deleted": tp}
        assert tp not in REGISTRY
        assert tp not in {n["type"] for n in client.get("/api/nodes").json()}

        # 同名新源码重注册成功——此前 "already registered" 意味着改版必须重启进程
        r2 = client.post("/api/nodes/custom",
                         json={"source": _SANDBOX_SRC.format(tp=tp, mult="3.0")})
        assert r2.status_code == 200, r2.text
        assert REGISTRY[tp].sandboxed is True        # 重注册的仍是沙箱来源（不受信）
    finally:
        REGISTRY.pop(tp, None)


def test_delete_builtin_node_refused_422(client):
    r = client.delete("/api/nodes/custom/ema")
    assert r.status_code == 422, r.text
    assert r.json()["detail"]["error"] == "builtin_immutable"
    assert "ema" in REGISTRY                         # 内置节点是进程不变量


def test_delete_unknown_custom_node_404(client):
    r = client.delete(f"/api/nodes/custom/never_registered_{uuid.uuid4().hex[:6]}")
    assert r.status_code == 404, r.text
