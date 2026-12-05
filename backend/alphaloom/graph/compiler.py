from __future__ import annotations
import math
from dataclasses import dataclass, field
from graphlib import TopologicalSorter, CycleError
from alphaloom.graph.model import BlueprintSpec, EdgeSpec, NodeSpec, PortRef, loads_loom
from alphaloom.graph.errors import CompileError
from alphaloom.graph.types import PinType
from alphaloom.graph.cost import build_certificate, resolve_input_chars, resolve_min_bars
from alphaloom.nodes.registry import REGISTRY

@dataclass(frozen=True)
class InputBinding:
    dst_port: str
    src_node: str
    src_port: str
    feedback: bool

@dataclass
class CompileResult:
    ok: bool
    errors: list[CompileError]
    order: list[str] = field(default_factory=list)
    bindings: dict[str, list[InputBinding]] = field(default_factory=dict)
    certificate: object | None = None   # Task 6 填充
    nodes: dict = field(default_factory=dict)   # 展开后的 {node_id: NodeSpec}，runner 实例化用
    # 资产指纹（第一梯队⑦）：图内节点声明的资产文件 → sha256。随 report 落库。
    # **语义边界（如实收窄，审计 56）**：它陈述的是「**编译那一刻磁盘上**这些声明
    # 文件的字节」，不是「这次 run 实际用掉的字节」。两处它管不着：
    # (a) 本服务进程首次加载之后才在磁盘上被改动的 prompt/知识文件——节点侧是
    #     进程级 lru_cache（nodes/pa_agent.py _load_prompt、pa_prompt_assembler.
    #     _load_default、pa_decision_nodes._tree_labels 同款），会继续吐旧字节，
    #     而本清单已经记下新指纹；
    # (b) 节点填了 persona_prompt / stage1_prompt / stage2_prompt 参数时——被指纹的
    #     那个文件对这次 run 一个字节都没贡献，清单照记不误。
    # 即：可证明的是「编译时磁盘上是哪个版本」，不是「决策真正读到了哪些字节」。
    # 残留项（未实现）：真正的逐 run provenance —— 在节点装配完成后（含覆盖参数）
    # 对实际用掉的字节做一次快照并求指纹，每 run 一次。
    asset_manifest: dict = field(default_factory=dict)
    # 非致命一致性提示（③）：编译照过，但把历史陷阱显形（如窗口参数 < 节点预热期
    # ——节点 setup 的 clamp 仍是第二道防线）。复用 CompileError 结构便于前端展示。
    warnings: list[CompileError] = field(default_factory=list)

_HINTS = {
    PinType.RISK_STAMPED_SIGNAL: (
        "This input only accepts risk_stamped_signal, which is produced solely by a "
        "RiskGate node. Route the signal through a RiskGate before this node."),
}

_MAX_DEPTH = 8

def _type_ok(val, t) -> bool:
    if t is bool:
        return isinstance(val, bool)
    if t is int:
        return isinstance(val, int) and not isinstance(val, bool)
    if t is float:
        return isinstance(val, (int, float)) and not isinstance(val, bool)
    if t is str:
        return isinstance(val, str)
    return True

