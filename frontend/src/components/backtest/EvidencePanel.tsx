// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/backtest/EvidencePanel.tsx
// 证据页签：done/断点暂停时从录制 trace 渲染 LLM 证据。
// PA 蓝图 → PaCards（双读信封，新旧录制通吃）；committee 蓝图 → 角色卡。
// 逐棒考古仍归 Terminal——这里只呈现"最新决策"级证据。
import { useEffect, useState } from "react";
import { getRun, getTrace } from "../../lib/api";
import { parsePaTrace, type PaTrace } from "../../lib/paTrace";
import { parseInsights, type CommitteeSnapshot, type TraceRow } from "../../lib/insights";
import { PaCards } from "../live/PaCards";
import { CommitteeRoleCard } from "../CommitteeRoles";
import { AssetManifestRow } from "../RunProvenance";

const T = {
  zh: {
    pending: "回放中——证据在完成或断点暂停时呈现。",
    // 审计 W3（misleading-copy）：failed/interrupted/error 的 run 是终态死局——
    // 后端不会再落报告或轨迹，"回放中…完成时呈现"是一句永远兑现不了的承诺。
    noEvidence: "该 run 以失败/中断收场，不会再有回放证据——错误详情见上方状态区或 Terminal。",
    idle: "先跑一次回测。",
    loading: "读取录制轨迹…",
    empty: "此蓝图无 LLM 证据轨迹——跑 pa / committee 蓝图查看两阶段诊断与角色表决。",
    error: "读取录制轨迹失败——重试或到 Terminal 查看该 run",
    committee: "委员会表决",
  },
  en: {
    pending: "Evidence appears when the replay finishes or pauses at a breakpoint.",
    noEvidence: "This run ended failed/interrupted — no replay evidence will ever arrive; see the status area above or Terminal for the error.",
    idle: "Run a backtest first.",
    loading: "Reading recorded trace…",
    empty: "This blueprint leaves no LLM evidence — run the pa / committee blueprint to see two-stage diagnosis and role votes.",
    error: "Failed to read the recorded trace — retry or open the run in Terminal",
    committee: "Committee votes",
  },
} as const;
type Lang = keyof typeof T;

export function EvidencePanel({ lang, runId, status }: {
  lang: Lang; runId?: string; status?: string;
}) {
  const t = T[lang];
  // W1.4（历史 run 可重开）：重开的行顶着后端词表的终态（completed/halted/stopped）
  // 而非 WS 词表的 done——这些 run 同样有落库录制，证据照常呈现。
  const ready = status === "done" || status === "paused"
    || status === "completed" || status === "halted" || status === "stopped";
  // 审计 W3：终态死局（后端词表 failed/interrupted、WS 词表 error:*）——这些 run
  // 永远不会再产出报告或轨迹，等待文案对它们是谎言，走诚实的"不会有证据"分支。
  const s = String(status ?? "");
  const terminallyDead = s === "failed" || s === "interrupted" || s.startsWith("error");
  const [pa, setPa] = useState<PaTrace | null>(null);
  const [committees, setCommittees] = useState<CommitteeSnapshot[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "ready" | "empty" | "error">("idle");
  // W3（E5）：资产指纹随**报告**走（report.asset_manifest），不在 trace 里——本面板
  // 是 Backtest 唯一的证据落点，故自己去取那一份报告，而不是新开一个要调用方喂的
  // prop（Backtest 页这一轮不动）。取不到就整行不渲染：出处证据缺席时保持沉默，
  // 轨迹那边的错误行已经把"读不到这条 run"说清楚了，这里不再叠一句噪音。
  const [manifest, setManifest] = useState<unknown>(null);

  useEffect(() => {
    if (!runId || !ready) {
      setPa(null); setCommittees([]); setManifest(null); setState("idle");
      return;
    }
    let alive = true;
    setState("loading");
    setManifest(null);
    getTrace(runId, undefined, undefined, 1200)
      .then((rows) => {
        if (!alive) return;
        const paTrace = parsePaTrace(rows as TraceRow[]);
        const insights = parseInsights(rows as TraceRow[]);
        setPa(paTrace);
        setCommittees(insights.committees);
        setState(paTrace || insights.committees.length ? "ready" : "empty");
      })
      .catch(() => { if (alive) setState("error"); });
    getRun(runId)
      .then((r) => {
        if (!alive) return;
        setManifest((r?.report as { asset_manifest?: unknown } | undefined)?.asset_manifest ?? null);
      })
      .catch(() => { /* 出处读不到 → 不渲染指纹行（沉默，不叠错误） */ });
    return () => { alive = false; };
  }, [runId, ready, status]);

  if (!runId) return <div className="p-3 text-xs text-slate-500">{t.idle}</div>;
  if (!ready) {
    return (
      <div className="p-3 text-xs text-slate-500"
           data-testid={terminallyDead ? "evidence-no-evidence" : "evidence-pending"}>
        {terminallyDead ? t.noEvidence : t.pending}
      </div>
    );
  }
  if (state === "loading") return <div className="p-3 text-xs text-slate-500">{t.loading}</div>;
  if (state === "error") return <div className="p-3 text-xs text-cinnabar">{t.error}</div>;
  // 无 LLM 证据 ≠ 无出处：确定性蓝图照样有编译期资产指纹（有就渲染，没有就整行不出）。
  if (state === "empty") {
    return (
      <div className="space-y-2 p-1">
        <div className="p-3 text-xs text-slate-500">{t.empty}</div>
        <AssetManifestRow manifest={manifest} />
      </div>
    );
  }

  return (
    <div className="space-y-3 overflow-auto p-1">
      <AssetManifestRow manifest={manifest} />
      {/* 回测证据是终态快照——数据闸门卡不该承诺"将自动分析"（gateActive=false） */}
      {pa && <PaCards pa={pa} lang={lang} gateActive={false} />}
      {committees.map((c) => (
        <div key={c.nodeId} className="panel space-y-1.5 p-3">
          <div className="hud-label mb-1">{t.committee} · {c.nodeId}</div>
          {c.trace.map((role, i) => (
            <CommitteeRoleCard key={i} role={role} idx={i} trace={c.trace} />
          ))}
        </div>
      ))}
    </div>
  );
}
