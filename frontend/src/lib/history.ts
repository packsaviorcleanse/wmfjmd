// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/history.ts
// Pure, framework-free bounded undo/redo history. Extracted out of Studio.tsx
// so the push/undo/redo/cap/branch-truncation logic is unit-testable without
// mounting React or ReactFlow. Studio keeps the entries/index in refs and
// calls these functions to compute the next ref values.

export const HISTORY_MAX = 50;

export interface HistoryState<T> {
  entries: T[];
  index: number; // points at the "current" entry; -1 when empty
}

export function createHistory<T>(): HistoryState<T> {
  return { entries: [], index: -1 };
}

/**
 * Push a new snapshot onto the history. Any redo-able entries beyond the
 * current index are discarded first (branch truncation — once you make a new
 * change after undoing, the old "future" is gone). Bounded to `max` entries;
 * the oldest entries are dropped once the cap is exceeded.
 */
export function pushHistory<T>(state: HistoryState<T>, snapshot: T, max = HISTORY_MAX): HistoryState<T> {
  const kept = state.entries.slice(0, state.index + 1);
  kept.push(snapshot);
  const overflow = kept.length - max;
  const entries = overflow > 0 ? kept.slice(overflow) : kept;
  return { entries, index: entries.length - 1 };
}

/** Step one entry back. No-op (returns the same state, snapshot: null) if already at the oldest entry. */
export function undoHistory<T>(state: HistoryState<T>): { state: HistoryState<T>; snapshot: T | null } {
  if (state.index <= 0) return { state, snapshot: null };
  const index = state.index - 1;
  return { state: { entries: state.entries, index }, snapshot: state.entries[index] };
}

/** Step one entry forward. No-op (returns the same state, snapshot: null) if already at the newest entry. */
export function redoHistory<T>(state: HistoryState<T>): { state: HistoryState<T>; snapshot: T | null } {
  if (state.index >= state.entries.length - 1) return { state, snapshot: null };
  const index = state.index + 1;
  return { state: { entries: state.entries, index }, snapshot: state.entries[index] };
}
