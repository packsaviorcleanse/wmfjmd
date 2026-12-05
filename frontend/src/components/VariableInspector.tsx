// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/VariableInspector.tsx — 全图变量检视 + 一等步进（子项目 B）
import { useMemo } from "react";
import { localize, type NodeDef } from "../lib/loom";
import { useLang } from "../lib/i18n";

const COPY = {
  zh: { vars: "变量检视", empty: "运行后每根 bar 更新各节点输出",
        bps: "断点", none: "（无）", inputs: "本节点输入" },
  en: { vars: "Variables", empty: "Run to stream per-node outputs each bar",
        bps: "Breakpoints", none: "(none)", inputs: "Inputs to this node" },
} as const;

function fmtValue(v: unknown): string {
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : v.toFixed(4);
  if (v === null || v === undefined) return "∅";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "true" : "false";
  const s = JSON.stringify(v);
  return s.length > 120 ? s.slice(0, 120) + "…" : s;
}

export default function VariableInspector({ values, nodes, paused, breakpoints,
                                            onRemoveBreakpoint, onCmd }: {
  values: Record<string, Record<string, unknown>>;
  nodes: { id: string; def: NodeDef }[];
  paused: { node_id: string; ts: number; inputs: Record<string, unknown> } | null;
  breakpoints: Set<string>;
  onRemoveBreakpoint: (id: string) => void;
  onCmd: (c: "resume" | "step" | "stop") => void;
}) {
  const { t, lang } = useLang();
  const l = COPY[lang];
  const meta = useMemo(() => new Map(nodes.map((n) => [n.id, n.def])), [nodes]);
  const ids = useMemo(() => {
    const canvas = nodes.map((n) => n.id);
    const extra = Object.keys(values).filter((id) => !meta.has(id));
    return [...canvas, ...extra];
  }, [nodes, values, meta]);

  return (
    <div className="space-y-2">
      {paused && (
        <div className="rounded border border-loom-amber/60 bg-loom-amber/10 p-2">
          <div className="hud-label text-loom-amber">{t("paused")} · {paused.node_id} @ {paused.ts}</div>
          <div className="mt-2 flex gap-2">
            <button type="button" className="rounded bg-loom-green/20 px-2 py-1 text-xs text-loom-green"
                    onClick={() => onCmd("resume")}>{t("resume")}</button>
            <button type="button" className="rounded bg-loom-blue/20 px-2 py-1 text-xs text-loom-blue"
                    onClick={() => onCmd("step")}>{t("step")}</button>
            <button type="button" className="rounded bg-loom-red/20 px-2 py-1 text-xs text-loom-red"
                    onClick={() => onCmd("stop")}>{t("stop")}</button>
          </div>
        </div>
      )}
      <div className="hud-label">{l.vars}</div>
      {ids.length === 0 || Object.keys(values).length === 0 ? (
        <div className="rounded border border-edge/70 bg-bg/25 p-2 text-xs text-slate-500">{l.empty}</div>
      ) : null}
      {ids.map((id) => {
        const outs = values[id];
        const d = meta.get(id);
        const isPaused = paused?.node_id === id;
        return (
          <div key={id} data-paused={isPaused ? id : undefined}
               className={`rounded border p-2 ${isPaused
                 ? "border-loom-amber/70 bg-loom-amber/10"
                 : "border-edge/60 bg-bg/20"}`}>
            <div className="flex items-baseline gap-1.5">
              <span aria-hidden>{d?.icon || "▪"}</span>
              <span className="text-xs font-semibold text-slate-200">
                {d ? localize(d.title, lang, id) : id}</span>
              <span className="font-mono text-xs text-slate-500">{id}</span>
            </div>
            {outs ? (
              <div className="mt-1 space-y-0.5">
                {Object.entries(outs).map(([port, v]) => (
                  <div key={port} className="flex gap-2 font-mono text-xs">
                    <span className="shrink-0 text-slate-500">{port}</span>
                    <span className="truncate text-slate-300" title={fmtValue(v)}>{fmtValue(v)}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {isPaused && paused ? (
              <div className="mt-2">
                <div className="hud-label text-xs">{l.inputs}</div>
                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-xs text-slate-300">
                  {JSON.stringify(paused.inputs, null, 2)}
                </pre>
              </div>
            ) : null}
          </div>
        );
      })}
      <div className="hud-label mt-3">{l.bps}</div>
      {breakpoints.size === 0 ? (
        <div className="text-xs text-slate-600">{l.none}</div>
      ) : (
        <div className="space-y-1">
          {[...breakpoints].sort().map((id) => {
            const d = meta.get(id);
            return (
              <div key={id} className="flex items-center justify-between rounded border border-edge/60 bg-bg/20 px-2 py-1">
                <span className="font-mono text-xs text-slate-300">
                  {d ? localize(d.title, lang, id) : id}
                  <span className="ml-1.5 text-slate-500">{id}</span>
                </span>
                <button data-bp={id} type="button"
                        className="rounded bg-loom-red/15 px-1.5 py-0.5 text-xs text-loom-red"
                        onClick={() => onRemoveBreakpoint(id)}>×</button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
