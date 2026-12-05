// frontend/src/pages/Terminal.tsx —— Evidence/交易终端。
// Round 1 审计修复：run 切换 latest-wins 护栏 + 错误内联呈现、K 线按 run 自己的
// 窗口取、无报告状态（running/interrupted/…）的诚实文案、?run= 哈希校验、
// 运行列表"加载中/失败/真空"三态区分、轨迹截尾如实标注。
// T6：底部新增「记忆与知识」工作区（经验库教训 + RAG 语料浏览，默认折叠、展开才
// 加载），Agent 洞察里的 RAG 引用徽章改用共享的 CitationChips——点开即读原文。
import { useCallback, useEffect, useMemo, useState } from "react";
import CandleChart, { type Candle, type Fill } from "../components/CandleChart";
import CitationChips from "../components/CitationChips";
import EquityChart from "../components/EquityChart";
import FirstRunGuide from "../components/FirstRunGuide";
import MemoryWorkspace from "../components/MemoryWorkspace";
import RunPicker, { type RunPickerItem } from "../components/RunPicker";
import { AssetManifestRow, ReplayBadge } from "../components/RunProvenance";
import SummaryCards from "../components/SummaryCards";
import TradesTable from "../components/TradesTable";
import { CommitteeRoleCard } from "../components/CommitteeRoles";
import { getCandles, getRun, getTrace, listRuns } from "../lib/api";
import { pickDefaultRun, type RunListItem } from "../lib/demoDefaults";
import { formatRunError } from "../lib/runError";
import { isPredictionOutcome } from "../lib/memory";
import { surfaceErrorOf, surfaceErrorText, type SurfaceError } from "../lib/surfaceError";
import { parseInsights, VERDICT_META,
         type RunInsights, type TraceRow } from "../lib/insights";
import { useLang } from "../lib/i18n";
import { formatDateTime } from "../lib/formatLocale";
import { fingerprintLoom, usePublishGraphSurface, type GraphEvidenceState,
         type GraphSurfaceState } from "../lib/graphContext";
import type { Loom } from "../lib/loom";

// trace 端点的截尾上限（app.py 会 clamp 到 2000 并取尾窗）——拉满即说明轨迹被
// 截断，判定/引用计数只覆盖尾部窗口，必须如实标注而不是冒充全量统计。
const TRACE_TAIL_LIMIT = 2000;

/**
 * K 线端点的截尾上限（审计 C · silent truncation）。
 *
 * /api/market/candles 把 limit clamp 到 5000，而它扫的是**升序** `ORDER BY ts`
 * （sqlite_source.py）并在取满时 break——也就是说返回的是这段窗口里**最早**的 5000
 * 根，更晚的棒连同落在那里的成交标记一起被丢掉，而载荷是一个裸数组，没有任何一位
 * 说"还有"。同一屏上的权益曲线与成交明细都来自报告，覆盖整段 run。
 * 拉满即如实标注；不在这一轮抬上限，也不改端点的裸数组契约（窗口化懒加载是
 * docs/future-work.md §10 记的那笔账）。
 */
const CANDLE_LIMIT = 5000;

/**
 * F7：live 会话的 run 没有 start_ms/end_ms 参数（LiveParams 不存窗口，live.py），
 * 此前只能退回数据集头 5000 根——图上是老 demo 数据，成交一个都落不上去。
 * 但报告自己带着真实时间轴：equity_curve 是 [ts, equity] 对、fills 带 ts
 * （live.py:521-522，回测报告同形）。取其首/末 ts 即这段会话真正走过的窗口。
 *
 * 只在 params 没给窗口时才推导——回测 run 的参数窗口是权威的，原样保留。
 * 报告里两条线索都为空（零成交且无曲线）时返回 undefined，调用方照旧退回头部
 * 切片：诚实地承认"这个 run 没留下可定位的时间证据"，不去猜一个窗口。
 */
export function deriveWindowFromReport(
  report: { equity_curve?: unknown; fills?: unknown } | null | undefined,
): { start: number; end: number } | undefined {
  const tsOf = (v: unknown): number | undefined => {
    if (Array.isArray(v) && typeof v[0] === "number") return v[0];          // [ts, equity]
    if (v && typeof v === "object" && typeof (v as { ts?: unknown }).ts === "number") {
      return (v as { ts: number }).ts;                                       // fill.ts
    }
    return undefined;
  };
  for (const series of [report?.equity_curve, report?.fills]) {
    if (!Array.isArray(series) || !series.length) continue;
    // 单趟 reduce 而非 Math.min(...stamps)：一条满窗 run 的 equity_curve 可达上万点，
    // 展开成实参会撞上引擎的参数个数上限（RangeError），而这正是本函数要服务的场景。
    let start: number | undefined;
    let end: number | undefined;
    for (const item of series) {
      const ts = tsOf(item);
      if (ts === undefined) continue;
      if (start === undefined || ts < start) start = ts;
      if (end === undefined || ts > end) end = ts;
    }
    if (start !== undefined && end !== undefined) return { start, end };
  }
  return undefined;
}

