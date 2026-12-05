// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/runError.test.ts —— 落库 run.error 的诚实格式化。
// 后端两种形态：worker 编译失败存 JSON 数组字符串（service.py:192 json.dumps([e.to_dict()...])），
// 运行期异常存普通字符串。此前 Terminal 直接 String(run.error)——JSON 数组渲染成
// 一行不可读的原始 blob，error 为空时渲染字面量 "null"。
import { describe, expect, it } from "vitest";
import { formatRunError } from "../runError";

describe("formatRunError", () => {
  it("unpacks a stored compile-failure JSON array into readable messages", () => {
    const raw = JSON.stringify([
      { code: "E_LLM_REQUIRED", message: "no LLM client bound", node_id: "committee_1" },
    ]);
    expect(formatRunError(raw)).toBe("E_LLM_REQUIRED: no LLM client bound @ committee_1");
  });

  it("joins multiple compile errors and tolerates entries without code/node_id", () => {
    const raw = JSON.stringify([
      { code: "E_TYPE", message: "port mismatch" },
      { message: "second problem" },
    ]);
    expect(formatRunError(raw)).toBe("E_TYPE: port mismatch; second problem");
  });

  it("passes a plain runtime-error string through unchanged", () => {
    expect(formatRunError("RuntimeError: boom at bar 5")).toBe("RuntimeError: boom at bar 5");
  });

  it("returns null for empty errors instead of the literal text 'null'", () => {
    expect(formatRunError(null)).toBeNull();
    expect(formatRunError(undefined)).toBeNull();
    expect(formatRunError("")).toBeNull();
    // String(null) 落库过的历史行：字面量 "null" 同样按空处理。
    expect(formatRunError("null")).toBeNull();
  });

  it("keeps an unparseable bracket blob as-is rather than crashing", () => {
    expect(formatRunError("[{oops not json")).toBe("[{oops not json");
  });

  it("stringifies non-object array entries honestly", () => {
    expect(formatRunError('["a", "b"]')).toBe("a; b");
  });
});
