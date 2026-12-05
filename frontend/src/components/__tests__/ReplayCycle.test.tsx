// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ReplayCycle } from "../backtest/ReplayCycle";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;
function render(el: ReactElement): HTMLDivElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(el); });
  return container;
}
afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
});

describe("ReplayCycle", () => {
  it("renders status headline, cursor and progress width", () => {
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "running", cursor: 30, total: 120,
      currentTs: 1_700_000_000_000, equity: 10_123.45,
      speed: "1x", onSpeed: vi.fn(),
    }));
    expect(view.textContent).toContain("replaying");
    expect(view.textContent).toContain("30");
    expect(view.textContent).toContain("120");
    expect(view.textContent).toContain("10123.45");
    const fill = view.querySelector("[data-testid='replay-progress']") as HTMLElement;
    expect(fill.style.width).toBe("25%");
  });

  it("maps every terminal status to its own headline", () => {
    const cases: Array<[string, string]> = [
      ["idle", "idle"], ["paused", "paused @ breakpoint"],
      ["done", "done"], ["error", "error"], ["disconnected", "disconnected"],
    ];
    for (const [status, text] of cases) {
      const view = render(createElement(ReplayCycle, {
        lang: "en", status: status as never, cursor: 0, total: 0,
        speed: "1x", onSpeed: vi.fn(),
      }));
      expect(view.textContent).toContain(text);
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("speed segmented control fires onSpeed and marks the active speed", () => {
    const onSpeed = vi.fn();
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "idle", cursor: 0, total: 0, speed: "4x", onSpeed,
    }));
    const buttons = Array.from(view.querySelectorAll("button"));
    const instant = buttons.find((b) => b.textContent === "Instant")!;
    act(() => { instant.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onSpeed).toHaveBeenCalledWith("instant");
    const active = buttons.find((b) => b.textContent === "4x")!;
    expect(active.className).toContain("text-verdigris");
  });

  // —— F1: playback_ms is frozen into the POST at launch, so a mid-run speed click
  //    changes only the highlight. `locked` disables the group and says why.
  it("locked: speed buttons are disabled, carry the honest hint, and cannot fire onSpeed", () => {
    const onSpeed = vi.fn();
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "running", cursor: 5, total: 10, speed: "4x", onSpeed,
      locked: true,
    }));
    const speedButtons = Array.from(view.querySelectorAll("button"))
      .filter((b) => ["1x", "4x", "Instant"].includes(b.textContent ?? ""));
    expect(speedButtons).toHaveLength(3);
    expect(speedButtons.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
    expect(view.querySelector("[data-testid='replay-speed-locked']")?.textContent)
      .toContain("speed is frozen at launch");

    const instant = speedButtons.find((b) => b.textContent === "Instant")!;
    act(() => { instant.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(onSpeed).not.toHaveBeenCalled();
  });

  it("defaults to unlocked: no hint, buttons enabled", () => {
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "done", cursor: 10, total: 10, speed: "1x", onSpeed: vi.fn(),
    }));
    expect(view.querySelector("[data-testid='replay-speed-locked']")).toBeNull();
    const speedButtons = Array.from(view.querySelectorAll("button"))
      .filter((b) => ["1x", "4x", "Instant"].includes(b.textContent ?? ""));
    expect(speedButtons.every((b) => !(b as HTMLButtonElement).disabled)).toBe(true);
  });

  it("exposes a seekable evidence cursor when the caller provides onSeek", () => {
    const onSeek = vi.fn();
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "done", cursor: 8, total: 20,
      speed: "instant", onSpeed: vi.fn(), onSeek,
    }));
    const input = view.querySelector("[data-testid='replay-seek']") as HTMLInputElement;
    expect(input.value).toBe("8");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "12");
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSeek).toHaveBeenCalledWith(12);
  });
});

// ── 审计 B：后端终态词表 + 不可知的分母 ──────────────────────────────────────
// 此前只有 done/completed 被认，其余后端终态（stopped/halted/failed/interrupted）全部
// 落到 "idle"——一条被按停的 run 顶着"未启动"，底下摊着它自己 300 根的证据。
describe("ReplayCycle — 审计 B：终态词表", () => {
  const cases: Array<[string, string]> = [
    ["stopped", "stopped"],
    ["halted", "halted (circuit break)"],
    ["failed", "failed"],
    ["interrupted", "interrupted"],
  ];

  it("gives every backend terminal status its own headline (never 'idle')", () => {
    for (const [status, text] of cases) {
      const view = render(createElement(ReplayCycle, {
        lang: "en", status: status as never, cursor: 300, total: 5000,
        speed: "1x", onSpeed: vi.fn(),
      }));
      expect(view.textContent).toContain(text);
      expect(view.textContent).not.toContain("idle");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("localizes the four new words", () => {
    for (const [status, zh] of [["stopped", "已停止"], ["halted", "已熔断"],
                                ["failed", "失败"], ["interrupted", "中断"]] as const) {
      const view = render(createElement(ReplayCycle, {
        lang: "zh", status: status as never, cursor: 1, total: 2,
        speed: "1x", onSpeed: vi.fn(),
      }));
      expect(view.textContent).toContain(zh);
      expect(view.textContent).not.toContain("未启动");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("signals the circuit break / failure as loudly as the rail chip does (ochre)", () => {
    for (const status of ["halted", "failed", "interrupted"]) {
      const view = render(createElement(ReplayCycle, {
        lang: "en", status: status as never, cursor: 1, total: 2,
        speed: "1x", onSpeed: vi.fn(),
      }));
      expect(view.innerHTML).toContain("text-ochre");
      act(() => { root?.unmount(); });
      container?.remove();
    }
  });

  it("keeps error=cinnabar and an absent status=idle (regression lock)", () => {
    const err = render(createElement(ReplayCycle, {
      lang: "en", status: "error", cursor: 0, total: 0, speed: "1x", onSpeed: vi.fn() }));
    expect(err.innerHTML).toContain("text-cinnabar");
    act(() => { root?.unmount(); });
    container?.remove();
    const idle = render(createElement(ReplayCycle, {
      lang: "en", status: "idle", cursor: 0, total: 0, speed: "1x", onSpeed: vi.fn() }));
    expect(idle.textContent).toContain("idle");
  });
});

describe("ReplayCycle — 审计 B：数不清的分母", () => {
  it("prints ? for an unknown total instead of a truncated stand-in", () => {
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "running", cursor: 5731, total: undefined,
      speed: "1x", onSpeed: vi.fn(),
    }));
    expect(view.querySelector("[data-testid='replay-cursor']")!.textContent)
      .toContain("5731 / ?");
  });

  it("leaves the progress bar indeterminate — no 100% for an unknown denominator", () => {
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "running", cursor: 5731, total: undefined,
      speed: "1x", onSpeed: vi.fn(),
    }));
    const fill = view.querySelector("[data-testid='replay-progress']") as HTMLElement;
    expect(fill.getAttribute("data-indeterminate")).toBe("true");
    expect(fill.style.width).toBe("0%");
  });

  it("still draws a real percentage when the total is known (regression lock)", () => {
    const view = render(createElement(ReplayCycle, {
      lang: "en", status: "running", cursor: 30, total: 120,
      speed: "1x", onSpeed: vi.fn(),
    }));
    const fill = view.querySelector("[data-testid='replay-progress']") as HTMLElement;
    expect(fill.style.width).toBe("25%");
    expect(fill.getAttribute("data-indeterminate")).toBeNull();
  });
});
