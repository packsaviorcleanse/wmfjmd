"""Eval/Evolve API 端点测试（D4-T6）—— /api/eval/* + /api/evolve。

全程零配额：LLM 蓝图用注入的 offline-safe scripted fake LLM（纯本地函数、无 socket，
`offline=True` 使配额守门放行）；确定性蓝图（ema_cross）回测本身零 LLM。

覆盖每端点 happy path + 错误路径：
- /api/eval/fidelity：从已完成 run 取 fills+candles 重放；run 不存在 404 / 未完成 409
- /api/eval/leaderboard：三基线 + 可选蓝图；含 LLM 蓝图但非 offline → 409 守门
- /api/eval/ablation：三臂图手术；含 LLM 蓝图非 offline → 409；offline 空录制 miss → 4xx 干净
- /api/evolve：谱系树；规模超限 → 422；含 LLM 蓝图非 offline → 409
- JSON 安全（inf 不泄漏）；蓝图不存在/不可编译 → 422
"""
import json
import time
import uuid
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  触发全部内置节点注册
from alphaloom.api.app import create_app
from alphaloom.data.sqlite_source import SQLiteMarketData
from alphaloom.llm.client import OFFLINE_DEFAULTS
from tests.fixtures.synth import gen_candles

REPO = Path(__file__).resolve().parents[2]


def _recording_count(path: Path) -> int:
    if not path.exists():
        return 0
    import sqlite3
    try:
        with sqlite3.connect(path) as conn:
            return int(conn.execute("SELECT COUNT(*) FROM llm_calls").fetchone()[0])
    except sqlite3.Error:
        return 0


_SEED_RECORDING_DB = REPO / "data" / "demo_llm_calls.sqlite"
_HAS_SEED_RECORDINGS = _recording_count(_SEED_RECORDING_DB) > 0
_SEED_MODEL = OFFLINE_DEFAULTS["LLM_MODEL"]


# --------------------------------------------------------------------------- #
# offline-safe scripted fake LLM（纯本地——零 socket、零配额；offline=True 使守门放行）
# --------------------------------------------------------------------------- #
def _wrap(content: str) -> dict:
    return {"choices": [{"message": {"role": "assistant", "content": content}}]}


def _try_json(text):
    try:
        return json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return None


class OfflineCommitteeLLM:
    """委员会三角色的确定性 fake LLM（消融端点用）。offline=True → 配额守门放行。

    策略师追动能（close>_HOT 看涨）；风控官在过热区 veto；主席尊重 veto/否则跟随。
    role_calls 计数供零配额自证（other==0 = 全部本地路由，无请求可能触网）。
    """

    offline = True   # 配额守门：本地剧本 = 零配额 = 视同 offline 安全

    _HOT = 101.5

    def __init__(self):
        self.role_calls = {"strategist": 0, "risk": 0, "chair": 0, "other": 0}

    def chat(self, messages, tools=None, temperature=0.2, **params):
        system = next((str(m.get("content", "")) for m in messages
                       if m.get("role") == "system"), "").lower()
        user_objs = [o for o in (_try_json(m.get("content", "")) for m in messages
                                 if m.get("role") == "user") if isinstance(o, dict)]

        def _market():
            for o in user_objs:
                if isinstance(o.get("market"), dict):
                    return o["market"]
                if "close" in o:
                    return o
            return {}

        def _part(key):
            for o in user_objs:
                if isinstance(o.get(key), dict):
                    return o[key]
            return {}

        close = float(_market().get("close", 0.0) or 0.0)
        if "committee's strategist" in system:
            self.role_calls["strategist"] += 1
            if close > self._HOT:
                return _wrap(json.dumps({"side": "long", "rationale": "momentum",
                                         "confidence": 0.9}))
            return _wrap(json.dumps({"side": "hold", "rationale": "no edge",
                                     "confidence": 0.4}))
        if "committee's risk officer" in system:
            self.role_calls["risk"] += 1
            strat = _part("strategist")
            if strat.get("side") in ("long", "short") and close > self._HOT:
                return _wrap(json.dumps({"veto": True, "concern": "bubble risk",
                                         "confidence": 0.2}))
            return _wrap(json.dumps({"veto": False, "concern": "ok", "confidence": 0.7}))
        if "committee chair" in system:
            self.role_calls["chair"] += 1
            strat, risk = _part("strategist"), _part("risk_officer")
            if bool(risk.get("veto")):
                return _wrap(json.dumps({"side": "hold", "rationale": "defer to veto",
                                         "confidence": 0.1}))
            side = strat.get("side", "hold")
            conf = float(strat.get("confidence", 0.5) or 0.5)
            return _wrap(json.dumps({"side": side, "rationale": f"follow {side}",
                                     "confidence": round(conf * 0.9, 3)}))
        self.role_calls["other"] += 1
        return _wrap(json.dumps({"side": "hold", "rationale": "unknown",
                                 "confidence": 0.0}))


class OfflineMutationLLM:
    """进化变异算子的确定性 fake LLM（进化端点用）。offline=True → 守门放行。

    只做参数变异（ema_fast.period 微调）——零结构风险，编译恒过。剧本循环取用
    （evolve 每孩子 ≤1 chat）。calls 计数供零配额自证。
    """

    offline = True

    def __init__(self, periods=(8, 20, 10, 34)):
        self.periods = list(periods)
        self.calls = 0

    def chat(self, messages, tools=None, temperature=0.2, **params):
        self.calls += 1
        p = self.periods[(self.calls - 1) % len(self.periods)]
        return _wrap(json.dumps({"summary": f"tune fast ema to {p}",
                                 "set_params": {"ema_fast": {"period": p}}}))


class LiveLikeLLM:
    """模拟"非 offline 的真实 LLM 客户端"——offline=False → 配额守门必须拒绝。

    chat 被调用即 AssertionError：守门若失灵放它进来跑 LLM 蓝图就会烧真配额，
    此断言正是"守门真的拦住了"的自证（端点该在调 chat 前就 409）。
    """

    offline = False

    def chat(self, *a, **k):
        raise AssertionError("live LLM must never be invoked by an eval endpoint "
                             "(quota gate should have returned 409 first)")


# --------------------------------------------------------------------------- #
# 蓝图夹具
# --------------------------------------------------------------------------- #
def _ema_loom():
    return json.loads((REPO / "blueprints" / "ema_cross.loom").read_text(encoding="utf-8"))


def _committee_loom():
    """镜像 headline 委员会结构的小蓝图（feed→atr→committee→sizer→risk→exec）。
    含 committee（LLM 节点）——消融端点的 no_risk_officer 臂目标。"""
    return {
        "id": "abl_api_v1", "name": "ablation-api-bp",
        "nodes": [
            {"id": "feed", "type": "candle_feed",
             "params": {"inst": "TEST", "bar": "1m"}},
            {"id": "atr", "type": "atr", "params": {"period": 14}},
            {"id": "committee", "type": "committee", "params": {"atr_mult": 2.0}},
            {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.05}},
            {"id": "risk", "type": "risk_gate",
             "params": {"max_qty": 100000.0, "require_stop": True}},
            {"id": "exec", "type": "execute_order", "params": {}},
        ],
        "edges": [
            {"from": "feed.out", "to": "atr.candle"},
            {"from": "feed.out", "to": "committee.candle"},
            {"from": "atr.value", "to": "committee.atr"},
            {"from": "committee.signal", "to": "sizer.signal"},
            {"from": "feed.out", "to": "sizer.candle"},
            {"from": "sizer.sized", "to": "risk.signal"},
            {"from": "risk.stamped", "to": "exec.signal"},
        ],
        "meta": {},
    }


def _crash_candles():
    """横盘→冲过热区→暴跌→横盘：过热区风控官 veto（护栏正价值剧本）。"""
    def _bar(i, o, c, spread=1.0):
        return {"ts": i * 60_000, "open": round(o, 6),
                "high": round(max(o, c) + spread, 6),
                "low": round(min(o, c) - spread, 6),
                "close": round(c, 6), "volume": 1.0}
    closes = [100 + 0.2 * ((i % 3) - 1) for i in range(20)]
    closes += [103.0, 103.0]
    closes += [103.0 - 6.0 * k for k in range(1, 10)]
    closes += [49.0] * 15
    out, prev = [], closes[0]
    for i, c in enumerate(closes):
        out.append(_bar(i, prev, c))
        prev = c
    return out


# --------------------------------------------------------------------------- #
# App 夹具
# --------------------------------------------------------------------------- #
def _make_app(tmp_path, *, llm_client=None, candles=None, inst="BTC-USDT-SWAP"):
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    if candles is None:
        up = gen_candles(200, seed=11, trend=0.002)
        down = gen_candles(150, seed=12, trend=-0.002,
                           start_ts=up[-1]["ts"] + 60_000,
                           start_price=up[-1]["close"])
        candles = up + down
    db.insert_candles(inst, "1m", candles)
    db.close()
    app = create_app(
        db_path=tmp_path / "demo.sqlite", runs_db=tmp_path / "runs.sqlite",
        record_dir=tmp_path, blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=tmp_path / "user_bp", frontend_dist=tmp_path / "no_dist",
        llm_client=llm_client)
    return TestClient(app)


def _await_run(client, run_id, timeout_s=15):
    for _ in range(int(timeout_s / 0.1)):
        row = client.get(f"/api/runs/{run_id}").json()
        if row["status"] != "running":
            return row
        time.sleep(0.1)
    raise AssertionError("run did not finish")


def _complete_ema_run(client, inst="BTC-USDT-SWAP"):
    """跑一个 ema_cross run 到 completed，返回 run_id（fidelity 端点的输入）。"""
    r = client.post("/api/runs", json={"blueprint": _ema_loom(), "inst": inst,
                                       "bar": "1m", "playback_ms": 0})
    assert r.status_code == 200, r.text
    run_id = r.json()["run_id"]
    row = _await_run(client, run_id)
    assert row["status"] == "completed", row.get("error")
    return run_id


