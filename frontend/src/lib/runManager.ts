// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/runManager.ts —— 并发回测运行的纯前端状态管理（E-Task 2）
//
// 状态形状与 docs/superpowers/specs/2026-07-20-backtest-parallel-runs-design.md
// §Architecture notes 中的规划一致：{ [run_id]: { status, bar?, equity?, startedMs } }。
// 所有函数均为纯函数、不可变（总是返回全新对象，绝不原地修改入参）。
// Backtest.tsx（E-Task 3）用它在多路 WS 事件与历史轨道（rail）之间维护 live 状态。

export interface LiveRun {
  /**
   * 审计（run lifecycle honesty）：`disconnected` 是第四个终态——本页丢了这条 run 的
   * socket（网络抖动 / dev server 重启），但**后端那条 run 还在跑**。此前它被记成
   * `error`：一条健康的 run 同时被标成失败、又因为轨上只合成 running 行而整行消失。
   * 它与 error 一样"不再 running"（progressEntry/pickFocused 的既有判据不变），只是
   * 不撒谎说它失败了。
   */
  status: "running" | "done" | "error" | "disconnected";
  bar?: number;
  equity?: number;
  startedMs: number;
}

export type LiveRuns = Record<string, LiveRun>;

/** 记录一次新运行的启动：running，尚无 bar/equity。 */
export function startRunEntry(s: LiveRuns, id: string, startedMs: number): LiveRuns {
  return { ...s, [id]: { status: "running", startedMs } };
}

/**
 * 更新某个运行的 bar/equity 进度。
 * id 未知，或该条目已不处于 running（已 finish）时，视为过期事件，原样返回入参（no-op）。
 * equity 省略时（例如某帧 WS 事件不带 equity）保留上一次记录的值，不清空 —— 不会把
 * rail 上已显示的 equity 抹掉。
 */
export function progressEntry(s: LiveRuns, id: string, bar: number, equity?: number): LiveRuns {
  const entry = s[id];
  if (!entry || entry.status !== "running") return s;
  return { ...s, [id]: { ...entry, bar, equity: equity ?? entry.equity } };
}

/** 将某个运行标记为 done/error/disconnected，保留其已有的 bar/equity/startedMs。 */
export function finishEntry(
  s: LiveRuns, id: string, status: "done" | "error" | "disconnected",
): LiveRuns {
  const entry = s[id];
  if (!entry) return s;
  return { ...s, [id]: { ...entry, status } };
}

/** 从状态中移除某个运行（例如 socket 关闭、历史已刷新后不再需要 live 覆盖）。 */
export function removeEntry(s: LiveRuns, id: string): LiveRuns {
  if (!(id in s)) return s;
  const out = { ...s };
  delete out[id];
  return out;
}

/**
 * 选出应绑定主图表/回放视图的运行：startedMs 最大的 running 条目。
 * 没有任何 running 条目时返回 null。并列时（少见，同毫秒启动）取 Object.entries
 * 遍历顺序中最后遇到的一个 —— 即最后插入的那个胜出；这只是文档化的确定性行为，
 * 并非契约保证的业务语义（真实时间戳几乎不会重复）。
 */
export function pickFocused(s: LiveRuns): string | null {
  let bestId: string | null = null;
  let bestStartedMs = -Infinity;
  for (const [id, entry] of Object.entries(s)) {
    if (entry.status !== "running") continue;
    if (entry.startedMs >= bestStartedMs) {
      bestId = id;
      bestStartedMs = entry.startedMs;
    }
  }
  return bestId;
}

/**
 * 把 live 状态叠加到历史轨道（rail）行上：按 row.run_id ?? row.id 匹配 live 里的条目，
 * 匹配到就挂一个 `live` 字段；匹配不到则 `live` 留空（undefined）。
 * rows 本身及其元素都不会被修改 —— 返回的是全新数组、全新行对象。
 */
export function mergeRail<T extends { run_id?: string; id?: string }>(
  rows: T[],
  live: LiveRuns,
): (T & { live?: LiveRun })[] {
  return rows.map((row) => {
    const key = row.run_id ?? row.id;
    const entry = key !== undefined ? live[key] : undefined;
    return entry ? { ...row, live: entry } : { ...row };
  });
}
