# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import sqlite3
import threading
import hashlib

import pytest
from alphaloom.llm.client import (LLMConfig, LLMConfigError, OFFLINE_DEFAULTS,
                                  openai_transport)
from alphaloom.llm.recording import RecordingLLMClient, ReplayMissError
from alphaloom.llm.retry import (RetryCancelled, finish_retry_cancellation,
                                 start_retry_cancellation, with_retry)
from alphaloom.sandbox.audit import AuditLog

def _fake_transport(canned):
    calls = []
    def send(req):
        calls.append(req); return canned
    send.calls = calls
    return send

def test_offline_config_defaults(monkeypatch):
    monkeypatch.setenv("ALPHALOOM_OFFLINE", "1")
    monkeypatch.delenv("LLM_MODEL", raising=False)
    cfg = LLMConfig.from_env(dotenv_path=None)
    assert cfg.model == OFFLINE_DEFAULTS["LLM_MODEL"]
    assert cfg.base_url == OFFLINE_DEFAULTS["LLM_BASE_URL"]

def test_forced_live_config_ignores_offline_env(monkeypatch, tmp_path):
    monkeypatch.setenv("ALPHALOOM_OFFLINE", "1")
    monkeypatch.setenv("LLM_BASE_URL", "https://spark.example/v1")
    monkeypatch.setenv("LLM_API_KEY", "secret")
    monkeypatch.setenv("LLM_MODEL", "astron-code-latest")

    cfg = LLMConfig.from_env(dotenv_path=tmp_path / "no.env", offline=False)

    assert cfg.base_url == "https://spark.example/v1"
    assert cfg.api_key == "secret"
    assert cfg.model == "astron-code-latest"

