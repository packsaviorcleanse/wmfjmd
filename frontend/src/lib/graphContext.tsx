import { createContext, useCallback, useContext, useEffect, useMemo, useState,
         type ReactNode } from "react";
import type { Loom } from "./loom";

export type GraphLens = "author" | "live" | "time" | "audit" | "verdict";
export type GraphDocumentState =
  | "loading" | "empty" | "draft" | "compiled" | "blocked" | "frozen";
export type GraphEvidenceState = "none" | "loading" | "partial" | "complete" | "error";

export interface GraphMarketContext {
  inst?: string | null;
  bar?: string | null;
  startMs?: number | null;
  endMs?: number | null;
}

export interface GraphFocusContext {
  nodeId?: string | null;
  eventIdx?: number | null;
  barIdx?: number | null;
  ts?: number | null;
}

export interface GraphSurfaceState {
  lens: GraphLens;
  documentState: GraphDocumentState;
  evidenceState?: GraphEvidenceState;
  blueprint?: Loom | null;
  blueprintId?: string | null;
  blueprintName?: string | null;
  fingerprint?: string | null;
  draftBlueprintId?: string | null;
  draftFingerprint?: string | null;
  runId?: string | null;
  runStatus?: string | null;
  market?: GraphMarketContext | null;
  order?: string[];
  activeNodeIds?: string[];
  visitedNodeIds?: string[];
  blockedNodeIds?: string[];
  skippedNodeIds?: string[];
  missingEvidenceNodeIds?: string[];
  focus?: GraphFocusContext | null;
  note?: string | null;
  onNodeSelect?: (nodeId: string) => void;
}

type OwnedSurface = { owner: string; state: GraphSurfaceState } | null;

interface GraphContextValue {
  surface: GraphSurfaceState | null;
  publish: (owner: string, state: GraphSurfaceState) => void;
  clear: (owner: string) => void;
}

const GraphContext = createContext<GraphContextValue | null>(null);
const FALLBACK_CONTEXT: GraphContextValue = {
  surface: null,
  publish: () => {},
  clear: () => {},
};

export function fingerprintLoom(loom: Loom | null | undefined): string | null {
  if (!loom) return null;
  // The passport identifies the graph document, not its current canvas layout.
  // Studio round-trips add `meta.positions`, so hashing raw JSON made one saved
  // blueprint appear to be two different agents across author/run/audit views.
  // Stable object-key ordering also keeps fingerprints identical after a JSON
  // parser or API serializer reorders otherwise-equivalent parameter objects.
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, normalize(child)]));
  };
  const { positions: _canvasPositions, ...semanticMeta } = loom.meta ?? {};
  const text = JSON.stringify(normalize({ ...loom, meta: semanticMeta }));
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function GraphContextProvider({ children }: { children: ReactNode }) {
  const [owned, setOwned] = useState<OwnedSurface>(null);
  const publish = useCallback((owner: string, state: GraphSurfaceState) => {
    setOwned({ owner, state });
  }, []);
  const clear = useCallback((owner: string) => {
    setOwned((current) => current?.owner === owner ? null : current);
  }, []);
  const value = useMemo<GraphContextValue>(() => ({
    surface: owned?.state ?? null,
    publish,
    clear,
  }), [clear, owned, publish]);
  return <GraphContext.Provider value={value}>{children}</GraphContext.Provider>;
}

export function useGraphContext(): GraphContextValue {
  return useContext(GraphContext) ?? FALLBACK_CONTEXT;
}

/**
 * A route owns the global graph bars while it is mounted. Cleanup is owner-aware:
 * a late unmount can never erase the next route's freshly-published context.
 */
export function usePublishGraphSurface(owner: string, state: GraphSurfaceState): void {
  const { publish, clear } = useGraphContext();
  useEffect(() => {
    publish(owner, state);
  }, [owner, publish, state]);
  useEffect(() => () => clear(owner), [clear, owner]);
}
