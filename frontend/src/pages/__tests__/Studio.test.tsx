// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import Studio, { certCompileBar } from "../Studio";
import { setLang } from "../../lib/i18n";
import type { Loom, NodeDef } from "../../lib/loom";

// —— @xyflow/react mock ——
// XYFlow is impossible to drive synthetically in jsdom (real drag/DnD/measuring),
// so we replace it with: real useState-backed useNodesState/useEdgesState (so the
// page's controlled-graph logic runs for real), and a ReactFlow stand-in that (a)
// renders one <div data-node-id> per node exposing position + breakpointLocked and
// (b) captures its props into `mocks.flowProps` so a test can invoke onNodeDragStop /
// onNodesChange the way a real drag gesture would.
const mocks = vi.hoisted(() => ({
  flowProps: undefined as undefined | Record<string, any>,
  flowMounts: 0,
  fitView: vi.fn(),
  runSocket: { send: vi.fn(), close: vi.fn() },
  runSocketCb: undefined as undefined | ((ev: Record<string, unknown>) => void),
  runSocketClose: undefined as undefined | (() => void),
  lastRunSocketId: undefined as undefined | string,
  // Copilot generate now runs over the NDJSON stream route; the panel awaits the same
  // {loom, notes} payload, so this page-level test only needs the stub renamed.
  streamCopilotBlueprint: vi.fn(),
}));

vi.mock("@xyflow/react", async () => {
  const react = await import("react");
  const applyChanges = (changes: any[], items: any[]) => {
    let next = items;
    for (const ch of changes) {
      if (ch.type === "position" && ch.position) {
        next = next.map((n) => (n.id === ch.id ? { ...n, position: ch.position } : n));
      } else if (ch.type === "remove") {
        next = next.filter((n) => n.id !== ch.id);
      } else if (ch.type === "select") {
        next = next.map((n) => (n.id === ch.id ? { ...n, selected: ch.selected } : n));
      }
    }
    return next;
  };
  const useNodesState = (initial: any[]) => {
    const [nodes, setNodes] = react.useState(initial);
    const onNodesChange = react.useCallback(
      (changes: any[]) => setNodes((nds: any[]) => applyChanges(changes, nds)), []);
    return [nodes, setNodes, onNodesChange];
  };
  const useEdgesState = (initial: any[]) => {
    const [edges, setEdges] = react.useState(initial);
    const onEdgesChange = react.useCallback(
      (changes: any[]) => setEdges((eds: any[]) => applyChanges(changes, eds)), []);
    return [edges, setEdges, onEdgesChange];
  };
  const addEdge = (conn: any, edges: any[]) =>
    [...edges, { id: `e${edges.length}`, ...conn }];
  const ReactFlow = (props: Record<string, any>) => {
    react.useEffect(() => {
      mocks.flowMounts += 1;
      props.onInit?.({ fitView: mocks.fitView });
    }, []);
    mocks.flowProps = props;
    return react.createElement("div", { "data-testid": "rf" },
      (props.nodes ?? []).map((n: any) =>
        react.createElement("div", {
          key: n.id,
          "data-node-id": n.id,
          "data-bp-locked": n.data?.breakpointLocked ? "1" : "0",
          // 审计 A：节点绑的是**哪一份** NodeDef（注册表变动后必须跟着换）——
          // 真实画布靠引脚渲染看出来，这里把定义的关键面暴露给断言。
          "data-def-cat": String(n.data?.def?.category ?? ""),
          "data-def-outs": Object.keys(n.data?.def?.outputs ?? {}).sort().join(","),
          "data-bp": n.data?.breakpoint ? "1" : "0",
          "data-x": String(Math.round(n.position?.x ?? 0)),
          "data-y": String(Math.round(n.position?.y ?? 0)),
        })));
  };
  const Passthrough = () => react.createElement("div");
  return {
    ReactFlow, Background: Passthrough, Controls: Passthrough,
    Handle: Passthrough, Position: { Left: "left", Right: "right" },
    addEdge, useNodesState, useEdgesState,
    ConnectionLineType: { SmoothStep: "smoothstep" },
    MarkerType: { ArrowClosed: "arrowclosed" },
  };
});

const nodeDefs: NodeDef[] = [
  { type: "candle_feed", category: "data", inputs: {}, outputs: { out: "candle" },
    params: {}, cost: {}, title: "Candle Feed", description: "", icon: "" },
  { type: "ema", category: "indicator", inputs: { candle: "candle" }, outputs: { value: "series" },
    params: { period: { type: "int", widget: "number", required: false, advanced: false,
      unit: "", label: { en: "Period" }, help: "", choices: [], min: 1, max: null, step: null, default: 12 } },
    cost: {}, title: "EMA", description: "", icon: "" },
];

// 注册成功后 /api/nodes 重拉回来的那一个（沙箱热注册进同一个进程级 REGISTRY）。
// 注意它**没有** sandboxed 字段——后端 GET /api/nodes 的序列化白名单今天就是不带
// （api/app.py::nodes()），徽标只能靠 Studio 记的"本会话注册过的 type"点亮。
const customNodeDef: NodeDef = {
  type: "custom_zscore", category: "indicator", inputs: { candle: "candle" },
  outputs: { value: "series" }, params: {}, cost: {},
  title: "Z Score", description: "", icon: "",
};

const blueprintA: Loom = {
  id: "demo_bp", name: "Demo A",
  nodes: [{ id: "feed", type: "candle_feed", params: {} },
          { id: "ema", type: "ema", params: { period: 12 } }],
  edges: [{ from: "feed.out", to: "ema.candle" }],
  meta: { positions: { feed: { x: 40, y: 40 }, ema: { x: 280, y: 40 } } },
};
const blueprintB: Loom = {
  id: "demo_bp_b", name: "Demo B",
  nodes: [{ id: "feed_b", type: "candle_feed", params: {} },
          { id: "ema_b", type: "ema", params: { period: 20 } }],
  edges: [],
  meta: { positions: { feed_b: { x: 60, y: 60 }, ema_b: { x: 300, y: 60 } } },
};

const api = vi.hoisted(() => ({
  getNodes: vi.fn(),
  listBlueprints: vi.fn(),
  getBlueprint: vi.fn(),
  getMarketCatalog: vi.fn(),
  compileLoom: vi.fn(),
  startRun: vi.fn(),
  getRun: vi.fn(),
  saveBlueprint: vi.fn(),
  // T4：自定义节点注册（作者面板打的那一发）。
  registerCustomNode: vi.fn(),
  // missing-UI W1：生命周期删除（S3 蓝图 / S4 自定义节点）。
  deleteBlueprint: vi.fn(),
  deleteCustomNode: vi.fn(),
}));

// 网络调用替身；纯函数（sandboxRejectionOf 等）保持真实。
vi.mock("../../lib/api", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  return { ...actual, ...api };
});
// keep computeDiff (pure) real; only stub the network call the Copilot panel makes
vi.mock("../../lib/copilot", async (importActual) => {
  const actual = await importActual<Record<string, unknown>>();
  return { ...actual, streamCopilotBlueprint: mocks.streamCopilotBlueprint };
});
vi.mock("../../lib/ws", () => ({
  openRunSocket: vi.fn((runId: string, cb: (ev: Record<string, unknown>) => void, onClose?: () => void) => {
    mocks.lastRunSocketId = runId;
    mocks.runSocketCb = cb;
    mocks.runSocketClose = onClose;
    return mocks.runSocket;
  }),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function render(): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(createElement(Studio)); });
  return container;
}

async function waitFor(assertion: () => void) {
  const deadline = Date.now() + 1500;
  let lastError: unknown = null;
  while (Date.now() < deadline) {
    // the poll delay runs INSIDE act so a debounced-compile promise that resolves
    // during the window updates state within act() (no act warning).
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    try { assertion(); return; }
    catch (err) { lastError = err; }
  }
  throw lastError;
}

const buttons = (v: HTMLElement) => Array.from(v.querySelectorAll("button"));
const btnByText = (v: HTMLElement, text: string) =>
  buttons(v).find((b) => b.textContent?.includes(text));
const click = async (el: Element) => {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); await Promise.resolve(); });
};
const decideConfirmation = async (v: HTMLElement, accept: boolean) => {
  await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")).toBeTruthy());
  await click(v.querySelector(`[data-testid='confirm-${accept ? "accept" : "cancel"}']`)!);
  await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")).toBeNull());
};
const nodeIds = (v: HTMLElement) =>
  Array.from(v.querySelectorAll("[data-node-id]")).map((e) => e.getAttribute("data-node-id"));
