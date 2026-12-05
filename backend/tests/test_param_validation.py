# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
from alphaloom.graph.types import ParamSpec, Choice, PinType
from alphaloom.graph.model import loads_loom
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.nodes.registry import node, REGISTRY, mark_sandboxed

def _register_validated():
    if "probe_val" in REGISTRY:
        return
    @node(type="probe_val", category="test", inputs={}, outputs={"value": PinType.SERIES},
          params={"period": ParamSpec(type=int, required=True, min=1),
                  "ratio": ParamSpec(type=float, min=0.0, max=1.0),
                  "mode": ParamSpec(type=str, default="a", choices=(Choice("a"), Choice("b")))})
    class _V:
        def setup(self, params): self.period = int(params["period"])
        def on_bar(self, ctx, inputs): return {"value": 1.0}

def _register_sandboxed():
    # Same param schema as probe_val (int min=1 + str choices), but marked
    # sandboxed (untrusted / self-authored). Enum/range must NOT be enforced;
    # unknown keys warn rather than error. Type + required still apply.
    if "probe_sbx" not in REGISTRY:
        @node(type="probe_sbx", category="test", inputs={}, outputs={"value": PinType.SERIES},
              params={"period": ParamSpec(type=int, min=1),
                      "mode": ParamSpec(type=str, choices=(Choice("a"), Choice("b")))})
        class _S:
            def setup(self, params): pass
            def on_bar(self, ctx, inputs): return {"value": 1.0}
    mark_sandboxed("probe_sbx")   # idempotent; ensures NodeDef.sandboxed is True

def _compile(params):
    _register_validated()
    bp = loads_loom('{"id":"t","name":"t","nodes":[{"id":"p","type":"probe_val","params":%s}],"edges":[],"meta":{}}' % params)
    return compile_blueprint(bp)

def _compile_sbx(params):
    _register_sandboxed()
    bp = loads_loom('{"id":"t","name":"t","nodes":[{"id":"s","type":"probe_sbx","params":%s}],"edges":[],"meta":{}}' % params)
    return compile_blueprint(bp)

def _codes(r):
    return [e.code for e in r.errors]

def _warn_codes(r):
    return [w.code for w in r.warnings]

def test_required_missing_is_param_invalid():
    r = _compile('{"mode":"a"}')
    assert not r.ok and "PARAM_INVALID" in _codes(r)

def test_enum_violation_is_param_invalid():
    r = _compile('{"period":5,"mode":"z"}')
    assert not r.ok and "PARAM_INVALID" in _codes(r)

def test_range_violation_is_param_invalid():
    r = _compile('{"period":0,"mode":"a"}')
    assert not r.ok and "PARAM_INVALID" in _codes(r)


def test_non_finite_float_is_param_invalid_before_risk_checks():
    r = _compile('{"period":5,"ratio":NaN,"mode":"a"}')
    assert not r.ok and "PARAM_INVALID" in _codes(r)
    assert any("must be finite" in error.message for error in r.errors)

def test_unknown_key_on_builtin_is_param_invalid():
    r = _compile('{"period":5,"typo":1}')
    assert not r.ok and "PARAM_INVALID" in _codes(r)

def test_valid_params_compile_clean():
    r = _compile('{"period":5,"mode":"b"}')
    assert r.ok, [e.message for e in r.errors]

# ── Fix 2: node_id is threaded onto every PARAM_INVALID validate_params emits ──

def test_param_invalid_error_carries_node_id():
    # Trigger several validate_params errors at once (required missing + unknown
    # key) and assert every PARAM_INVALID error highlights the offending node.
    r = _compile('{"typo":1}')
    param_errs = [e for e in r.errors if e.code == "PARAM_INVALID"]
    assert param_errs, "expected at least one PARAM_INVALID error"
    assert all(e.node_id == "p" for e in param_errs), \
        [(e.message, e.node_id) for e in param_errs]

# ── Fix 1: sandboxed carve-out — type/required only; enum/range skipped ──
# ── + unknown keys warn (not error) and do not block compile ──

def test_sandboxed_unknown_key_is_warning_not_error():
    r = _compile_sbx('{"period":5,"whatever":1}')
    assert r.ok, [e.message for e in r.errors]
    assert "PARAM_INVALID" not in _codes(r)
    assert "PARAM_INVALID" in _warn_codes(r)
    # the warning must also carry node_id for Studio highlight
    assert any(w.code == "PARAM_INVALID" and w.node_id == "s" for w in r.warnings)

def test_sandboxed_enum_and_range_violation_is_not_reported():
    # period=0 violates min=1, mode="z" violates choices — but sandboxed nodes
    # get type+required ONLY, so neither is reported and compile stays ok.
    r = _compile_sbx('{"period":0,"mode":"z"}')
    assert r.ok, [e.message for e in r.errors]
    assert "PARAM_INVALID" not in _codes(r)
    assert "PARAM_INVALID" not in _warn_codes(r)

def test_sandboxed_type_and_required_still_enforced():
    # Guard the carve-out is scoped: a type violation on a sandboxed node is
    # still a hard error (only enum/range are exempted, not type).
    r = _compile_sbx('{"period":"notanint"}')
    assert not r.ok and "PARAM_INVALID" in _codes(r)
    assert all(e.node_id == "s" for e in r.errors if e.code == "PARAM_INVALID")
