from pathlib import Path
import tempfile
import uuid
import pytest
from fastapi.testclient import TestClient
import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.nodes.registry import REGISTRY

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture
def app():
    """Create a test app with minimal dependencies."""
    with tempfile.TemporaryDirectory() as tmp_path:
        tmp = Path(tmp_path)
        app = create_app(
            db_path=tmp / "demo.sqlite",
            runs_db=tmp / "runs.sqlite",
            record_dir=tmp,
            blueprints_dir=REPO / "blueprints",
            user_blueprints_dir=tmp / "user_bp",
            frontend_dist=tmp / "no_dist",
            llm_client=None
        )
        yield app
        # Close the store to release database connections
        app.state.store.close()


def _nodes(app):
    client = TestClient(app)
    return {n["type"]: n for n in client.get("/api/nodes").json()}


def test_param_serialized_as_spec_dict(app):
    ema = _nodes(app)["ema"]
    p = ema["params"]["period"]
    assert isinstance(p, dict)
    assert p["type"] == "int"
    assert p["widget"] == "number"


def test_node_metadata_present(app):
    ema = _nodes(app)["ema"]
    assert "title" in ema and "description" in ema and "icon" in ema


def test_concrete_default_serialized_and_unset_omitted(app):
    nodes = _nodes(app)
    assert nodes["position_sizer"]["params"]["mode"]["default"] == "risk"
    assert "default" not in nodes["ema"]["params"]["period"]


# --------------------------------------------------------------------------- #
# 来源标记上线（沙箱 chip 契约）：NodeDef.sandboxed 是服务端早已在用的信任分界
# （引擎给沙箱节点剥离 .llm 的受限 ctx、守门层不信其成本证书自证），但序列化白名单
# 此前把它漏在了线下。前端面板只能靠会话内存猜"谁是我注册的"——刷新即忘。
# --------------------------------------------------------------------------- #
_CUSTOM_SOURCE_TMPL = '''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="indicator",
      inputs={{"candle": PinType.CANDLE}}, outputs={{"value": PinType.SERIES}},
      params={{"factor": float}},
      cost=CostAnnotation(deterministic=True))
class CustomNode:
    def setup(self, params):
        self.factor = float(params.get("factor", 2.0))
    def on_bar(self, ctx, inputs):
        return {{"value": float(inputs["candle"]["close"]) * self.factor}}
'''


def test_builtin_nodes_serialize_sandboxed_false(app):
    """内置节点（受信）在线上如实报 sandboxed=false —— 不是"缺键"，是显式 false。"""
    nodes = _nodes(app)
    for builtin in ("ema", "risk_gate", "execute_order"):
        assert nodes[builtin]["sandboxed"] is False, builtin


def test_hot_registered_custom_node_serializes_sandboxed_true(app):
    """经 /api/nodes/custom 沙箱热注册的节点，其 /api/nodes 行带 sandboxed=true。

    这是面板沙箱 chip 的权威真源：重启/刷新后它仍然认得出这个节点不受信，
    而不是退回"本次会话我注册过谁"的记忆。
    """
    tp = f"schema_custom_{uuid.uuid4().hex[:8]}"
    client = TestClient(app)
    try:
        r = client.post("/api/nodes/custom",
                        json={"source": _CUSTOM_SOURCE_TMPL.format(tp=tp)})
        assert r.status_code == 200, r.text

        row = _nodes(app)[tp]

        assert row["sandboxed"] is True
        # 同一份响应里内置节点仍是 false（对照组：不是把所有节点都标成 true）
        assert _nodes(app)["ema"]["sandboxed"] is False
    finally:
        REGISTRY.pop(tp, None)   # 清理进程级 REGISTRY 的全局副作用