def test_live_config_loads_backend_dotenv_by_default(monkeypatch, tmp_path):
    for key in ("LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(tmp_path)
    env_dir = tmp_path / "backend"
    env_dir.mkdir()
    (env_dir / ".env").write_text(
        "LLM_BASE_URL=https://spark.example/v1\n"
        "LLM_API_KEY=test-key\n"
        "LLM_MODEL=astron-code-latest\n",
        encoding="utf-8")

    cfg = LLMConfig.from_env(offline=False)

    assert cfg.base_url == "https://spark.example/v1"
    assert cfg.api_key == "test-key"
    assert cfg.model == "astron-code-latest"

def test_live_config_can_reload_dotenv_over_blank_process_values(monkeypatch, tmp_path):
    monkeypatch.setenv("LLM_BASE_URL", "")
    monkeypatch.setenv("LLM_API_KEY", "")
    monkeypatch.setenv("LLM_MODEL", "")
    env = tmp_path / ".env"
    env.write_text(
        "LLM_BASE_URL=https://spark.example/v1\n"
        "LLM_API_KEY=test-key\n"
        "LLM_MODEL=astron-code-latest\n",
        encoding="utf-8")

    cfg = LLMConfig.from_env(dotenv_path=env, offline=False,
                             dotenv_override=True)

    assert cfg.base_url == "https://spark.example/v1"
    assert cfg.api_key == "test-key"
    assert cfg.model == "astron-code-latest"

def test_live_config_error_lists_missing_keys(monkeypatch, tmp_path):
    for key in ("LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"):
        monkeypatch.delenv(key, raising=False)

    with pytest.raises(LLMConfigError) as exc:
        LLMConfig.from_env(dotenv_path=tmp_path / "missing.env", offline=False)

    message = str(exc.value)
    assert "LLM_BASE_URL" in message
    assert "LLM_API_KEY" in message
    assert "LLM_MODEL" in message
    assert "missing.env" in message

def test_record_then_replay(tmp_path):
    canned = {"choices": [{"message": {"content": "hi"}}]}
    tr = _fake_transport(canned)
    c = RecordingLLMClient(tr, tmp_path / "llm.sqlite", model="m", offline=False)
    assert c.chat([{"role": "user", "content": "q"}]) == canned
    assert c.cache_misses == 1 and len(tr.calls) == 1
    assert c.chat([{"role": "user", "content": "q"}]) == canned
    assert c.cache_hits == 1 and len(tr.calls) == 1

def test_live_provider_reachability_is_unchecked_then_reachable(tmp_path):
    canned = {"choices": [{"message": {"content": "hi"}}]}
    c = RecordingLLMClient(
        _fake_transport(canned), tmp_path / "llm.sqlite", model="m", offline=False)
    assert c.provider_reachability() == {
        "state": "unchecked", "checked_at": None, "error_type": None}

    c.chat([{"role": "user", "content": "q"}])

    status = c.provider_reachability()
    assert status["state"] == "reachable"
    assert status["checked_at"]
    assert status["error_type"] is None

def test_live_provider_reachability_records_secret_free_failure(tmp_path):
    def fail(_request):
        raise RuntimeError("provider failed with secret payload")

    c = RecordingLLMClient(fail, tmp_path / "llm.sqlite", model="m", offline=False)
    with pytest.raises(RuntimeError):
        c.chat([{"role": "user", "content": "q"}])

    status = c.provider_reachability()
    assert status["state"] == "degraded"
    assert status["checked_at"]
    assert status["error_type"] == "RuntimeError"
    assert "secret" not in str(status)

def test_offline_miss_raises(tmp_path):
    c = RecordingLLMClient(_fake_transport({}), tmp_path / "llm.sqlite", model="m", offline=True)
    with pytest.raises(ReplayMissError):
        c.chat([{"role": "user", "content": "never"}])


def test_existing_offline_recording_is_opened_without_mutation(tmp_path):
    db = tmp_path / "llm.sqlite"
    live = RecordingLLMClient(
        _fake_transport({"ok": 1}), db, model="m", offline=False)
    live.chat([{"role": "user", "content": "recorded"}])
    live.close()
    before = hashlib.sha256(db.read_bytes()).hexdigest()

    replay = RecordingLLMClient(
        _fake_transport({}), db, model="m", offline=True)
    assert replay.chat([{"role": "user", "content": "recorded"}]) == {"ok": 1}
    replay.close()

    assert hashlib.sha256(db.read_bytes()).hexdigest() == before

def test_offline_miss_message_does_not_claim_a_record_mode(tmp_path):
    """诚实文案：这一层从来没有"record mode"这个开关——录制是 live 模式的副作用
    （offline=False 时每次 miss 打完 transport 就落库）。旧文案"re-run in record
    mode"指向一个不存在的东西，用户按它找不到任何可点的按钮。"""
    c = RecordingLLMClient(_fake_transport({}), tmp_path / "llm.sqlite", model="m", offline=True)
    with pytest.raises(ReplayMissError) as exc:
        c.chat([{"role": "user", "content": "never"}])
    message = str(exc.value).lower()
    assert "record mode" not in message
    assert "live" in message          # 真实出路：拿它去打 live 端点，自然就录下来了

def test_temperature_int_float_same_key(tmp_path):
    tr = _fake_transport({"ok": 1})
    c = RecordingLLMClient(tr, tmp_path / "llm.sqlite", model="m", offline=False)
    c.chat([{"role": "user", "content": "q"}], temperature=1)
    c.chat([{"role": "user", "content": "q"}], temperature=1.0)
    assert len(tr.calls) == 1 and c.cache_hits == 1


def test_retired_client_drains_existing_lease_before_close(tmp_path):
    tr = _fake_transport({"ok": 1})
    client = RecordingLLMClient(
        tr, tmp_path / "llm.sqlite", model="m", offline=False)

    client.acquire_lease()
    client.retire()
    assert client.chat([{"role": "user", "content": "leased"}]) == {"ok": 1}
    client.release_lease()

    with pytest.raises(RuntimeError, match="no longer accepting"):
        client.chat([{"role": "user", "content": "new work"}])


def test_openai_transport_has_one_bounded_retry_layer(monkeypatch):
    captured = {}

    class FakeOpenAI:
        def __init__(self, **kwargs):
            captured.update(kwargs)

    monkeypatch.setattr("openai.OpenAI", FakeOpenAI)
    openai_transport(LLMConfig(
        base_url="https://example.invalid/v1", api_key="secret", model="m"))

    assert captured["timeout"] == 60.0
    assert captured["max_retries"] == 0


def test_concurrent_identical_calls_share_one_transport_and_response(tmp_path):
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def transport(request):
        calls.append(request)
        entered.set()
        assert release.wait(timeout=2)
        return {"answer": f"response-{len(calls)}"}

    client = RecordingLLMClient(
        transport, tmp_path / "llm.sqlite", model="m", offline=False)
    results = []
    errors = []

    def invoke():
        try:
            results.append(client.chat(
                [{"role": "user", "content": "same"}]))
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=invoke) for _ in range(2)]
    threads[0].start()
    assert entered.wait(timeout=2)
    threads[1].start()
    release.set()
    for thread in threads:
        thread.join(timeout=2)

    assert not errors
    assert results == [{"answer": "response-1"}, {"answer": "response-1"}]
    assert len(calls) == 1
    assert client.cache_misses == 1
    assert client.cache_hits == 1


