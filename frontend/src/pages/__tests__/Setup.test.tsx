import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import Setup from "../Setup";
import { setLang } from "../../lib/i18n";

const mocks = vi.hoisted(() => ({
  getStatus: vi.fn(),
  listBlueprints: vi.fn(),
  listRuns: vi.fn(),
  listMarketDatasets: vi.fn(),
}));

vi.mock("../../lib/api", () => mocks);
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(createElement(Setup)));
  return container;
}

async function waitFor(assertion: () => void) {
  const deadline = Date.now() + 1000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    await act(async () => { await Promise.resolve(); });
    try { assertion(); return; } catch (err) { lastError = err; }
  }
  throw lastError;
}

beforeEach(() => {
  setLang("en");
  mocks.getStatus.mockReset().mockResolvedValue({ llm_mode: "offline", model: null, copilot_model: null });
  mocks.listBlueprints.mockReset().mockResolvedValue([{ id: "bp-a" }, { id: "bp-b" }]);
  mocks.listRuns.mockReset().mockResolvedValue([{ run_id: "run-a" }]);
  mocks.listMarketDatasets.mockReset().mockResolvedValue({ datasets: [
    { inst: "BTC-USDT-SWAP", bar: "1m", count: 120, start_ms: 1, end_ms: 2 },
  ] });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  setLang("zh");
});

describe("Connections and runtime page", () => {
  it("reports exact local readiness without implying real execution", async () => {
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("Recorded replay is ready"));
    expect(view.textContent).toContain("2");
    expect(view.textContent).toContain("120 local candles");
    expect(view.textContent).toContain("paper-live");
    expect(view.textContent).toContain("never connects a trading account or submits exchange orders");
  });

  it("does not equate configured credentials with a reachable provider", async () => {
    mocks.getStatus.mockResolvedValue({
      llm_mode: "live", model: "x1", copilot_model: "x1",
      llm_reachability: { state: "unchecked", checked_at: null, error_type: null },
    });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("Live LLM is configured"));
    expect(view.textContent).toContain("Reachability is not yet verified");
    expect(view.textContent).not.toContain("Live LLM connected");
  });

  it("shows the last real provider failure without exposing secrets", async () => {
    mocks.getStatus.mockResolvedValue({
      llm_mode: "live", model: "x1", copilot_model: "x1",
      llm_reachability: {
        state: "degraded", checked_at: "2026-08-04T00:00:00Z", error_type: "TimeoutError",
      },
    });
    const view = render();
    await waitFor(() => expect(view.textContent).toContain("Live LLM is currently unreachable"));
    expect(view.textContent).toContain("Last error: TimeoutError");
  });

  it("separates a failed status check from an empty environment and offers retry", async () => {
    mocks.getStatus.mockRejectedValueOnce(new Error("service unavailable"));
    const view = render();
    await waitFor(() => expect(view.querySelector("[role='alert']")?.textContent)
      .toContain("Runtime status could not be read"));
    expect(view.textContent).toContain("service unavailable");

    const retry = Array.from(view.querySelectorAll("button"))
      .find((button) => button.textContent === "Check again")!;
    await act(async () => { retry.click(); await Promise.resolve(); });
    await waitFor(() => expect(view.textContent).toContain("Recorded replay is ready"));
  });
});