const feedX = (v: HTMLElement) => v.querySelector('[data-node-id="feed"]')?.getAttribute("data-x");
const key = async (opts: KeyboardEventInit) => {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, ...opts }));
    await Promise.resolve();
  });
};
const ctrlZ = () => key({ ctrlKey: true });
const ctrlShiftZ = () => key({ ctrlKey: true, shiftKey: true });
const typeInto = async (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
async function dragFeedTo(x: number) {
  for (const step of [Math.round(x / 3), Math.round((2 * x) / 3), x]) {
    await act(async () => {
      mocks.flowProps!.onNodesChange([
        { id: "feed", type: "position", position: { x: step, y: 40 }, dragging: true }]);
      await Promise.resolve();
    });
  }
  await act(async () => { mocks.flowProps!.onNodeDragStop(); await Promise.resolve(); });
}

async function gotoGraphView(v: HTMLElement) {
  const graphBtn = buttons(v).find((b) => b.textContent?.trim() === "Graph View");
  await click(graphBtn!);
  await waitFor(() => expect(v.querySelector("[data-testid='rf']")).toBeTruthy());
}

async function startRunViaButton(v: HTMLElement) {
  const runBtn = buttons(v).find((b) => b.textContent?.includes("▶ Run"));
  await click(runBtn!);
}

beforeEach(() => {
  // mockReset (not clearAllMocks) so each test starts with an empty ...Once queue,
  // then re-establish the defaults. The ws openRunSocket mock is left untouched so
  // its capture implementation survives.
  for (const fn of Object.values(api)) fn.mockReset();
  mocks.runSocket.send.mockClear();
  mocks.runSocket.close.mockClear();
  mocks.streamCopilotBlueprint.mockReset();
  mocks.streamCopilotBlueprint.mockResolvedValue({ loom: blueprintB, notes: ["ready"] });
  mocks.flowProps = undefined;
  mocks.flowMounts = 0;
  mocks.fitView.mockReset();
  mocks.fitView.mockResolvedValue(true);
  mocks.runSocketCb = undefined;
  mocks.runSocketClose = undefined;
  mocks.lastRunSocketId = undefined;
  api.getNodes.mockResolvedValue(nodeDefs);
  api.listBlueprints.mockResolvedValue([
    { id: "demo_bp", name: "Demo A", meta: {}, source: "preset" },
    { id: "demo_bp_b", name: "Demo B", meta: {}, source: "preset" },
  ]);
  api.getBlueprint.mockImplementation(async (id: string) =>
    id === "demo_bp_b" ? blueprintB : blueprintA);
  api.getMarketCatalog.mockResolvedValue(
    [{ inst: "BTC-USDT-SWAP", bar: "1m", start_ms: 0, end_ms: 1000, count: 10 }]);
  api.compileLoom.mockResolvedValue({ ok: true, errors: [], warnings: [], certificate: {} });
  api.startRun.mockResolvedValue({ run_id: "run-1" });
  api.getRun.mockResolvedValue({ report: { fills: [], equity_curve: [] } });
  api.saveBlueprint.mockResolvedValue({ id: "demo_bp" });
  api.registerCustomNode.mockResolvedValue({ type: "custom_zscore", category: "indicator" });
  api.deleteBlueprint.mockResolvedValue({ deleted: "my_bp" });
  api.deleteCustomNode.mockResolvedValue({ deleted: "custom_zscore" });
  // W2：Eval→Studio 交接把 loom 写进 sessionStorage；每个用例从干净 storage 起手，
  // 免得上一个用例的暂存 loom 顶掉本用例期望的默认预设。
  sessionStorage.clear();
  localStorage.clear();
  setLang("en");
});

afterEach(async () => {
  // flush any in-flight debounced-compile promise inside act before tearing down,
  // so a late setState doesn't fire outside act() and warn.
  await act(async () => { root?.unmount(); await Promise.resolve(); });
  container?.remove();
  container = null; root = null;
});

describe("Studio editor honesty", () => {
  it("keeps workspace, presets, and node library as independently collapsible left tools", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));

    const workspaceToggle = v.querySelector("button[aria-controls='studio-workspace-panel']")!;
    const presetsToggle = v.querySelector("button[aria-controls='studio-presets-panel']")!;
    const nodesToggle = v.querySelector("button[aria-controls='studio-nodes-panel']")!;
    const workspacePanel = v.querySelector("#studio-workspace-panel") as HTMLDivElement;
    const presetsPanel = v.querySelector("#studio-presets-panel") as HTMLDivElement;
    const nodesPanel = v.querySelector("#studio-nodes-panel") as HTMLDivElement;

    expect(workspaceToggle.getAttribute("aria-expanded")).toBe("false");
    expect(presetsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(nodesToggle.getAttribute("aria-expanded")).toBe("true");
    expect(workspacePanel.hidden).toBe(true);
    expect(presetsPanel.hidden).toBe(false);
    expect(nodesPanel.hidden).toBe(false);

    await click(presetsToggle);
    expect(presetsPanel.hidden).toBe(true);
    expect(nodesPanel.hidden).toBe(false);

    await click(workspaceToggle);
    expect(workspacePanel.hidden).toBe(false);

    await click(nodesToggle);
    expect(nodesPanel.hidden).toBe(true);
    expect(workspacePanel.hidden).toBe(false);
  });

  it("auto-loads the default preset and renders its nodes in graph view", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    expect(new Set(nodeIds(v))).toEqual(new Set(["feed", "ema"]));
  });

  it("refits the canvas when a different blueprint replaces an already-open graph view", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await waitFor(() => expect(mocks.flowMounts).toBe(1));

    await click(buttons(v).find((b) => b.textContent?.includes("Demo B"))!);
    await waitFor(() => expect(new Set(nodeIds(v))).toEqual(new Set(["feed_b", "ema_b"])));

    // key 变化会重挂 ReactFlow，从而让真实组件的 fitView 对新图再执行一次。
    expect(mocks.flowMounts).toBe(2);
  });

  it("keeps complex graphs screenshot-safe with an explicit auto-fit switch", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    const autoFit = v.querySelector("[data-testid='canvas-auto-fit']") as HTMLButtonElement;
    expect(autoFit.getAttribute("role")).toBe("switch");
    expect(autoFit.getAttribute("aria-checked")).toBe("true");
    expect(mocks.flowProps?.minZoom).toBe(0.08);
    expect(mocks.flowProps?.fitViewOptions).toMatchObject({ padding: 0.14, minZoom: 0.08, maxZoom: 0.92 });

    await click(autoFit);
    expect(autoFit.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem("alphaloom:studio:auto-fit")).toBe("0");

    mocks.fitView.mockClear();
    await click(autoFit);
    expect(autoFit.getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem("alphaloom:studio:auto-fit")).toBe("1");
  });

  // —— Fix 1: switching blueprints mid-run closes the old run's socket ——
  it("closes (and stops) the old run socket when a different blueprint is loaded", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    expect(mocks.runSocket.close).not.toHaveBeenCalled();

    // switch to blueprint B via the gallery
    const bBtn = buttons(v).find((b) => b.textContent?.includes("Demo B"));
    await click(bBtn!);
    await waitFor(() => expect(v.textContent).toContain("Demo B"));

    expect(mocks.runSocket.send).toHaveBeenCalledWith("stop");  // frees the worker slot
    expect(mocks.runSocket.close).toHaveBeenCalled();
  });

  // —— Fix 2: undo never crosses a blueprint boundary ——
  it("resets undo history on load so Ctrl+Z cannot resurrect the previous blueprint", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    // edit A: add an EMA node
    const addEma = buttons(v).find((b) => b.textContent?.includes("EMA") && b.closest("div"));
    await click(addEma!);
    await waitFor(() => expect(nodeIds(v).length).toBe(3));

    // load B
    const bBtn = buttons(v).find((b) => b.textContent?.includes("Demo B"));
    await click(bBtn!);
    await decideConfirmation(v, true);
    await waitFor(() => expect(new Set(nodeIds(v))).toEqual(new Set(["feed_b", "ema_b"])));

    // undo — must stay within B, never bring back A's graph
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }));
      await Promise.resolve();
    });
    expect(new Set(nodeIds(v))).toEqual(new Set(["feed_b", "ema_b"]));
  });

  // —— Fix 3: a whole drag gesture is one undo entry ——
  it("coalesces a multi-frame drag into a single undo entry", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await waitFor(() => expect(nodeIds(v)).toContain("feed"));

    expect(feedX(v)).toBe("40");   // seeded baseline position

    // simulate a real drag: several position frames, then dragStop
    await dragFeedTo(480);
    await waitFor(() => expect(feedX(v)).toBe("480"));

    // ONE undo reverts the ENTIRE drag (not one pixel-frame)
    await ctrlZ();
    await waitFor(() => expect(feedX(v)).toBe("40"));

    // a second undo is a no-op — the drag added exactly one entry above the baseline
    await ctrlZ();
    expect(feedX(v)).toBe("40");
  });

  // —— Fix 3 chain (review blocker): a position-only restore must NOT strand
  // skipHistoryPush, or the NEXT structural edit is silently dropped ——
  it("records a structural edit made after undoing a drag (skipHistoryPush not stranded)", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await waitFor(() => expect(nodeIds(v)).toContain("feed"));

    await dragFeedTo(480);
    await waitFor(() => expect(feedX(v)).toBe("480"));
    await ctrlZ();                                   // undo the drag (position-only restore)
    await waitFor(() => expect(feedX(v)).toBe("40"));
    expect(nodeIds(v).length).toBe(2);

    // add a node AFTER the drag-undo — this edit MUST be recorded in history
    await click(buttons(v).find((b) => b.textContent?.includes("EMA"))!);
    await waitFor(() => expect(nodeIds(v).length).toBe(3));

    // undo reverts the add (not a no-op) and does NOT resurrect the pre-undo dragged graph
    await ctrlZ();
    await waitFor(() => expect(nodeIds(v).length).toBe(2));
    expect(feedX(v)).toBe("40");                     // dragged @480 graph is gone, not resurrected

    // redo re-applies the add
    await ctrlShiftZ();
    await waitFor(() => expect(nodeIds(v).length).toBe(3));
  });

  it("reseeds undo history after loading a blueprint following a drag-undo (skip flag cleared)", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await waitFor(() => expect(nodeIds(v)).toContain("feed"));

    await dragFeedTo(480);
    await waitFor(() => expect(feedX(v)).toBe("480"));
    await ctrlZ();                                   // strands the flag on the buggy code
    await waitFor(() => expect(feedX(v)).toBe("40"));

    // load blueprint B → createHistory() then the push effect must reseed the baseline
    await click(buttons(v).find((b) => b.textContent?.includes("Demo B"))!);
    await waitFor(() => expect(new Set(nodeIds(v))).toEqual(new Set(["feed_b", "ema_b"])));

    // edit B, then undo — only possible if B's baseline was seeded (flag not stranded)
    await click(buttons(v).find((b) => b.textContent?.includes("EMA"))!);
    await waitFor(() => expect(nodeIds(v).length).toBe(3));
    await ctrlZ();
    await waitFor(() => expect(new Set(nodeIds(v))).toEqual(new Set(["feed_b", "ema_b"])));
  });

  // —— Fold (review): bare Copilot Apply clears the prior run's evidence ——
  it("clears stale run evidence when a Copilot preview is applied without running", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.runSocketCb).toBeTruthy());
    await act(async () => {
      mocks.runSocketCb!({ type: "done", report: { fills: [], equity_curve: [] } });
      await Promise.resolve();
    });
    // run A finished → the status area shows the done run's Terminal link
    await waitFor(() => expect(v.querySelector("a[href^='#/terminal']")).toBeTruthy());

    // Copilot: generate a preview of blueprint B, then bare Apply (not Apply & run)
    await typeInto(v.querySelector("textarea") as HTMLTextAreaElement, "make it better");
    await click(buttons(v).find((b) => b.textContent?.includes("Generate"))!);
    await waitFor(() => expect(buttons(v).some((b) => b.textContent?.trim() === "Apply")).toBe(true));
    await click(buttons(v).find((b) => b.textContent?.trim() === "Apply")!);

    await waitFor(() => {
      expect(v.textContent).toContain("Demo B");                  // new graph applied
      expect(v.querySelector("a[href^='#/terminal']")).toBeNull(); // A's run evidence cleared
    });
  });

  // —— Fix 4: a failed run start is visible ——
  it("surfaces a run-start failure instead of silently re-enabling", async () => {
    api.startRun.mockRejectedValueOnce(
      Object.assign(new Error("too many active runs"), { status: 429 }));
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => {
      const alert = v.querySelector("[role='alert']");
      expect(alert?.textContent).toContain("too many active runs");
    });
  });

  // —— Fix 5: preset save 409 → inline save-as flow ——
  it("offers an id field on a preset-save 409 and retries with the new id", async () => {
    api.saveBlueprint
      .mockRejectedValueOnce(Object.assign(new Error("blueprint id 'demo_bp' is reserved by a preset; choose a new id"), { status: 409 }))
      .mockResolvedValueOnce({ id: "my_bp" });
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));

    await click(btnByText(v, "Save")!);
    // save-as id field appears
    const idField = await (async () => {
      let f: HTMLInputElement | null = null;
      await waitFor(() => {
        f = v.querySelector("input[aria-label='new blueprint id']");
        expect(f).toBeTruthy();
      });
      return f!;
    })();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(idField, "my_bp");
      idField.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    await click(btnByText(v, "Save as")!);

    await waitFor(() => {
      expect(api.saveBlueprint).toHaveBeenCalledTimes(2);
      expect(api.saveBlueprint.mock.calls[1][0]).toMatchObject({ id: "my_bp" });
      // field dismissed on success
      expect(v.querySelector("input[aria-label='new blueprint id']")).toBeNull();
    });
  });

  // —— F8 (pairs with backend B2): the pause hook is now ALWAYS wired, so a run that
  //    started with zero breakpoints can be armed mid-run over the existing WS command.
  //    The old honest-disable (Fix 6) is gone — keeping it would be the new lie.
  it("arms a breakpoint mid-run on a zero-breakpoint run and pushes it over the WS", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    expect(v.querySelector('[data-node-id="feed"]')?.getAttribute("data-bp-locked")).toBe("0");

    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    // this run genuinely started with NO breakpoints …
    expect(api.startRun.mock.calls[0][0]).toMatchObject({ breakpoints: [] });
    mocks.runSocket.send.mockClear();
    // … the dots stay live-armable …
    expect(v.querySelector('[data-node-id="feed"]')?.getAttribute("data-bp-locked")).toBe("0");

    // … and arming one mid-run reaches the running worker via {cmd:"breakpoints"}.
    await act(async () => {
      mocks.flowProps!.nodes.find((n: any) => n.id === "feed").data.onToggleBreakpoint("feed");
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(mocks.runSocket.send).toHaveBeenCalledWith({ cmd: "breakpoints", ids: ["feed"] }));

    // the inspect hint no longer claims breakpoints must precede the run
    await click(buttons(v).find((b) => b.textContent?.trim() === "Inspect")!);
    await waitFor(() => expect(v.textContent).toContain("works mid-run too"));
    expect(v.textContent).not.toContain("must be set before the run starts");
  });

  it("a run started WITH a breakpoint still posts it in the run body, dots stay enabled", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    // arm a breakpoint before the run via the node's onToggleBreakpoint (the dot's handler)
    await act(async () => {
      mocks.flowProps!.nodes.find((n: any) => n.id === "feed").data.onToggleBreakpoint("feed");
      await Promise.resolve();
    });
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    expect(api.startRun.mock.calls[0][0]).toMatchObject({ breakpoints: ["feed"] });
    expect(v.querySelector('[data-node-id="feed"]')?.getAttribute("data-bp-locked")).toBe("0");
  });

  // —— M1: bar stream after removing last breakpoint clears the stale 'paused' ——
  it("clears the stale paused status once bars stream again", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.runSocketCb).toBeTruthy());

    await act(async () => {
      mocks.runSocketCb!({ type: "paused", node_id: "feed", ts: 100, inputs: {}, values: {} });
      await Promise.resolve();
    });
    await waitFor(() => expect(v.textContent).toContain("paused"));

    await act(async () => {
      mocks.runSocketCb!({ type: "bar", idx: 3, ts: 200, equity: 10010 });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(v.textContent).toContain("running");
      expect(v.textContent).not.toContain("paused");
    });
  });

  // —— M2: clearing the canvas clears the stale compile-warning badge ——
  it("clears the compile-warning badge when the canvas is emptied via New", async () => {
    api.compileLoom.mockResolvedValue({ ok: true, errors: [],
      warnings: [{ code: "WARMUP_WINDOW", message: "warmup too short" }], certificate: {} });
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await waitFor(() => expect(v.textContent).toContain("⚠"));   // badge shows

    await click(btnByText(v, "New")!);
    await waitFor(() => {
      expect(nodeIds(v).length === 0 || !v.querySelector("[data-testid='rf']")).toBeTruthy();
      expect(v.textContent).not.toContain("⚠");
    });
  });

  // —— M3: a failing gallery click surfaces an error, not an unhandled rejection ——
  it("shows an inline error when a gallery blueprint fails to load", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    api.getBlueprint.mockRejectedValueOnce(new Error("blueprint not found"));

    const bBtn = buttons(v).find((b) => b.textContent?.includes("Demo B"));
    await click(bBtn!);
    await waitFor(() => expect(v.textContent).toContain("blueprint not found"));
  });

  // —— M4: product-owned confirmation + import errors are localized ——
  it("uses a localized in-product confirmation for a dirty canvas (EN)", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await click(buttons(v).find((b) => b.textContent?.includes("EMA") && b.closest("div"))!);
    await waitFor(() => expect(nodeIds(v).length).toBe(3));
    await click(btnByText(v, "New")!);
    await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")?.textContent)
      .toContain("Replace the current canvas?"));
    expect(v.querySelector("[data-testid='confirm-dialog']")?.textContent)
      .toContain("unsaved edits and the autosaved draft will be replaced");
    await decideConfirmation(v, false);
    expect(nodeIds(v)).toContain("ema_1");
  });

  // —— T4：文字→节点的作者面板挂在右栏第三格，入口在节点库表头 ——
  it("opens the custom-node author from the node-library header", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    expect(v.querySelector("[data-testid='node-author-panel']")).toBeNull();

    await click(v.querySelector("[data-testid='open-node-author']")!);

    const authorPanel = v.querySelector("[data-testid='node-author-panel']");
    expect(authorPanel).toBeTruthy();
    // 会话作用域说明常驻（注册只活在当前进程里）
    expect(v.querySelector("[data-testid='node-session-scope']")?.textContent)
      .toContain("lost on restart");
  });

  it("keeps an unregistered draft alive when a canvas node is selected", async () => {
    // 作者页签压过节点参数表：面板里躺着一段没落盘的源码，随手点一下画布就把它
    // 连同组件一起卸掉是不能接受的。
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await click(v.querySelector("[data-testid='open-node-author']")!);
    await typeInto(v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement,
                   "# half-written node");

    await act(async () => { mocks.flowProps!.onNodeClick({}, { id: "ema" }); await Promise.resolve(); });

    expect((v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement).value)
      .toBe("# half-written node");
  });

  // —— 审计 W1（dead-control major）：节点选中时 Copilot/Inspect 页签曾只换按钮
  //    高亮——内容三元里 ParamForm 分支压过页签判定，Inspect 的 resume/step/stop
  //    和 Copilot 聊天全都够不着。现在点页签 = 清掉节点选择，页签内容真的出现。
  it("clicking Inspect while a node is selected clears the selection and shows the inspect content", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    // 模拟真实选中：ReactFlow 的内部 selected 标记 + 页面的 onNodeClick
    await act(async () => {
      mocks.flowProps!.onNodesChange([{ id: "ema", type: "select", selected: true }]);
      mocks.flowProps!.onNodeClick({}, { id: "ema" });
      await Promise.resolve();
    });
    await waitFor(() => expect(v.textContent).toContain("Period"));   // ParamForm 在场

    await click(buttons(v).find((b) => b.textContent?.trim() === "Inspect")!);
    await waitFor(() => {
      expect(v.textContent).toContain("Compile and run checks");      // Inspect 真的出现
      expect(v.textContent).not.toContain("Period");                  // ParamForm 让位
    });
    // 画布高亮同步清掉——ReactFlow 的 selected 标记不残留
    expect((mocks.flowProps!.nodes as { selected?: boolean }[]).every((n) => !n.selected)).toBe(true);
  });

  it("clicking Copilot while a node is selected shows the chat; param edits survive the deselect", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await act(async () => { mocks.flowProps!.onNodeClick({}, { id: "ema" }); await Promise.resolve(); });
    await waitFor(() => expect(v.textContent).toContain("Period"));
    // 参数编辑经 onChange 实时写进节点 state——清选择不产生草稿丢失
    await typeInto(v.querySelector("input#pf-period") as HTMLInputElement, "42");

    await click(buttons(v).find((b) => b.textContent?.trim() === "Copilot")!);
    await waitFor(() => {
      // Copilot 聊天面板（prompt + Generate）可达
      expect(buttons(v).some((b) => b.textContent?.includes("Generate"))).toBe(true);
      expect(v.textContent).not.toContain("Period");
    });

    // 重新点选节点：参数表回来，改动仍在
    await act(async () => { mocks.flowProps!.onNodeClick({}, { id: "ema" }); await Promise.resolve(); });
    await waitFor(() =>
      expect((v.querySelector("input#pf-period") as HTMLInputElement | null)?.value).toBe("42"));
  });

  it("refetches the node library after a custom node registers, and chips it as sandboxed", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    expect(api.getNodes).toHaveBeenCalledTimes(1);

    await click(v.querySelector("[data-testid='open-node-author']")!);
    await typeInto(v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement,
                   '@node(type="custom_zscore", category="indicator")\nclass Z: pass');
    // 热注册进的是同一个进程级 REGISTRY——重拉一次，注册表里就多了这一个。
    api.getNodes.mockResolvedValueOnce([...nodeDefs, customNodeDef]);
    await click(btnByText(v, "Register")!);

    await waitFor(() =>
      expect(v.querySelector("[data-testid='node-registered']")).toBeTruthy());
    expect(api.registerCustomNode).toHaveBeenCalledWith(
      '@node(type="custom_zscore", category="indicator")\nclass Z: pass');
    expect(api.getNodes).toHaveBeenCalledTimes(2);
    // 调色板当场长出这个节点，并挂上「沙箱」徽标（本会话注册的那一份确凿证据）
    expect(v.textContent).toContain("Z Score");
    expect(v.querySelector("[data-testid='sandbox-chip-custom_zscore']")).toBeTruthy();
    expect(v.querySelector("[data-testid='sandbox-chip-ema']")).toBeNull();
  });

  it("localizes an import parse error (EN)", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    const fileInput = v.querySelector("input[type='file']") as HTMLInputElement;
    // jsdom's File has no .text() here — onImportFile only needs file.text(), so a
    // minimal stand-in with that method is enough to exercise the parse path.
    const badFile = { name: "broken.loom", text: async () => "{ not json" };
    Object.defineProperty(fileInput, "files", { value: [badFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(v.textContent).toContain("Could not parse the .loom file"));
  });

  // —— W2: Eval → Studio handoff — a pending loom in sessionStorage loads onto the canvas
  //    (via the SAME loadLoomOntoCanvas path onImportFile uses), instead of the default preset ——
  const WINNER_LOOM: Loom = {
    id: "evolved_win", name: "Evolved Winner",
    nodes: [{ id: "w_feed", type: "candle_feed", params: {} },
            { id: "w_ema", type: "ema", params: { period: 21 } }],
    edges: [{ from: "w_feed.out", to: "w_ema.candle" }],
    meta: { positions: { w_feed: { x: 20, y: 20 }, w_ema: { x: 260, y: 20 } } },
  };
  const PENDING_KEY = "alphaloom.pendingStudioLoom";

  it("loads a pending Studio loom onto the canvas (not the default preset) and consumes the key", async () => {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(WINNER_LOOM));
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Evolved Winner"));
    await gotoGraphView(v);
    expect(new Set(nodeIds(v))).toEqual(new Set(["w_feed", "w_ema"]));
    // the default preset was NOT fetched/loaded …
    expect(api.getBlueprint).not.toHaveBeenCalled();
    // … and the key is consumed so a refresh (a fresh mount) won't re-load it.
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });

  it("with no pending loom, the default preset still auto-loads (handoff regression)", async () => {
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    expect(new Set(nodeIds(v))).toEqual(new Set(["feed", "ema"]));
    expect(api.getBlueprint).toHaveBeenCalled();
  });

  it("falls back to the default preset when the pending loom is malformed, without throwing", async () => {
    sessionStorage.setItem(PENDING_KEY, "{ not json");
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));   // default loaded
    await gotoGraphView(v);
    expect(new Set(nodeIds(v))).toEqual(new Set(["feed", "ema"]));
    expect(api.getBlueprint).toHaveBeenCalled();
    // the poison key was consumed on mount, so it can't re-throw on the next mount.
    expect(sessionStorage.getItem(PENDING_KEY)).toBeNull();
  });
});