// —— Agent 富信息面板：委员会轨迹 + RAG 引用 + 反思四象限 + 记忆开关 ——
// 全部从 run trace 读（getTrace(runId) 一次拉尾部 2000 行），无相关节点则优雅显示"无"。
function AgentInsights({ runId }: { runId: string }) {
  const { t } = useLang();
  const [data, setData] = useState<RunInsights | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  // 审计（terminal / honesty）：读失败此前与"读到了但是空的"共用一句 noAgentData——
  // 那是一句关于 run 内容的**正面断言**（"这一发没有委员会/反思数据"），而真相是
  // "我们没读到证据"，两者恰好相反，且这里正是证据面。后端在 recording_path 为
  // NULL 时 404（消融臂按设计就不写录制文件），录制文件被清掉时更是 500——两种都
  // 会落在那句话上。错误态自此独立，契约照抄同门 EvidencePanel（Backtest 侧）。
  const [err, setErr] = useState<SurfaceError | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null); setLoading(true); setTruncated(false); setErr(null);
    getTrace(runId, undefined, undefined, TRACE_TAIL_LIMIT)
      .then((rows) => {
        if (!alive) return;
        setTruncated(rows.length >= TRACE_TAIL_LIMIT);
        setData(parseInsights(rows as TraceRow[]));
      })
      .catch((e) => { if (alive) { setData(null); setErr(surfaceErrorOf(e)); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [runId]);

  if (loading)
    return <div className="panel p-3 text-xs text-slate-500">{t("loadingInsights")}</div>;
  // 错误分支必须排在空态之前——形状与下方 candleErr 那行一致（loom-red、等宽、带原文）。
  if (err)
    return (
      <div className="panel p-3 text-xs font-mono text-loom-red" data-testid="insights-error">
        {t("insightsLoadFailed")}: {surfaceErrorText(err, t)}
      </div>);
  // noAgentData 自此只留给"请求成功且 hasAny === false"。
  if (!data || !data.hasAny)
    return <div className="panel p-3 text-xs text-slate-500">{t("noAgentData")}</div>;

  return (
    <div className="panel p-3 space-y-3">
      <div className="flex items-center gap-3">
        <div className="hud-label text-loom-violet">{t("insights")}</div>
        {/* 记忆使用指示 */}
        <span className={`px-1.5 py-0.5 rounded text-xs ${data.memoryUsed
          ? "bg-loom-green/20 text-loom-green" : "bg-edge/60 text-slate-500"}`}>
          {t("memory")}: {data.memoryUsed ? t("memoryOn") : t("memoryOff")}
        </span>
        {/* 长 run 的判定/引用计数只覆盖尾窗——如实标注，不冒充全量 */}
        {truncated && (
          <span className="text-xs text-slate-500">({t("traceTailNote")})</span>)}
      </div>

      {/* RAG 引用徽章——T6 起可点开：chip 样式原样，只是变成了通往原文的门 */}
      {data.citations.length > 0 && (
        <div className="space-y-1">
          <div className="hud-label text-xs">{t("citations")} ({data.citations.length})</div>
          <CitationChips
            citations={data.citations}
            chipClassName="px-1.5 py-0.5 rounded bg-loom-violet/20 text-loom-violet text-xs font-mono" />
        </div>)}

      {/* 反思四象限 */}
      {data.verdicts.length > 0 && (
        <div className="space-y-1.5">
          <div className="hud-label text-xs">{t("verdicts")} ({data.verdicts.length})</div>
          <div className="space-y-1">
            {data.verdicts.map((v, i) => {
              const meta = VERDICT_META[v.verdict];
              const cls = meta?.cls ?? "bg-edge/60 text-slate-400";
              const label = meta ? t(meta.labelKey) : v.verdict;
              return (
                <div key={i}
                     className={`rounded px-2 py-1 text-xs ${meta?.signature ? "ring-1 ring-loom-amber/60" : ""}`}
                     style={{ background: "rgba(30,42,68,0.35)" }}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`px-1.5 py-0.5 rounded ${cls}`}>{label}</span>
                    <span className="text-slate-500">{t("regimeBucket")} </span>
                    <span className="font-mono text-slate-300">{v.bucket}</span>
                    {/* 审计 C（unit honesty）：预测反思（pred_hit/pred_miss）借用 pnl 这一
                        列存的是**下一根棒的带符号 ATR 位移**（reflection.py 的「复用 pnl
                        字段存幅度」），不是钱——标签换成"移动 … ATR"，并且**不**染钱的
                        绿红：市场往上走还是往下走本身既不好也不坏，给位移上钱的颜色
                        是把同一句谎话说第二遍。判据与 MemoryWorkspace 共用同一个函数。 */}
                    {isPredictionOutcome(v.verdict) ? (
                      <>
                        <span className="text-slate-500 ml-1">{t("moveAtr")} </span>
                        <span className="font-mono text-slate-400" data-testid="verdict-move">
                          {v.pnl.toFixed(2)} ATR
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="text-slate-500 ml-1">{t("pnl")} </span>
                        <span className={`font-mono ${v.pnl >= 0 ? "text-loom-green" : "text-loom-red"}`}>
                          {v.pnl.toFixed(2)}
                        </span>
                      </>
                    )}
                  </div>
                  {v.lesson && <div className="text-slate-400 mt-0.5">{v.lesson}</div>}
                </div>);
            })}
          </div>
        </div>)}

      {/* 委员会三角色轨迹 */}
      {data.committees.map((c) => (
        <div key={c.nodeId} className="space-y-1">
          {/* 审计 C（scope honesty）：insights.ts 每个委员会节点只留 event_idx 最大的
              那一条快照，也就是**这个节点最后一次表决**；紧挨上方的判定块却列出窗口内
              全部判定。一个不带限定词的「委员会」贴在那种邻居旁边，会被读成整段 run 的
              委员会记录。trace 端点是明确的尾窗（ORDER BY event_idx DESC LIMIT N），
              所以这条快照确实是该节点最后一次表决——文案只说这一点，不去暗示它可能
              不是；计数覆盖面的那半边由上方既有的 traceTailNote 负责。 */}
          <div className="hud-label text-xs">
            {t("committeeLatest")} · {c.nodeId}
            {c.side && <span className="ml-2 font-mono text-loom-amber">{c.side}</span>}
            {typeof c.confidence === "number" && (
              <span className="ml-2 text-slate-500">{t("confidence")} </span>)}
            {typeof c.confidence === "number" && (
              <span className="font-mono text-loom-green">{c.confidence.toFixed(2)}</span>)}
          </div>
          <div className="text-xs text-slate-500" data-testid="committee-latest-note">
            {t("committeeLatestNote")}
          </div>
          {c.rationale && <div className="text-xs text-slate-400">{c.rationale}</div>}
          <div className="space-y-1">
            {c.trace.map((role, i) => (
              <CommitteeRoleCard key={i} role={role} idx={i} trace={c.trace} />))}
          </div>
        </div>))}
    </div>
  );
}