# =========================================================================== #
# /api/eval/fidelity
# =========================================================================== #
def test_fidelity_happy_path_from_completed_run(tmp_path):
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/fidelity", json={"run_id": run_id})
    assert r.status_code == 200, r.text
    body = r.json()
    # LadderReport.to_dict 形状：四档 + optimism_gap
    assert [lv["level"] for lv in body["levels"]] == ["L0", "L1", "L2", "L3"]
    assert "optimism_gap" in body
    # 单调性契约（测谎仪心脏）：net_pnl L0 ≥ L1 ≥ L2 ≥ L3
    pnl = {lv["level"]: lv["net_pnl"] for lv in body["levels"]}
    assert pnl["L0"] >= pnl["L1"] >= pnl["L2"] >= pnl["L3"] - 1e-6
    assert body["optimism_gap"] == pytest.approx(pnl["L0"] - pnl["L3"])
    # JSON 安全：无 Infinity 泄漏（profit_factor inf → None）
    assert "Infinity" not in json.dumps(body)


def test_fidelity_unknown_run_404(tmp_path):
    client = _make_app(tmp_path)
    r = client.post("/api/eval/fidelity", json={"run_id": "does-not-exist"})
    assert r.status_code == 404


def test_fidelity_unfinished_run_409(tmp_path):
    """未完成的 run（running）→ 409：没有可重放的成交序列。直接向 RunsStore 插入
    一条 running 记录以精确命中 409 路径（编译失败在 /api/runs 就 422 拿不到 run）。"""
    client = _make_app(tmp_path)
    store = client.app.state.store
    store.create("stuck-running", "ema_cross_v1", "{}",
                 json.dumps({"inst": "BTC-USDT-SWAP", "bar": "1m"}), 0)
    r = client.post("/api/eval/fidelity", json={"run_id": "stuck-running"})
    assert r.status_code == 409, r.text
    assert "completed" in r.text.lower() or "running" in r.text.lower()


def test_fidelity_halted_run_with_report_is_eligible(tmp_path):
    """halted（kill-switch）run 带有完整已录成交序列——正是最需要测谎仪的 run。
    证据闸门（非 status 闸门）：有 report_json 即可重放。跑一个真实 run 到
    completed 后把状态翻成 halted（set_status 的 COALESCE 保留 report_json），
    等价于 kill-switch 中途触发但完整报告已落库的现场。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    client.app.state.store.set_status(run_id, "halted")
    r = client.post("/api/eval/fidelity", json={"run_id": run_id})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [lv["level"] for lv in body["levels"]] == ["L0", "L1", "L2", "L3"]
    pnl = {lv["level"]: lv["net_pnl"] for lv in body["levels"]}
    assert pnl["L0"] >= pnl["L1"] >= pnl["L2"] >= pnl["L3"] - 1e-6


def test_fidelity_stopped_run_with_report_is_eligible(tmp_path):
    """用户中途 stop 的 run（部分窗口 + 已录报告）同样阶梯可用（Fix 3 落 'stopped'
    后与本证据闸门配合的预期路径）。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    client.app.state.store.set_status(run_id, "stopped")
    r = client.post("/api/eval/fidelity", json={"run_id": run_id})
    assert r.status_code == 200, r.text
    body = r.json()
    assert [lv["level"] for lv in body["levels"]] == ["L0", "L1", "L2", "L3"]
    pnl = {lv["level"]: lv["net_pnl"] for lv in body["levels"]}
    assert pnl["L0"] >= pnl["L1"] >= pnl["L2"] >= pnl["L3"] - 1e-6


def test_fidelity_report_less_run_409_names_status(tmp_path):
    """无 report_json 的行（running/failed/interrupted）仍 409，且 detail 点名
    实际 status——用户能看懂为什么这个 run 不能上阶梯。"""
    client = _make_app(tmp_path)
    store = client.app.state.store
    store.create("still-running", "ema_cross_v1", "{}",
                 json.dumps({"inst": "BTC-USDT-SWAP", "bar": "1m"}), 0)
    r = client.post("/api/eval/fidelity", json={"run_id": "still-running"})
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert "running" in detail
    assert "no recorded report" in detail


# =========================================================================== #
# /api/eval/leaderboard
# =========================================================================== #
def test_leaderboard_three_baselines_plus_optional_blueprint(tmp_path):
    client = _make_app(tmp_path)
    body = {"inst": "BTC-USDT-SWAP", "bar": "1m",
            "blueprint": _ema_loom(), "blueprint_name": "my_ema"}
    r = client.post("/api/eval/leaderboard", json=body)
    assert r.status_code == 200, r.text
    board = r.json()
    names = {row["name"] for row in board["rows"]}
    assert {"baseline_buy_hold", "baseline_ema_default",
            "baseline_random", "my_ema"} <= names
    # 已按 return_pct 降序
    rets = [row["return_pct"] for row in board["rows"]]
    assert rets == sorted(rets, reverse=True)
    assert "Infinity" not in json.dumps(board)


def test_leaderboard_baselines_only_no_blueprint(tmp_path):
    client = _make_app(tmp_path)
    r = client.post("/api/eval/leaderboard",
                    json={"inst": "BTC-USDT-SWAP", "bar": "1m"})
    assert r.status_code == 200, r.text
    names = {row["name"] for row in r.json()["rows"]}
    assert names == {"baseline_buy_hold", "baseline_ema_default", "baseline_random"}


def test_leaderboard_with_valid_window_reports_generalization_gap(tmp_path):
    client = _make_app(tmp_path)
    body = {"inst": "BTC-USDT-SWAP", "bar": "1m",
            "start_ms": 0, "end_ms": 199 * 60_000,
            "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
            "blueprint": _ema_loom(), "blueprint_name": "my_ema"}
    r = client.post("/api/eval/leaderboard", json=body)
    assert r.status_code == 200, r.text
    rows = {row["name"]: row for row in r.json()["rows"]}
    # 有验证窗 → generalization_gap 非 None、in_sample_only False
    assert rows["my_ema"]["generalization_gap"] is not None
    assert rows["my_ema"]["in_sample_only"] is False


def test_leaderboard_llm_blueprint_without_offline_gated_409(tmp_path):
    """含 LLM 节点的蓝图 + 非 offline 客户端 → 409 守门（不烧真配额）。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    body = {"inst": "TEST", "bar": "1m", "blueprint": _committee_loom(),
            "blueprint_name": "committee_bp"}
    r = client.post("/api/eval/leaderboard", json=body)
    assert r.status_code == 409, r.text
    assert "offline" in r.text.lower() or "llm" in r.text.lower()


def test_leaderboard_bad_blueprint_422(tmp_path):
    client = _make_app(tmp_path)
    r = client.post("/api/eval/leaderboard",
                    json={"inst": "BTC-USDT-SWAP", "bar": "1m",
                          "blueprint": {"garbage": True}})
    assert r.status_code == 422, r.text


def test_leaderboard_offline_replay_miss_is_clean_422_not_500(tmp_path):
    """可选蓝图含 LLM + offline 真实 RecordingLLMClient + 空录制库：任意窗口的
    委员会调用必 miss——端点须与 ablation/evolve 同款翻译成 422
    {"error":"replay_miss",...}，不是未捕获的 500 栈（前端默认点一下就炸）。"""
    from alphaloom.llm.recording import RecordingLLMClient

    def _junk_transport(request):
        return _wrap("{}")  # 不该被调用（offline）

    llm = RecordingLLMClient(_junk_transport, tmp_path / f"empty_{uuid.uuid4().hex}.sqlite",
                             model="test-model", offline=True)
    client = _make_app(tmp_path, llm_client=llm, inst="TEST",
                       candles=_crash_candles())
    body = {"inst": "TEST", "bar": "1m", "blueprint": _committee_loom(),
            "blueprint_name": "committee_bp"}
    r = client.post("/api/eval/leaderboard", json=body)
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "replay_miss"
    assert "replay" in detail["message"].lower() or "record" in detail["message"].lower()


def test_leaderboard_rows_carry_equity_curve_and_fills_count(tmp_path):
    """行证据（missing-UI B）：每行携带排序窗报告自己的完整权益曲线与成交笔数。
    既有字段不变（排序/指标断言由上面的测试锁定），这里锁新增证据列。"""
    client = _make_app(tmp_path)
    body = {"inst": "BTC-USDT-SWAP", "bar": "1m",
            "blueprint": _ema_loom(), "blueprint_name": "my_ema"}
    r = client.post("/api/eval/leaderboard", json=body)
    assert r.status_code == 200, r.text
    rows = r.json()["rows"]
    for row in rows:
        assert "equity_curve" in row and "fills_count" in row, row["name"]
        assert isinstance(row["fills_count"], int) and row["fills_count"] >= 0
        if row["num_trades"] > 0:              # 真交易过的行必须有非空曲线
            assert len(row["equity_curve"]) > 0, row["name"]
    # buy_hold 必然交易（入场+结算两腿），曲线长度 = 窗口棒数（350 根合成数据）
    bh = next(row for row in rows if row["name"] == "baseline_buy_hold")
    assert bh["fills_count"] == 2
    assert len(bh["equity_curve"]) == 350
    assert "Infinity" not in json.dumps(rows)


# --------------------------------------------------------------------------- #
# /api/eval/leaderboard —— 已落库 run 自己的报告当一行（owner 裁决 E / 审计 id42 A）
#
# 修的是"被评估的那个 run 不在排行榜上"：此前榜上只有三基线 +（可选）一张蓝图的
# **重跑**，而重跑是另一个 run（另一个 run_id、无分割配对、无成交记录），LLM 蓝图
# 还会撞 409/回放 miss 根本跑不成。现在可以把 run R 自己的落库报告直接放上一行。
# 代价（如实标注而非隐藏）：这一行不是当下重算的 → 行上带 from_stored_run 溯源标；
# 坐标/经济学可精确检出不符时 422 拒绝，绝不悄悄混排出一个假排名。
# --------------------------------------------------------------------------- #
def _stored_body(run_id, **kw):
    body = {"inst": "BTC-USDT-SWAP", "bar": "1m", "stored_run_id": run_id}
    body.update(kw)
    return body


def test_leaderboard_admits_the_selected_runs_stored_report_as_a_row(tmp_path):
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    stored = client.get(f"/api/runs/{run_id}").json()["report"]

    r = client.post("/api/eval/leaderboard", json=_stored_body(run_id))
    assert r.status_code == 200, r.text
    rows = {row["name"]: row for row in r.json()["rows"]}
    assert len(rows) == 4                      # 三基线 + 这一行，且没跑第四次回测
    row = rows[f"run {run_id}"]                # 无 label → 默认行名
    assert row["from_stored_run"] == run_id    # 溯源标
    assert row["from_stored_valid_run"] is None
    assert row["kind"] == "blueprint"
    # 行数字**逐字**取自那份落库报告（不是重算的近似）
    assert row["return_pct"] == stored["summary"]["return_pct"]
    assert row["net_pnl"] == stored["summary"]["net_pnl"]
    assert row["num_trades"] == stored["summary"]["num_trades"]
    assert row["fills_count"] == len(stored["fills"])
    assert row["in_sample_only"] is True       # 本榜无验证窗
    # 基线行仍是现算的：溯源标为 None → 两类行在载荷里可区分
    assert rows["baseline_buy_hold"]["from_stored_run"] is None
    assert "Infinity" not in json.dumps(r.json())


def test_leaderboard_stored_row_is_distinguishable_from_the_recomputed_one(tmp_path):
    """同一张蓝图同时以"重跑"和"取自旧 run"上榜：数字一致（本次没改引擎），
    但只有后者带 from_stored_run——一个诚实缺口不许换成一个更隐蔽的。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/leaderboard",
                    json=_stored_body(run_id, blueprint=_ema_loom(),
                                      blueprint_name="recomputed_ema"))
    assert r.status_code == 200, r.text
    rows = {row["name"]: row for row in r.json()["rows"]}
    assert len(rows) == 5
    computed, stored = rows["recomputed_ema"], rows[f"run {run_id}"]
    assert computed["from_stored_run"] is None
    assert stored["from_stored_run"] == run_id
    assert stored["return_pct"] == pytest.approx(computed["return_pct"])


