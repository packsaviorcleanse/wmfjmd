import json
import pytest
from alphaloom.graph.model import SCHEMA_VERSION, loads_loom, dumps_loom

_BASE = {"id": "t", "name": "t", "nodes": [], "edges": [], "meta": {}}

def _loom(**extra):
    return json.dumps({**_BASE, **extra})

def test_missing_version_treated_as_v1():
    bp = loads_loom(_loom())
    assert bp.id == "t"

def test_current_version_accepted():
    assert loads_loom(_loom(schema_version=1)).id == "t"

def test_newer_version_rejected_with_actionable_message():
    with pytest.raises(ValueError) as ei:
        loads_loom(_loom(schema_version=2))
    msg = str(ei.value)
    assert "schema_version" in msg and "2" in msg and str(SCHEMA_VERSION) in msg

@pytest.mark.parametrize("bad", ["x", True, 0, -1, 1.5])
def test_invalid_version_values_rejected(bad):
    with pytest.raises(ValueError):
        loads_loom(_loom(schema_version=bad))

def test_dumps_stamps_current_version_and_roundtrips():
    bp = loads_loom(_loom())
    out = dumps_loom(bp)
    assert json.loads(out)["schema_version"] == SCHEMA_VERSION
    assert loads_loom(out).id == "t"