def test_singleflight_is_shared_by_clients_using_same_database(tmp_path):
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def transport(request):
        calls.append(request)
        entered.set()
        assert release.wait(timeout=2)
        return {"answer": "canonical"}

    db = tmp_path / "shared.sqlite"
    clients = [
        RecordingLLMClient(transport, db, model="m", offline=False),
        RecordingLLMClient(transport, db, model="m", offline=False),
    ]
    results = []
    threads = [threading.Thread(
        target=lambda client=client: results.append(
            client.chat([{"role": "user", "content": "same"}])))
        for client in clients]

    threads[0].start()
    assert entered.wait(timeout=2)
    threads[1].start()
    release.set()
    for thread in threads:
        thread.join(timeout=2)

    assert results == [{"answer": "canonical"}, {"answer": "canonical"}]
    assert len(calls) == 1
    with sqlite3.connect(db) as conn:
        assert conn.execute("SELECT COUNT(*) FROM llm_calls").fetchone()[0] == 1

def test_retry_backoff_on_rate_limit():
    waits = []; attempts = [0]
    def flaky(req):
        attempts[0] += 1
        if attempts[0] < 3:
            raise RuntimeError("HTTP 429 code 11210 busy")
        return {"ok": 1}
    assert with_retry(flaky, sleep=waits.append)({"x": 1}) == {"ok": 1}
    assert waits == [15.0, 30.0]


def test_retry_backoff_on_server_busy_503():
    # astron/MaaS 高负载 503 "system is busy"（code 10310）：走瞬时（耐心）阶梯，
    # 不是 generic 的 2/4——否则 3 次就放弃、回测被短暂繁忙搞崩（实测踩中）。
    waits = []; attempts = [0]
    def flaky(req):
        attempts[0] += 1
        if attempts[0] < 3:
            raise RuntimeError("Error code: 503 - {'code': 10310, "
                               "'message': 'The system is busy, please try again later.'}")
        return {"ok": 1}
    assert with_retry(flaky, sleep=waits.append)({"x": 1}) == {"ok": 1}
    assert waits == [15.0, 30.0]      # 瞬时阶梯，非 generic


def test_transient_retry_is_patient_but_bounded():
    # 一直繁忙 → 耗尽耐心阶梯（10 档）后仍抛，不永久挂。
    waits = []
    def always_busy(req):
        raise RuntimeError("Error code: 503 - system is busy (10310)")
    with pytest.raises(RuntimeError):
        with_retry(always_busy, sleep=waits.append)({"x": 1})
    assert len(waits) == 10           # TRANSIENT_WAITS 全部用完
    assert sum(waits) > 600           # 约 12 分钟的耐心


def test_generic_error_uses_short_ladder():
    # 非限流/非繁忙的真错误：短阶梯（2/4/8）后即抛，别为 bug 久等。
    waits = []
    def boom(req):
        raise RuntimeError("some real bug: KeyError foo")
    with pytest.raises(RuntimeError):
        with_retry(boom, sleep=waits.append)({"x": 1})
    assert waits == [2.0, 4.0, 8.0]


def test_retry_wait_honors_worker_cancellation():
    stopped = False
    attempts = 0

    def flaky(_request):
        nonlocal attempts
        attempts += 1
        raise RuntimeError("HTTP 429 code 11210 busy")

    def stop_during_wait(_seconds):
        nonlocal stopped
        stopped = True

    token = start_retry_cancellation(lambda: stopped)
    try:
        with pytest.raises(RetryCancelled):
            with_retry(flaky, sleep=stop_during_wait)({"x": 1})
    finally:
        finish_retry_cancellation(token)

    assert attempts == 1

def test_audit_log():
    log = AuditLog()
    log.record(tool="llm_chat", params={"node": "analyst"}, note="ok")
    assert log.as_dicts()[0]["tool"] == "llm_chat"