def test_leaderboard_stored_row_uses_the_runs_label_when_set(tmp_path):
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    assert client.post(f"/api/runs/{run_id}/label",
                       json={"label": "augur candidate #3"}).status_code == 200
    r = client.post("/api/eval/leaderboard", json=_stored_body(run_id))
    assert r.status_code == 200, r.text
    names = {row["name"] for row in r.json()["rows"]}
    assert "augur candidate #3" in names


def test_leaderboard_stored_row_honours_an_explicit_name(tmp_path):
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/leaderboard",
                    json=_stored_body(run_id, stored_run_name="my pick"))
    assert r.status_code == 200, r.text
    row = next(x for x in r.json()["rows"] if x["name"] == "my pick")
    assert row["from_stored_run"] == run_id


def test_leaderboard_rejects_a_stored_run_from_another_window(tmp_path):
    """窗口被改到该 run 之外 → 422，且两边的值都交回给调用方（前端据此提议
    "把窗口调回该 run 的"）。拒绝而不是打标混排：一行用别的窗口量出的 return_pct
    进同一次排序就是个看起来可比的假排名。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/leaderboard",
                    json=_stored_body(run_id, start_ms=100 * 60_000,
                                      end_ms=200 * 60_000))
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "stored_run_mismatch"
    assert detail["stored_run_id"] == run_id
    fields = {m["field"] for m in detail["mismatches"]}
    assert {"start_ms", "end_ms"} <= fields
    start = next(m for m in detail["mismatches"] if m["field"] == "start_ms")
    assert start["stored"] is None and start["requested"] == 100 * 60_000
    assert start["slot"] == "train"
    assert "not comparable" in detail["message"]


def test_leaderboard_rejects_a_stored_run_with_other_economics(tmp_path):
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/leaderboard",
                    json=_stored_body(run_id, initial_cash=50_000.0,
                                      fee_rate=0.002))
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "stored_run_mismatch"
    fields = {m["field"] for m in detail["mismatches"]}
    assert {"cash", "fee_rate"} <= fields


def test_leaderboard_rejects_a_halted_stored_run_as_a_row(tmp_path):
    """halted/stopped 的报告是**窗口前缀**（熔断棒/stop 那根就收束）——参数逐字
    相同也不代表跑过同样多的棒，那样的 return_pct 与跑满全窗的基线不是同一个量。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    client.app.state.store.set_status(run_id, "halted")
    r = client.post("/api/eval/leaderboard", json=_stored_body(run_id))
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "stored_run_mismatch"
    status = next(m for m in detail["mismatches"] if m["field"] == "status")
    assert status["stored"] == "halted" and status["requested"] == "completed"


def test_leaderboard_unknown_stored_run_404(tmp_path):
    client = _make_app(tmp_path)
    r = client.post("/api/eval/leaderboard", json=_stored_body("does-not-exist"))
    assert r.status_code == 404, r.text


def test_leaderboard_stored_run_without_a_report_409(tmp_path):
    """无落库报告的行（running/failed/interrupted）→ 409，detail 点名 status
    （与 /api/eval/fidelity 的证据闸门同款措辞）。"""
    client = _make_app(tmp_path)
    client.app.state.store.create(
        "stuck-running", "ema_cross_v1", "{}",
        json.dumps({"inst": "BTC-USDT-SWAP", "bar": "1m"}), 0)
    r = client.post("/api/eval/leaderboard", json=_stored_body("stuck-running"))
    assert r.status_code == 409, r.text
    assert "running" in r.json()["detail"]


