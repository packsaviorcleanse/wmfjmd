// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/surfaceError.ts —— 界面内联错误行的诚实文案（审计 C · error honesty）。
//
// 每个面都有一两行"XX 加载失败：<原文>"。原文来自 api.ts 的 j()，绝大多数时候那是
// 后端给的结构化 detail——可读、可查、值得原样端出。但有一类不是：**后端根本没起来**
// 的时候 fetch 自己 reject，此前那句浏览器方言（Chrome "Failed to fetch"、Firefox
// "NetworkError when attempting to fetch resource"）被原样转发到屏幕上。
//
// 两个设计取舍：
//  ① 不在 catch 里就把文案定死。错误是**捕获时**存进 state 的，语言却可能在那之后
//     才被切换——存翻译好的字符串会让切到另一种语言的用户读到上一种语言的句子。
//     所以捕获时只存"是不是传输层失败 + 原文"，翻译留到渲染那一刻。
//  ② 传输层失败**不**保留原文：那是浏览器方言，不是证据。其余一律原样保留——
//     这条线正是本仓库"后端说什么就显示什么"的既有纪律。

import { isNetworkError } from "./api";
import type { LangKey } from "./i18n";
import { errorText } from "./runError";

/** 一次失败的可渲染形态：是否传输层不可达 + 后端/运行期给的原文。 */
export interface SurfaceError {
  /** true = fetch 自己 reject（后端不可达/网络断）——此时 text 不该被显示。 */
  network: boolean;
  /** 非传输层失败的原文（api.ts 的 j() 已把结构化 detail 提成 Error.message）。 */
  text: string;
}

/** 捕获点用：把任意 thrown 值归成可渲染形态（不翻译，见文件头 ①）。 */
export function surfaceErrorOf(e: unknown): SurfaceError {
  return isNetworkError(e) ? { network: true, text: "" } : { network: false, text: errorText(e) };
}

/** 渲染点用：传输层失败说本地化的"连不上后端"，其余原样端出原文。 */
export function surfaceErrorText(
  err: SurfaceError | null,
  t: (k: LangKey) => string,
): string {
  if (!err) return "";
  return err.network ? t("serverUnreachable") : err.text;
}
