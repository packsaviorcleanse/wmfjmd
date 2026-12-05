from pathlib import Path


def test_one_click_launcher_opens_agent_desk_without_forcing_offline():
    launcher = Path(__file__).resolve().parents[2] / "START_ALPHALOOM.cmd"
    text = launcher.read_text(encoding="utf-8")

    assert "#/live" in text
    assert "#/studio" not in text
    assert 'set "ALPHALOOM_OFFLINE=1"' not in text
