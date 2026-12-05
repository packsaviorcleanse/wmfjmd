// frontend/src/lib/httpDetail.ts —— FastAPI/pydantic 结构化错误 detail 的共享拆解。
//
// 审计 W3（contract-mismatch）：数组形 detail 的拆解此前只活在 api.ts 的 j() 里，
// copilot.ts 的流式错误路径 fork 了 string/object 两种形状却漏了数组——422 校验
// 错误在节点作者/Copilot 面板上渲染成原始 JSON blob。同一份实现放进中立模块，
// j() 与 copilotErrorText 共用（不再各自 fork）；独立成文件也让测试里
// vi.mock("../lib/api") 的既有习惯不至于把 copilot 的错误拆解一并 mock 掉。

/**
 * pydantic field_validator 的 422 detail 是**数组**（[{loc, msg, type, …}, …]，如
 * bad inst、超界 max_candles、过短的 copilot `nl`）——取每项的 msg 拼成一行人读
 * 文字；没有 msg 的项退回 JSON.stringify（宁可朴素也不吞掉）。
 * 非数组 / 空数组 → null（调用方保留自己的兜底）。
 */
export function pydanticArrayDetailText(detail: unknown): string | null {
  if (!Array.isArray(detail) || !detail.length) return null;
  return detail
    .map((d: unknown) => {
      const msg = d && typeof d === "object" ? (d as Record<string, unknown>).msg : undefined;
      return typeof msg === "string" && msg.trim() ? msg : JSON.stringify(d);
    })
    .join("; ");
}
