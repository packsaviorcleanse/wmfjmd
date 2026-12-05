// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/portability.ts — .loom 导入/导出纯函数（子项目 C）
import type { Loom } from "./loom";

export const LOOM_SCHEMA_VERSION = 1;

export function exportLoomFile(loom: Loom): { name: string; json: string } {
  const stamped = { ...loom, schema_version: LOOM_SCHEMA_VERSION };
  return { name: `${loom.id || "blueprint"}.loom`, json: JSON.stringify(stamped, null, 2) };
}

// Import failures carry a stable `code` (+ any dynamic pieces) so the caller can
// render a message in the user's language. `error` stays as a zh fallback string
// so older callers (and the existing tests) keep working unchanged.
export type ImportErrorCode =
  | "bad_json" | "missing_arrays" | "bad_node" | "bad_edge" | "too_new";

export interface ImportFailure {
  ok: false;
  error: string;
  code: ImportErrorCode;
  detail?: string;
  version?: string;
}

export function parseImportedLoom(text: string):
    { ok: true; loom: Loom } | ImportFailure {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    const detail = String((e as Error).message ?? e);
    return { ok: false, code: "bad_json", detail,
             error: `无法解析 .loom 文件：${detail}` };
  }
  const o = raw as Partial<Loom> & { schema_version?: unknown };
  if (!o || typeof o !== "object" || !Array.isArray(o.nodes) || !Array.isArray(o.edges)) {
    return { ok: false, code: "missing_arrays",
             error: "不是有效的 .loom 蓝图（缺少 nodes/edges）" };
  }
  for (const n of o.nodes as unknown[]) {
    const node = n as { id?: unknown; type?: unknown };
    if (!node || typeof node.id !== "string" || typeof node.type !== "string") {
      return { ok: false, code: "bad_node",
               error: "不是有效的 .loom 蓝图（节点缺少 id/type）" };
    }
  }
  for (const e of o.edges as unknown[]) {
    const edge = e as { from?: unknown; to?: unknown };
    if (!edge || typeof edge.from !== "string" || typeof edge.to !== "string") {
      return { ok: false, code: "bad_edge",
               error: "不是有效的 .loom 蓝图（边缺少 from/to）" };
    }
  }
  const ver = o.schema_version;
  if (ver !== undefined && (typeof ver !== "number" || ver > LOOM_SCHEMA_VERSION)) {
    return { ok: false, code: "too_new", version: String(ver),
             error: `此蓝图 schema_version ${String(ver)} 需要更新版 AlphaLoom（本版支持 ≤ ${LOOM_SCHEMA_VERSION}）` };
  }
  return { ok: true, loom: {
    id: String(o.id ?? "imported"), name: String(o.name ?? o.id ?? "Imported"),
    nodes: o.nodes as Loom["nodes"], edges: o.edges as Loom["edges"],
    meta: (o.meta as Record<string, unknown>) ?? {},
    ...(typeof ver === "number" ? { schema_version: ver } : {}),
  } };
}
