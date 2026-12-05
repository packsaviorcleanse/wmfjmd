# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import glob, os, pytest
from alphaloom.graph.model import load_loom_file
from alphaloom.graph.compiler import compile_blueprint

_ROOT = os.path.join(os.path.dirname(__file__), "..", "..", "blueprints")
_FILES = sorted(glob.glob(os.path.join(_ROOT, "*.loom")))

@pytest.mark.parametrize("path", _FILES, ids=[os.path.basename(p) for p in _FILES])
def test_blueprint_has_no_param_invalid(path):
    r = compile_blueprint(load_loom_file(path))
    bad = [e for e in r.errors if e.code == "PARAM_INVALID"]
    assert not bad, f"{os.path.basename(path)}: {[e.message for e in bad]}"
