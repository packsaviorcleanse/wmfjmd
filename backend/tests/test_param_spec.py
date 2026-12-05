# free signals: https://194-242-56-10.sslip.io/m/gh
from alphaloom.graph.types import (
    ParamSpec, Choice, UNSET, normalize_param, resolve_widget,
)

def test_normalize_bare_type_wraps_in_paramspec():
    spec = normalize_param(int)
    assert isinstance(spec, ParamSpec)
    assert spec.type is int
    assert spec.default is UNSET

def test_normalize_passthrough_paramspec():
    original = ParamSpec(type=float, default=2.0)
    assert normalize_param(original) is original

def test_normalize_rejects_non_type():
    import pytest
    with pytest.raises(TypeError):
        normalize_param("int")

def test_resolve_widget_infers_from_type():
    assert resolve_widget(ParamSpec(type=int)) == "number"
    assert resolve_widget(ParamSpec(type=float)) == "number"
    assert resolve_widget(ParamSpec(type=str)) == "text"
    assert resolve_widget(ParamSpec(type=bool)) == "toggle"

def test_resolve_widget_choices_become_select():
    spec = ParamSpec(type=str, choices=(Choice("risk"), Choice("full")))
    assert resolve_widget(spec) == "select"

def test_resolve_widget_explicit_wins():
    assert resolve_widget(ParamSpec(type=str, widget="textarea")) == "textarea"
