// free signals: https://194-242-56-10.sslip.io/m/gh
import { useEffect, useMemo, useState } from "react";
import { fingerprintLoom, useGraphContext, type GraphDocumentState,
         type GraphLens } from "../lib/graphContext";
import { useLang } from "../lib/i18n";

const COPY = {
  zh: {
    passport: "图身份",
    loading: "正在装载图上下文",
    noGraph: "当前没有图上下文",
    openStudio: "前往蓝图工坊",
    blueprint: "蓝图",
    fingerprint: "指纹",
    run: "Run",
    market: "坐标",
    boundary: "边界",
    copied: "已复制",
    copyFingerprint: "复制完整图指纹",
    draftMismatch: "画布草稿与此 Run 的冻结蓝图不同",
    paperOnly: "Paper-live · 不提交交易所订单",
    states: {
      loading: "装载中", empty: "无蓝图", draft: "草稿",
      compiled: "已编译", blocked: "编译受阻", frozen: "Run 冻结",
    },
    lenses: { author: "设计", live: "运行", time: "回放", audit: "审计", verdict: "评估" },
  },
  en: {
    passport: "Graph passport",
    loading: "Loading graph context",
    noGraph: "No graph context on this surface",
    openStudio: "Open Blueprint Studio",
    blueprint: "Blueprint",
    fingerprint: "Fingerprint",
    run: "Run",
    market: "Coordinates",
    boundary: "Boundary",
    copied: "Copied",
    copyFingerprint: "Copy the full graph fingerprint",
    draftMismatch: "The canvas draft differs from this run's frozen graph",
    paperOnly: "Paper-live · no exchange orders",
    states: {
      loading: "loading", empty: "no graph", draft: "draft",
      compiled: "compiled", blocked: "compile blocked", frozen: "run frozen",
    },
    lenses: { author: "author", live: "live", time: "replay", audit: "audit", verdict: "eval" },
  },
} as const;

function shortRun(id: string): string {
  return id.length > 12 ? `…${id.slice(-10)}` : id;
}

function marketText(market: { inst?: string | null; bar?: string | null } | null | undefined): string {
  return [market?.inst, market?.bar].filter(Boolean).join(" · ") || "—";
}

function stateClass(state: GraphDocumentState): string {
  if (state === "blocked") return "is-blocked";
  if (state === "frozen") return "is-frozen";
  if (state === "compiled") return "is-compiled";
  return "";
}

export default function GraphPassport({ hidden = false }: { hidden?: boolean }) {
  const { lang } = useLang();
  const { surface } = useGraphContext();
  const [copied, setCopied] = useState(false);
  const l = COPY[lang];
  const fingerprint = useMemo(
    () => surface?.fingerprint ?? fingerprintLoom(surface?.blueprint),
    [surface?.blueprint, surface?.fingerprint],
  );

  useEffect(() => setCopied(false), [fingerprint]);
  if (hidden) return null;

  if (!surface) {
    return (
      <section className="al-graph-passport is-loading" aria-label={l.passport} role="status">
        <div className="al-graph-passport__mark" aria-hidden="true">◇</div>
        <strong>{l.loading}</strong>
        <span className="al-graph-passport__loading-line" />
      </section>
    );
  }

  const blueprintId = surface.blueprintId ?? surface.blueprint?.id ?? null;
  const blueprintName = surface.blueprintName ?? surface.blueprint?.name ?? blueprintId;
  const mismatch = (!!surface.draftBlueprintId && !!blueprintId && surface.draftBlueprintId !== blueprintId)
    || (!!surface.draftFingerprint && !!fingerprint && surface.draftFingerprint !== fingerprint);
  const studioHref = blueprintId ? `#/studio?bp=${encodeURIComponent(blueprintId)}` : "#/studio";
  const evidenceHref = surface.runId
    ? `#/terminal?run=${encodeURIComponent(surface.runId)}${surface.focus?.nodeId
      ? `&node=${encodeURIComponent(surface.focus.nodeId)}` : ""}`
    : null;

  const copy = () => {
    if (!fingerprint) return;
    void navigator.clipboard?.writeText(fingerprint).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    }).catch(() => {});
  };

  return (
    <section className={`al-graph-passport ${stateClass(surface.documentState)}`}
             aria-label={l.passport} data-testid="graph-passport">
      <div className="al-graph-passport__identity">
        <span className="al-graph-passport__mark" aria-hidden="true">◇</span>
        <div className="min-w-0">
          <span className="al-graph-passport__kicker">
            {l.passport} · {l.lenses[surface.lens as GraphLens]}
          </span>
          {blueprintName ? (
            <a href={studioHref} className="al-graph-passport__name" title={blueprintId ?? undefined}>
              {blueprintName}
            </a>
          ) : (
            <a href="#/studio" className="al-graph-passport__name is-empty">{l.noGraph}</a>
          )}
        </div>
        <span className="al-graph-passport__state">{l.states[surface.documentState]}</span>
      </div>

      <dl className="al-graph-passport__ledger">
        <div>
          <dt>{l.fingerprint}</dt>
          <dd>
            <button type="button" onClick={copy} disabled={!fingerprint}
                    title={l.copyFingerprint} aria-label={l.copyFingerprint}>
              {copied ? l.copied : fingerprint ?? "—"}
            </button>
          </dd>
        </div>
        <div>
          <dt>{l.run}</dt>
          <dd>{evidenceHref
            ? <a href={evidenceHref} title={surface.runId ?? undefined}>
                {shortRun(surface.runId!)}{surface.runStatus ? ` · ${surface.runStatus}` : ""}
              </a>
            : "—"}</dd>
        </div>
        <div>
          <dt>{l.market}</dt>
          <dd>{marketText(surface.market)}</dd>
        </div>
        <div className="al-graph-passport__boundary">
          <dt>{l.boundary}</dt>
          <dd>{l.paperOnly}</dd>
        </div>
      </dl>

      {(mismatch || surface.note) && (
        <div className={`al-graph-passport__note ${mismatch ? "is-warning" : ""}`} role="status">
          {mismatch ? l.draftMismatch : surface.note}
        </div>
      )}
    </section>
  );
}
