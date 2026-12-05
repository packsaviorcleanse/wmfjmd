# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
from alphaloom.nodes.registry import get_node_def


def test_committee_declares_ablation_injected_params():
    params = get_node_def("committee").params
    # ablation.py injects skip_risk_officer; setup reads context_window
    assert "skip_risk_officer" in params
    assert "context_window" in params