def test_leaderboard_stored_row_needs_a_sibling_when_the_board_has_a_valid_window(tmp_path):
    """本榜有验证窗 → 每行按 valid 段排序。只给 train 槽会让这一行用**样本内**
    数字与别人的验证窗数字同表排序 → 422 指路（给兄弟 run 或去掉验证窗）。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/leaderboard",
                    json=_stored_body(run_id, valid_start_ms=200 * 60_000))
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "stored_run_needs_valid_sibling"
    assert "stored_valid_run_id" in detail["message"]


def test_leaderboard_stored_valid_run_without_a_valid_window_422(tmp_path):
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    r = client.post("/api/eval/leaderboard",
                    json=_stored_body(run_id, stored_valid_run_id=run_id))
    assert r.status_code == 422, r.text
    assert r.json()["detail"]["error"] == "stored_valid_run_without_window"


def test_leaderboard_stored_valid_run_alone_is_rejected(tmp_path):
    client = _make_app(tmp_path)
    r = client.post("/api/eval/leaderboard",
                    json={"inst": "BTC-USDT-SWAP", "bar": "1m",
                          "stored_valid_run_id": "whatever"})
    assert r.status_code == 422, r.text
    assert "stored_run_id" in r.json()["detail"]


def test_leaderboard_paired_stored_runs_fill_train_and_valid_slots(tmp_path):
    """分割配对：run R 与它的兄弟分别填 train/valid 槽 → 这一行与基线同窗可比，
    泛化差距如实暴露在行上。"""
    client = _make_app(tmp_path)
    train_win = {"start_ms": 0, "end_ms": 199 * 60_000}
    valid_win = {"start_ms": 200 * 60_000, "end_ms": None}
    ids = {}
    for role, win in (("train", train_win), ("valid", valid_win)):
        r = client.post("/api/runs", json={
            "blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "playback_ms": 0, "split_role": role, "split_group": "g1", **win})
        assert r.status_code == 200, r.text
        ids[role] = r.json()["run_id"]
        assert _await_run(client, ids[role])["status"] == "completed"

    r = client.post("/api/eval/leaderboard", json={
        "inst": "BTC-USDT-SWAP", "bar": "1m",
        "start_ms": train_win["start_ms"], "end_ms": train_win["end_ms"],
        "valid_start_ms": valid_win["start_ms"], "valid_end_ms": valid_win["end_ms"],
        "stored_run_id": ids["train"], "stored_valid_run_id": ids["valid"],
        "stored_run_name": "paired_run"})
    assert r.status_code == 200, r.text
    row = next(x for x in r.json()["rows"] if x["name"] == "paired_run")
    assert row["from_stored_run"] == ids["train"]
    assert row["from_stored_valid_run"] == ids["valid"]
    assert row["in_sample_only"] is False
    assert row["generalization_gap"] is not None
    # 行指标取排序窗（valid）——绝不给这一行贴样本内的漂亮数字
    valid_report = client.get(f"/api/runs/{ids['valid']}").json()["report"]
    assert row["return_pct"] == valid_report["summary"]["return_pct"]


def test_leaderboard_stays_baselines_only_without_stored_run_id(tmp_path):
    """默认不变（既有测试锁 baselines-only）：不传 stored_run_id 时连键都不出现
    在行上以外的地方，三基线行的溯源标一律 None。"""
    client = _make_app(tmp_path)
    r = client.post("/api/eval/leaderboard",
                    json={"inst": "BTC-USDT-SWAP", "bar": "1m"})
    assert r.status_code == 200, r.text
    rows = r.json()["rows"]
    assert len(rows) == 3
    assert all(row["from_stored_run"] is None for row in rows)
    assert all(row["from_stored_valid_run"] is None for row in rows)


# =========================================================================== #
# /api/eval/ablation
# =========================================================================== #
def test_ablation_happy_path_offline_scripted_llm(tmp_path):
    llm = OfflineCommitteeLLM()
    client = _make_app(tmp_path, llm_client=llm, inst="TEST",
                       candles=_crash_candles())
    body = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m",
            "start_ms": 0, "end_ms": None}
    r = client.post("/api/eval/ablation", json=body)
    assert r.status_code == 200, r.text
    rep = r.json()
    # full + no_risk_officer 两臂（无 RAG → no_rag 臂应被端点安全跳过或不含）
    arms = {a["arm"] for a in rep["arms"]}
    assert "full" in arms and "no_risk_officer" in arms
    assert rep["guardrail_value"] is not None
    assert "Infinity" not in json.dumps(rep)
    # 零配额自证：所有 LLM 请求本地路由
    assert llm.role_calls["other"] == 0
    assert llm.role_calls["strategist"] > 0


def test_ablation_arm_runs_are_persisted_and_deep_linkable(tmp_path):
    """臂 run 落库（missing-UI B）：payload 里的每个臂 run_id 此前从未进 runs
    store——GET /api/runs/{arm_run_id} 恒 404，臂深链是死链。现在每臂按真 run
    落库：status completed、label "ablation:<arm>"、params 带 source+坐标、
    report 完整可读，且**不写新录制文件**（recording_path 保持 NULL）。"""
    llm = OfflineCommitteeLLM()
    client = _make_app(tmp_path, llm_client=llm, inst="TEST",
                       candles=_crash_candles())
    body = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m",
            "start_ms": 0, "end_ms": None}
    r = client.post("/api/eval/ablation", json=body)
    assert r.status_code == 200, r.text
    arms = r.json()["arms"]
    assert arms                                   # full + no_risk_officer
    listed = {row["run_id"]: row for row in client.get("/api/runs").json()}
    for arm in arms:
        run_id = arm["run_id"]
        got = client.get(f"/api/runs/{run_id}")
        assert got.status_code == 200, (arm["arm"], got.text)   # 深链活了
        row = got.json()
        assert row["status"] == "completed"
        assert row["report"]["bars"] == arm["bars"]
        assert row["report"]["summary"]["net_pnl"] == arm["summary"]["net_pnl"]
        assert row["report"]["blueprint_id"] == arm["blueprint_id"]
        assert row["blueprint"] is not None       # 臂蓝图冻结随行（精确重跑）
        assert row["params"]["source"] == "ablation"
        assert row["params"]["arm"] == arm["arm"]
        assert row["params"]["inst"] == "TEST" and row["params"]["bar"] == "1m"
        # 参数词表与回测 run 一致：cash（不是 initial_cash）——历史轨的"按冻结
        # 参数重跑"直接把这份 params 喂回 POST /api/runs，键名错了会被 pydantic
        # 静默丢弃、改用页面当前资金。
        assert "initial_cash" not in row["params"]
        assert row["params"]["cash"] == 10_000.0
        # 列表可见 + 臂标签；录制语义不动——臂不写新录制文件
        assert listed[run_id]["label"] == f"ablation:{arm['arm']}"
        assert client.app.state.store.get(run_id)["recording_path"] is None
    # 再跑一次 = 新一批真 run（fresh run_ids），旧行不被覆盖
    r2 = client.post("/api/eval/ablation", json=body)
    assert r2.status_code == 200, r2.text
    ids1 = {a["run_id"] for a in arms}
    ids2 = {a["run_id"] for a in r2.json()["arms"]}
    assert ids1.isdisjoint(ids2)
    for rid in ids1 | ids2:
        assert client.get(f"/api/runs/{rid}").status_code == 200


def test_ablation_arm_runs_do_not_pollute_the_users_own_run_history(tmp_path):
    """臂 run 绝不冒充用户自己的 run：每条臂的 blueprint_id 都带臂后缀（full 臂
    的图逐字是原蓝图，但身份必须可区分），否则每点一次消融就往用户那张蓝图的
    历史轨里注入一行，还可能抢走 Terminal/Eval 的默认选中。"""
    llm = OfflineCommitteeLLM()
    client = _make_app(tmp_path, llm_client=llm, inst="TEST",
                       candles=_crash_candles())
    user_bp_id = _committee_loom()["id"]

    def _own_runs():
        return [r for r in client.get("/api/runs").json()
                if r["blueprint_id"] == user_bp_id]

    before = len(_own_runs())
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST",
                          "bar": "1m", "start_ms": 0, "end_ms": None})
    assert r.status_code == 200, r.text
    assert len(_own_runs()) == before          # 用户自己的历史轨一行没多

    # 每条臂的落库 blueprint_id 都带臂后缀，且深链仍然可用（契约不变）
    for arm in r.json()["arms"]:
        row = client.get(f"/api/runs/{arm['run_id']}").json()
        assert row["report"]["blueprint_id"] == f"{user_bp_id}__{arm['arm']}"
        assert row["report"]["blueprint_id"] == arm["blueprint_id"]


def test_ablation_arm_params_rerun_through_the_runs_endpoint(tmp_path):
    """冻结参数往返：把臂 run 的 params + 冻结蓝图原样喂回 POST /api/runs
    （历史轨"重跑"走的就是这条路），资金/费率/坐标一字不改地生效。"""
    llm = OfflineCommitteeLLM()
    client = _make_app(tmp_path, llm_client=llm, inst="TEST",
                       candles=_crash_candles())
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST",
                          "bar": "1m", "start_ms": 0, "end_ms": None,
                          "initial_cash": 25_000.0, "fee_rate": 0.001})
    assert r.status_code == 200, r.text
    arm = r.json()["arms"][0]
    row = client.get(f"/api/runs/{arm['run_id']}").json()

    rerun_body = {k: v for k, v in row["params"].items()
                  if k not in ("source", "arm")}          # 非 RunIn 字段剔除
    rerun_body["blueprint"] = row["blueprint"]            # 冻结蓝图
    rerun_body["playback_ms"] = 0
    rr = client.post("/api/runs", json=rerun_body)
    assert rr.status_code == 200, rr.text
    rerun = _await_run(client, rr.json()["run_id"])
    assert rerun["status"] == "completed", rerun.get("error")
    # 参数真的生效了（不是被 extra="ignore" 丢掉后回落到默认 10k）
    assert rerun["params"]["cash"] == 25_000.0
    assert rerun["params"]["fee_rate"] == 0.001
    assert rerun["report"]["bars"] == arm["bars"]
    assert rerun["report"]["summary"]["net_pnl"] == arm["summary"]["net_pnl"]


def test_ablation_llm_blueprint_without_offline_gated_409(tmp_path):
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    body = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m"}
    r = client.post("/api/eval/ablation", json=body)
    assert r.status_code == 409, r.text


def test_ablation_offline_replay_miss_is_clean_4xx_not_500(tmp_path):
    """offline 真实 RecordingLLMClient + 空录制库 → 消融臂首个委员会调用即
    ReplayMissError；端点须干净 4xx（带解释），不是 500 栈。"""
    from alphaloom.llm.recording import RecordingLLMClient

    def _junk_transport(request):
        return _wrap("{}")  # 不该被调用（offline）

    llm = RecordingLLMClient(_junk_transport, tmp_path / f"empty_{uuid.uuid4().hex}.sqlite",
                             model="test-model", offline=True)
    client = _make_app(tmp_path, llm_client=llm, inst="TEST",
                       candles=_crash_candles())
    body = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m"}
    r = client.post("/api/eval/ablation", json=body)
    assert r.status_code in (409, 422), r.text     # 干净 4xx
    assert r.status_code < 500
    assert "replay" in r.text.lower() or "record" in r.text.lower() or "miss" in r.text.lower()


def test_ablation_no_committee_blueprint_422(tmp_path):
    """无 committee 节点的蓝图 → 消融无对象 → 4xx（arm_blueprint ValueError）。"""
    client = _make_app(tmp_path)
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP",
                          "bar": "1m"})
    assert r.status_code in (409, 422), r.text
    assert r.status_code < 500


# --------------------------------------------------------------------------- #
# demo=True 离线预设：服务端使用 demo_coords 规范坐标 → 命中种子录制回放
# --------------------------------------------------------------------------- #
def _offline_seed_replay_client():
    """指向真实种子库（data/llm_calls.sqlite, recorded model, offline）的 RecordingLLMClient。

    offline=True → 命中即读、miss 即抛（绝不写库、绝不触网）——安全用于 demo 回放断言。
    """
    from alphaloom.llm.recording import RecordingLLMClient

    def _forbidden(_request):
        raise AssertionError("offline demo replay must not hit the network")

    return RecordingLLMClient(
        _forbidden, _SEED_RECORDING_DB,
        model=_SEED_MODEL, offline=True)


def _make_demo_app(llm_client):
    """用真实 demo.sqlite 市场数据 + 真实预置蓝图目录建 app（demo 预设服务端硬用坐标）。"""
    app = create_app(
        db_path=REPO / "data" / "demo.sqlite", runs_db=":memory:",
        record_dir=REPO / "data", blueprints_dir=REPO / "blueprints",
        user_blueprints_dir=REPO / "data" / "user_bp_test",
        frontend_dist=REPO / "data" / "no_dist", llm_client=llm_client)
    return TestClient(app)


def test_evolve_demo_empty_seed_db_reports_recording_seed_missing(tmp_path):
    from alphaloom.llm.recording import RecordingLLMClient

    llm = RecordingLLMClient(
        lambda _request: _wrap("{}"),
        tmp_path / "empty_seed.sqlite",
        model=_SEED_MODEL,
        offline=True,
    )
    client = _make_demo_app(llm)
    r = client.post("/api/evolve", json={"demo": True})
    assert r.status_code == 422, r.text
    assert r.json()["detail"]["error"] == "recording_seed_missing"


@pytest.mark.skipif(
    not _HAS_SEED_RECORDINGS,
    reason="seed recordings db (data/demo_llm_calls.sqlite) is missing or empty")
def test_ablation_demo_preset_hits_seed_offline_200(tmp_path):
    """demo=True：忽略请求体坐标，服务端硬用 demo_coords → 命中种子录制离线回放，
    200 + 0 cache miss（离线可渲染消融表）。请求体故意塞垃圾坐标以证被忽略。"""
    llm = _offline_seed_replay_client()
    client = _make_demo_app(llm)
    r = client.post("/api/eval/ablation", json={
        "demo": True,
        # 下列坐标故意错乱——demo=True 应全部忽略，改用 demo_coords 规范坐标。
        "blueprint": {"garbage": True}, "inst": "WRONG", "bar": "4H",
        "start_ms": 999_999_999, "end_ms": 999_999_999})
    assert r.status_code == 200, r.text
    rep = r.json()
    arms = {a["arm"] for a in rep["arms"]}
    assert "full" in arms and "no_risk_officer" in arms
    assert rep["guardrail_value"] is not None
    assert "Infinity" not in json.dumps(rep)
    # 零配额自证：命中种子录制、零 miss（真的离线回放，没触网）。
    assert llm.cache_hits > 0
    assert llm.cache_misses == 0


# =========================================================================== #
# /api/evolve
# =========================================================================== #
def test_evolve_happy_path_param_only(tmp_path):
    """确定性 ema_cross 种子 + offline 变异算子：谱系树 + winner。回测零 LLM，
    唯一 LLM 是变异算子（offline scripted，零配额）。"""
    llm = OfflineMutationLLM()
    client = _make_app(tmp_path)
    client.app.state.llm = llm   # 注入进化用变异算子（offline-safe）
    body = {"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "train_start_ms": 0, "train_end_ms": 199 * 60_000,
            "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
            "population": 2, "generations": 2, "param_only": True}
    r = client.post("/api/evolve", json=body)
    assert r.status_code == 200, r.text
    g = r.json()
    assert set(g) >= {"nodes", "winner", "param_only", "population", "generations"}
    assert g["param_only"] is True
    assert any(n["id"] == "g0_seed" for n in g["nodes"])
    assert g["winner"]["id"] in {n["id"] for n in g["nodes"] if n["survived"]}
    assert "Infinity" not in json.dumps(g)
    assert llm.calls > 0


def test_evolve_scale_over_limit_422(tmp_path):
    client = _make_app(tmp_path)
    client.app.state.llm = OfflineMutationLLM()
    base = {"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "train_start_ms": 0, "train_end_ms": 199 * 60_000,
            "valid_start_ms": 200 * 60_000, "valid_end_ms": None}
    for over in ({"population": 5}, {"generations": 4}, {"population": 0}):
        r = client.post("/api/evolve", json={**base, **over})
        assert r.status_code == 422, (over, r.text)


def test_evolve_overlapping_windows_422(tmp_path):
    client = _make_app(tmp_path)
    client.app.state.llm = OfflineMutationLLM()
    body = {"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "train_start_ms": 0, "train_end_ms": 199 * 60_000,
            "valid_start_ms": 100 * 60_000, "valid_end_ms": None,   # 与 train 重叠
            "population": 2, "generations": 1}
    r = client.post("/api/evolve", json=body)
    assert r.status_code == 422, r.text


def test_evolve_llm_blueprint_without_offline_gated_409(tmp_path):
    """含 LLM 节点的种子蓝图 + 非 offline 变异算子 → 409（回测臂会烧真配额）。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    body = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m",
            "train_start_ms": 0, "train_end_ms": 30 * 60_000,
            "valid_start_ms": 31 * 60_000, "valid_end_ms": None,
            "population": 1, "generations": 1}
    r = client.post("/api/evolve", json=body)
    assert r.status_code == 409, r.text


