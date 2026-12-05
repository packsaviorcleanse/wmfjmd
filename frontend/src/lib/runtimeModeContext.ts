// frontend/src/lib/runtimeModeContext.ts
import { createContext, useContext } from "react";
import type { RuntimeMode } from "./api";

/**
 * 运行模式（离线/实时/无LLM）的唯一供源是 App 头部的切换器——POST /api/runtime-mode
 * 后它拿到的就是后端刚生效的模式。页面各自 mount 时 getStatus 一次的旧做法会在
 * 头部切换后陈旧（Round 2 审计 major）：Agent Desk 的徽章/启动前检查还举着旧模式
 * 的牌子，而下一个会话已按新模式燃烧真实额度。页面一律消费此 context，不自拉。
 */
export interface RuntimeModeContextValue {
  /** null = App 尚未取到（启动期）或后端不可达——消费方按「正在检查」处理。 */
  llmMode: RuntimeMode | null;
  /**
   * 当前实际在服务 Copilot 的模型 id（/api/status 与 POST /api/runtime-mode 都带
   * copilot_model）。三态有别，消费方（Copilot 出处徽章）必须区分：
   *   undefined = 不知道（App 尚未取到 / 请求失败 / 旧后端没这个字段）→ 不挂牌
   *   null      = 后端明确说没有模型（offline 回放 / none 未接入）
   *   string    = 后端点名的模型 id
   */
  copilotModel?: string | null;
  /** 请求 App 重拉 /api/status（异常恢复用；正常路径由切换器直接更新）。 */
  refresh: () => void;
}

export const RuntimeModeContext = createContext<RuntimeModeContextValue>({
  llmMode: null,
  copilotModel: undefined,
  refresh: () => {},
});

export const useRuntimeMode = (): RuntimeModeContextValue => useContext(RuntimeModeContext);
