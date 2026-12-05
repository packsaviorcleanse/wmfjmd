# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
# backend/tests/test_ws_wire_safety.py
"""WS wire-safety fallback encoder (final-review Item 1).

`bar`/`paused` events' `values` field is sanitize()d (inf/nan -> None) but
sanitize() does not guarantee JSON-native leaves -- numpy scalars, Decimal,
bytes, set, ... all pass through untouched. Before this fix the WS drain
loops in app.py called plain `await ws.send_json(ev)`, which does
`json.dumps(data)` under the hood with no `default=`; a non-serializable
leaf raises TypeError, escapes the drain loop (it's not a
WebSocketDisconnect, so the loop's except clause doesn't catch it), and
kills the client's socket mid-run.

The fix makes the WS layer the chokepoint: both drain loops now do
`await ws.send_text(json.dumps(ev, default=repr, ensure_ascii=False))`.
This module pins the encoding contract that fix relies on -- json.dumps
with default=repr must swallow any exotic leaf that sanitize() lets
through, degrading it to its repr() instead of raising.
"""
import json
from alphaloom.api.serialize import sanitize

def test_encoding_survives_a_non_json_native_leaf():
    exotic = {1, 2}   # a bare set: not touched by sanitize(), not JSON-native
    payload = sanitize({"n": {"x": exotic}})
    assert payload["n"]["x"] is exotic          # confirms sanitize() really is a no-op here

    # plain json.dumps (== old ws.send_json behavior) raises on the bare set
    try:
        json.dumps(payload)
        raised = False
    except TypeError:
        raised = True
    assert raised, "test fixture assumption broken: set should not be json-native"

    # the fallback encoder must not raise, and must carry the repr over the wire
    out = json.dumps(payload, default=repr)
    assert repr(exotic) in out
    assert json.loads(out)["n"]["x"] == repr(exotic)

def test_encoding_still_sanitizes_inf_nan_alongside_exotic_leaves():
    payload = sanitize({"a": float("nan"), "b": float("inf"), "c": {1, 2}})
    out = json.dumps(payload, default=repr)
    parsed = json.loads(out)
    assert parsed["a"] is None and parsed["b"] is None      # unchanged sanitize() behavior
    assert parsed["c"] == repr({1, 2})                      # exotic leaf survives as repr