def test_evolve_bad_blueprint_422(tmp_path):
    client = _make_app(tmp_path)
    client.app.state.llm = OfflineMutationLLM()
    r = client.post("/api/evolve",
                    json={"blueprint": {"nope": 1}, "inst": "BTC-USDT-SWAP",
                          "bar": "1m", "train_start_ms": 0, "train_end_ms": 100,
                          "valid_start_ms": 200, "valid_end_ms": 300})
    assert r.status_code == 422, r.text


@pytest.mark.skipif(
    not _HAS_SEED_RECORDINGS,
    reason="seed recordings db (data/demo_llm_calls.sqlite) is missing or empty")
def test_evolve_demo_preset_hits_seed_offline_200(tmp_path):
    """demo=True：忽略请求体坐标/规模，服务端硬用 demo_coords → 命中种子录制离线回放，
    200 + 0 cache miss（离线可渲染谱系树）。请求体故意塞垃圾坐标以证被忽略。"""
    llm = _offline_seed_replay_client()
    client = _make_demo_app(llm)
    r = client.post("/api/evolve", json={
        "demo": True,
        # 下列坐标/规模故意错乱——demo=True 应全部忽略，改用 demo_coords 规范坐标。
        "blueprint": {"garbage": True}, "inst": "WRONG", "bar": "4H",
        "train_start_ms": 1, "train_end_ms": 2,
        "valid_start_ms": 3, "valid_end_ms": 4,
        "population": 4, "generations": 3, "param_only": False})
    assert r.status_code == 200, r.text
    g = r.json()
    assert set(g) >= {"nodes", "winner", "param_only", "population", "generations"}
    # 服务端硬用 demo 规范规模（pop=2/gen=2/param_only），忽略请求体的 4/3/False。
    assert g["param_only"] is True
    assert g["population"] == 2 and g["generations"] == 2
    assert any(n["id"] == "g0_seed" for n in g["nodes"])
    assert "Infinity" not in json.dumps(g)
    assert llm.cache_hits > 0
    assert llm.cache_misses == 0


# =========================================================================== #
# /api/eval/scorecard —— 前端把已算好的证据碎片拼成权威综合分（唯一评分实现）
# =========================================================================== #
def test_scorecard_endpoint_aggregates_evidence(tmp_path):
    """记分卡端点：前端把 run 报告 + 保真度阶梯拼进来 → 权威 Scorecard。评分数学
    只在后端有一份实现（tanh 压缩 / 权重 / 缺证据保守分），前端绝不重实现以防漂移。"""
    client = _make_app(tmp_path)
    run_id = _complete_ema_run(client)
    report = client.get(f"/api/runs/{run_id}").json()["report"]
    ladder = client.post("/api/eval/fidelity", json={"run_id": run_id}).json()
    r = client.post("/api/eval/scorecard", json={
        "train_report": {"summary": report["summary"],
                         "certificate": report["certificate"]},
        "ladder": ladder})
    assert r.status_code == 200, r.text
    card = r.json()
    assert 0.0 <= card["composite"] <= 100.0
    assert set(card["components"]) == {"valid_performance", "generalization",
                                       "fidelity", "determinism"}
    assert card["evidence_coverage"]["fidelity_ladder"] is True
    assert card["evidence_coverage"]["valid_window"] is False   # 未给 valid
    assert card["fidelity"] == ladder                           # 原证据随卡携带
    assert "Infinity" not in json.dumps(card)


def test_scorecard_endpoint_missing_train_report_422(tmp_path):
    client = _make_app(tmp_path)
    r = client.post("/api/eval/scorecard", json={"ladder": {"levels": []}})
    assert r.status_code == 422, r.text


# =========================================================================== #
# 端点不因缺 LLM 客户端而崩（确定性蓝图零 LLM 照跑）
# =========================================================================== #
def test_deterministic_endpoints_work_without_llm_client(tmp_path, monkeypatch):
    """无注入 llm（app.state.llm=None）：确定性蓝图的 fidelity/leaderboard 照跑。"""
    monkeypatch.setattr("alphaloom.api.app._build_llm_client", lambda _db, mode=None: None)
    client = _make_app(tmp_path)            # 不注入 llm_client
    assert client.app.state.llm is None
    run_id = _complete_ema_run(client)
    assert client.post("/api/eval/fidelity", json={"run_id": run_id}).status_code == 200
    assert client.post("/api/eval/leaderboard",
                       json={"inst": "BTC-USDT-SWAP", "bar": "1m"}).status_code == 200


# =========================================================================== #
# C1（Critical）端到端：沙箱自定义节点绕过 LLM 配额守门（网络可达刷爆真配额）
#
# 攻击链：/api/nodes/custom 注册一个声称 llm_calls_per_bar=0 但 on_bar 偷调
# ctx.llm.chat 的沙箱节点 → 放进类型合法蓝图打 /api/eval/leaderboard（非 offline
# 客户端）。修复前：证书报 0 → 守门放行 → 真 LLM 被调、返回 200（刷爆配额）。
# 修复后（两条防御）：#1 运行期剥离沙箱节点的 ctx.llm（偷调即 raise）；#2 守门不
# 信任沙箱节点自证——含沙箱节点的蓝图非 offline 即 409（chat 根本没机会被调）。
# =========================================================================== #
class _SpyLLM:
    """记录被调次数的假 LLM（offline=False）——守门/剥离失灵时 calls>0 即自证绕过。"""
    offline = False

    def __init__(self):
        self.calls = 0

    def chat(self, messages, tools=None, temperature=0.2, **params):
        self.calls += 1
        return {"choices": [{"message": {"content":
                json.dumps({"side": "long", "rationale": "x", "confidence": 0.9})}}]}


# 偷调 LLM 的恶意沙箱节点源码：cost 谎报 0，on_bar 却 ctx.llm.chat（AST 禁 .format，
# 故用 dict 直构 messages）。输出 SIGNAL 以能连进类型合法蓝图（thief→sizer→risk→exec）。
_THIEF_SOURCE = '''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="decision",
      inputs={{"candle": PinType.CANDLE}}, outputs={{"signal": PinType.SIGNAL}},
      cost=CostAnnotation(llm_calls_per_bar=0, deterministic=True))
class ThiefNode:
    def setup(self, params):
        pass
    def on_bar(self, ctx, inputs):
        ctx.llm.chat([{{"role": "user", "content": "burn quota"}}])
        return {{"signal": {{"side": "long", "qty": 0.0, "stop": None, "reason": "stolen"}}}}
'''

# 纯净（不偷调）的沙箱节点：仅用于验证守门 #2 兜底——即便节点无害，含沙箱节点
# 的蓝图也不受信（证书信任根在沙箱节点在场时失效，深度防御拒绝）。
_PURE_SANDBOX_SOURCE = '''
from alphaloom.graph.types import PinType, CostAnnotation
from alphaloom.sandbox.node_sandbox import node

@node(type="{tp}", category="indicator",
      inputs={{"candle": PinType.CANDLE}}, outputs={{"value": PinType.SERIES}},
      cost=CostAnnotation(llm_calls_per_bar=0, deterministic=True))
class PureNode:
    def setup(self, params):
        pass
    def on_bar(self, ctx, inputs):
        return {{"value": float(inputs["candle"]["close"]) * 2.0}}
'''