// ── 审计 W3（contract-mismatch）：成本证书按蓝图自己的周期编译 ──
// /api/compile 的 bars_per_day 只看请求里的 bar——裸调（"1m" 默认，1440 根/天）
// 会把 5m 预设（288 根/天）的日 token 上限虚报 5 倍，与 run 门用真实 bar 复算的
// 证书对不上。权威链与运行预填同源：meta.run_defaults.bar > feed params > "1m"。
describe("certCompileBar — cost certificate compiles with the blueprint's own bar", () => {
  const loomWith = (feedBar?: string, defaultBar?: string): Loom => ({
    id: "bp", name: "bp",
    nodes: [{ id: "feed", type: "candle_feed",
              params: feedBar ? { bar: feedBar } : {} }],
    edges: [],
    meta: defaultBar ? { run_defaults: { bar: defaultBar } } : {},
  });

  it("meta.run_defaults.bar wins over feed params, then falls back to 1m", () => {
    expect(certCompileBar(loomWith("5m", "15m"))).toBe("15m");
    expect(certCompileBar(loomWith("5m", undefined))).toBe("5m");
    expect(certCompileBar(loomWith(undefined, undefined))).toBe("1m");
  });

  // 审计 W3（no-op-handler）：fills/equityCurve 两份写而不读的状态已删——done 后
  // 仍要取报告作 Copilot Optimize 的运行证据（setReport 是保留下来的那一半）。
  it("still fetches the report on done as Copilot evidence (dead chart state removed)", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.runSocketCb).toBeTruthy());
    api.getRun.mockClear();
    await act(async () => {
      mocks.runSocketCb!({ type: "done" });
      await Promise.resolve();
    });
    await waitFor(() => expect(api.getRun).toHaveBeenCalledWith("run-1"));
  });

  it("the debounced compile passes the 5m preset's own bar — ceilings match the run gate", async () => {
    const fiveMinLoom: Loom = {
      id: "demo_bp", name: "Augur 5m",
      nodes: [{ id: "feed", type: "candle_feed", params: { bar: "5m" } },
              { id: "ema", type: "ema", params: { period: 12 } }],
      edges: [{ from: "feed.out", to: "ema.candle" }],
      meta: { run_defaults: { inst: "SOL-USDT-SWAP", bar: "5m" },
              positions: { feed: { x: 40, y: 40 }, ema: { x: 280, y: 40 } } },
    };
    api.getBlueprint.mockImplementation(async () => fiveMinLoom);
    render();
    await waitFor(() => expect(api.compileLoom).toHaveBeenCalled());
    const lastCall = api.compileLoom.mock.calls.at(-1) as unknown[];
    expect(lastCall[1]).toBe("5m");
  });
});