function DecisionReplay({ runId, onSelectEvent, onTraceRows, focusNodeId }: {
  runId: string;
  onSelectEvent: (event: TraceRow | null) => void;
  onTraceRows: (rows: TraceRow[], state: GraphEvidenceState) => void;
  focusNodeId?: string | null;
}) {
  const { lang } = useLang();
  const [rows, setRows] = useState<TraceRow[]>([]);
  const [selected, setSelected] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SurfaceError | null>(null);

  useEffect(() => {
    let alive = true;
    // Parent already clears the event cursor when the run changes. Calling onSelectEvent(null)
    // here would also erase a valid `?node=` deep-link before the trace arrives, so the first
    // render would fall back to "Full run" and never reselect the requested node.
    setRows([]); setSelected(-1); setLoading(true); setError(null);
    onTraceRows([], "loading");
    getTrace(runId, undefined, undefined, 200)
      .then((trace) => {
        if (!alive) return;
        const next = (trace as TraceRow[])
          .slice()
          .sort((a, b) => a.event_idx - b.event_idx)
          .slice(-24);
        setRows(next);
        setSelected(-1);
        onTraceRows(next, "complete");
      })
      .catch((e) => {
        if (!alive) return;
        setError(surfaceErrorOf(e));
        onTraceRows([], "error");
      })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [onSelectEvent, onTraceRows, runId]);

  useEffect(() => {
    if (!focusNodeId || !rows.length) return;
    let idx = -1;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].node_id === focusNodeId) { idx = i; break; }
    }
    if (idx < 0) return;
    setSelected(idx);
    onSelectEvent(rows[idx]);
  }, [focusNodeId, onSelectEvent, rows]);

  const active = rows[selected];
  return (
    <section className="panel al-decision-replay">
      <div className="al-decision-replay__heading">
        <div>
          <div className="hud-label text-loom-blue">{lang === "zh" ? "决策时间线" : "Decision timeline"}</div>
          <h2>{lang === "zh" ? "沿着记录，重走这一轮判断" : "Walk the recorded decision, step by step"}</h2>
        </div>
        <span>{lang === "zh" ? "最近 24 个节点事件" : "Latest 24 node events"}</span>
      </div>
      {loading ? <div role="status" className="al-decision-empty">{lang === "zh" ? "正在读取轨迹…" : "Loading trace…"}</div>
        : error ? <div role="alert" className="al-decision-empty is-error">{lang === "zh" ? "轨迹读取失败" : "Trace could not be loaded"}: {error.text}</div>
          : !rows.length ? <div role="status" className="al-decision-empty">{lang === "zh" ? "这次运行没有可回放的节点轨迹。" : "This run has no replayable node trace."}</div>
            : (
              <>
                <div className="al-event-tape" role="list" aria-label={lang === "zh" ? "决策事件" : "Decision events"}>
                  <button type="button" role="listitem"
                          className={selected === -1 ? "is-active" : ""}
                          onClick={() => { setSelected(-1); onSelectEvent(null); }}>
                    <small>{lang === "zh" ? "全程" : "ALL"}</small>
                    <strong>{lang === "zh" ? "完整运行" : "Full run"}</strong>
                  </button>
                  {rows.map((row, idx) => (
                    <button key={`${row.event_idx}:${row.node_id}`} type="button" role="listitem"
                            className={selected === idx ? "is-active" : ""}
                            onClick={() => { setSelected(idx); onSelectEvent(row); }}>
                      <small>{String(row.event_idx).padStart(3, "0")}</small>
                      <strong>{row.node_id}</strong>
                    </button>
                  ))}
                </div>
                {active && (
                  <div className="al-event-dossier">
                    <div>
                      <small>{lang === "zh" ? "记录时刻" : "Recorded at"}</small>
                      <strong>{formatDateTime(active.ts, lang)}</strong>
                    </div>
                    <div>
                      <small>{lang === "zh" ? "输入证据" : "Recorded inputs"}</small>
                      <strong>{Object.keys(active.inputs ?? {}).join(" · ") || "—"}</strong>
                    </div>
                    <div className="al-event-node"><span>{lang === "zh" ? "经由节点" : "Through node"}</span><b>{active.node_id}</b></div>
                    <div>
                      <small>{lang === "zh" ? "输出证据" : "Recorded outputs"}</small>
                      <strong>{Object.keys(active.outputs ?? {}).join(" · ") || "—"}</strong>
                    </div>
                  </div>
                )}
                {active && (
                  <div className="al-event-payloads">
                    <div>
                      <small>{lang === "zh" ? "输入快照" : "Input snapshot"}</small>
                      <pre>{JSON.stringify(active.inputs ?? {}, null, 2)}</pre>
                    </div>
                    <div>
                      <small>{lang === "zh" ? "输出快照" : "Output snapshot"}</small>
                      <pre>{JSON.stringify(active.outputs ?? {}, null, 2)}</pre>
                    </div>
                  </div>
                )}
              </>
            )}
    </section>
  );
}