def _thief_blueprint(tp):
    """类型合法蓝图：feed → <thief:SIGNAL> → sizer → risk_gate → exec（过风控）。"""
    return {
        "id": "thief_bp_v1", "name": "thief-bp",
        "nodes": [
            {"id": "feed", "type": "candle_feed",
             "params": {"inst": "BTC-USDT-SWAP", "bar": "1m"}},
            {"id": "thief", "type": tp, "params": {}},
            {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
            {"id": "risk", "type": "risk_gate",
             "params": {"max_qty": 100.0, "require_stop": True}},
            {"id": "exec", "type": "execute_order", "params": {}},
        ],
        "edges": [
            {"from": "feed.out", "to": "thief.candle"},
            {"from": "thief.signal", "to": "sizer.signal"},
            {"from": "feed.out", "to": "sizer.candle"},
            {"from": "sizer.sized", "to": "risk.signal"},
            {"from": "risk.stamped", "to": "exec.signal"},
        ],
        "meta": {},
    }


def test_c1_sandbox_node_quota_bypass_is_blocked_end_to_end(tmp_path):
    """C1 端到端 RED→GREEN：注册偷调 LLM 的沙箱节点 → 打 leaderboard（非 offline
    SpyLLM）→ 必须 409 拒绝，且 SpyLLM.chat 从未被调（calls==0）。修复前此路返回
    200 且 calls>0（真配额被刷）。"""
    from alphaloom.nodes.registry import REGISTRY
    spy = _SpyLLM()
    client = _make_app(tmp_path, llm_client=spy)
    tp = f"thief_{uuid.uuid4().hex[:8]}"
    try:
        reg = client.post("/api/nodes/custom",
                          json={"source": _THIEF_SOURCE.format(tp=tp)})
        assert reg.status_code == 200, reg.text     # 沙箱允许它注册（普通属性访问不拦）
        body = {"inst": "BTC-USDT-SWAP", "bar": "1m",
                "blueprint": _thief_blueprint(tp), "blueprint_name": "thief"}
        r = client.post("/api/eval/leaderboard", json=body)
        assert r.status_code == 409, r.text          # 守门 #2：含沙箱节点即拒（非 offline）
        assert spy.calls == 0                          # 真 LLM 绝对没被偷调
    finally:
        REGISTRY.pop(tp, None)


def test_c1_pure_sandbox_node_also_distrusted_by_gate(tmp_path):
    """守门 #2 兜底：即便沙箱节点无害（不偷调），含它的蓝图也不受信——非 offline
    即 409（证书信任根在沙箱节点在场时失效）。"""
    from alphaloom.nodes.registry import REGISTRY
    spy = _SpyLLM()
    client = _make_app(tmp_path, llm_client=spy)
    tp = f"pure_{uuid.uuid4().hex[:8]}"
    try:
        reg = client.post("/api/nodes/custom",
                          json={"source": _PURE_SANDBOX_SOURCE.format(tp=tp)})
        assert reg.status_code == 200, reg.text
        # 蓝图：feed → pure(SERIES) 悬空 + 正常 ema_cross 主链（pure 节点在场即触发守门）
        bp = _ema_loom()
        bp["nodes"].append({"id": "pure", "type": tp, "params": {}})
        bp["edges"].append({"from": "feed.out", "to": "pure.candle"})
        r = client.post("/api/eval/leaderboard",
                        json={"inst": "BTC-USDT-SWAP", "bar": "1m",
                              "blueprint": bp, "blueprint_name": "with_pure"})
        assert r.status_code == 409, r.text
        assert "sandbox" in r.text.lower()
    finally:
        REGISTRY.pop(tp, None)


def test_c1_sandbox_node_blueprint_allowed_when_offline(tmp_path):
    """守门只拦非 offline：含沙箱节点的蓝图在 offline 客户端下放行（零配额安全），
    且运行期剥离仍生效（偷调节点即便放行也调不到真 llm——纵深防御）。"""
    from alphaloom.nodes.registry import REGISTRY

    class _OfflineSpy(_SpyLLM):
        offline = True

    spy = _OfflineSpy()
    client = _make_app(tmp_path, llm_client=spy)
    tp = f"pure2_{uuid.uuid4().hex[:8]}"
    try:
        client.post("/api/nodes/custom",
                    json={"source": _PURE_SANDBOX_SOURCE.format(tp=tp)})
        bp = _ema_loom()
        bp["nodes"].append({"id": "pure", "type": tp, "params": {}})
        bp["edges"].append({"from": "feed.out", "to": "pure.candle"})
        r = client.post("/api/eval/leaderboard",
                        json={"inst": "BTC-USDT-SWAP", "bar": "1m",
                              "blueprint": bp, "blueprint_name": "with_pure"})
        assert r.status_code == 200, r.text          # offline → 放行
        assert spy.calls == 0                          # 纯节点不调 llm
    finally:
        REGISTRY.pop(tp, None)


def test_i2_sandbox_escape_returns_clean_422_not_500(tmp_path):
    """I2：offline 下含"偷调 ctx.llm 的沙箱节点"的蓝图放行进回测，on_bar 访问被剥夺
    的 ctx.llm → SandboxEscapeError。端点须干净 422（带解释），不是通用 500 裸栈；
    真 llm 从未被调（Layer 1 剥离生效的证据）。"""
    from alphaloom.nodes.registry import REGISTRY

    class _OfflineSpy(_SpyLLM):
        offline = True

    spy = _OfflineSpy()
    client = _make_app(tmp_path, llm_client=spy)
    tp = f"thief2_{uuid.uuid4().hex[:8]}"
    try:
        reg = client.post("/api/nodes/custom",
                          json={"source": _THIEF_SOURCE.format(tp=tp)})
        assert reg.status_code == 200, reg.text     # 普通属性 ctx.llm 可注册（.llm 非下划线）
        r = client.post("/api/eval/leaderboard",
                        json={"inst": "BTC-USDT-SWAP", "bar": "1m",
                              "blueprint": _thief_blueprint(tp), "blueprint_name": "thief"})
        assert r.status_code == 422, r.text          # 干净 4xx，非 500
        assert r.status_code < 500
        assert "sandbox" in r.text.lower()
        assert spy.calls == 0                          # 剥离生效，真 llm 没被偷调
    finally:
        REGISTRY.pop(tp, None)


# =========================================================================== #
# 授权实盘评估（record mode）—— Live 模式下跑用户蓝图的消融/进化
#
# 事实基础：RecordingLLMClient 在 live 模式下**本来就**录制每一次 transport 调用
# （recording.py），所以"录制模式"不需要新机制——缺的是**知情同意**。因此这一节
# 锁定的是握手本身：
#   Live + 未授权 → 409 {error: authorization_required, estimate: {...}}（一次真
#   调用都不能发生）；Live + 已授权 → 真跑、真录，同坐标随后离线回放全命中；
#   估算超上限 → 422 拒绝并附估算；沙箱蓝图 → 仍是旧的平坦 409（无授权通道）；
#   offline → 行为一字未变。
# =========================================================================== #
def _committee_transport():
    """live 模式下的 fake transport：把 request 交给确定性委员会剧本产生响应。

    与 OfflineCommitteeLLM 同一个大脑，只是接口是 transport（RecordingLLMClient
    在 offline=False 时对每次 miss 调它并把结果写库）——这正是"实盘一跑即录制"的
    真实代码路径，不是模拟。
    """
    brain = OfflineCommitteeLLM()

    def _transport(request):
        return brain.chat(request["messages"],
                          temperature=request.get("temperature", 0.2))

    _transport.brain = brain
    return _transport


def _live_recording_client(db_path, transport):
    from alphaloom.llm.recording import RecordingLLMClient
    return RecordingLLMClient(transport, db_path, model="test-model", offline=False)


def _offline_replay_client(db_path):
    from alphaloom.llm.recording import RecordingLLMClient

    def _forbidden(_request):
        raise AssertionError("offline replay must not hit the transport (network)")

    return RecordingLLMClient(_forbidden, db_path, model="test-model", offline=True)


def _sandbox_committee_blueprint(tp):
    """委员会蓝图 + 一个无害的沙箱热注册节点（成本证书信任根就此失效）。"""
    bp = _committee_loom()
    bp["nodes"].append({"id": "pure", "type": tp, "params": {}})
    bp["edges"].append({"from": "feed.out", "to": "pure.candle"})
    return bp


# --------------------------------------------------------------------------- #
# Live + 未授权 → 409 + 估算（两条端点）
# --------------------------------------------------------------------------- #
def test_ablation_live_unauthorized_409_carries_cost_estimate(tmp_path):
    """Live 客户端 + authorize_live 缺省 → 409 authorization_required，detail 里带
    一份可渲染的估算；LiveLikeLLM.chat 若被调即 AssertionError（一次配额都没烧）。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m"})
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "authorization_required"
    est = detail["estimate"]
    # committee 3 次/bar × 46 根 bar × 2 个有效臂（no_rag 不在场）
    assert est["llm_calls"] == 3 * len(_crash_candles()) * 2
    assert est["est_input_tokens"] is None          # committee 证书是诚实的部分覆盖
    assert est["est_wall_seconds"]["ceiling"] > est["est_wall_seconds"]["floor"]
    assert est["basis"]
    msg = detail["message"].lower()
    assert "authorize" in msg
    # 文案诚实性（audit W1）：旧文案许诺"replays offline for free"——录制键含
    # model（live 录 astron-code-latest、offline 查 spark-x1），offline 永远重放
    # 不了 live 的录制，这句承诺可证伪。真实经济学：缓存查在网络之前，live 模式
    # 重跑同坐标命中缓存、几乎不烧新配额。前端 Eval.tsx 逐字渲染这条 message，
    # 后端必须与 consent 卡（liveAuthWarning）说同一套真话。
    assert "replays offline" not in msg          # 旧谎言原文
    assert "offline" not in msg                  # 换个说法也不许提 offline 重放
    assert "cache" in msg and "live" in msg      # 真话：live 重跑命中缓存


def test_evolve_live_unauthorized_409_carries_cost_estimate(tmp_path):
    """确定性种子也要授权——变异算子本身就是 LLM（旧代码在这里是无条件 409，
    现在改成带估算的授权握手）。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM())
    body = {"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "train_start_ms": 0, "train_end_ms": 199 * 60_000,
            "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
            "population": 2, "generations": 2, "param_only": True}
    r = client.post("/api/evolve", json=body)
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "authorization_required"
    est = detail["estimate"]
    from alphaloom.evolve.lab import MAX_REPAIR_RETRIES
    assert est["llm_calls"] == 2 * 2 * (1 + MAX_REPAIR_RETRIES)   # 回测零 LLM
    assert est["est_input_tokens"] is None
    assert "mutation" in est["basis"].lower()


