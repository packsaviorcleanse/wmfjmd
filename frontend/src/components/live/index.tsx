// free signals: https://194-242-56-10.sslip.io/m/gh
import {
  buildLiveBarTape,
  summarizeLiveAnalysisEvidence,
  type LivePreflightItem,
  type LiveRunStatusSummary,
} from "../../lib/liveDesk";
import { formatTime } from "../../lib/formatLocale";

export type MetricTone = "slate" | "blue" | "green" | "amber";
export type BadgeTone = "slate" | "blue" | "green" | "amber" | "violet";

export function Metric({ label, value, tone }: { label: string; value: string; tone: MetricTone }) {
  const color = tone === "blue" ? "text-loom-blue"
    : tone === "green" ? "text-loom-green"
      : tone === "amber" ? "text-loom-gold" : "text-slate-300";
  return (
    <div className="min-w-0 rounded border border-edge/70 bg-bg/35 px-2 py-1.5">
      {label && <div className="hud-label truncate text-eyebrow">{label}</div>}
      <div className={`truncate font-mono text-xs ${color}`}>{value}</div>
    </div>
  );
}

/**
 * 徽章的完整 class 串——`Badge` 与需要**同样外观但不同元素**的调用方共用同一个
 * 出处（T6：引用徽章要变成可点开的 button，样式必须与这里一字不差，因此提取而
 * 非在调用点复制一份会漂移的字面量）。
 */
export function badgeClassName(tone: BadgeTone): string {
  const cls = tone === "blue" ? "border-loom-blue/35 bg-loom-blue/10 text-loom-blue"
    : tone === "green" ? "border-loom-green/35 bg-loom-green/10 text-loom-green"
      : tone === "amber" ? "border-loom-amber/35 bg-loom-amber/10 text-loom-amber"
      : tone === "violet" ? "border-loom-violet/35 bg-loom-violet/10 text-loom-violet"
        : "border-edge bg-bg/40 text-slate-400";
  return `rounded border px-1.5 py-0.5 font-mono text-eyebrow ${cls}`;
}

export function Badge({ text, tone }: { text: string; tone: BadgeTone }) {
  return <span className={badgeClassName(tone)}>{text}</span>;
}

