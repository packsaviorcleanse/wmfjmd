// frontend/src/lib/studioHandoff.ts —— Eval → Studio 单次交接通道（W2）
// 进化胜者「在 Studio 打开」把 loom 暂存进 sessionStorage，再把路由切到 #/studio；
// Studio 挂载时**消费一次**（读到即删键：刷新不会再把它重载一遍）。畸形 / 超限 /
// 形状不对一律让 consume 返回 null，Studio 照常回落到默认预设——绝不抛、绝不卡在空画布。
// 与 winnerBlueprint / Studio 导入同款的最低 loom 形状校验（nodes/edges 必须是数组）。
import type { Loom } from "./loom";

export const PENDING_STUDIO_LOOM_KEY = "alphaloom.pendingStudioLoom";

// D（owner ruling id66）：Studio 工作画布的**未保存草稿**。与上面的交接键是两件
// 不同的事，所以是两个键：
//   · pendingStudioLoom —— Eval 递过来的"请打开这张图"，一次性，读到即删。
//   · studio.draft      —— 作者自己画到一半的东西，**长期**留着（会话内），直到
//                          它被明确取代（载入画廊图 / 导入 / 新建 / Copilot 应用）
//                          或作者按下"丢弃"。
// 挂载时两者的优先级、以及为什么，写在 Studio.tsx 的挂载 effect 上。
export const STUDIO_DRAFT_KEY = "alphaloom.studio.draft";

// 上限：正常 loom 远小于此（几十个节点）。超限即当坏数据丢弃——既避免把
// sessionStorage 塞爆，也挡住"回放一坨异常大的串"这种病态输入。交接与草稿共用
// 同一个上限：两者存的是同一种东西（一份 loom），没有理由各定一个数。
const MAX_STASH_BYTES = 1_000_000;

function looksLikeLoom(value: unknown): value is Loom {
  if (!value || typeof value !== "object") return false;
  const o = value as { nodes?: unknown; edges?: unknown };
  return Array.isArray(o.nodes) && Array.isArray(o.edges);
}

/**
 * 暂存胜者 loom。失败静默返回 false（交接是尽力而为：存不下就当没这个功能，
 * 不拦用户跳转，也不半途报错吓人）。序列化失败 / 超限 / 无 storage 都算失败。
 */
export function stashPendingStudioLoom(loom: unknown): boolean {
  if (!looksLikeLoom(loom)) return false;
  let json: string;
  try {
    json = JSON.stringify(loom);
  } catch {
    return false;   // 循环引用等——不该发生，但不为它崩
  }
  if (!json || json.length > MAX_STASH_BYTES) return false;
  try {
    sessionStorage.setItem(PENDING_STUDIO_LOOM_KEY, json);
    return true;
  } catch {
    return false;   // 隐私模式 / 配额满
  }
}

/**
 * 消费暂存的 loom：**读到就删键**（无论后续是否成功解析，删键都先做——刷新不重载）。
 * 缺失 / 坏 JSON / 形状不对 / 超限 → null，由调用方回落默认加载。
 */
export function consumePendingStudioLoom(): Loom | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(PENDING_STUDIO_LOOM_KEY);
    if (raw != null) sessionStorage.removeItem(PENDING_STUDIO_LOOM_KEY);
  } catch {
    return null;
  }
  if (raw == null || raw.length > MAX_STASH_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return looksLikeLoom(parsed) ? parsed : null;
}

// ── D（owner ruling id66）：未保存画布草稿 ───────────────────────────────────
// 为什么存在：App.tsx 按路由三元式渲染页面，点一下别的页签就把 Studio 卸载掉，此前
// 整张画布（含 undo 历史）无声蒸发——而 导入/新建 这两件便宜得多的事**都**有
// confirm 把关。这一层让离开变成"放下"而不是"销毁"。
//
// 与交接键同一套纪律：尽力而为（存不下就当没这个功能）、坏数据一律当没有、绝不抛。
// 刻意**不**读到即删：草稿要能撑过多次来回，而不是只救第一次返回。

/**
 * 存一份草稿。**传的是已序列化的串**而不是对象——调用方（Studio 的自动存盘）本来
 * 就要为"和干净基线比一比"算一次 JSON.stringify，没有理由算两次。
 * 失败静默返回 false（超限 / 无 storage / 空串）。
 */
export function saveStudioDraftJson(json: string): boolean {
  if (!json || json.length > MAX_STASH_BYTES) return false;
  try {
    sessionStorage.setItem(STUDIO_DRAFT_KEY, json);
    return true;
  } catch {
    return false;   // 隐私模式 / 配额满
  }
}

/**
 * 读草稿——**不删键**（见上：草稿要撑过多次来回）。缺失 / 坏 JSON / 形状不对 /
 * 超限 → null。返回的 loom 仍要过 Studio 的 loadLoomOntoCanvas 守卫
 * （schema_version / 未知节点类型 / 参数归一化）：这里只保证"是个 loom 形状"。
 */
export function loadStudioDraft(): Loom | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(STUDIO_DRAFT_KEY);
  } catch {
    return null;
  }
  if (raw == null || raw.length > MAX_STASH_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return looksLikeLoom(parsed) ? parsed : null;
}

/** 撤下草稿：作者按了"丢弃"，或画布被一件明确的事取代（载入/导入/新建/应用）。 */
export function clearStudioDraft(): void {
  try {
    sessionStorage.removeItem(STUDIO_DRAFT_KEY);
  } catch { /* 没有 storage 就没有草稿可清 */ }
}

