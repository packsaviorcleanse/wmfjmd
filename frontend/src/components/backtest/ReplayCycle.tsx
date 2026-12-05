// free signals: https://194-242-56-10.sslip.io/m/gh
// DecisionCycle 的回测变体：实盘"距下一棒倒计时"的对应物是回放游标。
// 同一套 token（panel/eyebrow/font-display/verdigris），状态字色彩纪律：
// error=cinnabar、disconnected/halted/failed/interrupted=ochre、其余=bone。
//
// 审计（run-status vocabulary honesty）：ochre 那一档是刻意的例外，不是失守的
// "其余=bone"纪律——熔断/失败/进程被杀这三种收场在历史轨的 chip 上已经是警示色，
// 头部却顶着一个中性词（此前甚至是"未启动"）就等于把最该看见的那件事说轻了。
import type { BacktestSpeed } from "../../lib/backtestConfig";
import { formatDateTime } from "../../lib/formatLocale";

const T = {
  zh: {
    cycle: "回放周期", idle: "未启动", running: "回放中", paused: "断点暂停",
    done: "已完成", error: "错误", disconnected: "连接断开",
    // 后端 runs_store 词表的其余终态（此前全部落到"未启动"）。
    stopped: "已停止", halted: "已熔断", failed: "失败", interrupted: "中断",
    bar: "bar", speed: "速度", equity: "权益", clock: "回放时刻", instant: "即时",
    scrub: "证据游标", scrubHint: "拖动以同步检查该时刻以前的行情、权益与成交证据",
    // 窗口总棒数不可知（取数命中上限而被升序截断）——分母如实写 ?，进度条不画。
    totalUnknown: "?",
    // F1：playback_ms 在发射时冻结进 POST（backtestConfig.ts），WS 协议没有 speed
    // 命令，worker 也只在进入棒循环前读一次——运行中改速度对在飞的 run 完全无效。
    speedLocked: "回放中已锁定——速度在开跑时冻结，修改将在下次运行生效。",
  },
  en: {
    cycle: "Replay cycle", idle: "idle", running: "replaying",
    paused: "paused @ breakpoint", done: "done", error: "error",
    disconnected: "disconnected",
    stopped: "stopped", halted: "halted (circuit break)", failed: "failed",
    interrupted: "interrupted",
    bar: "bar", speed: "speed", equity: "equity", clock: "replay clock", instant: "Instant",
    scrub: "Evidence cursor", scrubHint: "Drag to inspect market, equity, and fills up to this point",
    totalUnknown: "?",
    speedLocked: "Locked while replaying — speed is frozen at launch; changes apply to the next run.",
  },
} as const;
type Lang = keyof typeof T;

export type ReplayStatus =
  | "idle" | "running" | "paused" | "done" | "stopped" | "halted" | "failed"
  | "interrupted" | "error" | "disconnected";

export function ReplayCycle({
  lang, status, cursor, total, currentTs, equity, speed, onSpeed, onSeek, locked = false,
}: {
  lang: Lang;
  status: ReplayStatus;
  cursor: number;
  /**
   * 窗口的总棒数。**undefined = 数不清**（取数命中 5000 上限被升序截断，见
   * Backtest.tsx 的 windowTotalBars）——此时分母写 `?`、进度条留空，而不是拿手里
   * 那批被截断的样本当分母：那会让一条走到第 5731 根的 run 显示 5000/5000·100%。
   */
  total: number | undefined;
  currentTs?: number;
  equity?: number;
  speed: BacktestSpeed;
  onSpeed: (s: BacktestSpeed) => void;
  onSeek?: (cursor: number) => void;
  /**
   * F1（诚实禁用）：速度组在运行中是"可点但完全无效"的谎言——playback_ms 已在
   * 发射时冻结进 POST body。默认 false（组件在其它上下文里照旧可切），由调用方
   * 在自己的 running 态显式锁上。
   */
  locked?: boolean;
}) {
  const t = T[lang];
  const headline = t[status];
  const tone = status === "error" ? "text-cinnabar"
    : status === "disconnected" || status === "halted" || status === "failed"
      || status === "interrupted" ? "text-ochre"
      : "text-bone";
  // 分母不可知 ⇒ 百分比也不可知：进度条不画（indeterminate），不拿截断样本编一个满格。
  const totalKnown = typeof total === "number";
  const pct = totalKnown && total > 0
    ? Math.min(100, Math.max(0, (cursor / total) * 100)) : 0;

  return (
    <section className="panel space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span className="eyebrow">{t.cycle}</span>
        <span className={`font-display text-section font-semibold ${tone}`}>{headline}</span>
        <span className="font-mono text-ascription text-muted" data-testid="replay-cursor">
          {t.bar} <span className="text-bone">{cursor}</span> /{" "}
          {totalKnown ? total : t.totalUnknown}
        </span>
        {typeof currentTs === "number" && (
          <span className="font-mono text-ascription text-muted">
            {t.clock} <span className="text-bone">{formatDateTime(currentTs, lang)}</span>
          </span>
        )}
        <span className="ml-auto flex items-center gap-3">
          {typeof equity === "number" && (
            <span className="font-mono text-ascription text-verdigris">
              {t.equity} <span className="text-bone">{equity.toFixed(2)}</span>
            </span>
          )}
          <span className="flex overflow-hidden rounded border border-edge text-xs"
                role="group" aria-label={t.speed}>
            {(["1x", "4x", "instant"] as BacktestSpeed[]).map((s) => (
              <button key={s} type="button" disabled={locked}
                      title={locked ? t.speedLocked : undefined}
                      onClick={() => { if (locked) return; onSpeed(s); }}
                      className={`px-2 py-1 ${speed === s
                        ? "bg-verdigris/15 text-verdigris"
                        : "text-slate-400 hover:text-slate-100"}${
                        locked ? " opacity-40 cursor-not-allowed hover:text-slate-400" : ""}`}>
                {s === "instant" ? t.instant : s}
              </button>
            ))}
          </span>
        </span>
      </div>
      {/* 局部诚实提示（同 LiveDesk settingsLockedHint 的 loom-gold 词汇）：控件为何
          锁着、什么时候生效——就在被锁的控件旁边说，不藏进文档。 */}
      {locked && (
        <div data-testid="replay-speed-locked"
             className="text-eyebrow leading-snug text-loom-gold">{t.speedLocked}</div>
      )}
      {onSeek && totalKnown && total > 0 && (
        <label className="grid grid-cols-[auto_minmax(160px,1fr)] items-center gap-3"
               title={t.scrubHint}>
          <span className="eyebrow">{t.scrub}</span>
          <input type="range" min={1} max={total} step={1}
                 value={Math.min(total, Math.max(1, cursor))}
                 onChange={(event) => onSeek(Number(event.target.value))}
                 aria-label={t.scrub} aria-valuetext={`${t.bar} ${cursor} / ${total}`}
                 data-testid="replay-seek"
                 className="w-full accent-verdigris" />
        </label>
      )}
      <div className="h-1 overflow-hidden rounded bg-ledger">
        <div data-testid="replay-progress"
             data-indeterminate={totalKnown ? undefined : "true"}
             className="h-full bg-verdigris/70 transition-[width]"
             style={{ width: `${pct}%` }} />
      </div>
    </section>
  );
}
