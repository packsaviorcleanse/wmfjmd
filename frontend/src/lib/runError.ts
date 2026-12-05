// frontend/src/lib/runError.ts —— 落库 run.error 的诚实格式化（纯函数，可单测）。
//
// 后端把 worker 侧编译失败存成 JSON 数组字符串（service.py:192 / live.py:531
// `json.dumps([e.to_dict() for e in cf.errors])`，元素形如 {code,message,node_id}），
// 运行期异常则是普通字符串。api.ts 的 j() 早已学会拆 HTTP 错误体里的结构化
// detail——这里给"存储错误"同等待遇：数组拆成可读消息；空/字面量 "null" 返回
// null 让调用方给诚实兜底文案，而不是渲染字面量 "null" 或原始 JSON blob。

export function formatRunError(error: unknown): string | null {
  if (error == null) return null;
  const raw = typeof error === "string" ? error : String(error);
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  if (trimmed.startsWith("[")) {
    try {
      const arr: unknown = JSON.parse(trimmed);
      if (Array.isArray(arr) && arr.length) {
        return arr
          .map((entry) => {
            if (entry && typeof entry === "object" && !Array.isArray(entry)) {
              const e = entry as Record<string, unknown>;
              const msg = typeof e.message === "string" && e.message
                ? e.message : JSON.stringify(e);
              const code = typeof e.code === "string" && e.code ? `${e.code}: ` : "";
              const node = typeof e.node_id === "string" && e.node_id ? ` @ ${e.node_id}` : "";
              return `${code}${msg}${node}`;
            }
            return String(entry);
          })
          .join("; ");
      }
    } catch {
      // 不是合法 JSON——按普通字符串原样展示（不臆造结构）。
    }
  }
  return trimmed;
}

/** 异常 → 可读消息：api.ts 的 j() 已把 HTTP 错误体拆进 Error.message。 */
export function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  return String(e);
}