def validate_params(defn, params: dict, node_id):
    """Value-level param validation → (errors, warnings) of PARAM_INVALID.
    Unknown keys error on built-in nodes, warn on sandboxed (trust model).
    Enum/range constraints are enforced on built-in nodes only — sandboxed
    nodes are self-authored/untrusted, so they get type+required checks only
    (their declared choices/min/max are not treated as authoritative)."""
    errors, warnings = [], []
    specs = defn.params
    for k in params:
        if k not in specs:
            ce = CompileError("PARAM_INVALID",
                              f"unknown param {k!r} for node type {defn.type!r}",
                              node_id=node_id,
                              fix_hint=f"Remove {k!r}; it is not a parameter of {defn.type!r}.")
            (warnings if defn.sandboxed else errors).append(ce)
    for name, spec in specs.items():
        if name not in params:
            if spec.required:
                errors.append(CompileError("PARAM_INVALID",
                    f"required param {name!r} missing on {defn.type!r}",
                    node_id=node_id,
                    fix_hint=f"Set {name!r} on this node."))
            continue
        val = params[name]
        if not _type_ok(val, spec.type):
            errors.append(CompileError("PARAM_INVALID",
                f"param {name!r} expects {spec.type.__name__}, got {type(val).__name__}",
                node_id=node_id))
            continue
        if isinstance(val, float) and not math.isfinite(val):
            errors.append(CompileError(
                "PARAM_INVALID",
                f"param {name!r} must be finite, got {val!r}",
                node_id=node_id,
                fix_hint=f"Replace {name!r} with a finite number."))
            continue
        if not defn.sandboxed:
            if spec.choices and val not in [c.value for c in spec.choices]:
                errors.append(CompileError("PARAM_INVALID",
                    f"param {name!r}={val!r} not in choices {[c.value for c in spec.choices]}",
                    node_id=node_id,
                    fix_hint=f"Pick one of {[c.value for c in spec.choices]}."))
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                if spec.min is not None and val < spec.min:
                    errors.append(CompileError("PARAM_INVALID",
                        f"param {name!r}={val} below min {spec.min}",
                        node_id=node_id))
                if spec.max is not None and val > spec.max:
                    errors.append(CompileError("PARAM_INVALID",
                        f"param {name!r}={val} above max {spec.max}",
                        node_id=node_id))
    return errors, warnings

def _parse_ref_str(s) -> PortRef:
    if not isinstance(s, str) or s.count(".") != 1:
        raise ValueError(f"expected 'node.port', got {s!r}")
    n, p = s.split(".")
    if not n or not p:
        raise ValueError(f"expected 'node.port', got {s!r}")
    return PortRef(n, p)

def _expand_subgraphs(bp, depth=0):
    if depth > _MAX_DEPTH:
        return None, [CompileError("PARAM_INVALID", f"subgraph nesting exceeds {_MAX_DEPTH}",
                                   fix_hint="Flatten your subgraph hierarchy.")]
    if not any(n.type == "subgraph" for n in bp.nodes):
        return bp, []
    import json as _json
    nodes, edges, errors = [], [], []
    in_map, out_map = {}, {}
    for n in bp.nodes:
        if n.type != "subgraph":
            nodes.append(n)
            continue
        try:
            inner = loads_loom(_json.dumps(n.params["blueprint"]))
        except Exception as exc:
            errors.append(CompileError("PARAM_INVALID", f"subgraph {n.id}: bad blueprint ({exc!r})",
                                       node_id=n.id))
            continue
        inner, sub_errs = _expand_subgraphs(inner, depth + 1)
        if sub_errs:
            errors.extend(sub_errs)
            continue
        pre = f"{n.id}/"
        nodes.extend(NodeSpec(pre + m.id, m.type, m.params) for m in inner.nodes)
        edges.extend(EdgeSpec(PortRef(pre + e.src.node_id, e.src.port),
                              PortRef(pre + e.dst.node_id, e.dst.port), e.feedback)
                     for e in inner.edges)
        try:
            for outer_port, ref in n.params.get("inputs", {}).items():
                r = _parse_ref_str(ref)
                in_map[PortRef(n.id, outer_port)] = PortRef(pre + r.node_id, r.port)
            for outer_port, ref in n.params.get("outputs", {}).items():
                r = _parse_ref_str(ref)
                out_map[PortRef(n.id, outer_port)] = PortRef(pre + r.node_id, r.port)
        except (ValueError, AttributeError, TypeError) as exc:
            errors.append(CompileError("PARAM_INVALID",
                                       f"subgraph {n.id}: bad port mapping ({exc})",
                                       node_id=n.id,
                                       fix_hint="inputs/outputs must map port names to "
                                                "'innerNode.port' strings."))
            continue
    if errors:
        return None, errors
    for e in bp.edges:
        edges.append(EdgeSpec(out_map.get(e.src, e.src), in_map.get(e.dst, e.dst), e.feedback))
    flat = BlueprintSpec(bp.id, bp.name, nodes, edges, bp.meta)
    return _expand_subgraphs(flat, depth + 1)