/**
 * 裁定 E·id50（option A）：选择器的选择现在**写进 URL**，`?run=` 因此成为"在看哪一发"
 * 的唯一真源——可分享、可收藏、刷新后仍在。此前本页只读不写（见下方 hashchange 监听
 * 处那条已被本裁定推翻的「防环：本页从不写 hash」），于是：进 #/terminal?run=A、在页内
 * 挑了 B（URL 仍写着 A）、离页再由历史前进回来 → 重新挂载后读回 A，用户读的那一发被
 * 悄悄换掉了。
 *
 * 为什么**不需要**环路守卫：`history.replaceState` 按规范**不派发** `hashchange`
 * （它只改变会话历史条目，不是一次导航）。所以本页那个 hashchange 监听器不会被自己
 * 的这次写入重新进入，写→读→写的回环从一开始就不存在。
 *
 * 反过来说——这一点必须留在纸面上，因为它是一个看起来等价、实则会炸的改法：把这里换成
 * `location.hash = ...` 就会**立刻**与那个监听器形成反馈环（赋值触发 hashchange →
 * 监听器 setSel → 若哪天有人再让 sel 变化去写 hash，环就闭合了）。要换写法的人必须先
 * 自己补上守卫；replaceState 这条路之所以干净，正因为它一声不响。
 *
 * replaceState 而非 pushState：pushState 会把每一次挑选都变成一条历史条目，「后退」
 * 于是不再意味着"回到上一个页面"，而是"退回上一次点击"——那是一次更大的、没人裁定过
 * 的导航语义改动。代价如实记下：选择因此在刷新与复制链接下存活，但**离页再回来**
 * （历史前进/后退跨路由）仍然只能拿到最后一次 replace 写下的那个 id。
 */
function pinRunInUrl(runId: string): void {
  try {
    history.replaceState(null, "", `#/terminal?run=${encodeURIComponent(runId)}`);
  } catch {
    // history 不可用（沙箱 iframe / 极端隐私模式）——深链是尽力而为，静默降级：
    // 页内选择照旧生效，只是这一次没能写进 URL。
  }
}

