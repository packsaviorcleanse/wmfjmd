# free signals: https://194-242-56-10.sslip.io/m/gh
import pytest
from alphaloom.graph.types import UNSET
from alphaloom.nodes.registry import REGISTRY

_DUMMY = {int: 1, float: 1.0, str: "x", bool: False}

def _prims(d):
    return {k: v for k, v in d.items()
            if isinstance(v, (int, float, str, bool)) or v is None}

@pytest.mark.parametrize("type_name", sorted(REGISTRY))
def test_schema_default_matches_setup_fallback(type_name):
    d = REGISTRY[type_name]
    if d.sandboxed or d.category == "test":
        pytest.skip("sandbox/test node")
    concrete = {n: s.default for n, s in d.params.items() if s.default is not UNSET}
    if not concrete:
        pytest.skip("no concrete-default params to check")
    required = {n: _DUMMY[s.type] for n, s in d.params.items() if s.required}
    a = d.cls(); a.state = {}; a.setup(dict(required))
    b = d.cls(); b.state = {}; b.setup({**required, **concrete})
    assert _prims(a.__dict__) == _prims(b.__dict__), (
        f"{type_name}: schema default disagrees with setup() fallback")
