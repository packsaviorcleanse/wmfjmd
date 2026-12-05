// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/portability.test.ts
import { describe, it, expect } from "vitest";
import { exportLoomFile, parseImportedLoom } from "../portability";
import type { Loom } from "../loom";

const LOOM: Loom = { id: "demo", name: "Demo", nodes: [], edges: [], meta: {} };

describe("exportLoomFile", () => {
  it("stamps schema_version and names the file after the id", () => {
    const f = exportLoomFile(LOOM);
    expect(f.name).toBe("demo.loom");
    const parsed = JSON.parse(f.json);
    expect(parsed.schema_version).toBe(1);
    expect(parsed.id).toBe("demo");
  });
  it("re-stamps an imported loom's stale schema_version on export", () => {
    const f = exportLoomFile({ ...LOOM, schema_version: 0 } as Loom);
    expect(JSON.parse(f.json).schema_version).toBe(1);
  });
});

describe("parseImportedLoom", () => {
  it("accepts a valid v1 loom", () => {
    const r = parseImportedLoom(JSON.stringify({ ...LOOM, schema_version: 1 }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.loom.id).toBe("demo");
  });
  it("accepts a version-less loom (treated as v1)", () => {
    expect(parseImportedLoom(JSON.stringify(LOOM)).ok).toBe(true);
  });
  it("rejects malformed JSON with a message", () => {
    const r = parseImportedLoom("{nope");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.length).toBeGreaterThan(0);
  });
  it("rejects a too-new schema_version", () => {
    const r = parseImportedLoom(JSON.stringify({ ...LOOM, schema_version: 2 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/schema_version|新版/i);
  });
  it("rejects a shape without nodes/edges arrays", () => {
    expect(parseImportedLoom(JSON.stringify({ id: "x" })).ok).toBe(false);
  });
  it("rejects a node element missing id/type", () => {
    expect(parseImportedLoom(JSON.stringify({ id: "x", name: "x", nodes: [{}], edges: [], meta: {} })).ok).toBe(false);
  });
  it("rejects an edge element with non-string refs", () => {
    expect(parseImportedLoom(JSON.stringify({ id: "x", name: "x", nodes: [], edges: [{ from: 5, to: "a.b" }], meta: {} })).ok).toBe(false);
  });

  // Failures carry a stable `code` (+ detail/version) so the UI can localize them
  // instead of surfacing the zh fallback string in an English session.
  it("tags each failure with a stable code the caller can localize", () => {
    const badJson = parseImportedLoom("{nope");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) { expect(badJson.code).toBe("bad_json"); expect(badJson.detail).toBeTruthy(); }

    const missing = parseImportedLoom(JSON.stringify({ id: "x" }));
    if (!missing.ok) expect(missing.code).toBe("missing_arrays");

    const badNode = parseImportedLoom(JSON.stringify({ id: "x", name: "x", nodes: [{}], edges: [], meta: {} }));
    if (!badNode.ok) expect(badNode.code).toBe("bad_node");

    const badEdge = parseImportedLoom(JSON.stringify({ id: "x", name: "x", nodes: [], edges: [{ from: 5, to: "a.b" }], meta: {} }));
    if (!badEdge.ok) expect(badEdge.code).toBe("bad_edge");

    const tooNew = parseImportedLoom(JSON.stringify({ ...LOOM, schema_version: 2 }));
    if (!tooNew.ok) { expect(tooNew.code).toBe("too_new"); expect(tooNew.version).toBe("2"); }
  });
});