// ── review NOTE 13：预览态点页签不清空节点选择 ──
// 预览态下 ParamForm 根本不渲染（右栏三元先判 preview），selectedNodeId 唯一的
// 消费方是 CopilotPanel 的 SignalInspector——点一下本就激活的 Copilot 页签把
// 检查器清成空白提示，纯属误伤。守卫后预览态跳过清选择；非预览语义不变
//（上面 W1 的两条页签测试仍然锁着）。
describe("Studio — preview keeps the node selection on tab clicks (review NOTE 13)", () => {
  it("clicking the Copilot tab during a preview keeps the SignalInspector's selection", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    // 生成预览（此刻无选择，Copilot 聊天可达）。
    await typeInto(v.querySelector("textarea") as HTMLTextAreaElement, "make it better");
    await click(buttons(v).find((b) => b.textContent?.includes("Generate"))!);
    await waitFor(() =>
      expect(buttons(v).some((b) => b.textContent?.trim() === "Apply")).toBe(true));

    // 预览态下选中节点：SignalInspector 消费它（未回测 → 诚实的 noTrace 文案）。
    await act(async () => {
      mocks.flowProps!.onNodeClick({}, { id: "ema" });
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(v.textContent).toContain("No signal trace for this node"));
    expect(v.textContent).not.toContain("Select a node to view its signal trace");

    // 点本就激活的 Copilot 页签——选择必须存活，检查器不得被清回空白提示。
    await click(buttons(v).find((b) => b.textContent?.trim() === "Copilot")!);
    expect(v.textContent).toContain("No signal trace for this node");
    expect(v.textContent).not.toContain("Select a node to view its signal trace");
  });
});

// ── missing-UI W1：S1 运行中停止 · S3 蓝图生命周期 · S4 自定义节点移除 ·
//    S5 节点复制 · S6 复制 JSON · S7 连线右键菜单 ──
describe("Studio — escape hatches & lifecycle (missing-UI W1)", () => {
  // —— S1：画布工具栏的停止键 ——
  it("stop button is disabled when idle and sends 'stop' over the run socket while running", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    const idleStop = v.querySelector("[data-testid='canvas-stop']") as HTMLButtonElement;
    expect(idleStop.disabled).toBe(true);
    expect(idleStop.title).toBe("no run in progress");

    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    const stopBtn = v.querySelector("[data-testid='canvas-stop']") as HTMLButtonElement;
    await waitFor(() => expect(stopBtn.disabled).toBe(false));
    mocks.runSocket.send.mockClear();

    await click(stopBtn);
    expect(mocks.runSocket.send).toHaveBeenCalledWith("stop");   // 与暂停态按钮同一条命令
  });

  // —— S3：删除（只有 user 行有 ×）+ 已装载蓝图被删时画布保留 ——
  it("offers × delete only on user-source gallery rows; presets get nothing", async () => {
    api.listBlueprints.mockResolvedValue([
      { id: "demo_bp", name: "Demo A", meta: {}, source: "preset" },
      { id: "my_bp", name: "Mine", meta: {}, source: "user" },
    ]);
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Mine"));
    expect(v.querySelector("[data-testid='delete-bp-my_bp']")).toBeTruthy();
    expect(v.querySelector("[data-testid='delete-bp-demo_bp']")).toBeNull();
  });

  it("deletes after confirm, refreshes the list, and keeps a loaded canvas with the unsaved hint", async () => {
    api.listBlueprints.mockResolvedValue([
      { id: "demo_bp", name: "Demo A", meta: {}, source: "preset" },
      { id: "my_bp", name: "Mine", meta: {}, source: "user" },
    ]);
    api.getBlueprint.mockImplementation(async (id: string) =>
      id === "my_bp" ? { ...blueprintB, id: "my_bp", name: "Mine" } : blueprintA);
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Mine"));
    await click(buttons(v).find((b) => b.textContent?.includes("Mine"))!);   // 装载 user 蓝图
    await waitFor(() => expect(v.textContent).toContain("my_bp"));

    api.listBlueprints.mockResolvedValue([
      { id: "demo_bp", name: "Demo A", meta: {}, source: "preset" },
    ]);
    await click(v.querySelector("[data-testid='delete-bp-my_bp']")!);
    await decideConfirmation(v, true);

    await waitFor(() => {
      expect(api.deleteBlueprint).toHaveBeenCalledWith("my_bp");
      expect(v.querySelector("[data-testid='delete-bp-my_bp']")).toBeNull();  // 列表已刷新
      expect(v.querySelector("[data-testid='base-unsaved-hint']")?.textContent)
        .toContain("Save re-adds it");                                        // 诚实提示
    });
    await gotoGraphView(v);
    expect(new Set(nodeIds(v))).toEqual(new Set(["feed_b", "ema_b"]));        // 画布分毫未动
  });

  // review fold 3：本地化分支必须比对**稳定码**（errorCodeOf 从原始 body 取），不是
  // Error.message——真实 422 的 message 是英文散文，比对它的写法永远为假（死分支）。
  it("localizes preset_immutable from the stable code, not the English prose message", async () => {
    api.listBlueprints.mockResolvedValue([
      { id: "demo_bp", name: "Demo A", meta: {}, source: "preset" },
      { id: "sneaky", name: "Sneaky", meta: {}, source: "user" },
    ]);
    // 后端真实形状：message 是散文，稳定码在 detail.error 里
    const prose = "blueprint 'sneaky' is a bundled preset; presets cannot be deleted";
    api.deleteBlueprint.mockRejectedValueOnce(Object.assign(new Error(prose), {
      status: 422,
      body: JSON.stringify({ detail: { error: "preset_immutable", message: prose } }),
    }));
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Sneaky"));
    await click(v.querySelector("[data-testid='delete-bp-sneaky']")!);
    await decideConfirmation(v, true);
    await waitFor(() => expect(v.textContent).toContain("presets are immutable"));
    expect(v.textContent).not.toContain("bundled preset");   // 散文没漏到屏上
  });

  it("localizes builtin_immutable the same way when a built-in node delete is refused", async () => {
    const prose = "node type 'ema' is a built-in; only sandbox-registered custom nodes can be deleted";
    api.deleteCustomNode.mockRejectedValueOnce(Object.assign(new Error(prose), {
      status: 422,
      body: JSON.stringify({ detail: { error: "builtin_immutable", message: prose } }),
    }));
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    // 调色板不给内置行删除控件——这条路径是纵深防御（作者面板/未来入口）；
    // 直接驱动共享的 removeCustomNode 走一遍，锁的是"码 → 本地化文案"这一环。
    await click(v.querySelector("[data-testid='open-node-author']")!);
    await typeInto(v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement,
                   "class Z: pass");
    api.getNodes.mockResolvedValueOnce([...nodeDefs, customNodeDef]);
    await click(btnByText(v, "Register")!);
    await waitFor(() => expect(v.querySelector("[data-testid='unregister-node']")).toBeTruthy());
    await click(v.querySelector("[data-testid='unregister-node']")!);
    await decideConfirmation(v, true);

    await waitFor(() => expect(v.textContent).toContain("built-in nodes cannot be deleted"));
    expect(v.textContent).not.toContain("only sandbox-registered");   // 散文没漏到屏上
    expect(v.querySelector("[data-testid='node-registered']")).toBeTruthy();  // 删除失败 → 成功卡留着
  });

  // review fold 5：确认框点名删的是哪一张，并说明不可恢复——两种语言都要说全。
  it("names the blueprint and states irreversibility in the product dialog (both locales)", async () => {
    api.listBlueprints.mockResolvedValue([
      { id: "my_bp", name: "Mine", meta: {}, source: "user" },
    ]);
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Mine"));

    await click(v.querySelector("[data-testid='delete-bp-my_bp']")!);
    await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")?.textContent)
      .toContain('Delete blueprint "Mine"? The file is removed; this cannot be undone.'));
    expect(api.deleteBlueprint).not.toHaveBeenCalled();
    await decideConfirmation(v, false);

    // 语言切换要走 act：确认文案由重渲后的回调闭包给出
    await act(async () => { setLang("zh"); await Promise.resolve(); });
    await click(v.querySelector("[data-testid='delete-bp-my_bp']")!);
    await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")?.textContent)
      .toContain("删除蓝图「Mine」？文件将被删除，不可恢复。"));
    await decideConfirmation(v, false);
  });

  it("names the custom node type in its removal confirm (both locales)", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await click(v.querySelector("[data-testid='open-node-author']")!);
    await typeInto(v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement,
                   "class Z: pass");
    api.getNodes.mockResolvedValueOnce([...nodeDefs, customNodeDef]);
    await click(btnByText(v, "Register")!);
    await waitFor(() => expect(v.querySelector("[data-testid='unregister-node']")).toBeTruthy());

    await click(v.querySelector("[data-testid='unregister-node']")!);
    await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")?.textContent)
      .toContain('Remove custom node "custom_zscore" from the library? (the type can re-register)'));
    expect(api.deleteCustomNode).not.toHaveBeenCalled();
    await decideConfirmation(v, false);
  });

  // —— S3：就地改名，经 保存 落进持久化载荷 ——
  it("renames the blueprint inline and the save payload carries the new name", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await click(v.querySelector("[data-testid='blueprint-name']")!);
    const input = v.querySelector("input[aria-label='blueprint name']") as HTMLInputElement;
    expect(input).toBeTruthy();
    await typeInto(input, "Renamed Loom");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await Promise.resolve();
    });
    await waitFor(() => expect(v.textContent).toContain("Renamed Loom"));

    await click(btnByText(v, "Save")!);
    await waitFor(() => expect(api.saveBlueprint).toHaveBeenCalled());
    expect(api.saveBlueprint.mock.calls[0][0]).toMatchObject({ name: "Renamed Loom" });
  });

  // —— S4：沙箱节点移除→调色板重拉掉行；内置行永远没有控件 ——
  it("removes a session-registered custom node: confirm → DELETE → palette refetch drops it", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await click(v.querySelector("[data-testid='open-node-author']")!);
    await typeInto(v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement,
                   "class Z: pass");
    api.getNodes.mockResolvedValueOnce([...nodeDefs, customNodeDef]);
    await click(btnByText(v, "Register")!);
    await waitFor(() =>
      expect(v.querySelector("[data-testid='sandbox-chip-custom_zscore']")).toBeTruthy());

    api.getNodes.mockResolvedValueOnce(nodeDefs);   // 重拉：注册表里已没有它
    await click(v.querySelector("[data-testid='remove-node-custom_zscore']")!);
    await decideConfirmation(v, true);

    await waitFor(() => {
      expect(api.deleteCustomNode).toHaveBeenCalledWith("custom_zscore");
      expect(v.textContent).not.toContain("Z Score");   // 调色板当场掉行
    });
    expect(v.querySelector("[data-testid='remove-node-ema']")).toBeNull();   // 内置无控件
  });

  // —— S5：复制节点带走配置好的参数（深拷贝）+ 错位落点 ——
  it("duplicates the selected node with deep-copied params at an offset position", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await act(async () => { mocks.flowProps!.onNodeClick({}, { id: "ema" }); await Promise.resolve(); });
    await waitFor(() => expect(v.querySelector("[data-testid='duplicate-node']")).toBeTruthy());

    await click(v.querySelector("[data-testid='duplicate-node']")!);
    await waitFor(() => expect(nodeIds(v)).toContain("ema_1"));

    const orig = mocks.flowProps!.nodes.find((n: { id: string }) => n.id === "ema");
    const dup = mocks.flowProps!.nodes.find((n: { id: string }) => n.id === "ema_1");
    expect(dup.data.params).toEqual({ period: 12 });        // 配置跟着走
    expect(dup.data.params).not.toBe(orig.data.params);     // 深拷贝：不是同一个对象
    expect(dup.position).toEqual({ x: orig.position.x + 48, y: orig.position.y + 48 });
  });

  // —— S6：复制 loom JSON（剪贴板 mock）+ 短暂"已复制"闪烁 ——
  it("copies the loom JSON to the clipboard with a brief copied flash", async () => {
    const writeText = vi.fn(async (_s: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));

    await click(v.querySelector("[data-testid='copy-loom-json']")!);

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(v.querySelector("[data-testid='copy-loom-json']")!.textContent).toContain("copied");
    });
    const copiedJson = JSON.parse(writeText.mock.calls[0][0]);
    expect(copiedJson.id).toBe("demo_bp");
    expect((copiedJson.nodes as { id: string }[]).map((n) => n.id).sort())
      .toEqual(["ema", "feed"]);
  });

  // —— S7：连线右键菜单——删除有名有姓；反馈切换有名有姓；Backspace 写进脚注 ——
  it("right-click on an edge opens a menu whose delete removes the edge", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    expect(mocks.flowProps!.edges.length).toBe(1);

    await act(async () => {
      mocks.flowProps!.onEdgeContextMenu(
        { preventDefault: () => {}, clientX: 120, clientY: 80 },
        mocks.flowProps!.edges[0]);
      await Promise.resolve();
    });
    await waitFor(() => expect(v.querySelector("[data-testid='edge-menu']")).toBeTruthy());

    await click(buttons(v).find((b) => b.textContent?.trim() === "Delete edge")!);
    await waitFor(() => {
      expect(mocks.flowProps!.edges.length).toBe(0);
      expect(v.querySelector("[data-testid='edge-menu']")).toBeNull();
    });
  });

  it("inserts a compatible node into an edge after an explicit impact preview", async () => {
    const passthrough: NodeDef = {
      type: "candle_filter", category: "indicator",
      inputs: { candle: "candle" }, outputs: { out: "candle" },
      params: { window: { type: "int", widget: "number", required: false, advanced: false,
        unit: "", label: { en: "Window" }, help: "", choices: [], min: 1, max: null,
        step: null, default: 5 } },
      cost: {}, title: "Candle Filter", description: "", icon: "",
    };
    api.getNodes.mockResolvedValueOnce([...nodeDefs, passthrough]);
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    await act(async () => {
      mocks.flowProps!.onEdgeContextMenu(
        { preventDefault: () => {}, clientX: 120, clientY: 80 },
        mocks.flowProps!.edges[0]);
      await Promise.resolve();
    });
    await waitFor(() => expect(v.querySelector("[data-testid='edge-insert-candle_filter']")).toBeTruthy());
    await click(v.querySelector("[data-testid='edge-insert-candle_filter']")!);
    expect(v.querySelector("[data-testid='edge-insert-apply']")).toBeTruthy();
    expect(v.textContent).toContain("feed → candle_filter → ema");

    await click(v.querySelector("[data-testid='edge-insert-apply']")!);
    await waitFor(() => {
      expect(nodeIds(v)).toContain("candle_filter_1");
      expect(mocks.flowProps!.edges).toHaveLength(2);
      expect(v.querySelector("[data-testid='edge-menu']")).toBeNull();
    });
    const inserted = mocks.flowProps!.nodes.find((n: any) => n.id === "candle_filter_1");
    expect(inserted.position).toEqual({ x: 160, y: 40 });
    expect(inserted.data.params).toEqual({ window: 5 });
    expect(mocks.flowProps!.edges.map((e: any) => [e.source, e.target]))
      .toEqual([["feed", "candle_filter_1"], ["candle_filter_1", "ema"]]);
  });

  it("the feedback toggle still works via the named menu action; Backspace hint is documented", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    expect(v.textContent).toContain("Backspace");   // 画布脚注的可发现性提示

    const openMenu = async () => {
      await act(async () => {
        mocks.flowProps!.onEdgeContextMenu(
          { preventDefault: () => {}, clientX: 10, clientY: 10 },
          mocks.flowProps!.edges[0]);
        await Promise.resolve();
      });
    };
    await openMenu();
    await click(buttons(v).find((b) => b.textContent?.trim() === "Toggle feedback edge")!);
    await waitFor(() => {
      expect(mocks.flowProps!.edges[0].data.feedback).toBe(true);
      expect(v.querySelector("[data-testid='edge-menu']")).toBeNull();   // 动作即收起
    });

    await openMenu();
    await click(buttons(v).find((b) => b.textContent?.trim() === "Toggle feedback edge")!);
    await waitFor(() => expect(mocks.flowProps!.edges[0].data.feedback).toBe(false));
  });
});

