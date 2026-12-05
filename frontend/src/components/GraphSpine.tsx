import { useMemo } from "react";
import { useGraphContext } from "../lib/graphContext";
import { isGateProtocol, localize, type GateProtocolCard, type Loom } from "../lib/loom";
import { useLang } from "../lib/i18n";

const COPY = {
  zh: {
    label: "图脊柱", declared: "蓝图声明路径", derived: "按拓扑推导",
    loading: "正在读取图结构", empty: "没有可展示的节点",
    other: "其余节点", layer: "拓扑层",
    idle: "未经过", visited: "已有证据", active: "当前活跃", blocked: "受阻",
    skipped: "未走分支", missing: "缺少证据", focused: "当前选中",
  },
  en: {
    label: "Graph spine", declared: "Blueprint-declared path", derived: "Topologically derived",
    loading: "Reading graph structure", empty: "No nodes to show",
    other: "Other nodes", layer: "Topology layer",
    idle: "not visited", visited: "evidence recorded", active: "active now", blocked: "blocked",
    skipped: "branch not taken", missing: "missing evidence", focused: "selected",
  },
} as const;

type Stage = { id: string; label: string; nodeIds: string[]; declared: boolean };

function nodeId(ref: string): string { return ref.split(".", 1)[0]; }

function topologicalLayers(loom: Loom, preferredOrder: string[] = []): string[][] {
  const ids = loom.nodes.map((node) => node.id);
  const known = new Set(ids);
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, [] as string[]]));
  for (const edge of loom.edges) {
    if (edge.feedback) continue;
    const source = nodeId(edge.from);
    const target = nodeId(edge.to);
    if (!known.has(source) || !known.has(target) || source === target) continue;
    outgoing.get(source)!.push(target);
    indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }
  const rank = new Map(preferredOrder.map((id, index) => [id, index]));
  const sort = (values: string[]) => values.sort((a, b) =>
    (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER)
    || ids.indexOf(a) - ids.indexOf(b));
  let frontier = sort(ids.filter((id) => (indegree.get(id) ?? 0) === 0));
  const layers: string[][] = [];
  const seen = new Set<string>();
  while (frontier.length) {
    layers.push(frontier);
    const next: string[] = [];
    for (const source of frontier) {
      seen.add(source);
      for (const target of outgoing.get(source) ?? []) {
        indegree.set(target, (indegree.get(target) ?? 0) - 1);
        if ((indegree.get(target) ?? 0) === 0) next.push(target);
      }
    }
    frontier = sort([...new Set(next)]);
  }
  const cyclic = ids.filter((id) => !seen.has(id));
  if (cyclic.length) layers.push(sort(cyclic));
  return layers;
}
function declaredStages(loom: Loom, lang: "zh" | "en"): Stage[] | null {
  const protocol = loom.meta?.gateProtocol;
  if (!isGateProtocol(protocol) || !protocol.steps?.length) return null;
  const valid = new Set(loom.nodes.map((node) => node.id));
  const mapped = new Set<string>();
  const cards = [...protocol.steps, ...(protocol.sidecars ?? [])];
  const stages = cards.map((card: GateProtocolCard, index) => {
    const ids = [...new Set((card.nodes ?? []).filter((id) => valid.has(id)))];
    ids.forEach((id) => mapped.add(id));
    return {
      id: card.id || `stage-${index}`,
      label: localize(card.title, lang, card.id || `stage ${index + 1}`),
      nodeIds: ids,
      declared: true,
    };
  }).filter((stage) => stage.nodeIds.length);
  const remaining = loom.nodes.map((node) => node.id).filter((id) => !mapped.has(id));
  if (remaining.length) stages.push({ id: "other", label: COPY[lang].other, nodeIds: remaining, declared: true });
  return stages.length ? stages : null;
}

function nodeState(node: string, sets: {
  active: Set<string>; visited: Set<string>; blocked: Set<string>; skipped: Set<string>;
  missing: Set<string>; focused: string | null;
}): "idle" | "visited" | "active" | "blocked" | "skipped" | "missing" | "focused" {
  if (sets.blocked.has(node)) return "blocked";
  if (sets.active.has(node)) return "active";
  if (sets.focused === node) return "focused";
  if (sets.missing.has(node)) return "missing";
  if (sets.skipped.has(node)) return "skipped";
  if (sets.visited.has(node)) return "visited";
  return "idle";
}

export default function GraphSpine({ hidden = false }: { hidden?: boolean }) {
  const { lang } = useLang();
  const { surface } = useGraphContext();
  const l = COPY[lang];
  const loom = surface?.blueprint ?? null;
  const stages = useMemo(() => {
    if (!loom?.nodes.length) return [];
    const declared = declaredStages(loom, lang);
    if (declared) return declared;
    return topologicalLayers(loom, surface?.order).map((ids, index) => ({
      id: `layer-${index}`,
      label: `${l.layer} ${index + 1}`,
      nodeIds: ids,
      declared: false,
    }));
  }, [l.layer, lang, loom, surface?.order]);
  if (hidden) return null;

  if (!surface || surface.documentState === "loading") {
    return (
      <section className="al-graph-spine is-loading" aria-label={l.label} role="status">
        <span>{l.label}</span><strong>{l.loading}</strong><i /><i /><i />
      </section>
    );
  }

  if (!loom?.nodes.length || !stages.length) {
    return (
      <section className="al-graph-spine is-empty" aria-label={l.label}>
        <span>{l.label}</span><strong>{l.empty}</strong>
      </section>
    );
  }

  const sets = {
    active: new Set(surface.activeNodeIds ?? []),
    visited: new Set(surface.visitedNodeIds ?? []),
    blocked: new Set(surface.blockedNodeIds ?? []),
    skipped: new Set(surface.skippedNodeIds ?? []),
    missing: new Set(surface.missingEvidenceNodeIds ?? []),
    focused: surface.focus?.nodeId ?? null,
  };
  const declared = stages.every((stage) => stage.declared);

  return (
    <section className="al-graph-spine" aria-label={l.label} data-testid="graph-spine">
      <div className="al-graph-spine__title">
        <strong>{l.label}</strong>
        <span>{declared ? l.declared : l.derived}</span>
      </div>
      <div className="al-graph-spine__track" role="list" aria-label={declared ? l.declared : l.derived}>
        {stages.map((stage, stageIndex) => (
          <div className="al-graph-spine__segment" role="listitem" key={stage.id}>
            {stageIndex > 0 && <span className="al-graph-spine__arrow" aria-hidden="true">→</span>}
            <div className="al-graph-spine__stage">
              <span className="al-graph-spine__stage-label">{stage.label}</span>
              <div className="al-graph-spine__nodes">
                {stage.nodeIds.map((id) => {
                  const state = nodeState(id, sets);
                  const label = `${id}: ${l[state]}`;
                  return (
                    <button key={id} type="button" className={`al-graph-node is-${state}`}
                            aria-label={label} aria-current={state === "focused" ? "true" : undefined}
                            title={label} onClick={() => surface.onNodeSelect?.(id)}>
                      <span aria-hidden="true" />{id}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