def compile_blueprint(bp: BlueprintSpec, *, bars_per_day: int = 1440) -> CompileResult:
    bp2, exp_errors = _expand_subgraphs(bp)
    if exp_errors:
        return CompileResult(False, exp_errors)
    bp = bp2
    errors: list[CompileError] = []
    seen: set[str] = set()
    for n in bp.nodes:
        if n.id in seen:
            errors.append(CompileError("DUP_NODE_ID", f"duplicate node id {n.id!r}", node_id=n.id))
        seen.add(n.id)
        if n.type not in REGISTRY:
            errors.append(CompileError("UNKNOWN_NODE_TYPE", f"unknown node type {n.type!r}",
                                       node_id=n.id,
                                       fix_hint=f"Available types: {sorted(REGISTRY)[:20]}"))
    if errors:
        return CompileResult(False, errors)

    defs = {n.id: REGISTRY[n.type] for n in bp.nodes}
    bindings: dict[str, list[InputBinding]] = {n.id: [] for n in bp.nodes}
    taken: set[tuple[str, str]] = set()
    for e in bp.edges:
        src_ok = e.src.node_id in defs and e.src.port in defs[e.src.node_id].outputs
        dst_ok = e.dst.node_id in defs and e.dst.port in defs[e.dst.node_id].inputs
        if not src_ok or not dst_ok:
            bad_node = e.src.node_id if not src_ok else e.dst.node_id
            hint = None
            if bad_node in defs:
                d = defs[bad_node]
                hint = (f"Node {bad_node!r} has inputs {sorted(d.inputs)} "
                        f"and outputs {sorted(d.outputs)}.")
            errors.append(CompileError(
                "BAD_PORT_REF",
                f"edge {e.src.node_id}.{e.src.port} -> {e.dst.node_id}.{e.dst.port} references unknown node/port",
                node_id=bad_node, fix_hint=hint))
            continue
        key = (e.dst.node_id, e.dst.port)
        if key in taken:
            errors.append(CompileError(
                "DUP_INPUT", f"input port {e.dst.node_id}.{e.dst.port} is wired more than once",
                node_id=e.dst.node_id, port=e.dst.port,
                fix_hint="Each input port accepts exactly one incoming edge; remove the extra edge."))
            continue
        taken.add(key)
        t_out = defs[e.src.node_id].outputs[e.src.port]
        t_in = defs[e.dst.node_id].inputs[e.dst.port]
        if t_out is not t_in:
            errors.append(CompileError(
                "TYPE_MISMATCH",
                f"{e.dst.node_id}.{e.dst.port} expects {t_in.value}, got {t_out.value} "
                f"from {e.src.node_id}.{e.src.port}",
                node_id=e.dst.node_id, port=e.dst.port,
                fix_hint=_HINTS.get(t_in, f"Produce a {t_in.value} value upstream.")))
            continue
        bindings[e.dst.node_id].append(InputBinding(e.dst.port, e.src.node_id, e.src.port, e.feedback))
    for n in bp.nodes:
        optional = getattr(defs[n.id], "optional_inputs", frozenset())
        for port, pin in defs[n.id].inputs.items():
            if port in optional:
                continue
            if (n.id, port) not in taken:
                errors.append(CompileError(
                    "MISSING_INPUT",
                    f"input port {n.id}.{port} expects {pin.value} but is not wired",
                    node_id=n.id, port=port,
                    fix_hint="Connect this input to an upstream output of the same pin type."))
    if errors:
        return CompileResult(False, errors)

    deps = {n.id: {b.src_node for b in bindings[n.id] if not b.feedback} for n in bp.nodes}
    ts = TopologicalSorter(deps)
    try:
        ts.prepare()
    except CycleError as ce:
        return CompileResult(False, [CompileError(
            "ILLEGAL_CYCLE", f"cycle without feedback edge: {ce.args[1]}",
            fix_hint="Mark exactly the intentional back edge with \"feedback\": true; "
                     "feedback values are delivered on the NEXT bar.")])
    order: list[str] = []
    while ts.is_active():                 # 排序波次 Kahn：规范拓扑序
        ready = sorted(ts.get_ready())    # 跨进程/跨声明序确定（录制回放依赖）
        order.extend(ready)
        ts.done(*ready)

    # 钩子解析前置检查（③/⑥）：异常 → 结构化 PARAM_INVALID，绝不让
    # POST /api/compile 500——编译此前从不执行节点代码，这是新增的失败面。
    specs = {n.id: n for n in bp.nodes}
    warnings: list[CompileError] = []
    resolved_min_bars: dict[str, int] = {}
    for nid in order:
        perr, pwarn = validate_params(defs[nid], specs[nid].params, nid)
        errors.extend(perr)
        warnings.extend(pwarn)
        try:
            resolved_min_bars[nid] = resolve_min_bars(defs[nid], specs[nid].params)
        except Exception as exc:
            errors.append(CompileError(
                "PARAM_INVALID",
                f"min_bars resolution failed for {nid!r}: {exc}",
                node_id=nid,
                fix_hint="Check this node's params: the warmup hook could not "
                         "interpret them (e.g. a non-integer period)."))
            continue
        try:
            resolve_input_chars(defs[nid], specs[nid].params)
        except Exception as exc:
            errors.append(CompileError(
                "PARAM_INVALID",
                f"input-chars estimation failed for {nid!r}: {exc}",
                node_id=nid,
                fix_hint="Check this node's params: the input estimator could "
                         "not interpret them."))
    if errors:
        return CompileResult(False, errors, warnings=warnings)
    for nid in order:
        # 历史陷阱显形：显式窗口参数小于节点预热期（如 pa context_bars<20 自砖）。
        # WARNING 不挡编译——节点 setup 的 clamp 保留为第二道防线。
        win = specs[nid].params.get("context_bars")
        if isinstance(win, int) and win < resolved_min_bars[nid]:
            warnings.append(CompileError(
                "WARMUP_WINDOW",
                f"context_bars={win} on {nid!r} is below its warmup "
                f"min_bars={resolved_min_bars[nid]}; the node will clamp it up",
                node_id=nid,
                fix_hint=f"Set context_bars >= {resolved_min_bars[nid]}."))

    # 权威链一致性（①b）：feed params 只是 Studio 展示默认——与 meta.run_defaults
    # 不一致多半是改了一处忘另一处。WARNING 不挡编译（run 坐标真正来自 API 请求体）。
    run_defaults = (bp.meta or {}).get("run_defaults")
    if isinstance(run_defaults, dict):
        for n in bp.nodes:
            if n.type != "candle_feed":
                continue
            for key in ("inst", "bar"):
                declared, feed_val = run_defaults.get(key), n.params.get(key)
                if declared and feed_val and str(feed_val) != str(declared):
                    warnings.append(CompileError(
                        "RUN_DEFAULTS_MISMATCH",
                        f"feed {n.id!r} declares {key}={feed_val!r} but "
                        f"meta.run_defaults says {declared!r}",
                        node_id=n.id,
                        fix_hint="Align the feed param with meta.run_defaults "
                                 "(the run's real coordinates come from the API "
                                 "request, not the feed param)."))

    cert = build_certificate([(nid, defs[nid], specs[nid].params) for nid in order],
                             bars_per_day)
    return CompileResult(True, [], order, bindings, cert,
                         nodes=specs,
                         asset_manifest=_build_asset_manifest(defs.values()),
                         warnings=warnings)


def _build_asset_manifest(node_defs) -> dict[str, str]:
    """解析图内节点声明的资产 glob（相对 nodes 包目录），逐文件 sha256。

    键为稳定的包内 POSIX 路径（alphaloom/nodes/...），值为编译时磁盘字节的指纹。
    同一文件被多个节点声明时只算一次；glob 未命中不报错（缺失文件由节点自身
    的加载回退负责——指纹层只陈述"当下磁盘上有什么"）。"""
    import hashlib
    from pathlib import Path

    import alphaloom.nodes as _nodes_pkg
    nodes_dir = Path(_nodes_pkg.__file__).parent
    manifest: dict[str, str] = {}
    for nd in node_defs:
        for pattern in getattr(nd, "assets", ()) or ():
            for path in sorted(nodes_dir.glob(pattern)):
                if not path.is_file():
                    continue
                key = "alphaloom/nodes/" + path.relative_to(nodes_dir).as_posix()
                if key not in manifest:
                    manifest[key] = hashlib.sha256(path.read_bytes()).hexdigest()
    return manifest
