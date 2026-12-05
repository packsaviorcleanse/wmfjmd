from alphaloom.backtest.runner import compact_values
from alphaloom.graph.types import Stamped

def test_unstamps_and_passes_numbers():
    out = compact_values({"ema": {"value": Stamped(12.5, 1000)}})
    assert out == {"ema": {"value": 12.5}}

def test_strips_trace_keys_at_any_depth():
    sig = {"side": "long", "node_trace": {"kind": "pa", "payload": {"huge": "x" * 5000}},
           "pa_trace": {"old": 1}, "risk": {"checked": True, "parse": {"repairs": []}}}
    out = compact_values({"pa": {"signal": Stamped(sig, 1)}})
    assert out["pa"]["signal"] == {"side": "long", "risk": {"checked": True}}

def test_truncates_long_strings():
    out = compact_values({"n": {"text": "a" * 300}})
    v = out["n"]["text"]
    assert v.startswith("a" * 200) and v.endswith("…") and len(v) == 201

def test_lists_and_tuples_compact_elementwise():
    out = compact_values({"n": {"xs": [Stamped(1, 0), ("b" * 300,)]}})
    assert out["n"]["xs"][0] == 1
    assert out["n"]["xs"][1][0].endswith("…")