// ── 审计（studio）：Apply & Run 的陈旧断点 · 反馈边关不掉的虚线 · 预览不标待删边 ──
describe("Studio — audit round (apply&run breakpoints, edge dash, removed-edge diff)", () => {
  // Copilot Optimize 保留 node id（后端 blueprint.py 把"同 id 但 type/params 不同"
  // 定义为 changed），所以开跑前布在 feed 上的断点在应用后的图里**确实**匹配得上一个
  // 节点——这正是幻影断点得以命中的前提。
  const optimizedA: Loom = {
    id: "demo_bp", name: "Demo A",
    nodes: [{ id: "feed", type: "candle_feed", params: {} },
            { id: "ema", type: "ema", params: { period: 34 } }],
    edges: [{ from: "feed.out", to: "ema.candle" }],
    meta: { positions: { feed: { x: 40, y: 40 }, ema: { x: 280, y: 40 } } },
  };

  it("Apply & run posts an EMPTY breakpoint set — the canvas already cleared them", async () => {
    mocks.streamCopilotBlueprint.mockResolvedValue({ loom: optimizedA, notes: ["tuned"] });
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    // 开跑前在 feed 上布一个断点（节点小圆点的处理函数）。
    await act(async () => {
      mocks.flowProps!.nodes.find((n: any) => n.id === "feed").data.onToggleBreakpoint("feed");
      await Promise.resolve();
    });
    await waitFor(() => expect(v.textContent).toContain("feed"));

    await typeInto(v.querySelector("textarea") as HTMLTextAreaElement, "optimize it");
    await click(buttons(v).find((b) => b.textContent?.includes("Generate"))!);
    await waitFor(() =>
      expect(buttons(v).some((b) => b.textContent?.includes("Apply & run"))).toBe(true));
    await click(buttons(v).find((b) => b.textContent?.includes("Apply & run"))!);

    await waitFor(() => expect(api.startRun).toHaveBeenCalledTimes(1));
    // 回归点：applyPreview 已经把断点集合清空、并把每个重建节点标成 breakpoint:false，
    // POST body 必须与画布说的同一件事。修复前这里是 ["feed"]——run 会停在一个
    // 检查器坚称"(none)"的节点上。
    expect(api.startRun.mock.calls[0][0]).toMatchObject({ breakpoints: [] });
    // 而画布确实一个红点都不剩。
    expect(mocks.flowProps!.nodes.every((n: any) => !n.data.breakpoint)).toBe(true);
  });

  it("手动 ▶ 运行 仍带上当前断点集合（override 只服务 Apply & run）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await act(async () => {
      mocks.flowProps!.nodes.find((n: any) => n.id === "feed").data.onToggleBreakpoint("feed");
      await Promise.resolve();
    });
    await startRunViaButton(v);
    await waitFor(() => expect(api.startRun).toHaveBeenCalledTimes(1));
    expect(api.startRun.mock.calls[0][0]).toMatchObject({ breakpoints: ["feed"] });
  });

  it("反馈边关掉后虚线必须消失（存量 style 里的计算键不许顶回来）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);

    const openMenu = async () => {
      await act(async () => {
        mocks.flowProps!.onEdgeContextMenu(
          { preventDefault: () => {}, clientX: 10, clientY: 10 },
          mocks.flowProps!.edges[0]);
        await Promise.resolve();
      });
    };
    const toggle = async () => {
      await openMenu();
      await click(buttons(v).find((b) => b.textContent?.trim() === "Toggle feedback edge")!);
    };

    await toggle();      // ON：虚线 + 动画，且反馈边的细/淡处理真的生效
    await waitFor(() => {
      const e = mocks.flowProps!.edges[0];
      expect(e.data.feedback).toBe(true);
      expect(e.style.strokeDasharray).toBe("6 4");
      expect(e.style.strokeWidth).toBe(1.8);
    });

    await toggle();      // OFF：data 与视觉必须一起回到普通边
    await waitFor(() => {
      const e = mocks.flowProps!.edges[0];
      expect(e.data.feedback).toBe(false);
      expect(e.animated).toBeFalsy();
      // 回归点：修复前这里恒为 "6 4"——画布指着一条虚线，编译器却按硬边处理，
      // ILLEGAL_CYCLE 的修复提示叫人"把那条回边标成 feedback"，而它看着已经标了。
      expect(e.style.strokeDasharray).toBeUndefined();
      expect(e.style.strokeWidth).toBe(2.2);
    });
  });

  it("预览里被删掉的边标成红色，新增边的绿虚线不受牵连", async () => {
    // blueprintB 换了两个节点 id 且没有边 → feed.out→ema.candle 属于 removedEdges。
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    expect(mocks.flowProps!.edges[0].style.stroke).not.toBe("#ef4444");

    await typeInto(v.querySelector("textarea") as HTMLTextAreaElement, "rewire it");
    await click(buttons(v).find((b) => b.textContent?.includes("Generate"))!);
    await waitFor(() =>
      expect(buttons(v).some((b) => b.textContent?.trim() === "Apply")).toBe(true));

    await waitFor(() => {
      // 摘要说 "-1 edges"，画布就必须指得出是哪一根（回归点：修复前它与幸存的边同款）。
      const doomed = mocks.flowProps!.edges.find((e: any) => e.style.stroke === "#ef4444");
      expect(doomed).toBeTruthy();
      expect(doomed.source).toBe("feed");
      expect(doomed.target).toBe("ema");
      expect(doomed.style.strokeDasharray).toBe("2 4");
    });
    // 新增边的绿色词汇原样保留（预览的另一半不许被这次改动踩到）。
    const added = mocks.flowProps!.edges.filter((e: any) => e.style.stroke === "#34d399");
    for (const e of added) expect(e.style.strokeDasharray).toBe("5 3");
  });
});

