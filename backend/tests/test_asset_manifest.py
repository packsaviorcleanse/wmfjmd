# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""资产指纹（第一梯队⑦）：蓝图的隐式资产依赖在编译期变成可校验的清单。

核查确认的缺口：pa 蓝图隐式依赖 pa_prompts/ 的 24 个文件，但 .loom 无清单、
run 记录无指纹——录制层虽存了完整 prompt 却无 run_id 关联，回放证据链断在
「这次 run 用的是哪个版本的 prompt 包」。

机制：节点在 @node 声明 assets=("pa_prompts/*.txt",)（相对 nodes 包目录的 glob）；
编译期解析 glob、逐文件 sha256 → CompileResult.asset_manifest；
BacktestReport / live report 携带它落库——provenance 搭 report_json 的便车。
"""
import hashlib
from pathlib import Path

import alphaloom.nodes  # noqa: F401
from alphaloom.graph.compiler import compile_blueprint
from alphaloom.graph.model import load_loom_file

REPO = Path(__file__).resolve().parents[2]
NODES_DIR = Path(alphaloom.nodes.__file__).parent


def test_pa_blueprint_compile_yields_prompt_asset_manifest():
    bp = load_loom_file(REPO / "blueprints" / "augur.loom")
    r = compile_blueprint(bp)
    assert r.ok
    manifest = r.asset_manifest
    txts = sorted(p.name for p in (NODES_DIR / "pa_prompts").glob("*.txt"))
    assert len(manifest) == len(txts) == 24

    key = "alphaloom/nodes/pa_prompts/二元决策.txt"
    assert key in manifest
    real = hashlib.sha256((NODES_DIR / "pa_prompts" / "二元决策.txt").read_bytes()).hexdigest()
    assert manifest[key] == real                     # 指纹 = 编译时磁盘上的真实字节


def test_blueprint_without_assets_has_empty_manifest():
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    r = compile_blueprint(bp)
    assert r.ok
    assert r.asset_manifest == {}


def test_backtest_report_carries_asset_manifest(tmp_path):
    from alphaloom.backtest.runner import run_backtest
    from alphaloom.data.sqlite_source import SQLiteMarketData
    from tests.fixtures.synth import gen_candles

    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("SOL-USDT-SWAP", "5m", gen_candles(30, seed=7))
    bp = load_loom_file(REPO / "blueprints" / "ema_cross.loom")
    report = run_backtest(bp, db, inst="SOL-USDT-SWAP", bar="5m", record_dir=tmp_path)
    assert report.asset_manifest == {}               # 字段存在且随 report 落库


def test_manifest_is_a_disk_fingerprint_not_a_used_bytes_fingerprint():
    """语义锁（审计 56）：节点填了 persona_prompt 时那个文件对 run 一个字节都没
    贡献，清单**照样**记它的磁盘指纹。这是清单的真实语义——「编译那一刻磁盘上
    是哪个版本」，不是「决策读到了哪些字节」。锁住它，代码与措辞才不会再分叉。"""
    import dataclasses

    bp = load_loom_file(REPO / "blueprints" / "augur.loom")
    pa = next(n for n in bp.nodes if n.type == "pa_agent")
    override = dataclasses.replace(
        pa, params={**dict(pa.params),
                    "persona_prompt": "完全自定义的人设，不读磁盘文件。"})
    bp = dataclasses.replace(
        bp, nodes=[override if n is pa else n for n in bp.nodes])

    r = compile_blueprint(bp)

    assert r.ok, [e.to_dict() for e in r.errors]
    key = "alphaloom/nodes/pa_prompts/提示词大纲_人设与思维方式.txt"
    real = hashlib.sha256(
        (NODES_DIR / "pa_prompts" / "提示词大纲_人设与思维方式.txt").read_bytes()).hexdigest()
    assert r.asset_manifest[key] == real          # 覆盖参数不影响指纹——指纹只看磁盘

    # 而节点实际用的确实是覆盖值，不是那个被指纹的文件（两者就是分开的）
    from alphaloom.nodes.registry import create_instance
    inst = create_instance(r.nodes[override.id])
    assert inst.persona == "完全自定义的人设，不读磁盘文件。"
