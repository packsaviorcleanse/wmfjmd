// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/i18n.test.tsx —— 审计（crosscut）：storage 被禁的上下文
// i18n.ts 有两处 localStorage 访问，其中初始读发生在**模块求值期**。站点数据被禁
// （Chrome「阻止所有 Cookie」/ Firefox 严格模式 / 沙箱 iframe）时 localStorage 访问
// 直接抛 SecurityError——抛在 import 阶段，早于任何渲染，而 App.tsx 顶层就 import 它，
// 于是整站白屏且无一字解释。全站没有错误边界，且错误边界也接不住模块求值期的抛出。
// 同族的 useLiveSession.ts / studioHandoff.ts 早就写下了"存不上就静默降级"的姿态。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

/** 渲染一个只把当前语言写进 DOM 的探针组件。 */
function probeLang(useLang: () => { lang: string }): string {
  const Probe = () => createElement("i", null, useLang().lang);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root!.render(createElement(Probe)); });
  return container.textContent ?? "";
}

afterEach(() => {
  act(() => { root?.unmount(); });
  container?.remove();
  container = null;
  root = null;
  vi.restoreAllMocks();
  vi.resetModules();
});

const blocked = () => {
  throw new DOMException("The operation is insecure.", "SecurityError");
};

describe("i18n — storage 被禁时静默降级（audit）", () => {
  it("读抛异常时模块仍能 import，并回落 zh（修复前 import 本身就抛 → 全站白屏）", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(blocked);
    vi.resetModules();

    const mod = await import("../i18n");        // 回归点：这一句本身就是断言
    expect(probeLang(mod.useLang)).toBe("zh");
    expect(mod.useLang).toBeTypeOf("function");
  });

  it("写抛异常时切换语言仍然生效——只丢「下次还记得」，不丢这一次", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(blocked);
    vi.resetModules();

    const mod = await import("../i18n");
    const Probe = () => createElement("i", null, mod.useLang().lang);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(createElement(Probe)); });

    act(() => { mod.setLang("en"); });
    // 回归点：修复前 setItem 抛出去会跳过 subs.forEach——lang 变了却没有一个组件
    // 重渲染，语言开关点了像没反应。
    expect(container.textContent).toBe("en");
    act(() => { mod.setLang("zh"); });
  });

  it("storage 可用时行为逐字不变：存了什么读什么，脏值照旧回落 zh", async () => {
    vi.resetModules();
    localStorage.setItem("alphaloom.lang", "en");
    let mod = await import("../i18n");
    expect(probeLang(mod.useLang)).toBe("en");

    act(() => { root?.unmount(); });
    container?.remove();
    vi.resetModules();
    localStorage.setItem("alphaloom.lang", "");   // 空串 → || "zh"
    mod = await import("../i18n");
    expect(probeLang(mod.useLang)).toBe("zh");
    localStorage.removeItem("alphaloom.lang");
  });
});

// ── 审计复审（dead i18n entries）：共享字典不留 LiveDesk 页内文案的副本 ────────────
// 822ad8b 把这 8 个只在 LiveDesk 上屏的键**同时**写进了 LiveDesk 自己的 labels 与共享
// 字典。LiveDesk 只读 labels[lang]（从不调 t()），所以共享字典那 16 条（8 键 × 2 语言）
// 一条也查不到。今天两份逐字相同，唯一的效果就是漂移：改了上屏那句话，字典里那份会
// 无声陈旧，而下一个作者可能改到查不到的那一份。
// `stopNotActive` 更彻底：连 LiveDesk 里都没有对应件——后端答 not_active 时
// useLiveSession 直接按落库 run 如实收场，那句解释后端账务的话从来没有过屏幕。
// 这条守卫钉的是"删掉了、而且不许悄悄回来"；上屏那份仍由 LiveDesk.test.tsx 的渲染
// 用例守着（那才是用户真正读到的字符串）。
const LIVEDESK_ONLY_KEYS = [
  "orphanLiveTitle", "orphanLiveNote", "orphanLiveStop", "orphanLiveStopping",
  "orphanLiveStopFailed", "stopping", "stopIdempotentHint", "stopNotActive",
] as const;

describe("i18n — 共享字典不留 LiveDesk 页内文案的副本（漂移守卫）", () => {
  /** 渲染一个探针，把 t 捞出来（t 只在 useLang() 里）。 */
  function probeT(useLang: () => { t: (k: never) => unknown }): (k: string) => unknown {
    let captured: ((k: never) => unknown) | null = null;
    const Probe = () => { captured = useLang().t; return null; };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(createElement(Probe)); });
    return (k: string) => captured!(k as never);
  }

  it("那 8 个键在两种语言里都查不到，而在用的共享键照旧查得到", async () => {
    for (const lang of ["zh", "en"] as const) {
      act(() => { root?.unmount(); });
      container?.remove();
      vi.resetModules();
      localStorage.setItem("alphaloom.lang", lang);
      const mod = await import("../i18n");
      const t = probeT(mod.useLang as never);
      for (const k of LIVEDESK_ONLY_KEYS) {
        expect(t(k), `${lang}.${k} 应当已从共享字典删除（单一出处在 LiveDesk.tsx）`)
          .toBeUndefined();
      }
      // 反证：探针本身没有空转——真正在用的共享键仍是字符串。
      expect(typeof t("zeroBarsNotice")).toBe("string");
      expect(typeof t("stop")).toBe("string");
    }
    localStorage.removeItem("alphaloom.lang");
  });
});
