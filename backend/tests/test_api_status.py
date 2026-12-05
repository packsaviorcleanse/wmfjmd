"""/api/status — honest runtime-mode readout for the header.
offline (zero-quota replay) vs live (real endpoint) vs none (no LLM). The header
must reflect the ACTUAL backend, not a hardcoded label.

`copilot_model` is the per-purpose Copilot model override in effect right now
(env LLM_COPILOT_MODEL, live mode only — offline replay keys embed the model, so
an override there would miss every committed seed)."""
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.recording import RecordingLLMClient

REPO = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def _no_copilot_override(monkeypatch):
    """LLM_COPILOT_MODEL 是进程级 env，其他测试的 load_dotenv(backend/.env) 会把它
    灌进 os.environ 并残留——本文件的精确等值断言必须跑在"无覆写"的确定环境里。
    想要覆写的用例在函数体里自己 setenv（同一个 monkeypatch，后写生效）。"""
    monkeypatch.delenv("LLM_COPILOT_MODEL", raising=False)


def _app(tmp_path, llm_client):
    return create_app(
        db_path=tmp_path / "d.sqlite", runs_db=tmp_path / "r.sqlite",
        record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "ubp", frontend_dist=tmp_path / "nd",
        llm_client=llm_client)


def _rec(tmp_path, offline):
    def transport(_req):
        return {"choices": [{"message": {"content": "{}"}}]}
    return RecordingLLMClient(transport, tmp_path / "llm.sqlite",
                              model="astron-code-latest", offline=offline)


def test_status_offline_is_zero_quota(tmp_path):
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))
    r = c.get("/api/status")
    assert r.status_code == 200
    assert r.json() == {"llm_mode": "offline", "model": "astron-code-latest",
                        "copilot_model": None,
                        "llm_reachability": {
                            "state": "offline", "checked_at": None,
                            "error_type": None}}


def test_status_live_flags_real_endpoint(tmp_path):
    """offline=False → the header must say 'live' so a real run doesn't lie
    about being a zero-quota replay."""
    c = TestClient(_app(tmp_path, _rec(tmp_path, False)))
    status = c.get("/api/status").json()
    assert status["llm_mode"] == "live"
    assert status["llm_reachability"]["state"] == "unchecked"


def test_status_tracks_successful_and_failed_live_transport_attempts(tmp_path):
    live = _rec(tmp_path, False)
    c = TestClient(_app(tmp_path, live))
    live.chat([{"role": "user", "content": "reachable"}])
    assert c.get("/api/status").json()["llm_reachability"]["state"] == "reachable"

    def fail(_request):
        raise ConnectionError("network unavailable")
    failing = RecordingLLMClient(
        fail, tmp_path / "failed.sqlite", model="astron-code-latest", offline=False)
    failing_app = TestClient(_app(tmp_path, failing))
    with pytest.raises(ConnectionError):
        failing.chat([{"role": "user", "content": "unreachable"}])
    degraded = failing_app.get("/api/status").json()["llm_reachability"]
    assert degraded["state"] == "degraded"
    assert degraded["error_type"] == "ConnectionError"


def test_health_reports_core_readiness_and_request_id(tmp_path):
    SQLiteMarketData(tmp_path / "d.sqlite").close()
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))

    r = c.get("/api/health", headers={"X-Request-ID": "desk-check-1"})

    assert r.status_code == 200
    assert r.headers["X-Request-ID"] == "desk-check-1"
    assert r.json()["status"] == "ok"
    assert all(component["ok"] for name, component in
               r.json()["components"].items() if name != "llm")


def test_health_is_not_ready_when_market_store_is_missing(tmp_path):
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))

    r = c.get("/api/health", headers={"X-Request-ID": "bad id with spaces"})

    assert r.status_code == 503
    assert r.json()["components"]["market_store"]["ok"] is False
    assert r.headers["X-Request-ID"] != "bad id with spaces"
    assert len(r.headers["X-Request-ID"]) == 32


def test_runtime_mode_can_switch_to_none(tmp_path):
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))

    r = c.post("/api/runtime-mode", json={"mode": "none"})

    assert r.status_code == 200
    assert r.json() == {
        "llm_mode": "none", "model": None, "copilot_model": None,
        "llm_reachability": {
            "state": "not_configured", "checked_at": None,
            "error_type": None}}
    assert c.app.state.llm is None
    assert c.app.state.service.llm is None


def test_runtime_mode_can_switch_to_live_with_configured_client(tmp_path, monkeypatch):
    live = _rec(tmp_path, False)

    def build(_db, mode=None):
        assert mode == "live"
        return live

    monkeypatch.setattr("alphaloom.api.app._build_llm_client", build)
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))

    r = c.post("/api/runtime-mode", json={"mode": "live"})

    assert r.status_code == 200
    assert r.json() == {"llm_mode": "live", "model": "astron-code-latest",
                        "copilot_model": None,
                        "llm_reachability": {
                            "state": "unchecked", "checked_at": None,
                            "error_type": None}}
    assert c.app.state.llm is live
    assert c.app.state.service.llm is live