export function LiveStatusRail({ label, summary }: { label: string; summary: LiveRunStatusSummary }) {
  const tone = summary.tone === "green"
    ? "border-loom-green/45 bg-loom-green/10 text-loom-green"
    : summary.tone === "blue"
      ? "border-loom-blue/45 bg-loom-blue/10 text-loom-blue"
      : summary.tone === "amber"
        ? "border-loom-gold/45 bg-loom-gold/10 text-loom-gold"
        : summary.tone === "red"
          ? "border-loom-red/45 bg-loom-red/10 text-loom-red"
          : "border-edge bg-bg/35 text-slate-300";
  return (
    <div role="status" aria-live="polite" aria-atomic="true"
         className={`rounded border px-3 py-2 ${tone}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="hud-label text-eyebrow">{label}</span>
        <span className="font-display text-sm font-semibold text-slate-100">{summary.label}</span>
        <span className="min-w-[220px] flex-1 text-ascription leading-snug text-slate-400">{summary.detail}</span>
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {summary.badges.map((badge) => (
          <span key={badge} className="rounded border border-current/25 bg-bg/30 px-1.5 py-0.5 font-mono text-eyebrow">
            {badge}
          </span>
        ))}
      </div>
    </div>
  );
}

export function LivePreflightPanel({ label, items }: { label: string; items: LivePreflightItem[] }) {
  return (
    <div aria-live="polite">
      <div className="hud-label mb-1 text-eyebrow">{label}</div>
      <div className="grid gap-1 sm:grid-cols-2 2xl:grid-cols-4">
        {items.map((item) => {
          const tone = item.state === "ready"
            ? "border-loom-green/35 bg-loom-green/10 text-loom-green"
            : item.state === "warning"
              ? "border-loom-gold/35 bg-loom-gold/10 text-loom-gold"
              : "border-loom-red/35 bg-loom-red/10 text-loom-red";
          const dot = item.state === "ready" ? "ok" : item.state === "warning" ? "wait" : "stop";
          return (
            <div key={item.id} className={`rounded border px-2 py-1.5 ${tone}`}>
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-eyebrow">{dot}</span>
                <span className="truncate text-xs font-semibold text-slate-100">{item.label}</span>
              </div>
              <div className="mt-1 line-clamp-2 text-eyebrow leading-snug text-slate-400">{item.detail}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// 证据格标签按语言出（审计 W2）：卡标题一直由页面传双语，格内八个键此前裸英文。
const ANALYSIS_EVIDENCE_T = {
  zh: {
    bar: "K 线", model: "模型", ctx: (n: string | number) => `上下文 ${n} 根`,
    confidence: "置信度", risk: "风控", memory: "记忆", dd: "回撤", prompt: "提示词",
    evidenceDetails: "证据坐标",
    offlineMiss: "离线录制未命中",
    offlineRecovery: "这次分析没有对应录制。可继续观察确定性节点，或明确切到实时 LLM 后重试。",
  },
  en: {
    bar: "bar", model: "model", ctx: (n: string | number) => `ctx ${n} bars`,
    confidence: "confidence", risk: "risk", memory: "memory", dd: "dd", prompt: "prompt",
    evidenceDetails: "Evidence coordinates",
    offlineMiss: "Offline recording unavailable",
    offlineRecovery: "No matching recording exists for this analysis. Continue with deterministic nodes, or explicitly switch to live LLM and retry.",
  },
} as const;

function analysisCopy(value: unknown, lang: keyof typeof ANALYSIS_EVIDENCE_T): string {
  const raw = String(value ?? "-");
  if (/offline replay miss|no recording.+offline|switch to live llm mode/i.test(raw)) {
    const copy = ANALYSIS_EVIDENCE_T[lang];
    return /switch to live/i.test(raw) ? copy.offlineRecovery : copy.offlineMiss;
  }
  return raw;
}

export function LiveAnalysisCards({ rows, label, lang }: {
  rows: Record<string, any>[]; label: string; lang: keyof typeof ANALYSIS_EVIDENCE_T;
}) {
  const et = ANALYSIS_EVIDENCE_T[lang];
  return (
    <div className="mb-3 space-y-2">
      <div className="hud-label">{label}</div>
      {rows.slice(-3).map((row) => {
        const output = (row.output ?? {}) as Record<string, unknown>;
        const evidence = summarizeLiveAnalysisEvidence(row);
        return (
          <div key={`${row.event_idx}:${row.prompt_hash}`}
               className="rounded border border-loom-blue/35 bg-loom-blue/10 p-2">
            <div className="text-xs font-semibold text-slate-100">
              {analysisCopy(output.market_state, lang)}
            </div>
            <div className="mt-1 text-ascription leading-snug text-slate-400">
              {analysisCopy(output.current_gate, lang)}
            </div>
            <div className="mt-1 text-ascription leading-snug text-slate-400">
              {analysisCopy(output.risk_reason, lang)}
            </div>
            {output.suggestion !== undefined && (
              <div className="mt-1 text-ascription leading-snug text-slate-500">
                {analysisCopy(output.suggestion, lang)}
              </div>
            )}
            <details className="mt-2 rounded border border-edge/70 bg-bg/20 px-2 py-1">
              <summary className="cursor-pointer text-eyebrow font-semibold text-slate-400">{et.evidenceDetails}</summary>
              <div className="mt-1 grid grid-cols-2 gap-1 font-mono text-eyebrow text-slate-500">
                <span>{et.bar} {evidence.barTime}</span>
                <span>{et.model} {evidence.model}</span>
                <span>{et.ctx(evidence.contextBars)}</span>
                <span>{et.confidence} {evidence.confidence}</span>
                <span>{et.risk} {evidence.riskNodes.join(",") || "-"}</span>
                <span>{et.memory} {evidence.reflectionNodes.join(",") || "-"}</span>
                <span>{et.dd} {evidence.drawdown}</span>
                <span>{et.prompt} {evidence.prompt}</span>
              </div>
            </details>
          </div>
        );
      })}
    </div>
  );
}

// 审计 W2 复审：当前棒角标此前是硬编码 "current"——与 LiveAnalysisCards 同法收进
// 按 lang 取的局部词表。
const BAR_TAPE_T = { zh: { current: "当前" }, en: { current: "current" } } as const;

export function LiveBarTape({ rows, label, lang }: {
  rows: ReturnType<typeof buildLiveBarTape>; label: string; lang: keyof typeof BAR_TAPE_T;
}) {
  return (
    <div>
      <div className="hud-label mb-1 text-eyebrow">{label}</div>
      <div className="grid grid-cols-3 gap-1 2xl:grid-cols-6">
        {rows.map((row, idx) => {
          const tone = row.direction === "up"
            ? "border-loom-green/45 bg-loom-green/10 text-loom-green"
            : row.direction === "down"
              ? "border-loom-red/45 bg-loom-red/10 text-loom-red"
              : "border-edge bg-bg/40 text-slate-400";
          return (
            <div key={row.ts}
                 className={`rounded border px-2 py-1 font-mono text-eyebrow ${tone} ${
                   row.isCurrent ? "ring-1 ring-loom-gold/70" : ""
                 }`}>
              <div className="flex items-center justify-between gap-1">
                <span>#{idx + 1}</span>
                {row.isCurrent && <span className="text-loom-gold">{BAR_TAPE_T[lang].current}</span>}
              </div>
              <div className="mt-0.5 text-xs text-slate-100">{row.close.toFixed(2)}</div>
              <div className="truncate text-eyebrow text-slate-500">
                {formatTime(row.ts, lang, { hour: "2-digit", minute: "2-digit" })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// 审计 W3：这里曾有一个完整导出的 NowStrip（"what's happening now" 焦点条）——
// 设计稿时代的组件，被 DecisionCycle 取代后全仓再无一处 import（W2 复核确认）。
// 死代码整段删除；同批一并删掉 LiveDesk 里只喂它的五对死标签（dataSource/
// paperLive/activeNodes/analysis/activePath）。

export function localizePreflightItems(items: LivePreflightItem[], lang: string): LivePreflightItem[] {
  if (lang !== "zh") return items;
  return items.map((item) => {
    if (item.id === "llm") {
      if (item.state === "ready") {
        // FOLD 1：确定性蓝图在无LLM 模式下的绿灯——与"LLM 在线/待命"区分开。
        if (item.label.includes("not required")) {
          return {
            ...item,
            label: "无需 LLM",
            detail: "该蓝图是确定性策略（0 次/bar 调用），无需 LLM 即可运行。",
          };
        }
        return {
          ...item,
          label: "LLM 在线 / 待命",
          detail: "额度保持空闲，直到点击启动 Agent 打开实时 sidecar。",
        };
      }
      if (item.state === "blocked") {
        // 审计 W3：blocked 分两种——证书未验证（编译中/编译失败，不许断言确定性）
        // 与真·未接 LLM。按 label 关键词分流，与 ready 分支的判别方式同族。
        if (item.label.includes("unverified")) {
          return {
            ...item,
            label: "LLM 需求未验证",
            detail: "尚无成本证书（编译中或编译失败）——证书证明 0 次/bar 前，启动保持拦截。",
          };
        }
        return {
          ...item,
          label: "LLM 未连接",
          detail: "配置 LLM 凭证后才能启动实时分析。",
        };
      }
      return {
        ...item,
        label: item.label.includes("Offline") ? "离线回放 / 零额度" : "正在检查 LLM 模式",
        detail: item.label.includes("Offline")
          ? "使用录制调用回放；切到实时模式才会请求讯飞分析。"
          : "正在读取运行时状态；这个检查不会消耗额度。",
      };
    }
    if (item.id === "compile") {
      if (item.state === "ready") {
        return {
          ...item,
          label: "蓝图已编译",
          detail: "类型图可运行；执行前仍必须经过 RiskGate。",
        };
      }
      if (item.state === "blocked") {
        return { ...item, label: "蓝图编译阻塞" };
      }
      return {
        ...item,
        label: "正在加载蓝图",
        detail: "等待图加载完成后检查编译门控。",
      };
    }
    if (item.id === "market") {
      if (item.state === "blocked") {
        return {
          ...item,
          label: "OKX 行情不可用",
          detail: "未能验证 K 线连接。请检查网络或代理后重试。",
        };
      }
      if (item.state === "warning") {
        const loading = item.label.includes("Verifying");
        return {
          ...item,
          label: loading ? "正在验证 OKX 行情" : "OKX 连接未验证",
          detail: loading
            ? item.detail.replace("connection check in progress", "正在检查连接")
            : item.detail.replace("selected · fetch candles to verify the market feed", "已选择 · 抓取 K 线以验证行情连接"),
        };
      }
      return {
        ...item,
        label: "OKX K 线已验证",
        detail: item.detail,
      };
    }
    return {
      ...item,
      label: "纸面经纪已就绪",
      detail: item.detail.replace(/^cash /, "现金 ").replace(" · fee ", " · 费率 "),
    };
  });
}