// ══ 审计 A ══
describe("Studio — audit A", () => {
  // ── 拒绝理由第一次真正上屏 ──
  // React Flow 用 isValidConnection 把 onConnect 一起挡在门外，于是 onConnect 里
  // 那条 setConnectionError(reason) 永远执行不到：非法连线只是"啪"地消失。
  describe("refused connections say why", () => {
    const dropOn = async (v: HTMLElement, state: unknown) => {
      await act(async () => { mocks.flowProps!.onConnectEnd({}, state); await Promise.resolve(); });
    };
    const setup = async () => {
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      await gotoGraphView(v);
      return v;
    };

    it("explains a self-loop on a refused drop", async () => {
      const v = await setup();
      await dropOn(v, {
        fromHandle: { nodeId: "ema", id: "out:value", type: "source" },
        toHandle: { nodeId: "ema", id: "in:candle", type: "target" },
      });
      await waitFor(() => expect(v.textContent).toContain("cannot connect to itself"));
    });

    it("names the port that is already taken", async () => {
      const v = await setup();
      // blueprintA 已有 feed.out → ema.candle 这条边。
      await dropOn(v, {
        fromHandle: { nodeId: "feed", id: "out:out", type: "source" },
        toHandle: { nodeId: "ema", id: "in:candle", type: "target" },
      });
      await waitFor(() => expect(v.textContent).toContain("ema.candle already has an input."));
    });

    it("says nothing when the drag ends on empty canvas (a legitimate cancel)", async () => {
      const v = await setup();
      await dropOn(v, { fromHandle: { nodeId: "feed", id: "out:out", type: "source" }, toHandle: null });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(v.textContent).not.toContain("already has an input");
      expect(v.textContent).not.toContain("cannot connect");
    });

    it("says nothing on a connection that is actually valid", async () => {
      const v = await setup();
      const addEma = buttons(v).find((b) => b.textContent?.includes("EMA") && b.closest("div"));
      await click(addEma!);
      await waitFor(() => expect(nodeIds(v).length).toBe(3));
      await dropOn(v, {
        fromHandle: { nodeId: "feed", id: "out:out", type: "source" },
        toHandle: { nodeId: "ema_1", id: "in:candle", type: "target" },
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(v.textContent).not.toContain("already has an input");
      expect(v.textContent).not.toContain("cannot connect");
    });

    it("localizes the reason (the authored strings were raw English)", async () => {
      const v = await setup();          // 视图切换按钮的文案本身随语言变，先进图再切
      await act(async () => { setLang("zh"); await Promise.resolve(); });
      await dropOn(v, {
        fromHandle: { nodeId: "feed", id: "out:out", type: "source" },
        toHandle: { nodeId: "ema", id: "in:candle", type: "target" },
      });
      await waitFor(() => expect(v.textContent).toContain("已经有一条输入了"));
      expect(v.textContent).not.toContain("already has an input");
    });
  });

  // ── 注册表变动后画布不再抱着一份已消失的定义 ──
  describe("registry mutations reach the canvas and the compile gate", () => {
    async function withCustomNodeOnCanvas() {
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      api.getNodes.mockResolvedValue([...nodeDefs, customNodeDef]);
      await click(v.querySelector("[data-testid='open-node-author']")!);
      await typeInto(v.querySelector("[data-testid='node-source']") as HTMLTextAreaElement,
                     "class Z: pass");
      await click(btnByText(v, "Register")!);
      await waitFor(() =>
        expect(v.querySelector("[data-testid='sandbox-chip-custom_zscore']")).toBeTruthy());
      await gotoGraphView(v);
      await click(buttons(v).find((b) => b.textContent?.includes("Z Score"))!);
      await waitFor(() => expect(nodeIds(v)).toContain("custom_zscore_1"));
      return v;
    }

    it("recompiles after the type is removed from the registry (the badge was stuck on green)", async () => {
      const v = await withCustomNodeOnCanvas();
      await waitFor(() => expect(api.compileLoom).toHaveBeenCalled());
      const before = api.compileLoom.mock.calls.length;

      api.getNodes.mockResolvedValue(nodeDefs);              // 注册表里已没有它
      api.compileLoom.mockResolvedValue({ ok: false, warnings: [],
        errors: [{ code: "UNKNOWN_NODE_TYPE", message: "unknown node type", node_id: "custom_zscore_1" }],
        certificate: null });
      await click(v.querySelector("[data-testid='remove-node-custom_zscore']")!);
      await decideConfirmation(v, true);

      await waitFor(() => expect(api.compileLoom.mock.calls.length).toBeGreaterThan(before));
      await waitFor(() => expect(v.textContent).toContain("Compile failed"));
      const runBtn = buttons(v).find((b) => b.textContent?.includes("Run")) as HTMLButtonElement;
      expect(runBtn.disabled).toBe(true);
    });

    it("rebinds canvas nodes to the CURRENT definition when a type re-registers with new pins", async () => {
      const v = await withCustomNodeOnCanvas();
      const outsOf = () => v.querySelector('[data-node-id="custom_zscore_1"]')!
        .getAttribute("data-def-outs");
      expect(outsOf()).toBe("value");

      // 同一个 type 换了引脚重新注册：画布上的节点必须跟着换定义，不是抱着捕获的旧份。
      api.getNodes.mockResolvedValue([...nodeDefs,
        { ...customNodeDef, outputs: { zscore: "series", band: "series" } }]);
      await click(v.querySelector("[data-testid='open-node-author']")!);
      await click(btnByText(v, "Register")!);
      await waitFor(() => expect(outsOf()).toBe("band,zscore"));
    });
  });

  // ── 断点随节点一起消失 ──
  describe("breakpoints are pruned with their node", () => {
    async function armEmaBreakpoint() {
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      await gotoGraphView(v);
      await act(async () => {
        const node = mocks.flowProps!.nodes.find((n: any) => n.id === "ema");
        node.data.onToggleBreakpoint("ema");
        await Promise.resolve();
      });
      await waitFor(() =>
        expect(v.querySelector('[data-node-id="ema"]')!.getAttribute("data-bp")).toBe("1"));
      return v;
    }
    const removeNode = async (v: HTMLElement, id: string) => {
      await act(async () => {
        mocks.flowProps!.onNodesChange([{ id, type: "remove" }]);
        await Promise.resolve();
      });
      await waitFor(() => expect(nodeIds(v)).not.toContain(id));
    };
    const openInspect = async (v: HTMLElement) => {
      await click(buttons(v).find((b) => b.textContent?.trim() === "Inspect")!);
      await waitFor(() => expect(v.textContent).toContain("Compile and run checks"));
    };

    it("drops the orphan from the breakpoint list instead of showing a bare id", async () => {
      const v = await armEmaBreakpoint();
      await openInspect(v);
      await waitFor(() => expect(v.querySelector('[data-bp="ema"]')).toBeTruthy());
      await removeNode(v, "ema");
      await waitFor(() => expect(v.querySelector('[data-bp="ema"]')).toBeNull());
    });

    it("stops shipping the deleted id in the live breakpoints frame", async () => {
      const v = await armEmaBreakpoint();
      await startRunViaButton(v);
      await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
      mocks.runSocket.send.mockClear();
      await removeNode(v, "ema");
      await waitFor(() => expect(mocks.runSocket.send).toHaveBeenCalledWith(
        { cmd: "breakpoints", ids: [] }));
      const frames = mocks.runSocket.send.mock.calls
        .filter((c) => typeof c[0] === "object" && (c[0] as any).cmd === "breakpoints");
      expect(frames.every((c) => !(c[0] as any).ids.includes("ema"))).toBe(true);
    });

    it("a node re-created on the freed id is NOT silently armed", async () => {
      const v = await armEmaBreakpoint();
      await removeNode(v, "ema");
      const addEma = buttons(v).find((b) => b.textContent?.includes("EMA") && b.closest("div"));
      await click(addEma!);
      await waitFor(() => expect(nodeIds(v)).toContain("ema_1"));
      expect(v.querySelector('[data-node-id="ema_1"]')!.getAttribute("data-bp")).toBe("0");
    });

    it("emits no breakpoints frame when an UNARMED node is deleted (identity guard)", async () => {
      const v = await armEmaBreakpoint();
      await startRunViaButton(v);
      await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
      mocks.runSocket.send.mockClear();
      await removeNode(v, "feed");              // feed 从没布防过
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(mocks.runSocket.send.mock.calls.filter(
        (c) => typeof c[0] === "object" && (c[0] as any).cmd === "breakpoints")).toHaveLength(0);
    });
  });

  // ── 保存不再静默覆盖另一张同 id 的用户蓝图 ──
  describe("Save names the blueprint it would overwrite", () => {
    async function importCollidingLoom(v: HTMLElement) {
      // 同事发来的 .loom 恰好也叫 momentum_v1（Import 保留它自己的 id）。
      // jsdom 的 File 没有 .text()（onImportFile 唯一用到的方法）——给个最小替身。
      const file = { name: "x.loom",
        text: async () => JSON.stringify({ ...blueprintB, id: "momentum_v1" }) } as unknown as File;
      const input = v.querySelector('input[type="file"]') as HTMLInputElement;
      Object.defineProperty(input, "files", { value: [file], configurable: true });
      await act(async () => {
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
      });
      await waitFor(() => expect(v.textContent).toContain("momentum_v1"));
    }
    const withUserGallery = async () => {
      api.listBlueprints.mockResolvedValue([
        { id: "demo_bp", name: "Demo A", meta: {}, source: "preset" },
        { id: "momentum_v1", name: "My Momentum", meta: {}, source: "user" },
      ]);
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      return v;
    };

    it("asks before replacing a different saved blueprint, and does not POST on decline", async () => {
      const v = await withUserGallery();
      await importCollidingLoom(v);
      await click(btnByText(v, "Save")!);
      await waitFor(() => expect(v.querySelector("[data-testid='confirm-dialog']")?.textContent)
        .toContain("Replace the saved blueprint"));
      await decideConfirmation(v, false);
      expect(api.saveBlueprint).not.toHaveBeenCalled();
    });

    it("saves after the user accepts", async () => {
      const v = await withUserGallery();
      await importCollidingLoom(v);
      api.saveBlueprint.mockResolvedValue({ id: "momentum_v1" });
      await click(btnByText(v, "Save")!);
      await decideConfirmation(v, true);
      await waitFor(() => expect(api.saveBlueprint).toHaveBeenCalled());
    });

    it("never asks when re-saving the blueprint this canvas was loaded from", async () => {
      api.listBlueprints.mockResolvedValue([
        { id: "demo_bp", name: "Demo A", meta: {}, source: "user" },
      ]);
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      await click(btnByText(v, "Save")!);
      await waitFor(() => expect(api.saveBlueprint).toHaveBeenCalled());
      expect(v.querySelector("[data-testid='confirm-dialog']")).toBeNull();
    });
  });

  // ── Copilot 预览态下，写出去/描述出来的都必须是画布上那一张 ──
  describe("a Copilot preview does not leave stale controls describing the old graph", () => {
    async function withPreview() {
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      const input = v.querySelector("textarea") as HTMLTextAreaElement;
      await typeInto(input, "make it better");
      await click(btnByText(v, "Generate")!);
      await waitFor(() => expect(v.textContent).toContain("Change preview"));
      return v;
    }

    it("disables Export and Copy JSON (they serialize the un-previewed graph)", async () => {
      const v = await withPreview();
      const exportBtn = btnByText(v, "Export") as HTMLButtonElement;
      const copyBtn = v.querySelector("[data-testid='copy-loom-json']") as HTMLButtonElement;
      expect(exportBtn.disabled).toBe(true);
      expect(copyBtn.disabled).toBe(true);
      expect(exportBtn.getAttribute("title")).toContain("apply or discard the preview first");
    });

    it("qualifies the compile badge as pre-preview", async () => {
      const v = await withPreview();
      expect(v.querySelector("[data-testid='compile-badge']")!.textContent)
        .toContain("pre-preview");
    });

    it("says the certificate and error panel describe the pre-preview graph", async () => {
      const v = await withPreview();
      await click(buttons(v).find((b) => b.textContent?.trim() === "Inspect")!);
      await waitFor(() => expect(v.querySelector("[data-testid='preview-scope-note']")).toBeTruthy());
      expect(v.querySelector("[data-testid='preview-scope-note']")!.textContent)
        .toContain("BEFORE the preview");
    });

    it("leaves the no-preview rendering untouched", async () => {
      const v = render();
      await waitFor(() => expect(v.textContent).toContain("Demo A"));
      expect((btnByText(v, "Export") as HTMLButtonElement).disabled).toBe(false);
      expect(v.querySelector("[data-testid='compile-badge']")!.textContent)
        .not.toContain("pre-preview");
      await click(buttons(v).find((b) => b.textContent?.trim() === "Inspect")!);
      await waitFor(() => expect(v.textContent).toContain("Compile and run checks"));
      expect(v.querySelector("[data-testid='preview-scope-note']")).toBeNull();
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// A③ + D（owner rulings ids 21/62 + 66）—— 离开 Studio 不再销毁东西。
//   A③：卸载 = detach（running 只 close，paused 才 stop）+ 重挂载重连那条 run。
//   D  ：画布自动存草稿，返回时恢复 + 横幅 + 丢弃控件；交接优先于草稿但不销毁它。
// ─────────────────────────────────────────────────────────────────────────────
describe("Studio — A③ (detach on leave) + D (canvas draft autosave)", () => {
  const DRAFT_KEY = "alphaloom.studio.draft";
  const SETASIDE_KEY = "alphaloom.studio.setAsideDraft";
  const DETACHED_KEY = "alphaloom.studio.detachedRun";
  const PENDING_KEY = "alphaloom.pendingStudioLoom";

  const unmount = async () => {
    await act(async () => { root?.unmount(); await Promise.resolve(); });
    container?.remove();
    container = null; root = null;
  };

  /** 拖动任意节点（交接图的节点 id 不是 "feed"，dragFeedTo 那个硬编码用不上）。 */
  async function dragNodeTo(id: string, x: number) {
    await act(async () => {
      mocks.flowProps!.onNodesChange([
        { id, type: "position", position: { x, y: 40 }, dragging: true }]);
      await Promise.resolve();
    });
    await act(async () => { mocks.flowProps!.onNodeDragStop(); await Promise.resolve(); });
  }

  /** 做一次**真实**编辑：拖动 feed 节点（位置进 flowToLoom 的 meta.positions）。 */
  async function dirtyCanvas(v: HTMLElement) {
    await gotoGraphView(v);
    await dragFeedTo(777);
    expect(feedX(v)).toBe("777");
  }

  // ── A③ ────────────────────────────────────────────────────────────────────

  it("A③：卸载一条 running 的 run —— 只 close，**不**发 stop（后端跑完并落完整报告）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));

    await unmount();

    expect(mocks.runSocket.send).not.toHaveBeenCalled();
    expect(mocks.runSocket.close).toHaveBeenCalled();
  });

  it("A③：卸载一条停在断点上的 run —— 照旧 stop（否则 worker 槽永久阻塞在 _gate.wait）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    await act(async () => {
      mocks.runSocketCb?.({ type: "paused", node_id: "ema", ts: 0, inputs: {} });
      await Promise.resolve();
    });
    await waitFor(() => expect(v.textContent).toContain("paused"));

    await unmount();

    expect(mocks.runSocket.send).toHaveBeenCalledWith("stop");
    expect(mocks.runSocket.close).toHaveBeenCalled();
  });

  it("A③：切蓝图仍然 stop（放弃当前图 ≠ 离开本页——这一刀是故意的，回归锁）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));

    await click(btnByText(v, "Demo B")!);
    await waitFor(() => expect(v.textContent).toContain("Demo B"));
    expect(mocks.runSocket.send).toHaveBeenCalledWith("stop");
  });

  it("A③：重挂载重连被 detach 保下来的那条 run —— 本页因此又看得见、停得掉", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    await unmount();
    // Studio 没有历史轨——便签是唯一找回这条 run 的路。审计复审：它现在带着**蓝图身份**
    // （见下面 "跨蓝图" 那一例），否则重连会把这条 run 绑到别张蓝图的画布上。
    expect(JSON.parse(sessionStorage.getItem(DETACHED_KEY)!))
      .toEqual({ runId: "run-1", blueprintId: "demo_bp" });

    mocks.lastRunSocketId = undefined;
    const again = render();
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    // 便签是一次性的：重连之后这条 run 的去向由它自己的 WS 事件说。
    expect(sessionStorage.getItem(DETACHED_KEY)).toBeNull();
    // 看得见：状态区又挂着一条在跑的 run（runState.id 存在才渲染这一条）。
    await gotoGraphView(again);
    await waitFor(() => expect(again.textContent).toContain("running"));
    // 停得掉：画布上的 停止 不再是禁用的死键，点下去真的经重连的 socket 发出 stop。
    const stop = again.querySelector("[data-testid='canvas-stop']") as HTMLButtonElement;
    expect(stop.disabled).toBe(false);
    mocks.runSocket.send.mockClear();
    await click(stop);
    expect(mocks.runSocket.send).toHaveBeenCalledWith("stop");
  });

  // ── 审计复审：便签必须带蓝图身份，重连前先比对 ────────────────────────────────
  // 此前便签只有一个裸 run id，重连侧把它绑到"此刻画布上恰好是什么图"——而挂载优先级里
  // Eval→Studio 交接**故意**赢过草稿与默认预设。于是"在蓝图 A 上开跑 → 去 Eval → 在
  // 进化胜者上点『在 Studio 打开』"这条本分支自己造的路，会把 A 的 run 绑到胜者的画布上：
  // 每个 bar 帧把 ev.active/ev.values 写到别张图的节点 id 上，头部用那张图报 running，
  // done 时 getRun(A) 的报告成了 CopilotPanel Optimize 眼里那张图的证据——正是
  // applyPreview 明确防住的跨蓝图证据串味。
  it("A③：交接来的是**另一张**蓝图时不重连（便签留着，等它自己那张图）", async () => {
    const WINNER: Loom = {
      id: "evolved_win", name: "Evolved Winner",
      nodes: [{ id: "w_feed", type: "candle_feed", params: {} }],
      edges: [], meta: { positions: { w_feed: { x: 20, y: 20 } } },
    };
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    await unmount();
    expect(JSON.parse(sessionStorage.getItem(DETACHED_KEY)!).blueprintId).toBe("demo_bp");

    // 回来时画布被一次交接占住——那是**另一张**图。
    mocks.lastRunSocketId = undefined;
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(WINNER));
    const again = render();
    await waitFor(() => expect(again.textContent).toContain("Evolved Winner"));
    // 回归点：此前这里会重连 run-1，并把它的高亮/报告记在胜者名下。
    expect(mocks.lastRunSocketId).toBeUndefined();
    // 便签**没被吃掉**：那条 run 是真的，也真的只能从这条 WS 停掉。
    expect(JSON.parse(sessionStorage.getItem(DETACHED_KEY)!))
      .toEqual({ runId: "run-1", blueprintId: "demo_bp" });
  });

  it("A③：画布上正是它自己那张蓝图时照常重连（回归锁）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    await unmount();

    mocks.lastRunSocketId = undefined;
    const again = render();
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    expect(sessionStorage.getItem(DETACHED_KEY)).toBeNull();   // 用掉了才撤键
  });

  it("A③：上一次会话留下的旧格式便签（裸 run id）照旧重连，不因身份未知白丢", async () => {
    sessionStorage.setItem(DETACHED_KEY, "run-legacy");
    const v = render();
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-legacy"));
    expect(sessionStorage.getItem(DETACHED_KEY)).toBeNull();
  });

  it("A③：run 已收场（done）时卸载不留便签——不去重连一条早已结束的 run", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));
    await act(async () => { mocks.runSocketCb?.({ type: "done" }); await Promise.resolve(); });
    await waitFor(() => expect(v.textContent).toContain("done"));

    await unmount();
    expect(sessionStorage.getItem(DETACHED_KEY)).toBeNull();
  });

  // ── D ─────────────────────────────────────────────────────────────────────

  it("D：脏画布 → 离开 → 返回 = 横幅 + 一模一样的图（此前整张画布无声蒸发）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    // 自动存盘是防抖的（800ms）——等键真的落地。
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy());

    await unmount();
    // 第一次挂载本来就为默认预设拉过一次——记下号，才能证明**第二次**没再拉。
    const fetchesBefore = api.getBlueprint.mock.calls.length;

    const again = render();
    await waitFor(() =>
      expect(again.querySelector("[data-testid='studio-draft-banner']")).not.toBeNull());
    expect(again.querySelector("[data-testid='studio-draft-banner']")!.textContent)
      .toContain("Unsaved draft restored");
    // 图一模一样——包括那次拖拽的位置（它就是被恢复的那件东西）。
    await gotoGraphView(again);
    expect(new Set(nodeIds(again))).toEqual(new Set(["feed", "ema"]));
    expect(feedX(again)).toBe("777");
    // 默认预设**没有**被重新拉过：草稿赢过默认加载。
    expect(api.getBlueprint.mock.calls.length).toBe(fetchesBefore);
  });

  it("D：干净画布（只是载入了默认预设）不存草稿、返回时不弹横幅", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    // 给防抖足够的时间跑完——一次都没动过的画布不该被当成脏的。
    await act(async () => { await new Promise((r) => setTimeout(r, 900)); });
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(v.querySelector("[data-testid='studio-draft-banner']")).toBeNull();
  });

  // 防抖有一个 800ms 的窗口，"改一笔立刻切页签"正落在里面——而那恰恰是 D 要救的
  // 动作。卸载时的同步补存把这个窗口关掉。
  it("D：改完立刻离开（防抖还没到点）也不丢——卸载时同步补存一次", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    // **不等**防抖：此刻键还是空的。
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();

    await unmount();
    // 卸载补存把它落了盘。
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy();

    const again = render();
    await waitFor(() =>
      expect(again.querySelector("[data-testid='studio-draft-banner']")).not.toBeNull());
    await gotoGraphView(again);
    expect(feedX(again)).toBe("777");
  });

  // 运行期每一棒的 WS 事件都 setNodes 一次（active 高亮）。若拿 nodes 的**对象身份**
  // 当存盘闸门，防抖会被每一棒重置，"边跑边改图"这段时间存盘永远不触发。
  it("D：运行期边跑边改也照常存盘（每棒的 active 高亮不许把防抖饿死）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await gotoGraphView(v);
    await startRunViaButton(v);
    await waitFor(() => expect(mocks.lastRunSocketId).toBe("run-1"));

    // 作者在 run 流着的时候动了一下图。
    await dragFeedTo(555);

    // 之后每 ~50ms 来一棒，持续超过一个防抖周期——存盘必须仍然发生。
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        mocks.runSocketCb?.({ type: "bar", idx: i, ts: i * 60_000, equity: 10_000 + i,
                              active: ["ema"] });
        await new Promise((r) => setTimeout(r, 50));
      });
      if (sessionStorage.getItem(DRAFT_KEY)) break;
    }
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy();
    expect(sessionStorage.getItem(DRAFT_KEY)).toContain('"x":555');
  });

  it("D：丢弃 → 撤下键与横幅，画布退回默认预设", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy());
    await unmount();

    const again = render();
    await waitFor(() =>
      expect(again.querySelector("[data-testid='studio-draft-banner']")).not.toBeNull());

    await click(again.querySelector("[data-testid='studio-draft-discard']")!);
    await waitFor(() =>
      expect(again.querySelector("[data-testid='studio-draft-banner']")).toBeNull());
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    // 退回默认预设（原封不动的 Demo A：拖过的位置不再在画布上）。
    await waitFor(() => expect(api.getBlueprint).toHaveBeenCalled());
    await gotoGraphView(again);
    await waitFor(() => expect(feedX(again)).toBe("40"));
  });

  it("D：保存成功即撤下草稿（「未保存」这个前提消失了）", async () => {
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy());

    await click(btnByText(v, "Save")!);
    await waitFor(() => expect(api.saveBlueprint).toHaveBeenCalled());
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull());
  });

  // ── D：与交接的优先级（**被要求钉死的那条决定**）───────────────────────────

  it("D：交接赢过草稿——但草稿没被销毁（横幅说搁置，一键改回）", async () => {
    const WINNER: Loom = {
      id: "evolved_win", name: "Evolved Winner",
      nodes: [{ id: "w_feed", type: "candle_feed", params: {} }],
      edges: [], meta: { positions: { w_feed: { x: 20, y: 20 } } },
    };
    // 先造一份脏草稿。
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy());
    await unmount();

    // 再从测谎仪递一份交接过来（用户刚刚点的那一下）。
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(WINNER));
    const again = render();
    // 交接赢：画布上是胜者，不是草稿。
    await waitFor(() => expect(again.textContent).toContain("Evolved Winner"));
    // 草稿**还在**（键没被清），横幅说的是"搁置"而不是"恢复"。
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeTruthy();
    const banner = again.querySelector("[data-testid='studio-draft-banner']")!;
    expect(banner.textContent).toContain("set aside, not lost");

    // 一键改回草稿：画布换成那张脏图（含拖过的位置），横幅改说"已恢复"。
    await click(again.querySelector("[data-testid='studio-draft-restore']")!);
    await waitFor(() => expect(again.textContent).toContain("Demo A"));
    await gotoGraphView(again);
    expect(feedX(again)).toBe("777");
    expect(again.querySelector("[data-testid='studio-draft-banner']")!.textContent)
      .toContain("Unsaved draft restored");
  });

  // ── 审计复审：横幅承诺的"没有丢"必须撑得过 F5 ──────────────────────────────────
  // 此前被顶到一边的那份草稿只活在一个内存 ref 里，而主草稿键原样留着：作者对交接图动
  // 第一笔，800ms 防抖的自动存盘就把交接图写进**同一个键**，把搁置的那份盖掉。此后
  // 一次 F5（或去别的页签再回来）就让横幅承诺"没有丢"的工作彻底不可恢复，而画布反过来
  // "恢复"出作者刚刚明确放弃的那张交接图。搁置的那份现在有自己的键。
  it("D：搁置的草稿撑得过一次 F5——编辑交接图不会盖掉它", async () => {
    const WINNER: Loom = {
      id: "evolved_win", name: "Evolved Winner",
      nodes: [{ id: "w_feed", type: "candle_feed", params: {} }],
      edges: [], meta: { positions: { w_feed: { x: 20, y: 20 } } },
    };
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toContain("777"));
    await unmount();

    sessionStorage.setItem(PENDING_KEY, JSON.stringify(WINNER));
    const again = render();
    await waitFor(() => expect(again.textContent).toContain("Evolved Winner"));
    // 搬进了自己的键（主键此刻仍是那份草稿——还没被编辑覆盖）。
    await waitFor(() => expect(sessionStorage.getItem(SETASIDE_KEY)).toContain("777"));

    // 作者改了交接图 → 自动存盘写主键。
    await gotoGraphView(again);
    await dragNodeTo("w_feed", 321);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toContain("evolved_win"));
    // 回归点：搁置的那份**没有**被盖掉。
    expect(sessionStorage.getItem(SETASIDE_KEY)).toContain("777");

    // F5：搁置的那份仍在，横幅仍带着那颗恢复键。
    await unmount();
    const third = render();
    await waitFor(() => expect(third.querySelector("[data-testid='studio-draft-banner']"))
      .not.toBeNull());
    expect(third.querySelector("[data-testid='studio-draft-restore']")).not.toBeNull();
    await click(third.querySelector("[data-testid='studio-draft-restore']")!);
    await waitFor(() => expect(third.textContent).toContain("Demo A"));
    await gotoGraphView(third);
    expect(feedX(third)).toBe("777");
  });

  it("D：按下恢复之后，主草稿键装的是被恢复的那份（下次返回不再复活被否掉的图）", async () => {
    const WINNER: Loom = {
      id: "evolved_win", name: "Evolved Winner",
      nodes: [{ id: "w_feed", type: "candle_feed", params: {} }],
      edges: [], meta: { positions: { w_feed: { x: 20, y: 20 } } },
    };
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toContain("777"));
    await unmount();

    sessionStorage.setItem(PENDING_KEY, JSON.stringify(WINNER));
    const again = render();
    await waitFor(() => expect(again.textContent).toContain("Evolved Winner"));
    await gotoGraphView(again);
    await dragNodeTo("w_feed", 321);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toContain("evolved_win"));

    await click(again.querySelector("[data-testid='studio-draft-restore']")!);
    await waitFor(() => expect(again.textContent).toContain("Demo A"));
    // 回归点：此前恢复只换画布、不写键（loadLoomOntoCanvas 把画布 rebase 成"不脏"，
    // 防抖与卸载补写都不会触发），于是主键留着被否掉的交接图。
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toContain("777"));
    expect(sessionStorage.getItem(DRAFT_KEY)).not.toContain("evolved_win");
    expect(sessionStorage.getItem(SETASIDE_KEY)).toBeNull();   // 使命已尽

    // 再返回一次：画布是被恢复的那张，不是被否掉的那张。
    await unmount();
    const third = render();
    await waitFor(() => expect(third.textContent).toContain("Demo A"));
    expect(third.textContent).not.toContain("Evolved Winner");
    await gotoGraphView(third);
    expect(feedX(third)).toBe("777");
  });

  it("D：丢弃草稿把**两个**键一起撤掉（下次返回不再弹一句刚被否掉的横幅）", async () => {
    const WINNER: Loom = {
      id: "evolved_win", name: "Evolved Winner",
      nodes: [{ id: "w_feed", type: "candle_feed", params: {} }],
      edges: [], meta: { positions: { w_feed: { x: 20, y: 20 } } },
    };
    const v = render();
    await waitFor(() => expect(v.textContent).toContain("Demo A"));
    await dirtyCanvas(v);
    await unmount();
    sessionStorage.setItem(PENDING_KEY, JSON.stringify(WINNER));
    const again = render();
    await waitFor(() => expect(sessionStorage.getItem(SETASIDE_KEY)).toBeTruthy());

    await click(again.querySelector("[data-testid='studio-draft-discard']")!);
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull());
    expect(sessionStorage.getItem(SETASIDE_KEY)).toBeNull();
    expect(again.querySelector("[data-testid='studio-draft-banner']")).toBeNull();
  });

  it("D：过不了加载守卫的草稿诚实降级到默认预设，并把坏键清掉（不白屏）", async () => {
    // 形状像 loom（nodes/edges 都是数组，能过 looksLikeLoom 的最低形状校验），但边的
    // from/to 不是串——loomToFlow 在 e.from.split(".") 上抛，正是 loadLoomOntoCanvas
    // 那道 try/catch 守卫要挡的东西（存储被外部改坏 / 跨版本残留的现实形状）。
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
      id: "poison", name: "Poison", meta: {},
      nodes: [{ id: "a", type: "candle_feed", params: {} }],
      edges: [{ from: 42, to: 7 }],
    }));
    const again = render();
    // 默认预设照常上场（绝不停在空画布、绝不崩）。
    await waitFor(() => expect(again.textContent).toContain("Demo A"));
    await gotoGraphView(again);
    expect(new Set(nodeIds(again))).toEqual(new Set(["feed", "ema"]));
    // 坏键已清：下一次返回不会再重演同一次失败。
    expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(again.querySelector("[data-testid='studio-draft-banner']")).toBeNull();
  });

  // 上一条用例里"坏键被清掉"也可以是**默认加载**顺手做的（load() 同样清草稿）。
  // 真正只有失败分支自己能救的处境是**没有画廊可回落**：那时函数在 load() 之前就
  // 返回了，不显式清掉的话这个毒键会在每一次返回时重演同一次失败，永远出不去。
  it("D：坏草稿 + 没有可回落的画廊 —— 毒键仍被清掉（下次返回不再重演失败）", async () => {
    api.listBlueprints.mockResolvedValue([]);
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({
      id: "poison", name: "Poison", meta: {},
      nodes: [{ id: "a", type: "candle_feed", params: {} }],
      edges: [{ from: 42, to: 7 }],
    }));
    const again = render();
    // 空画廊 + 坏草稿：页面照常渲染（不崩、不白屏），只是画布是空的。
    await waitFor(() => expect(again.textContent).toContain("Workspace"));
    await waitFor(() => expect(sessionStorage.getItem(DRAFT_KEY)).toBeNull());
    expect(again.querySelector("[data-testid='studio-draft-banner']")).toBeNull();
  });

  it("D：形状不对的草稿（nodes 不是数组）直接当没有，走默认预设", async () => {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ nodes: "x", edges: [] }));
    const again = render();
    await waitFor(() => expect(again.textContent).toContain("Demo A"));
    expect(again.querySelector("[data-testid='studio-draft-banner']")).toBeNull();
  });
});
