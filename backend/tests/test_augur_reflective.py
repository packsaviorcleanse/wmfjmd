# 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import json
from pathlib import Path

import alphaloom.nodes  # 注册节点
from alphaloom.graph.model import loads_loom
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.data.source import bar_to_ms

REPO = Path(__file__).resolve().parents[2]


def _loom():
    return loads_loom((REPO / "blueprints" / "augur_reflective_v1.loom").read_text(encoding="utf-8"))


def test_augur_reflective_compiles_and_wires_the_loop():
    bp = _loom()
    assert "v1" in bp.name          # 改名后 v1 标识仍在
    assert bp.id == "augur_reflective_v1"
    types = {n.id: n.type for n in bp.nodes}
    # 反思闭环三件套齐全
    assert types.get("pred_ref") == "prediction_reflector"
    assert types.get("xp_write") == "experience_write"
    assert types.get("exp") == "experience_retrieve"
    # Augur 打开经验消费
    pa = next(n for n in bp.nodes if n.id == "pa")
    assert pa.params.get("use_experience") is True
    # exp 与 xp_write 共享同一经验库
    exp = next(n for n in bp.nodes if n.id == "exp")
    xpw = next(n for n in bp.nodes if n.id == "xp_write")
    assert exp.params.get("db_path") == xpw.params.get("db_path")
    # 编译通过、类型/接线合法
    r = compile_blueprint(bp, bars_per_day=86_400_000 // bar_to_ms("15m"))
    assert r.ok, [e.to_dict() for e in r.errors]
    # 关键边：pa.signal → pred_ref.signal，pred_ref.verdict → xp_write.verdict
    # （dst_node 是 bindings 的字典键，binding 上只有 src_node/src_port/dst_port）
    edges = {(b.src_node, b.src_port, dst_node, b.dst_port)
             for dst_node, binds in r.bindings.items() for b in binds}
    assert ("pa", "signal", "pred_ref", "signal") in edges
    assert ("pred_ref", "verdict", "xp_write", "verdict") in edges

    # gateProtocol 说明卡必须与配置一致：既然打开了经验/反思，就不能还写"默认关闭"
    steps = bp.meta.get("gateProtocol", {}).get("steps", [])
    blob = json.dumps(steps, ensure_ascii=False)
    assert "use_experience=false" not in blob and "默认关闭" not in blob
    assert any(s.get("id") == "reflection" for s in steps)   # 反思步骤已在协议里


def test_prediction_reflection_loop_writes_lessons_end_to_end(tmp_path):
    # 用真 Augur·Reflective 蓝图跑回测：脚本化 PA 每根出 next_bar_prediction，
    # 反思节点判对错写库，之后同桶的棒能检索到 lessons —— 闭环真转起来。
    import uuid
    from alphaloom.backtest.runner import run_backtest
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from alphaloom.llm.recording import RecordingLLMClient
    from alphaloom.memory.experience_store import ExperienceStore
    from tests.test_pa_live_soak import PATransport
    from tests.fixtures.synth import gen_candles

    bp = _loom()
    xp_db = str(tmp_path / "xp.sqlite")
    for n in bp.nodes:                       # 把经验库指向隔离的 tmp（不污染 data/）
        if n.id in ("exp", "xp_write"):
            n.params["db_path"] = xp_db

    src = SQLiteMarketData(tmp_path / "demo.sqlite")
    candles = gen_candles(60, seed=777, trend=0.0015, start_price=100)
    src.insert_candles("SOL-USDT-SWAP", "15m", candles)
    llm = RecordingLLMClient(PATransport(), tmp_path / f"llm_{uuid.uuid4().hex}.sqlite",
                             model="reflective-model", offline=False)

    rep = run_backtest(bp, src, inst="SOL-USDT-SWAP", bar="15m",
                       initial_cash=10_000.0, fee_rate=0.0005, llm=llm)
    assert rep.bars == 60

    # 经验库真被写入 pred_hit/pred_miss 教训（闭环转起来的证据）
    store = ExperienceStore(xp_db)
    found = False
    for bucket in ("trend_up", "trend_down", "range"):
        hits = store.retrieve(bucket=bucket, top_k=50, as_of=candles[-1]["ts"] + 1)
        if hits:
            assert all(h["lesson"] for h in hits)
            assert any(("call" in h["lesson"]) or ("recalibrate" in h["lesson"]) for h in hits)
            found = True
            break
    assert found, "经验库里没有任何预测反思教训——闭环没转起来"