def test_runtime_mode_live_without_config_is_422_and_keeps_current(tmp_path, monkeypatch):
    current = _rec(tmp_path, True)

    def build(_db, mode=None):
        assert mode == "live"
        return None

    monkeypatch.setattr("alphaloom.api.app._build_llm_client", build)
    c = TestClient(_app(tmp_path, current))

    r = c.post("/api/runtime-mode", json={"mode": "live"})

    assert r.status_code == 422
    assert "LLM_BASE_URL" in r.text
    assert c.get("/api/status").json()["llm_mode"] == "offline"
    assert c.app.state.llm is current
    assert c.app.state.service.llm is current


def test_runtime_mode_live_error_reports_dotenv_paths(tmp_path, monkeypatch):
    for key in ("LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(
        "alphaloom.llm.client._dotenv_candidates",
        lambda dotenv_path: [tmp_path / ".env", tmp_path / "backend" / ".env"])
    current = _rec(tmp_path, True)
    c = TestClient(_app(tmp_path, current))

    r = c.post("/api/runtime-mode", json={"mode": "live"})

    assert r.status_code == 422
    assert "Checked dotenv paths" in r.text
    assert ".env" in r.text
    assert c.app.state.llm is current


def test_runtime_mode_can_switch_to_offline_even_after_live(tmp_path, monkeypatch):
    offline = _rec(tmp_path, True)

    def build(_db, mode=None):
        assert mode == "offline"
        return offline

    monkeypatch.setattr("alphaloom.api.app._build_llm_client", build)
    c = TestClient(_app(tmp_path, _rec(tmp_path, False)))

    r = c.post("/api/runtime-mode", json={"mode": "offline"})

    assert r.status_code == 200
    assert r.json()["llm_mode"] == "offline"
    assert c.app.state.service.llm is offline


# --------------------------------------------------------------------------- #
# copilot_model：per-purpose Copilot 模型覆写的诚实读数（Copilot upgrade Task 2）
# --------------------------------------------------------------------------- #
def test_status_reports_copilot_model_override_in_live_mode(tmp_path, monkeypatch):
    """live 客户端 + LLM_COPILOT_MODEL 设了 → status 报出真正生效的那个 id。"""
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    c = TestClient(_app(tmp_path, _rec(tmp_path, False)))

    body = c.get("/api/status").json()

    assert body["llm_mode"] == "live"
    assert body["model"] == "astron-code-latest"     # 引擎/节点仍用客户端 model
    assert body["copilot_model"] == "xopglm52"       # copilot 单独走覆写


def test_status_copilot_model_stays_null_offline_even_with_env_set(tmp_path, monkeypatch):
    """offline 回放的 replay key 嵌 model——覆写会让每条种子 miss，故离线必须不生效，
    status 也必须如实报 null（不能声称覆写在用）。"""
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))

    body = c.get("/api/status").json()

    assert body["llm_mode"] == "offline"
    assert body["copilot_model"] is None


def test_status_copilot_model_null_when_env_unset_in_live_mode(tmp_path):
    """没设 env → 无覆写（autouse fixture 已清掉 LLM_COPILOT_MODEL）。"""
    c = TestClient(_app(tmp_path, _rec(tmp_path, False)))
    assert c.get("/api/status").json()["copilot_model"] is None


def test_status_copilot_model_null_when_no_llm_client(tmp_path, monkeypatch):
    """llm_mode=none（无客户端）→ 没有"当前生效模型"可言，报 null。"""
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))

    body = c.post("/api/runtime-mode", json={"mode": "none"}).json()

    assert body["llm_mode"] == "none"
    assert body["copilot_model"] is None
    assert c.get("/api/status").json()["copilot_model"] is None


def test_runtime_mode_switch_to_live_starts_reporting_copilot_model(tmp_path, monkeypatch):
    """离线切 live 后 status 立刻改口（覆写按请求时的活动客户端解析，不是装配期定死）。"""
    monkeypatch.setenv("LLM_COPILOT_MODEL", "xopglm52")
    live = _rec(tmp_path, False)
    monkeypatch.setattr("alphaloom.api.app._build_llm_client",
                        lambda _db, mode=None: live)
    c = TestClient(_app(tmp_path, _rec(tmp_path, True)))
    assert c.get("/api/status").json()["copilot_model"] is None

    r = c.post("/api/runtime-mode", json={"mode": "live"})

    assert r.status_code == 200
    assert r.json()["copilot_model"] == "xopglm52"
    assert c.get("/api/status").json()["copilot_model"] == "xopglm52"
