from alphaloom.graph.types import ParamSpec, PinType, UNSET
from alphaloom.graph.model import NodeSpec
from alphaloom.nodes.registry import node, REGISTRY, create_instance, get_node_def

def _register_probe():
    if "probe_ps" in REGISTRY:
        return
    @node(type="probe_ps", category="test",
          inputs={}, outputs={"value": PinType.SERIES},
          params={"gain": ParamSpec(type=float, default=1.5), "bare": int},
          title={"zh": "探针", "en": "Probe"}, description={"en": "probe"}, icon="🧪")
    class _Probe:
        def setup(self, params):
            self.gain = float(params.get("gain", 9.9))   # fallback must lose to schema default
            self.bare = int(params.get("bare", 7))
        def on_bar(self, ctx, inputs):
            return {"value": self.gain}

def test_node_normalizes_bare_type_to_paramspec():
    _register_probe()
    d = get_node_def("probe_ps")
    assert isinstance(d.params["bare"], ParamSpec)
    assert d.params["bare"].type is int
    assert d.params["bare"].default is UNSET

def test_nodedef_carries_metadata():
    _register_probe()
    d = get_node_def("probe_ps")
    assert d.title == {"zh": "探针", "en": "Probe"}
    assert d.icon == "🧪"

def test_create_instance_merges_schema_default_over_setup_fallback():
    _register_probe()
    inst = create_instance(NodeSpec("n1", "probe_ps", {}))
    assert inst.gain == 1.5     # schema default won, not the setup() fallback 9.9

def test_create_instance_explicit_param_overrides_default():
    _register_probe()
    inst = create_instance(NodeSpec("n2", "probe_ps", {"gain": 3.0}))
    assert inst.gain == 3.0
