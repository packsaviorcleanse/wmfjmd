// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/history.test.ts
import { describe, expect, it } from "vitest";
import { createHistory, pushHistory, redoHistory, undoHistory, HISTORY_MAX,
         type HistoryState } from "../history";

describe("history (bounded undo/redo)", () => {
  it("push appends a snapshot and advances the index", () => {
    let h = createHistory<number>();
    h = pushHistory(h, 1);
    expect(h.entries).toEqual([1]);
    expect(h.index).toBe(0);
    h = pushHistory(h, 2);
    expect(h.entries).toEqual([1, 2]);
    expect(h.index).toBe(1);
  });

  it("undo steps back and returns the previous snapshot", () => {
    let h = createHistory<number>();
    h = pushHistory(h, 1);
    h = pushHistory(h, 2);
    h = pushHistory(h, 3);
    const r = undoHistory(h);
    expect(r.snapshot).toBe(2);
    expect(r.state.index).toBe(1);
    const r2 = undoHistory(r.state);
    expect(r2.snapshot).toBe(1);
    expect(r2.state.index).toBe(0);
  });

  it("redo steps forward after an undo and returns the newer snapshot", () => {
    let h = createHistory<number>();
    h = pushHistory(h, 1);
    h = pushHistory(h, 2);
    const { state: afterUndo, snapshot: undone } = undoHistory(h);
    expect(undone).toBe(1);
    const { state: afterRedo, snapshot: redone } = redoHistory(afterUndo);
    expect(redone).toBe(2);
    expect(afterRedo.index).toBe(1);
  });

  it("caps history at HISTORY_MAX entries, dropping the oldest", () => {
    let h = createHistory<number>();
    for (let i = 0; i < HISTORY_MAX + 5; i++) h = pushHistory(h, i);
    expect(h.entries.length).toBe(HISTORY_MAX);
    // oldest 5 (0..4) dropped; entries start at 5
    expect(h.entries[0]).toBe(5);
    expect(h.entries[h.entries.length - 1]).toBe(HISTORY_MAX + 4);
    expect(h.index).toBe(HISTORY_MAX - 1);
  });

  it("truncates the redo branch when a new snapshot is pushed after undo", () => {
    let h = createHistory<number>();
    h = pushHistory(h, 1);
    h = pushHistory(h, 2);
    h = pushHistory(h, 3);
    const { state: afterUndo } = undoHistory(h); // back to snapshot 2, index 1
    const branched = pushHistory(afterUndo, 99);
    expect(branched.entries).toEqual([1, 2, 99]);
    expect(branched.index).toBe(2);
    // redo is now a no-op — 3 was discarded
    const r = redoHistory(branched);
    expect(r.snapshot).toBeNull();
  });

  it("undo/redo on empty or single-entry history is a no-op", () => {
    const empty = createHistory<number>();
    const u = undoHistory(empty);
    expect(u.snapshot).toBeNull();
    expect(u.state).toBe(empty);
    const r = redoHistory(empty);
    expect(r.snapshot).toBeNull();
    expect(r.state).toBe(empty);

    const single = pushHistory(createHistory<number>(), 1);
    const u2 = undoHistory(single);
    expect(u2.snapshot).toBeNull();
    expect(u2.state).toBe(single);
  });

  it("supports type-checked usage via HistoryState<T>", () => {
    const h: HistoryState<{ a: number }> = createHistory<{ a: number }>();
    const h2 = pushHistory(h, { a: 1 });
    expect(h2.entries[0]).toEqual({ a: 1 });
  });
});
