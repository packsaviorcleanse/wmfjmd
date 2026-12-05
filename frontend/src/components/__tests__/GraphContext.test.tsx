// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import GraphPassport from "../GraphPassport";
import GraphSpine from "../GraphSpine";
import { fingerprintLoom, GraphContextProvider, usePublishGraphSurface,
         type GraphSurfaceState } from "../../lib/graphContext";
import { setLang } from "../../lib/i18n";
import type { Loom } from "../../lib/loom";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOOM: Loom = {
  id: "passport-demo",
  name: "Passport Demo",
  nodes: [
    { id: "feed", type: "source", params: {} },
    { id: "decision", type: "agent", params: {} },
    { id: "risk", type: "risk", params: {} },
  ],
  edges: [
    { from: "feed.out", to: "decision.in" },
    { from: "decision.out", to: "risk.in" },
  ],
  meta: {},
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function Publisher({ onNodeSelect }: { onNodeSelect: (nodeId: string) => void }) {
  const state = useMemo<GraphSurfaceState>(() => ({
    lens: "verdict",
    documentState: "frozen",
    evidenceState: "complete",
    blueprint: LOOM,
    runId: "run-passport-demo",
    runStatus: "completed",
    market: { inst: "BTC-USDT-SWAP", bar: "5m" },
    visitedNodeIds: ["feed", "decision"],
    missingEvidenceNodeIds: ["risk"],
    focus: { nodeId: "decision", eventIdx: 8 },
    draftFingerprint: "different-draft",
    onNodeSelect,
  }), [onNodeSelect]);
  usePublishGraphSurface("test", state);
  return null;
}

async function render(onNodeSelect: (nodeId: string) => void) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(GraphContextProvider, null,
      createElement(Publisher, { onNodeSelect }),
      createElement(GraphPassport),
      createElement(GraphSpine)));
    await Promise.resolve();
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  setLang("zh");
});

describe("global graph passport and spine", () => {
  it("keeps semantic identity stable across canvas layout and JSON key ordering", () => {
    const rearranged: Loom = {
      ...LOOM,
      nodes: LOOM.nodes.map((node, index) => ({
        type: node.type,
        id: node.id,
        params: index === 1 ? { threshold: 2, mode: "strict" } : node.params,
      })),
      meta: { positions: { feed: { y: 90, x: 20 } } },
    };
    const sameGraphDifferentLayout: Loom = {
      ...rearranged,
      nodes: rearranged.nodes.map((node) => node.id === "decision"
        ? { ...node, params: { mode: "strict", threshold: 2 } }
        : node),
      meta: { positions: { feed: { x: 900, y: 300 } } },
    };
    const changedGraph: Loom = {
      ...sameGraphDifferentLayout,
      nodes: sameGraphDifferentLayout.nodes.map((node) => node.id === "decision"
        ? { ...node, params: { mode: "strict", threshold: 3 } }
        : node),
    };

    expect(fingerprintLoom(rearranged)).toBe(fingerprintLoom(sameGraphDifferentLayout));
    expect(fingerprintLoom(changedGraph)).not.toBe(fingerprintLoom(sameGraphDifferentLayout));
  });

  it("keeps frozen identity, paper boundary, and evidence states in one shared context", async () => {
    setLang("en");
    const onNodeSelect = vi.fn();
    const view = await render(onNodeSelect);

    expect(view.textContent).toContain("Passport Demo");
    expect(view.textContent).toContain("run frozen");
    expect(view.textContent).toContain("Paper-live · no exchange orders");
    expect(view.textContent).toContain("The canvas draft differs from this run's frozen graph");
    expect(view.querySelector(".al-graph-node.is-focused")?.textContent).toContain("decision");
    expect(view.querySelector(".al-graph-node.is-missing")?.textContent).toContain("risk");

    const risk = view.querySelector("button[aria-label='risk: missing evidence']") as HTMLButtonElement;
    act(() => risk.click());
    expect(onNodeSelect).toHaveBeenCalledWith("risk");
  });
});