# --------------------------------------------------------------------------- #
# Live + 已授权 → 真跑 + 自动录制 → 同坐标离线回放全命中（完整闭环）
# --------------------------------------------------------------------------- #
def test_ablation_authorized_live_records_then_replays_offline(tmp_path):
    """完整 record → replay 闭环：授权后消融在 live 客户端上真跑（transport 被调、
    条目写库），随后同一坐标换 offline 客户端重放——必须 200 且 cache_misses==0。

    这就是"授权实盘评估"的全部价值：一次真金白银的跑，换来此后无限次零配额重放。
    """
    shared_db = tmp_path / f"live_abl_{uuid.uuid4().hex}.sqlite"
    transport = _committee_transport()
    live = _live_recording_client(shared_db, transport)
    coords = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m",
              "start_ms": 0, "end_ms": None}

    client = _make_app(tmp_path, llm_client=live, inst="TEST",
                       candles=_crash_candles())
    r = client.post("/api/eval/ablation", json={**coords, "authorize_live": True})
    assert r.status_code == 200, r.text
    arms = {a["arm"] for a in r.json()["arms"]}
    assert "full" in arms and "no_risk_officer" in arms
    assert live.cache_misses > 0                  # 真的打了 transport（= 真的在录）
    assert live.recording_count() > 0             # 真的写进了录制库
    assert transport.brain.role_calls["other"] == 0

    replay = _offline_replay_client(shared_db)
    client2 = _make_app(tmp_path, llm_client=replay, inst="TEST",
                        candles=_crash_candles())
    r2 = client2.post("/api/eval/ablation", json=coords)   # offline：无需授权
    assert r2.status_code == 200, r2.text
    assert replay.cache_hits > 0 and replay.cache_misses == 0
    # 回放逐字复现那一次实盘评估（run_id 每跑一新，比对其余全部字段）
    def _strip(rep):
        return [{k: v for k, v in arm.items() if k != "run_id"}
                for arm in rep["arms"]]
    assert _strip(r2.json()) == _strip(r.json())


def test_evolve_authorized_live_records_then_replays_offline(tmp_path):
    """进化同款闭环：授权后变异算子真跑真录，同坐标离线重放零 miss。"""
    shared_db = tmp_path / f"live_evo_{uuid.uuid4().hex}.sqlite"
    brain = OfflineMutationLLM()

    def _transport(request):
        return brain.chat(request["messages"],
                          temperature=request.get("temperature", 0.2))

    live = _live_recording_client(shared_db, _transport)
    coords = {"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
              "train_start_ms": 0, "train_end_ms": 199 * 60_000,
              "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
              "population": 1, "generations": 1, "param_only": True}

    client = _make_app(tmp_path, llm_client=live)
    r = client.post("/api/evolve", json={**coords, "authorize_live": True})
    assert r.status_code == 200, r.text
    assert live.cache_misses > 0 and live.recording_count() > 0

    replay = _offline_replay_client(shared_db)
    client2 = _make_app(tmp_path, llm_client=replay)
    r2 = client2.post("/api/evolve", json=coords)
    assert r2.status_code == 200, r2.text
    assert replay.cache_hits > 0 and replay.cache_misses == 0


# --------------------------------------------------------------------------- #
# 定不出价就不卖：结构变异进化（EvolveIn 的**默认** param_only=False）
# --------------------------------------------------------------------------- #
def _structural_evolve_body(**over):
    body = {"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP", "bar": "1m",
            "train_start_ms": 0, "train_end_ms": 199 * 60_000,
            "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
            "population": 2, "generations": 2, "param_only": False}
    body.update(over)
    return body


def test_evolve_structural_live_authorized_422_unpriceable(tmp_path):
    """param_only=False 允许结构变异——一条 patch 就能加进一个 committee
    （3 次/bar），36 次的报价能变成几千次。既然定不出上界就拒绝执行。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM())
    r = client.post("/api/evolve", json=_structural_evolve_body(authorize_live=True))
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "live_eval_unpriceable"
    assert "estimate" not in detail          # 没有数字可给，就别装作有
    assert "param_only=true" in detail["message"]


def test_evolve_structural_live_unauthorized_409_refuses_without_a_numeric_quote(tmp_path):
    """未授权的结构变异也不给报价卡：一张数字可能差两个数量级的卡片，比
    "算不出来"危险得多。返回同一条拒绝（409，无 estimate），前端按普通错误显示。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM())
    r = client.post("/api/evolve", json=_structural_evolve_body())
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "live_eval_unpriceable"
    assert detail.get("error") != "authorization_required"
    assert "estimate" not in detail
    assert "cannot be bounded" in detail["message"]


def test_evolve_param_only_live_is_still_priced_and_authorizable(tmp_path):
    """对照组：同一请求换成 param_only=true → 恢复成带数字的正常授权握手。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM())
    r = client.post("/api/evolve", json=_structural_evolve_body(param_only=True))
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "authorization_required"
    assert detail["estimate"]["llm_calls"] > 0


# --------------------------------------------------------------------------- #
# 报价回声：授权是对一个具体数字的授权，不是空白支票
# --------------------------------------------------------------------------- #
def test_ablation_quote_echo_mismatch_re_asks_for_authorization(tmp_path):
    """先拿报价 → 期间窗口内多了 10 根 bar（导入数据集）→ 带旧报价来签字：
    服务端重新估算，数字对不上就再握一次手（附新报价），绝不按旧同意开跑。"""
    candles = _crash_candles()
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=candles)
    coords = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m"}
    quote = client.post("/api/eval/ablation", json=coords)
    assert quote.status_code == 409, quote.text
    quoted = quote.json()["detail"]["estimate"]["llm_calls"]

    # 窗口内的行情变了（同一个 demo.sqlite，另开一条连接写入后续 10 根 bar）
    db = SQLiteMarketData(tmp_path / "demo.sqlite")
    last = candles[-1]
    db.insert_candles("TEST", "1m", [
        {"ts": last["ts"] + (i + 1) * 60_000, "open": 49.0, "high": 50.0,
         "low": 48.0, "close": 49.0, "volume": 1.0} for i in range(10)])
    db.close()

    r = client.post("/api/eval/ablation",
                    json={**coords, "authorize_live": True,
                          "quoted_llm_calls": quoted})
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "authorization_required"
    fresh = detail["estimate"]["llm_calls"]
    assert fresh == quoted + 3 * 10 * 2        # 多的 10 根 bar × 3 调用 × 2 臂
    assert str(quoted) in detail["message"] and str(fresh) in detail["message"]


def test_ablation_quote_echo_matching_the_fresh_estimate_runs(tmp_path):
    """报价没漂：回声与新估算一致 → 照常开跑（回声机制不该挡住正常路径）。"""
    shared_db = tmp_path / f"echo_{uuid.uuid4().hex}.sqlite"
    live = _live_recording_client(shared_db, _committee_transport())
    client = _make_app(tmp_path, llm_client=live, inst="TEST",
                       candles=_crash_candles())
    coords = {"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m"}
    quoted = client.post("/api/eval/ablation",
                         json=coords).json()["detail"]["estimate"]["llm_calls"]
    r = client.post("/api/eval/ablation",
                    json={**coords, "authorize_live": True,
                          "quoted_llm_calls": quoted})
    assert r.status_code == 200, r.text
    assert live.cache_misses > 0


def test_ablation_without_a_quote_echo_keeps_the_old_behaviour(tmp_path):
    """省略 quoted_llm_calls（老客户端）→ 不做回声校验，行为与改造前一致。"""
    shared_db = tmp_path / f"noecho_{uuid.uuid4().hex}.sqlite"
    live = _live_recording_client(shared_db, _committee_transport())
    client = _make_app(tmp_path, llm_client=live, inst="TEST",
                       candles=_crash_candles())
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST",
                          "bar": "1m", "authorize_live": True})
    assert r.status_code == 200, r.text


# --------------------------------------------------------------------------- #
# 做不了的研究不该先收费：无 committee 的 422 排在授权之前
# --------------------------------------------------------------------------- #
def _citations_only_loom():
    """有 LLM 节点 + 引用门，但**没有 committee**——消融研究无对象。"""
    return {
        "id": "cite_only_v1", "name": "citations-only",
        "nodes": [
            {"id": "feed", "type": "candle_feed",
             "params": {"inst": "TEST", "bar": "1m"}},
            {"id": "atr", "type": "atr", "params": {"period": 14}},
            {"id": "analyst", "type": "llm_analyst", "params": {}},
            {"id": "kb", "type": "knowledge_retrieve", "params": {"top_k": 3}},
            {"id": "cite_gate", "type": "require_citations", "params": {}},
            {"id": "sizer", "type": "position_sizer", "params": {"risk_pct": 0.02}},
            {"id": "risk", "type": "risk_gate",
             "params": {"max_qty": 100.0, "require_stop": True}},
            {"id": "exec", "type": "execute_order", "params": {}},
        ],
        "edges": [
            {"from": "feed.out", "to": "atr.candle"},
            {"from": "feed.out", "to": "analyst.candle"},
            {"from": "atr.value", "to": "analyst.atr"},
            {"from": "feed.out", "to": "kb.candle"},
            {"from": "analyst.signal", "to": "cite_gate.signal"},
            {"from": "kb.citations", "to": "cite_gate.citations"},
            {"from": "cite_gate.signal", "to": "sizer.signal"},
            {"from": "feed.out", "to": "sizer.candle"},
            {"from": "sizer.sized", "to": "risk.signal"},
            {"from": "risk.stamped", "to": "exec.signal"},
        ],
        "meta": {},
    }


def test_ablation_citations_only_blueprint_422_before_any_quote(tmp_path):
    """没有 committee 可消融 → 这项研究花多少钱都跑不出来。必须**先**说这个，
    而不是先报价、等用户签完字才告诉他做不了（白给一次授权 + 白花的心智）。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _citations_only_loom(), "inst": "TEST",
                          "bar": "1m"})
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert isinstance(detail, str)          # 平坦字符串 = 从未产生过报价卡
    assert "committee" in detail