export default function Terminal() {
  const { t, lang } = useLang();
  const [runs, setRuns] = useState<Record<string, any>[]>([]);
  // 列表三态：加载中 / API 失败 / 真空——"暂无运行"只在真空态说（不谎报）。
  const [runsState, setRunsState] = useState<"loading" | "error" | "ready">("loading");
  const [sel, setSel] = useState<string | null>(null);
  const [hashNotFound, setHashNotFound] = useState<string | null>(null);
  const [run, setRun] = useState<Record<string, any> | null>(null);
  const [runErr, setRunErr] = useState<SurfaceError | null>(null);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [evidenceCursor, setEvidenceCursor] = useState<TraceRow | null>(null);
  const [timelineRows, setTimelineRows] = useState<TraceRow[]>([]);
  const [timelineEvidenceState, setTimelineEvidenceState] = useState<GraphEvidenceState>("none");
  const [graphFocusNodeId, setGraphFocusNodeId] = useState<string | null>(null);
  const [candleErr, setCandleErr] = useState<SurfaceError | null>(null);
  // 首取失败的形状（审计 C · error honesty）：后端整个没起来与"后端答了一个 500"
  // 不是一回事——前者要说"连不上服务"，后者要把后端的原话端出来。
  const [runsErr, setRunsErr] = useState<SurfaceError | null>(null);
  // T1（missing-UI W3）：手动刷新。本页此前只在挂载时拉过一次运行列表——刚在
  // Backtest/LiveDesk 起的那一发永远不出现在选择器里，除非重开整页；选中那条还在
  // 跑时，"报告尚未生成"也会永久停在屏幕上。reloadTick 参与换 run 的 effect 依赖：
  // +1 让同一个 sel 重走一遍（getRun + K 线），刷新因此天然遵守既有的 alive 纪律，
  // 而不是另开一条会与换 run 抢写的旁路（与 Eval 的 FOLD 6 同构）。
  const [reloadTick, setReloadTick] = useState(0);
  const [runsBusy, setRunsBusy] = useState(false);
  const [runsRefreshErr, setRunsRefreshErr] = useState<SurfaceError | null>(null);

  // 首取那一条路（挂载 + 重试共用）。抽出来的理由见 retryRuns：这两处必须走**同一条**
  // 校验纪律（?run= 校验 + pickDefaultRun 兜底），否则重试后的深链行为会和刚进页面时
  // 不一样。刻意不做成 refreshRuns 的别名——那一支保留用户的选择，这一支重新决定它。
  const loadRuns = useCallback(() => listRuns().then((rs) => {
    setRuns(rs);
    setRunsState("ready");
    const fromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("run");
    const nodeFromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("node");
    // ?run= 哈希校验：不在列表里的 id 不静默采用——否则 RunPicker 谎报 runs[0]
    // 选中、getRun 404 又无人接。如实提示后回退默认选择。
    const hashValid = fromHash != null && rs.some((r) => r.run_id === fromHash);
    // 每次都重下判定（不是"只置不清"）：重试成功后那个 id 可能已经在列表里了（首取
    // 恰好撞上后端还没起来），此时我们**真的**聚焦了它，而 banner 那句"已回退到默认
    // 选择"就成了假话。没有 ?run= 的导航一律不碰这个状态。
    if (fromHash) setHashNotFound(hashValid ? null : fromHash);
    setGraphFocusNodeId(nodeFromHash);
    // Never default to a stale `running` row — it will never carry a report.
    setSel(hashValid ? fromHash : pickDefaultRun(rs as RunListItem[]));
  }), []);

  useEffect(() => {
    loadRuns().catch((e) => { setRunsState("error"); setRunsErr(surfaceErrorOf(e)); });
  }, [loadRuns]);

  // 审计 C（error recovery）：刷新键此前只活在「已取回且非空」那一支——而首取失败与
  // 真空恰恰是唯一没有别的出路的两态：挂载那一发没有重试，hashchange 监听在 runsState
  // 为 "error" 时压根不挂（于是 ?run= 深链也一并失效），整个 Evidence 面只剩一行红字。
  // 重试重走 loadRuns（含深链校验与默认选择），成功即回到 ready，失败仍留在 error。
  // 刻意**不**在 loading 态渲染任何控件：那会造出一个与挂载请求赛跑、且永远走不出
  // loading 的按钮。refreshRuns（ready 态那一支）的语义一字不动。
  const retryRuns = () => {
    if (runsBusy) return;
    setRunsBusy(true);
    setRunsState("loading");
    setRunsErr(null);
    loadRuns()
      .catch((e) => { setRunsState("error"); setRunsErr(surfaceErrorOf(e)); })
      .finally(() => setRunsBusy(false));
  };

  // 审计 W3（stale-state）：?run= 此前只在挂载时读一次——App 的路由 ternary 对所有
  // #/terminal* 复用同一实例，第二次 #/terminal?run=X 导航（历史前进/后退、地址栏
  // 改哈希）落在同一棵树上，mount-once 效果不re跑，页面顶着旧 run 而 URL 点名新的。
  // 监听 hashchange 重新聚焦哈希点名的 run；校验纪律与挂载路径一字不差（不在列表
  // 的 id 不静默采用）。
  // 裁定 E·id50：「防环：本页从不写 hash」这条旧姿态已被推翻——本页现在经
  // pinRunInUrl 写 hash。环路依旧不存在，但理由换了：replaceState 不派发
  // hashchange，所以这个监听器进不来（完整论证见 pinRunInUrl 的文档注释，含"改用
  // location.hash= 就会立刻形成反馈环"那条警告）。与当前选中相同时不重置 sel 的
  // 那半边守卫保留不动。
  useEffect(() => {
    if (runsState !== "ready") return;
    const onHashChange = () => {
      if (!location.hash.startsWith("#/terminal")) return;   // 已离开本页的哈希不管
      const fromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("run");
      const nodeFromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("node");
      if (!fromHash) return;                                 // 无 ?run= 的导航不动当前选择
      if (!runs.some((r) => r.run_id === fromHash)) {
        setHashNotFound(fromHash);
        return;
      }
      setHashNotFound(null);
      setGraphFocusNodeId(nodeFromHash);
      setSel((prev) => (prev === fromHash ? prev : fromHash));
    };
    addEventListener("hashchange", onHashChange);
    return () => removeEventListener("hashchange", onHashChange);
  }, [runs, runsState]);

  useEffect(() => {
    if (!sel) return;
    // Latest-wins 纪律（与本页 AgentInsights 的 alive 探针、Backtest 的
    // focusedIdRef 同族）：sel 已易主后，本轮 getRun 及链式 getCandles 的落地
    // 必须整体放弃；错误也只归本轮，绝不让 A 的迟到响应画在 B 名下。
    let alive = true;
    setRun(null); setRunErr(null); setCandles([]); setCandleErr(null); setEvidenceCursor(null);
    setTimelineRows([]); setTimelineEvidenceState("loading");
    setGraphFocusNodeId(new URLSearchParams(location.hash.split("?")[1] ?? "").get("node"));
    getRun(sel).then((r) => {
      if (!alive) return;
      setRun(r);
      if (!r.report) setTimelineEvidenceState("none");
      const p = r.params ?? {};
      if (r.report) {
        // K 线按 run 自己的窗口取（与 Backtest.loadRunCandles 同纪律）：不带
        // start/end 后端会给数据集头 5000 根——跟 run 的成交窗口完全错位。
        // F7：live 会话的 run 没有窗口参数——从**报告自身**的时间轴推导
        // （equity_curve/fills 的首末 ts），让停掉的实盘会话在 Terminal 看到的正是
        // 它成交所落的那些棒。回测 run 的参数窗口不变（权威，优先）。
        const win: { start?: number; end?: number; limit: number } = { limit: CANDLE_LIMIT };
        if (typeof p.start_ms === "number") win.start = p.start_ms;
        if (typeof p.end_ms === "number") win.end = p.end_ms;
        if (win.start === undefined && win.end === undefined) {
          const derived = deriveWindowFromReport(r.report as Record<string, unknown>);
          if (derived) { win.start = derived.start; win.end = derived.end; }
        }
        getCandles(p.inst ?? "BTC-USDT-SWAP", p.bar ?? "1m", win)
          .then((rows) => { if (alive) setCandles(rows); })
          .catch((e) => { if (alive) setCandleErr(surfaceErrorOf(e)); });
      }
    }).catch((e) => {
      if (!alive) return;
      setRunErr(surfaceErrorOf(e));
      setTimelineEvidenceState("error");
    });
    return () => { alive = false; };
    // reloadTick：刷新按钮重放同一次选择（见其声明处的说明）。
  }, [sel, reloadTick]);

  // T1：重拉运行列表。选中项还在就**原样保留**（刷新是为了拿到新行/新状态，不是
  // 重置用户的选择），并 bump reloadTick 让它的详情与 K 线一起重读；选中项已被清理
  // 才回落到默认选择（那是一次正当的换 run，effect 自会重跑）。失败不清空既有列表、
  // 不把整页换成错误屏——只在选择器旁给一行内联说明（与 Eval 的刷新一字同纪律）。
  const refreshRuns = () => {
    if (runsBusy) return;
    setRunsBusy(true);
    setRunsRefreshErr(null);
    listRuns().then((rs) => {
      setRuns(rs);
      if (sel && rs.some((r) => r.run_id === sel)) {
        setReloadTick((n) => n + 1);
      } else {
        setSel(rs.length ? pickDefaultRun(rs as RunListItem[]) : null);
      }
    }).catch((e) => setRunsRefreshErr(surfaceErrorOf(e)))
      .finally(() => setRunsBusy(false));
  };

  const fills: Fill[] = useMemo(() => run?.report?.fills ?? [], [run]);
  const curve: [number, number][] = useMemo(() => run?.report?.equity_curve ?? [], [run]);
  const visibleCandles = useMemo(() => evidenceCursor
    ? candles.filter((candle) => candle.ts <= evidenceCursor.ts) : candles,
  [candles, evidenceCursor]);
  const visibleFills = useMemo(() => evidenceCursor
    ? fills.filter((fill) => fill.ts <= evidenceCursor.ts) : fills,
  [evidenceCursor, fills]);
  const visibleCurve = useMemo(() => evidenceCursor
    ? curve.filter(([ts]) => ts <= evidenceCursor.ts) : curve,
  [curve, evidenceCursor]);
  const onEvidenceEvent = useCallback((event: TraceRow | null) => {
    setEvidenceCursor(event);
    setGraphFocusNodeId(event?.node_id ?? null);
  }, []);
  const onTimelineRows = useCallback((rows: TraceRow[], state: GraphEvidenceState) => {
    setTimelineRows(rows);
    setTimelineEvidenceState(state);
  }, []);
  // 落库错误统一走 formatRunError：编译失败的 JSON 数组拆成可读消息，空/字面量
  // "null" 归 null（调用方给诚实兜底），不再渲染原始 blob。
  const storedError = run ? formatRunError(run.error) : null;

  const frozenBlueprint = (run?.blueprint as Loom | null | undefined) ?? null;
  const traceVisitedNodes = useMemo(
    () => [...new Set(timelineRows.map((row) => row.node_id).filter(Boolean))],
    [timelineRows],
  );
  const focusEvidenceNode = useCallback((nodeId: string) => {
    setGraphFocusNodeId(nodeId);
    const matching = timelineRows.filter((row) => row.node_id === nodeId).at(-1);
    if (matching) setEvidenceCursor(matching);
    if (!sel) return;
    try {
      history.replaceState(null, "",
        `#/terminal?run=${encodeURIComponent(sel)}&node=${encodeURIComponent(nodeId)}`);
    } catch {
      // Deep-link persistence is best effort; the in-page audit selection still works.
    }
  }, [sel, timelineRows]);
  const graphSurface = useMemo<GraphSurfaceState>(() => ({
    lens: "audit",
    documentState: !sel || runErr
      ? "empty"
      : !run
        ? "loading"
        : frozenBlueprint ? "frozen" : "empty",
    evidenceState: timelineEvidenceState,
    blueprint: frozenBlueprint,
    blueprintId: frozenBlueprint?.id ?? (run?.blueprint_id as string | undefined) ?? null,
    blueprintName: frozenBlueprint?.name ?? null,
    fingerprint: fingerprintLoom(frozenBlueprint),
    runId: sel,
    runStatus: (run?.status as string | undefined) ?? null,
    market: run?.params
      ? { inst: run.params.inst, bar: run.params.bar,
          startMs: run.params.start_ms, endMs: run.params.end_ms }
      : null,
    visitedNodeIds: traceVisitedNodes,
    focus: {
      nodeId: evidenceCursor?.node_id ?? graphFocusNodeId,
      eventIdx: evidenceCursor?.event_idx ?? null,
      barIdx: evidenceCursor?.event_idx ?? null,
      ts: evidenceCursor?.ts ?? null,
    },
    onNodeSelect: focusEvidenceNode,
    note: run && !frozenBlueprint
      ? (lang === "zh"
        ? "这条旧 Run 没有保存冻结蓝图；审计台只展示仍可验证的事件证据。"
        : "This legacy run has no stored frozen graph; the desk shows only the event evidence still available.")
      : null,
  }), [evidenceCursor, focusEvidenceNode, frozenBlueprint, graphFocusNodeId, lang, run,
    runErr, sel, timelineEvidenceState, traceVisitedNodes]);
  usePublishGraphSurface("terminal", graphSurface);

  // 运行列表的三态（加载中 / 失败 / 真空）从**整页早退**降级成只裹住 run 证据这
  // 半边（review FOLD A）：教训与语料是跨 run 的资产，一台还没跑过任何回测的新机器、
  // 或者一次 listRuns 失败，都不该把「记忆与知识」整个吞掉——那与它自己那句
  // "不属于任何一个 run" 的说明自相矛盾。三态文案与措辞一字未动。
  // 恢复键：失败态与真空态各挂一个（loading 态刻意什么都不挂——见 retryRuns）。
  const retryButton = (
    <button onClick={retryRuns} disabled={runsBusy} data-testid="retry-runs"
            className="mt-2 block px-2 py-1 text-xs rounded bg-loom-blue/15 text-loom-blue
                       disabled:opacity-40">
      {runsBusy ? t("loading") : t("retry")}
    </button>
  );

  const runEvidence = runsState === "loading"
    ? <div role="status" className="p-10 text-slate-500">{t("loading")}</div>
    : runsState === "error"
      ? (
        <div className="p-10" role="alert">
          <div className="text-xs font-mono text-loom-red">
            {/* 后端整个没起来 → 说"连不上服务"；后端答了个错 → 端出后端的原话。 */}
            {runsErr?.network ? t("serverUnreachable") : t("runsLoadFailed")}
            {runsErr && !runsErr.network && runsErr.text ? `: ${runsErr.text}` : ""}
          </div>
          {retryButton}
        </div>)
      : !runs.length
        ? (
          <FirstRunGuide
            testId="terminal-first-run"
            eyebrow={lang === "zh" ? "证据从运行开始" : "Evidence starts with a run"}
            title={t("noRuns")}
            summary={lang === "zh"
              ? "这里不会生成演示结论。完成一次蓝图运行后，你才能逐事件回放决策、风控与成交证据。"
              : "This desk does not fabricate demo conclusions. Complete a blueprint run to replay decisions, risk gates, and fills event by event."}
            steps={lang === "zh" ? [
              { marker: "1", title: "选择或设计蓝图", detail: "在蓝图工坊确认节点、参数与 RiskGate。" },
              { marker: "2", title: "生成 Paper-live 证据", detail: "在回测实验室运行可复现窗口，或从 Agent Desk 启动纸面会话。" },
              { marker: "3", title: "回到这里复核", detail: "按时间线冻结事件，核对当时可见行情、权益、成交与引用。" },
            ] : [
              { marker: "1", title: "Choose or design a blueprint", detail: "Confirm nodes, parameters, and the RiskGate in Studio." },
              { marker: "2", title: "Generate paper evidence", detail: "Run a reproducible Backtest window or start a paper session from Agent Desk." },
              { marker: "3", title: "Return here to audit", detail: "Freeze an event on the timeline and inspect the market, equity, fills, and citations visible then." },
            ]}
            actions={lang === "zh" ? [
              { href: "#/backtest", label: "前往回测实验室", primary: true },
              { href: "#/studio", label: "先设计蓝图" },
              { href: "#/live", label: "观察 Paper-live" },
            ] : [
              { href: "#/backtest", label: "Go to Backtest", primary: true },
              { href: "#/studio", label: "Design a blueprint" },
              { href: "#/live", label: "Observe Paper-live" },
            ]}
            retryLabel={runsBusy ? t("loading") : (lang === "zh" ? "我已运行，刷新证据" : "I ran one — refresh evidence")}
            retryBusy={runsBusy}
            onRetry={retryRuns}
            note={lang === "zh"
              ? "回测与 Paper-live 都不会触发真实下单；这里展示的是可回放证据，不是投资建议。"
              : "Backtest and Paper-live never place real orders. This desk shows replayable evidence, not investment advice."}
          />)
        : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <RunPicker
                runs={runs as RunPickerItem[]}
                selectedId={sel}
                label={t("runEvidence")}
                // 审计 C（stale UI state）：hashNotFound 此前只在 hashchange 处理器里
                // 复位，而本页从不写 hash——手动选一个 run 永远触发不了那条路。于是
                // banner 那句"已回退到默认选择"在用户自己挑定之后仍然挂着，一整个会话
                // 都在陈述一件不再为真的事。选择即把它的因消掉。
                // （离开本页再回来会重新挂载、重读那个仍然过期的 hash 并重新举起
                //  banner——那是一次**新的、真实的**回退，在本模型下是正确的。）
                onSelect={(id) => { setHashNotFound(null); setSel(id); pinRunInUrl(id); }}
              />
              <button onClick={refreshRuns} disabled={runsBusy}
                      title={t("refreshRunsTerminalHint")} data-testid="refresh-runs"
                      className="px-2 py-1 text-xs rounded bg-loom-blue/15 text-loom-blue disabled:opacity-40">
                {runsBusy ? t("loading") : t("refresh")}
              </button>
            </div>
            {runsRefreshErr && (
              <div data-testid="runs-refresh-error"
                   className="panel p-2 text-xs text-loom-red font-mono border-loom-red/40">
                {t("runsLoadFailed")}: {surfaceErrorText(runsRefreshErr, t)}
              </div>)}
            {hashNotFound && (
              <div className="panel p-2 text-xs text-loom-amber border-loom-amber/40">
                {t("runNotFound")} · <span className="font-mono">{hashNotFound}</span>
              </div>)}
            {runErr && (
              <div className="panel p-3 border-loom-red/60 text-xs text-loom-red font-mono">
                {t("runLoadFailed")}: {surfaceErrorText(runErr, t)}
              </div>)}
            {run?.status === "failed" && (
              <div className="panel p-3 border-loom-red/60 text-xs text-loom-red font-mono">
                {storedError ?? t("unknownError")}
              </div>)}
            {/* 无报告的非 failed 状态（running/interrupted/停止未落库…）：诚实说明，
                绝不留白页——interrupted 行还带着启动回收时落库的错误信息，一并展示。 */}
            {run && run.status !== "failed" && !run.report && (
              <div className="panel p-3 text-xs text-slate-500">
                <div>{run.status === "running" ? t("runStillRunning") : t("terminalNoReport")}</div>
                {run.status !== "running" && storedError && (
                  <div className="mt-1 font-mono text-loom-amber">{storedError}</div>)}
              </div>)}
            {run?.report && (
              <>
                {/* W3（E4/E5）：这一发的出处证据——录制账（summary.replay，后端在
                    客户端无计数器时整键省略 → 不渲染）与资产指纹（report.
                    asset_manifest，空表 → 整行不渲染）。 */}
                <ReplayBadge summary={run.report.summary} />
                <AssetManifestRow manifest={run.report.asset_manifest} />
                {sel && <DecisionReplay runId={sel} onSelectEvent={onEvidenceEvent}
                                        onTraceRows={onTimelineRows} focusNodeId={graphFocusNodeId} />}
                {evidenceCursor && (
                  <div className="panel flex flex-wrap items-center gap-3 px-3 py-2" data-testid="evidence-cursor-status">
                    <div className="mr-auto">
                      <div className="hud-label text-loom-blue">
                        {lang === "zh" ? "证据已冻结" : "Evidence frozen"}
                      </div>
                      <div className="mt-1 font-mono text-xs text-slate-300">
                        #{evidenceCursor.event_idx} · {evidenceCursor.node_id} · {formatDateTime(evidenceCursor.ts, lang)}
                      </div>
                    </div>
                    <span className="text-xs text-slate-500">
                      {lang === "zh" ? "下方行情、权益与成交均截止到该事件" : "Market, equity, and fills below stop at this event"}
                    </span>
                  </div>
                )}
                {/* `bars`（审计 B 的遗留接线）：SummaryCards 早就支持在 bars===0 时挂一条
                    诚实提示（一发 completed 但一根棒都没跑过，它的 summary 是一整排结构性
                    的 0，与"跑完了没赚没赔"在屏上一模一样），但这个唯一的调用方从没喂过它
                    ——那条提示此前只有测试见得到。 */}
                {evidenceCursor ? (
                  <section className="panel grid grid-cols-2 gap-px overflow-hidden bg-edge p-px md:grid-cols-4"
                           aria-label={lang === "zh" ? "事件时刻指标" : "Event-time metrics"}>
                    {[
                      [lang === "zh" ? "节点事件" : "Event", `#${evidenceCursor.event_idx}`],
                      [lang === "zh" ? "可见 K 线" : "Visible candles", String(visibleCandles.length)],
                      [lang === "zh" ? "累计成交" : "Fills to event", String(visibleFills.length)],
                      [lang === "zh" ? "当时权益" : "Equity at event", visibleCurve.at(-1)?.[1]?.toFixed(2) ?? "—"],
                    ].map(([label, value]) => (
                      <div key={label} className="bg-bg/95 p-3">
                        <div className="hud-label">{label}</div>
                        <div className="mt-1 font-mono text-sm font-semibold text-slate-100">{value}</div>
                      </div>
                    ))}
                  </section>
                ) : <SummaryCards summary={run.report.summary ?? {}} bars={run.report.bars} />}
                {sel && <AgentInsights runId={sel} />}
                <div className="panel p-2"><div className="hud-label mb-1">{t("marketFills")}</div>
                  {candleErr && (
                    <div className="mb-1 text-xs font-mono text-loom-red">
                      {t("candlesLoadFailed")}: {surfaceErrorText(candleErr, t)}
                    </div>)}
                  {/* 取满上限 = 后端在升序扫描里 break 了：这张图只画到窗口最早的
                      5000 根，而它旁边的权益曲线与下面的成交明细覆盖整段 run。 */}
                  {candles.length >= CANDLE_LIMIT && (
                    <div className="mb-1 text-xs text-loom-amber" data-testid="candles-truncated">
                      {t("candlesTruncated")}
                    </div>)}
                  <CandleChart candles={visibleCandles} fills={visibleFills} /></div>
                <div className="panel p-2"><div className="hud-label mb-1">{t("equity")}</div>
                  <EquityChart curve={visibleCurve} /></div>
                <div><div className="hud-label mb-1 px-1">{t("trades")} ({visibleFills.length})</div>
                  <TradesTable fills={visibleFills} /></div>
              </>)}
          </>
        );

  return (
    <div className="al-page al-terminal h-full overflow-auto p-3 space-y-3">
      {runEvidence}
      {/* T6：记忆与知识——刻意留在 run 证据**之外**（教训与语料是跨 run 的资产），
          于是选中的 run 没有报告、还在跑、甚至一个 run 都不存在时，也照样翻得开。
          默认折叠、展开才加载。 */}
      <MemoryWorkspace />
    </div>
  );
}