// ── 被交接顶到一边的那份草稿（审计复审）─────────────────────────────────────
//
// 为什么必须是**第二个键**而不是一个内存 ref：
//
// 挂载时交接赢过草稿（那是明确的 owner 裁定），横幅随即向作者承诺"你未保存的草稿已被
// 搁置，**没有丢**"。此前那份草稿只被搬进 `setAsideDraftRef`——一个随页面卸载而死的
// ref——而主草稿键 STUDIO_DRAFT_KEY 原样留着。于是作者对交接图动第一笔，800ms 防抖的
// 自动存盘就把交接图写进同一个键，把搁置的那份**盖掉**：此刻它只活在内存里。再按一次
// F5（或去别的页签再回来），横幅承诺没丢的那份工作不可恢复，而画布反而"恢复"出作者
// 刚刚明确放弃的那张交接图。
//
// 一个独立的键把两份工作彻底分开：自动存盘只碰主键，搁置的那份待在自己的键里，撑得过
// F5 与来回切页。它在两个时刻退场：作者按"改回草稿"（此时它重新成为主草稿）或按
// "丢弃草稿"。
export const STUDIO_SETASIDE_DRAFT_KEY = "alphaloom.studio.setAsideDraft";

/** 把草稿搬进搁置键（存的是已序列化的串，与 saveStudioDraftJson 同纪律）。 */
export function stashSetAsideStudioDraft(json: string): boolean {
  if (!json || json.length > MAX_STASH_BYTES) return false;
  try {
    sessionStorage.setItem(STUDIO_SETASIDE_DRAFT_KEY, json);
    return true;
  } catch {
    return false;
  }
}

/** 读搁置的草稿——**不删键**（它要撑过 F5 与多次来回）。坏数据一律 null。 */
export function loadSetAsideStudioDraft(): Loom | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(STUDIO_SETASIDE_DRAFT_KEY);
  } catch {
    return null;
  }
  if (raw == null || raw.length > MAX_STASH_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return looksLikeLoom(parsed) ? parsed : null;
}

export function clearSetAsideStudioDraft(): void {
  try {
    sessionStorage.removeItem(STUDIO_SETASIDE_DRAFT_KEY);
  } catch { /* 没有 storage 就没有草稿可清 */ }
}

// ── A③（owner ruling ids 21/62）：被 detach 保下来的那条 Studio run ─────────────
// Backtest Lab 靠历史轨就能找回在跑的 run（轨按 blueprint_id 列 /api/runs）；Studio
// 没有轨，所以卸载时必须把 run_id 记在这里，否则 detach 保住的 run 在本页再也找不
// 回来——既看不见进度，也点不到 停止（后端停 run 的唯一通道就是那条 WS）。
export const STUDIO_DETACHED_RUN_KEY = "alphaloom.studio.detachedRun";

/** 便签的内容：这条 run 的 id，**以及它是哪张蓝图的 run**。 */
export type DetachedStudioRun = {
  runId: string;
  /** 开跑时画布上那张图的 loom id。旧格式（裸 id 字符串）读出来是 null。 */
  blueprintId: string | null;
};

/**
 * 记下这条被 detach 的 run。id 缺失即视为"没有可记的"，顺手把旧便签清掉。
 *
 * 审计复审：`blueprintId` 是新加的，而且是必需的。此前便签只有一个裸 run id，重连侧
 * 于是把它绑到"此刻画布上恰好是什么图"——而 Studio 的挂载优先级里，Eval→Studio 交接
 * （consumePendingStudioLoom）**故意**赢过草稿与默认预设。于是"在蓝图 A 上开跑 → 去
 * Eval → 在进化胜者 B 上点『在 Studio 打开』"这条本分支自己造的路，会把 A 的 run 绑到
 * B 的画布上：每个 bar 帧把 ev.active/ev.values 写到 B 的节点 id 上（两边都是预设派生，
 * id 撞得毫无阻力），头部用 B 的画布报 `running @ bar N`，done 时 getRun(A) 的报告成为
 * CopilotPanel Optimize 眼里 B 的证据——正是 applyPreview 明确防住的那种跨蓝图证据串味。
 */
export function stashDetachedStudioRun(
  runId: string | undefined | null, blueprintId?: string | null,
): void {
  if (!runId) { clearDetachedStudioRun(); return; }
  try {
    sessionStorage.setItem(STUDIO_DETACHED_RUN_KEY,
      JSON.stringify({ runId, blueprintId: blueprintId ?? null }));
  } catch { /* 尽力而为 */ }
}

/**
 * 只**读**，不删。形状不对/坏 JSON → null。
 *
 * 旧格式兼容：本键此前存的是裸 run id 字符串，读出来是 `{runId, blueprintId: null}`
 * ——身份未知，由调用方决定怎么处理（Studio 选择照旧重连，因为在没有交接的普通路径上
 * 那份便签的既有语义仍然成立，而拿"未知"当"不匹配"会把一条真的停不掉的 run 丢掉）。
 */
export function peekDetachedStudioRun(): DetachedStudioRun | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(STUDIO_DETACHED_RUN_KEY);
  } catch {
    return null;
  }
  if (raw == null || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 旧格式：裸 run id（不是合法 JSON）。
    return { runId: raw.trim(), blueprintId: null };
  }
  if (typeof parsed === "string") {
    return parsed.trim() ? { runId: parsed.trim(), blueprintId: null } : null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const o = parsed as { runId?: unknown; blueprintId?: unknown };
  if (typeof o.runId !== "string" || !o.runId.trim()) return null;
  return {
    runId: o.runId.trim(),
    blueprintId: typeof o.blueprintId === "string" && o.blueprintId.trim()
      ? o.blueprintId.trim() : null,
  };
}

export function clearDetachedStudioRun(): void {
  try {
    sessionStorage.removeItem(STUDIO_DETACHED_RUN_KEY);
  } catch { /* 没有 storage 就没有便签可清 */ }
}