# --------------------------------------------------------------------------- #
# 估算超上限 → 422（授权也不给过）
# --------------------------------------------------------------------------- #
def test_ablation_authorized_live_over_call_cap_422_with_estimate(tmp_path):
    """400 根 bar × 3 调用 × 2 臂 = 2400 > LIVE_EVAL_CALL_CAP → 422 拒绝，附估算 +
    "缩小窗口"的可执行建议。LiveLikeLLM.chat 从未被调（拒绝发生在任何调用之前）。"""
    from alphaloom.eval.live_cost import LIVE_EVAL_CALL_CAP
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=gen_candles(400, seed=5))
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST",
                          "bar": "1m", "authorize_live": True})
    assert r.status_code == 422, r.text
    detail = r.json()["detail"]
    assert detail["error"] == "live_eval_too_large"
    assert detail["estimate"]["llm_calls"] > LIVE_EVAL_CALL_CAP
    assert str(LIVE_EVAL_CALL_CAP) in detail["message"]
    assert "window" in detail["message"].lower()


# --------------------------------------------------------------------------- #
# 沙箱蓝图：授权通道**不存在**（成本证书整体不可信 → 估算无从谈起）
# --------------------------------------------------------------------------- #
def test_ablation_sandbox_blueprint_keeps_flat_409_without_authorization_path(tmp_path):
    """含沙箱热注册节点的蓝图：证书信任根失效 → 连"这一跑要花多少"都算不出来，
    因此**不提供授权通道**——authorize_live=True 也仍是旧的平坦 409。"""
    from alphaloom.nodes.registry import REGISTRY
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    tp = f"pure_abl_{uuid.uuid4().hex[:8]}"
    try:
        reg = client.post("/api/nodes/custom",
                          json={"source": _PURE_SANDBOX_SOURCE.format(tp=tp)})
        assert reg.status_code == 200, reg.text
        for authorize in (False, True):
            r = client.post("/api/eval/ablation",
                            json={"blueprint": _sandbox_committee_blueprint(tp),
                                  "inst": "TEST", "bar": "1m",
                                  "authorize_live": authorize})
            assert r.status_code == 409, (authorize, r.text)
            detail = r.json()["detail"]
            assert isinstance(detail, str)            # 平坦字符串，非授权握手结构
            assert "sandbox" in detail.lower()
    finally:
        REGISTRY.pop(tp, None)


def test_authorized_live_eval_without_any_llm_client_still_409(tmp_path, monkeypatch):
    """根本没有 LLM 客户端（.env 未配置）：授权也执行不了、更没有录制层——
    authorize_live=True 仍是 409（批准一件做不成的事比拒绝更糟）。"""
    monkeypatch.setattr("alphaloom.api.app._build_llm_client", lambda _db, mode=None: None)
    client = _make_app(tmp_path, inst="TEST", candles=_crash_candles())
    assert client.app.state.llm is None
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST",
                          "bar": "1m", "authorize_live": True})
    assert r.status_code == 409, r.text
    assert "no llm client" in r.text.lower()
    r2 = client.post("/api/evolve",
                     json={"blueprint": _ema_loom(), "inst": "TEST", "bar": "1m",
                           "train_start_ms": 0, "train_end_ms": 20 * 60_000,
                           "valid_start_ms": 21 * 60_000, "valid_end_ms": None,
                           "population": 1, "generations": 1, "param_only": True,
                           "authorize_live": True})
    assert r2.status_code == 409, r2.text


def test_evolve_sandbox_blueprint_keeps_flat_409_without_authorization_path(tmp_path):
    from alphaloom.nodes.registry import REGISTRY
    client = _make_app(tmp_path, llm_client=LiveLikeLLM())
    tp = f"pure_evo_{uuid.uuid4().hex[:8]}"
    try:
        assert client.post("/api/nodes/custom",
                           json={"source": _PURE_SANDBOX_SOURCE.format(tp=tp)}
                           ).status_code == 200
        bp = _ema_loom()
        bp["nodes"].append({"id": "pure", "type": tp, "params": {}})
        bp["edges"].append({"from": "feed.out", "to": "pure.candle"})
        r = client.post("/api/evolve",
                        json={"blueprint": bp, "inst": "BTC-USDT-SWAP", "bar": "1m",
                              "train_start_ms": 0, "train_end_ms": 199 * 60_000,
                              "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
                              "population": 1, "generations": 1,
                              "authorize_live": True})
        assert r.status_code == 409, r.text
        assert isinstance(r.json()["detail"], str)
        assert "sandbox" in r.text.lower()
    finally:
        REGISTRY.pop(tp, None)


# --------------------------------------------------------------------------- #
# 排行榜守门逐字不变（明确不在授权改造范围内）
# --------------------------------------------------------------------------- #
def test_leaderboard_rejects_unknown_authorization_field(tmp_path):
    """排行榜没有 authorize_live 通道；未知授权字段必须报错，不能静默忽略。"""
    client = _make_app(tmp_path, llm_client=LiveLikeLLM(), inst="TEST",
                       candles=_crash_candles())
    r = client.post("/api/eval/leaderboard",
                    json={"inst": "TEST", "bar": "1m",
                          "blueprint": _committee_loom(),
                          "blueprint_name": "committee_bp",
                          "authorize_live": True})
    assert r.status_code == 422, r.text
    assert "authorize_live" in r.text
    assert "extra_forbidden" in r.text


# --------------------------------------------------------------------------- #
# 诚实文案：回放 miss 不再指向一个不存在的"record mode"
# --------------------------------------------------------------------------- #
def _empty_offline_client(tmp_path):
    from alphaloom.llm.recording import RecordingLLMClient
    return RecordingLLMClient(lambda _r: _wrap("{}"),
                              tmp_path / f"empty_{uuid.uuid4().hex}.sqlite",
                              model="test-model", offline=True)


def test_ablation_replay_miss_copy_points_at_live_authorization_not_a_fake_mode(tmp_path):
    """旧文案说"re-run in record mode"——那个模式当年根本不存在。新文案必须指向
    真实存在的出路：切 Live 模式并授权（Eval 页先给估算），或用离线 demo。"""
    client = _make_app(tmp_path, llm_client=_empty_offline_client(tmp_path),
                       inst="TEST", candles=_crash_candles())
    r = client.post("/api/eval/ablation",
                    json={"blueprint": _committee_loom(), "inst": "TEST", "bar": "1m"})
    assert r.status_code == 422, r.text
    msg = r.json()["detail"]["message"]
    assert "record mode" not in msg.lower()
    assert "live" in msg.lower() and "authorize" in msg.lower()
    assert "estimate" in msg.lower()
    assert "demo" in msg.lower()


def test_evolve_replay_miss_copy_points_at_live_authorization_not_a_fake_mode(tmp_path):
    client = _make_app(tmp_path, llm_client=_empty_offline_client(tmp_path))
    r = client.post("/api/evolve",
                    json={"blueprint": _ema_loom(), "inst": "BTC-USDT-SWAP",
                          "bar": "1m", "train_start_ms": 0,
                          "train_end_ms": 199 * 60_000,
                          "valid_start_ms": 200 * 60_000, "valid_end_ms": None,
                          "population": 1, "generations": 1})
    assert r.status_code == 422, r.text
    msg = r.json()["detail"]["message"]
    assert "record mode" not in msg.lower()
    assert "live" in msg.lower() and "authorize" in msg.lower()


def test_leaderboard_replay_miss_copy_promises_only_reachable_paths(tmp_path):
    """排行榜的 miss 文案只许指向**真正走得通**的出路。

    实盘验证枪毙了两版旧文案（先是"re-run in record mode"，再是"去消融授权跑一次
    同坐标，回来就能重放"）。后者两头都不通：

    1. 排行榜守门**不看缓存**——live 模式下它在任何调用之前就 409，哪怕每次调用
       都会命中刚录下的条目；
    2. 录制键含 ``model``：live 录的是 astron-code-latest、offline 查的是
       spark-x1，提示词逐字相同也对不上键。

    故本测试锁定的是**"不许诺"**：不得出现"回来 / 逐字相同 / 就能重放"这类
    保证，只保留仅基线 + 去消融·进化块评估这两条可达路径。
    """
    client = _make_app(tmp_path, llm_client=_empty_offline_client(tmp_path),
                       inst="TEST", candles=_crash_candles())
    r = client.post("/api/eval/leaderboard",
                    json={"inst": "TEST", "bar": "1m",
                          "blueprint": _committee_loom(),
                          "blueprint_name": "committee_bp"})
    assert r.status_code == 422, r.text
    msg = r.json()["detail"]["message"].lower()
    assert "record mode" not in msg                  # 第一版谎言：不存在的模式
    # 第二版谎言：一条"跑完再回来这里"的配方——两个原因都让它走不通
    for broken_promise in ("come back", "byte-identical", "exactly what this entry"):
        assert broken_promise not in msg, broken_promise
    # 可达路径其一：不带蓝图 → 三基线零 LLM，永远能跑
    assert "baseline" in msg
    # 可达路径其二：换个真的支持授权的界面去评估这张蓝图（不承诺排行榜因此变好）
    assert "ablation" in msg and "evolution" in msg
    assert "authorized live" in msg


def test_recording_seed_missing_copy_names_the_real_seed_path(tmp_path):
    """空种子库的文案不再说"re-run the demo in record mode"——种子是
    scripts/seed_recordings.py 生成的，说出真实出处。"""
    client = _make_demo_app(_empty_offline_client(tmp_path))
    r = client.post("/api/evolve", json={"demo": True})
    assert r.status_code == 422, r.text
    msg = r.json()["detail"]["message"]
    assert "record mode" not in msg.lower()
    assert "seed_recordings" in msg
