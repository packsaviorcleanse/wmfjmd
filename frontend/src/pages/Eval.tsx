// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/pages/Eval.tsx —— Runs & Eval 区（D4-T7）
// 诚实评估套件：从一个已完成 run 出发，逐块拉后端权威评估结果并可视化。
// 保真度阶梯 / 记分卡（后端唯一评分实现）/ 基线排行榜 / 委员会消融 / 进化谱系。
//
// 数据流（字段名对齐后端 to_dict，见 lib/eval.ts）：
//  - fidelity：evalFidelity(runId, run 的 cash/fee) → LadderReport（fills+candles 重放，零 LLM）
//  - scorecard：run.report 作 train_report + 上一步 ladder → evalScorecard → Scorecard
//  - leaderboard：run.params 的 inst/bar/窗口/economics + 选中蓝图 → evalLeaderboard → Board
//  - ablation / evolve：**蓝图级实验**（run 不存蓝图，app.py:207 model_dump(exclude=blueprint)），
//    故从蓝图库选一张蓝图驱动（getBlueprint）——消融须 committee 蓝图 + offline LLM 录制
//    （T8 前会 409/422，如实显示错误，控制器 T8 录完可跑）。
//
// Round 1 审计修复：换 run 的 latest-wins 取号护栏（所有异步写入落地前校验）、
// getRun 失败内联呈现、per-request busy（互不清场）、无报告 run 的诚实空态 +
// 记分卡按钮禁用、保真度/排行榜带上 run 的真实资金与费率。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRecordingsSummary, getRun, listRuns, listBlueprints, getBlueprint, evalFidelity,
         evalScorecard, evalLeaderboard, evalAblation, evolve, getTrace, liveAuthRequiredOf } from "../lib/api";
import type { LiveCostEstimate, LiveCostRange, RecordingsSummary } from "../lib/api";
import type { LadderReport, Scorecard, Board, AblationReport, AblationScope, Genealogy,
              StoredRunRejection } from "../lib/eval";
import { ablationBlueprintOf, ablationIdentity, ablationScopeMismatch,
         storedMismatchResettable, storedRunRejectionOf, stripArmSuffix } from "../lib/eval";
import FidelityLadder from "../components/FidelityLadder";
import ScorecardPanel from "../components/ScorecardPanel";
import LeaderboardTable from "../components/LeaderboardTable";
import AblationTable from "../components/AblationTable";
import GenealogyTree from "../components/GenealogyTree";
import FirstRunGuide from "../components/FirstRunGuide";
import RunPicker, { type RunPickerItem } from "../components/RunPicker";
import { ReplayBadge } from "../components/RunProvenance";
import { runFileTag } from "../lib/backtestHistory";
import { pickDefaultRun, type RunListItem } from "../lib/demoDefaults";
import { useLang } from "../lib/i18n";
import { formatEvidenceMoment, formatTime } from "../lib/formatLocale";
import { useRuntimeMode } from "../lib/runtimeModeContext";
import { fingerprintLoom, usePublishGraphSurface, type GraphEvidenceState,
         type GraphSurfaceState } from "../lib/graphContext";
import type { TraceRow } from "../lib/insights";
import type { Loom } from "../lib/loom";

// callsLabel：仅授权握手的 422（超服务端调用上限）需要——那条 detail 除了 message 还
// 带着同一份 estimate，把被拒的**真实规模**点出来（"太多了"是多少？）。不传时行为
// 与既往逐字相同（回归锁）。
function errText(e: unknown, callsLabel?: string): string {
  const err = e as { status?: number; body?: string; message?: string };
  const body = err?.body;
  if (typeof body === "string" && body) {
    try {
      const j = JSON.parse(body);
      if (typeof j.detail === "string") return j.detail;
      const d = j.detail;
      if (callsLabel && d && typeof d === "object" && !Array.isArray(d)
          && typeof d.message === "string") {
        const parts = [d.message];
        const calls = (d.estimate as { llm_calls?: unknown } | undefined)?.llm_calls;
        if (typeof calls === "number") parts.push(`${callsLabel}: ${calls}`);
        return parts.join(" · ");
      }
      return d?.message ?? JSON.stringify(d ?? j);
    } catch { return body; }
  }
  return err?.message ?? String(e);
}

// ── 授权实时评估：报价单的呈现 ──────────────────────────────────────────────
// 一份**待签的报价单**（409）或**已签、正在烧**（authorized）的同一张估算。body 是
// 被拒的那一发的原始请求体：确认时原样重发 + authorize_live:true，绝不重新拼一个
// "差不多"的请求（重拼等于让用户为 A 签字、后端跑 B）。
type LiveAuth = {
  estimate: LiveCostEstimate;
  message: string;
  body: Record<string, unknown>;
  authorized: boolean;
  /**
   * 已授权那一发的**身份号**（authorized=false 时为 null）。
   *
   * 为什么授权跑需要一个独立于 runSeqRef 的身份：一发已经付过钱的运行，它是否还在
   * 烧、什么时候烧完，与"用户此刻选中哪个 run"毫无关系。runSeqRef 管的是**结果归属**
   * （run-a 窗口算出来的消融表绝不许画到 run-b 名下），管不了**生命周期**——换 run
   * 之后 seq 已经变了，若把"撤下提示行 / 松开 busy 槽"也挂在 seq 上，那一发就会
   * 永远显示"运行中"、按钮永远禁用。反过来，把生命周期做成无条件收尾又会让"别人的"
   * 那一发替这一发解锁。以 burn 号为准，两件事各归各管。
   */
  burn: number | null;
};

function round1(n: number): string {
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

// token 数按语言的量纲习惯缩写（zh 万 / en k·M）——**只换量纲，不换数**。
function fmtTokens(n: number, lang: "zh" | "en"): string {
  if (lang === "zh") return n >= 10_000 ? `${round1(n / 10_000)} 万` : String(Math.round(n));
  if (n >= 1_000_000) return `${round1(n / 1_000_000)}M`;
  if (n >= 1_000) return `${round1(n / 1_000)}k`;
  return String(Math.round(n));
}

// 墙钟：秒 → 分钟；上界超过 60 分钟就整条改用小时（"预计 8 ~ 190 分钟"没人读得动）。
// 单位由**上界**决定，两端同单位——两端各用各的单位是在制造错觉。
function fmtWall(r: LiveCostRange, t: (k: "unitMinutes" | "unitHours") => string): string {
  const hours = r.ceiling >= 3600;
  const div = hours ? 3600 : 60;
  return `${round1(r.floor / div)} ~ ${round1(r.ceiling / div)} ${t(hours ? "unitHours" : "unitMinutes")}`;
}

/**
 * 区块内联的授权块（不是 window.confirm：一份带区间的报价压不进一行字符串）。
 * 已授权在飞时它变成长跑提示行——同一份 estimate，同一个来源，不再问第二遍。
 */
function LiveAuthPanel({ auth, testid, busy, onConfirm, onCancel }: {
  auth: LiveAuth; testid: string; busy: boolean;
  onConfirm: () => void; onCancel: () => void;
}) {
  const { t, lang } = useLang();
  const est = auth.estimate;
  const wall = fmtWall(est.est_wall_seconds, t);
  if (auth.authorized) {
    return (
      <div data-testid={`${testid}-running`}
           className="panel p-2 text-xs text-loom-amber border-loom-amber/40">
        {t("authRunning")} {wall} —— {t("authRunningKeepOpen")}
      </div>);
  }
  const row = (label: string, value: React.ReactNode, tid: string) => (
    <tr>
      <td className="pr-3 py-0.5 text-slate-500 align-top whitespace-nowrap">{label}</td>
      <td className="py-0.5 text-slate-200" data-testid={tid}>{value}</td>
    </tr>);
  return (
    <div data-testid={testid}
         className="panel p-2 space-y-1.5 text-xs border-loom-amber/50 bg-loom-amber/5">
      <div className="font-semibold text-loom-amber">{t("liveAuthTitle")}</div>
      {/* 后端那句话原样展示——它说的是"为什么需要授权"，前端没有资格改写。 */}
      {auth.message && <div className="text-slate-400">{auth.message}</div>}
      <table className="border-collapse">
        <tbody>
          {row(t("estLlmCalls"),
               <span className="font-mono">{est.llm_calls} {t("estCallsUnit")}</span>,
               `${testid}-calls`)}
          {/* est_input_tokens === null：成本证书不完整。诚实留白，绝不拿 llm_calls
              乘一个自编的 token/call 补上——那是把"不知道"包装成"知道"。 */}
          {row(t("estInputTokens"),
               est.est_input_tokens
                 ? <span className="font-mono">
                     {fmtTokens(est.est_input_tokens.floor, lang)} ~{" "}
                     {fmtTokens(est.est_input_tokens.ceiling, lang)}
                   </span>
                 : <span className="text-loom-amber">{t("estTokensUnknown")}</span>,
               `${testid}-tokens`)}
          {row(t("estWall"), <span className="font-mono">{wall}</span>, `${testid}-wall`)}
        </tbody>
      </table>
      <div className="text-xs text-slate-500">
        {t("estBasisNote")}
        <div className="font-mono text-slate-400" data-testid={`${testid}-basis`}>
          {t("estBasis")}: {est.basis}
        </div>
      </div>
      <div className="text-loom-amber" data-testid={`${testid}-warning`}>{t("liveAuthWarning")}</div>
      <div className="flex items-center gap-2 flex-wrap">
        {/* busy 用的是本区块**同一个** busy 槽：授权重发在飞时确认键必须锁死，
            否则一次签字点两下 = 烧两份配额。 */}
        <button data-testid={`${testid}-confirm`} onClick={onConfirm} disabled={busy}
                className="px-2 py-1 text-xs rounded bg-loom-amber/20 text-loom-amber disabled:opacity-40">
          {t("liveAuthConfirm")}
        </button>
        <button data-testid={`${testid}-cancel`} onClick={onCancel}
                className="px-2 py-1 text-xs rounded bg-panel border border-edge text-slate-400">
          {t("cancel")}
        </button>
      </div>
    </div>);
}

// run 的真实资金/费率：RunIn.model_dump 落进 params 的键名是 cash/fee_rate
// （backend service.py: run_backtest(initial_cash=params["cash"],
// fee_rate=params["fee_rate"])）——评估端点的对应参数叫 initial_cash/fee_rate。
// 缺失（历史行/live 会话行）时不带 key，让后端 schema 默认值兜底（与既往一致）。
function econOf(p: Record<string, unknown> | null | undefined): Record<string, number> {
  const econ: Record<string, number> = {};
  if (p && typeof p.cash === "number") econ.initial_cash = p.cash;
  if (p && typeof p.fee_rate === "number") econ.fee_rate = p.fee_rate;
  return econ;
}

/**
 * 审计 B：一份**真的送出去了**的消融请求 → 它的产地。坐标只能取自请求体本身（而不是
 * "现在选择器里是什么"）：报价单被 409 挡下、用户改了 bpSel、再签字重发——签的那一份
 * 才是产出这张表的那一份。demo 走另一条路（服务端硬编码坐标，见 scopeOfDemoReport）。
 */
function scopeOfSentBody(body: Record<string, unknown>): AblationScope {
  const bp = body.blueprint as { id?: unknown } | undefined;
  const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);
  return {
    blueprint_id: typeof bp?.id === "string" ? stripArmSuffix(bp.id) : null,
    inst: typeof body.inst === "string" ? body.inst : null,
    bar: typeof body.bar === "string" ? body.bar : null,
    start_ms: numOrNull(body.start_ms),
    end_ms: numOrNull(body.end_ms),
    demo: false,
  };
}

/**
 * 离线 demo 预设的产地：坐标是**服务端**硬编码的（app.py 的 demo 分支用 demo_coords 的
 * 固定 committee 蓝图 + 固定 50-bar 窗），前端从没送过、也无从得知——所以只填它确实知道
 * 的两件事：报告自报的蓝图基名，以及"这是 demo"。inst/bar/窗口留 null，不编。
 */
function scopeOfDemoReport(report: AblationReport): AblationScope {
  return {
    blueprint_id: ablationBlueprintOf(report),
    inst: null, bar: null, start_ms: null, end_ms: null, demo: true,
  };
}

// ── Package 3：训练/验证配对 ────────────────────────────────────────────────
// Backtest Lab 的切分发射把 split_role/split_group 放进 POST body，后端原样落进
// run 的 params。配对要在**列表行**上找对侧段，而列表与详情给的形状不同：
//  - GET /api/runs/{id}（run_get）：params 是已解析的对象；
//  - GET /api/runs（runs_store.list 的 SELECT）：给的是未解析的 params_json 串。
// 两种都读，谁在就用谁——后端哪天把列表行也解析了，这里不用改（防御性，不猜）。
type SplitRole = "train" | "valid";
type SplitDecl = { role: SplitRole; group: string };

function paramsOfRow(row: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!row) return {};
  const parsed = row.params;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  const raw = row.params_json;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j === "object" && !Array.isArray(j)) return j as Record<string, unknown>;
    } catch {
      // 落库串坏掉：当作"这条 run 没有切分声明"，不猜、不半信半疑地配对。
    }
  }
  return {};
}

// both-or-neither（后端契约）：角色词表外的值或空组号一律视为没有声明——半个声明
// 不构成配对依据。
function splitDeclOf(p: Record<string, unknown>): SplitDecl | null {
  const role = p.split_role;
  const group = p.split_group;
  if (role !== "train" && role !== "valid") return null;
  if (typeof group !== "string" || !group.trim()) return null;
  return { role, group };
}

// 配对结果：对侧段的身份（来自列表行的 params）+ 它的落库报告与参数（来自它自己
// 的 getRun）。siblingReport=null 表示"配上了对，但对侧没有可用报告"——chip 照旧
// 显示（配对是 params 的事实），记分卡则如实退回单段口径。siblingStatus 让 chip
// 分得清"对侧还在跑"（等一会儿点刷新）与"对侧真的没有报告"（failed/interrupted）。
type Pair = {
  selfRole: SplitRole;
  siblingId: string;
  siblingRole: SplitRole;
  siblingParams: Record<string, unknown>;
  siblingReport: Record<string, unknown> | null;
  siblingStatus: string | null;
};

// 一个可折叠/带加载/错误态的评估区块壳。disabled/disabledHint：按钮在前置条件
// 不满足（run 未载入 / 无报告 / 依赖请求在飞）时禁用并给悬停说明——不许静默 no-op。
// controls：与主按钮同一行的附加控件（W3：保真度的压力滑点输入框）。
// blockRef：记分卡证据 chip 的落点（W3·E6，见 focusEvidence）。
function Block({ title, err, loading, children, onRun, runLabel, disabled, disabledHint,
                 controls, blockRef }: {
  title: string; err?: string | null; loading?: boolean;
  disabled?: boolean; disabledHint?: string;
  controls?: React.ReactNode; blockRef?: React.RefObject<HTMLElement | null>;
  children?: React.ReactNode; onRun?: () => void; runLabel?: string;
}) {
  const { t } = useLang();
  return (
    <section ref={blockRef as React.RefObject<HTMLElement>} className="space-y-1"
             aria-busy={loading || undefined}>
      {(onRun || controls) && (
        <div className="flex items-center gap-2 flex-wrap">
          {onRun && (
            <button onClick={onRun} disabled={!!loading || !!disabled}
                    title={disabled && !loading ? disabledHint : undefined}
                    className="px-2 py-1 text-xs rounded bg-loom-blue/15 text-loom-blue disabled:opacity-40">
              {loading ? t("loading") : (runLabel ?? title)}
            </button>)}
          {controls}
        </div>)}
      {err && (
        <div role="alert" className="panel p-2 text-xs text-loom-red font-mono border-loom-red/40">{err}</div>)}
      {loading && <span className="sr-only" role="status" aria-live="polite">{title}: {t("loading")}</span>}
      {children}
    </section>
  );
}

// ── W3（E3）：录制库概览 ──────────────────────────────────────────────────
// 整个"离线零配额回放"的说法都压在这个库上，而它此前在 UI 上一个字都没有：库里
// 躺着多少条、是哪几个模型录的、读的是哪个文件，全靠信。这张卡是本产品诚实内核
// 的可见化——**库不存在也是一条事实**（后端如实返回 total:0），照说不误。
function RecordingsCard() {
  const { t, lang } = useLang();
  const [data, setData] = useState<RecordingsSummary | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // 审计 B（evidence freshness）：这张卡是**挂载那一刻**的快照，而它自己的说明是现在时
  // （"里面有什么，这里就说什么"）。后端专门用行数 + 文件 stat 做缓存失效键，就是为了
  // 保证"新录进去的调用下一次请求就能看到"；而本页在这一整个会话里再也不问第二次——
  // 从这张卡上方跑一发授权实盘消融（它会写入新录制）之后，卡上的总数原地不动。
  // 一份**带读数时刻**的旧数是真话，一份不带时刻的旧数不是。
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);

  const load = useCallback((isStale?: () => boolean) => {
    setLoading(true);
    return getRecordingsSummary()
      .then((r) => {
        if (isStale?.()) return;
        setData(r);
        setErr(null);
        setFetchedAt(Date.now());
      })
      .catch((e) => { if (!isStale?.()) setErr(errText(e)); })
      .finally(() => { if (!isStale?.()) setLoading(false); });
  }, []);

  useEffect(() => {
    let alive = true;
    void load(() => !alive);
    return () => { alive = false; };
  }, [load]);

  // 模型分布按条数降序（同数按模型名稳定排序）——排行意义上的"谁录得最多"。
  const models = Object.entries(data?.by_model ?? {})
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));

  return (
    <div className="panel p-2 space-y-1 text-xs" data-testid="recordings-card">
      <div className="flex flex-wrap items-center gap-2">
        <span className="hud-label text-xs text-loom-violet">{t("recordingsTitle")}</span>
        {data && (
          <span className="font-mono text-slate-200" data-testid="recordings-total">
            {data.total} {t("recordingsUnit")}
          </span>)}
        {data?.db_path_basename && (
          <span className="font-mono text-xs text-slate-500" data-testid="recordings-db">
            {t("xpDb")} {data.db_path_basename}
          </span>)}
        {/* 读数时刻只跟着**成功的**那一次读走：重取失败时旧数与它原来的时刻一起留着
            （下面照常显示错误行），绝不给一份旧数盖一个新时间。 */}
        {fetchedAt !== null && (
          <span className="font-mono text-xs text-slate-500" data-testid="recordings-asof">
            {t("recordingsAsOf")} {formatTime(fetchedAt, lang)}
          </span>)}
        <button type="button" onClick={() => void load()} disabled={loading}
                data-testid="recordings-refresh"
                title={t("recordingsRefresh")} aria-label={t("recordingsRefresh")}
                className="ml-auto rounded border border-edge bg-bg/40 px-1.5 py-0.5
                           text-xs font-semibold text-slate-300 hover:text-slate-100
                           disabled:opacity-40">
          {t("refresh")}
        </button>
      </div>
      {loading && <div className="text-slate-500">{t("loading")}</div>}
      {err && (
        <div className="font-mono text-loom-red" data-testid="recordings-error">
          {t("recordingsFailed")}: {err}
        </div>)}
      {data && data.total === 0 && (
        <div className="text-loom-amber" data-testid="recordings-empty">{t("recordingsEmpty")}</div>)}
      {models.length > 0 && (
        <div className="flex flex-wrap gap-1" data-testid="recordings-models">
          {models.map(([model, n]) => (
            <span key={model} data-testid="recordings-model"
                  className="rounded border border-edge/70 bg-bg/35 px-1.5 py-0.5 font-mono text-xs text-slate-300">
              {model} <span className="text-loom-violet">{n}</span>
            </span>))}
        </div>)}
      <div className="text-xs leading-snug text-slate-500">{t("recordingsHint")}</div>
    </div>
  );
}

// ── W3（E6）：证据 chip → 产地区块 ────────────────────────────────────────
// 记分卡的每一枚 ✓/✗ 都有一个**产地**：谁按了哪个按钮，这条证据才会存在。
//  · fidelity_ladder → 保真度阶梯区块（那个按钮就在那儿）
//  · ablation        → 消融区块
//  · valid_window / cost_certificate / trading_activity → 选 run 那一栏：三者都
//    随**这条 run 自己的报告**（配对的验证段、编译期成本证书、成交活动）而来，
//    补齐的动作是换一条 run / 刷新拿到对侧段，而不是本页某个按钮。
// 词表外的键（后端将来加维度）落到选 run 栏：那是一切证据的起点，不是静默 no-op。
const EVIDENCE_BLOCK: Record<string, "fidelity" | "ablation"> = {
  fidelity_ladder: "fidelity", ablation: "ablation",
};

/**
 * 裁定 E·id50（option A）：与 Terminal 的 pinRunInUrl 同一裁定、同一形状，只有路由前缀
 * 不同。裁定要求两页**在同一次改动里**一起落地——只改一页会让两个并列的证据面对同一个
 * `?run=` 给出两套语义。
 *
 * 环路守卫同样不需要，理由同样是 `history.replaceState` 不派发 `hashchange`；本页的
 * hashchange 监听器只处理真实导航（地址栏、历史前进后退或跨视图深链），不会被本函数触发。
 * 但同一条警告照样成立、也照样必须留在纸面上：**若**改用 `location.hash = ...`，本页
 * 会开始派发真实的 hashchange 事件；那既会与 Terminal 那个正在监听的实例互相打岔
 * （同一个 SPA、同一个 window），也会在本页日后补上监听器的那一天当场形成反馈环。
 *
 * 同样是 replaceState 而非 pushState：不把每次挑选变成一条历史条目（详见 Terminal 侧
 * 那份文档注释里的取舍与如实记下的代价）。
 */
function pinRunInUrl(runId: string): void {
  try {
    history.replaceState(null, "", `#/eval?run=${encodeURIComponent(runId)}`);
  } catch {
    // history 不可用——深链尽力而为，静默降级（同 Terminal）。
  }
}

function dateOrDash(value: unknown, lang: "zh" | "en"): string {
  return typeof value === "number" && Number.isFinite(value)
    ? formatEvidenceMoment(value, lang) : "—";
}

function EvalEvidenceSupplement({ run, ladder, card, cardStale, ablation, lang }: {
  run: Record<string, any> | null;
  ladder: LadderReport | null;
  card: Scorecard | null;
  cardStale: boolean;
  ablation: AblationReport | null;
  lang: "zh" | "en";
}) {
  const summary = run?.report?.summary ?? {};
  const coverage = card?.evidence_coverage ?? {};
  const l0 = ladder?.levels.find((level) => level.level === "L0");
  const l3 = ladder?.levels.find((level) => level.level === "L3");
  const storedPnl = typeof summary.net_pnl === "number" ? summary.net_pnl : null;
  const matrix = [
    [lang === "zh" ? "运行报告" : "Run report", !!run?.report],
    [lang === "zh" ? "回放账" : "Replay ledger", !!summary.replay],
    [lang === "zh" ? "保真度阶梯" : "Fidelity ladder", !!ladder],
    [lang === "zh" ? "验证窗口" : "Validation window", coverage.valid_window === true],
    [lang === "zh" ? "成本证书" : "Cost certificate", coverage.cost_certificate === true],
    [lang === "zh" ? "消融证据" : "Ablation evidence", !!ablation || coverage.ablation === true],
  ] as const;
  const fmt = (value: number | null | undefined) => typeof value === "number" ? value.toFixed(2) : "—";
  return (
    <section className="grid gap-3 xl:grid-cols-[minmax(360px,.8fr)_minmax(0,1.2fr)]"
             aria-label={lang === "zh" ? "补充审计证据" : "Supplementary audit evidence"}>
      <div className="panel p-3" data-testid="eval-evidence-matrix">
        <div className="hud-label text-loom-blue">{lang === "zh" ? "证据矩阵" : "Evidence matrix"}</div>
        <div className="mt-2 divide-y divide-edge/70 border-y border-edge/70">
          {matrix.map(([label, present]) => (
            <div key={label} className="grid grid-cols-[1fr_auto] items-center gap-3 py-2 text-xs">
              <span className="text-slate-300">{label}</span>
              <span className={`font-mono font-semibold ${present ? "text-loom-green" : "text-loom-amber"}`}>
                {present ? (lang === "zh" ? "已记录" : "Recorded") : (lang === "zh" ? "待补齐" : "Missing")}
              </span>
            </div>
          ))}
        </div>
        <div className="mt-2 text-xs leading-relaxed text-slate-500">
          {cardStale
            ? (lang === "zh" ? "记分卡输入已变化；矩阵保留旧证据，但需要刷新后再提升结论置信度。" : "Scorecard inputs changed; the matrix preserves the old evidence, but confidence requires a refresh.")
            : (lang === "zh" ? "缺失项不会被推断为通过。" : "Missing evidence is never inferred as passing.")}
        </div>
      </div>
      <div className="panel overflow-hidden p-3" data-testid="eval-reproduction-diff">
        <div className="hud-label text-loom-blue">{lang === "zh" ? "原始记录 / 复现对照" : "Recorded / reproduction diff"}</div>
        <div className="mt-2 overflow-auto">
          <table className="w-full min-w-[560px] border-collapse text-left text-xs">
            <thead className="text-slate-500">
              <tr className="border-b border-edge">
                <th className="py-2 pr-3 font-normal">{lang === "zh" ? "指标" : "Metric"}</th>
                <th className="py-2 pr-3 font-normal">{lang === "zh" ? "落库记录" : "Stored"}</th>
                <th className="py-2 pr-3 font-normal">L0</th>
                <th className="py-2 pr-3 font-normal">L3</th>
                <th className="py-2 font-normal">Δ L3 − {lang === "zh" ? "记录" : "stored"}</th>
              </tr>
            </thead>
            <tbody className="font-mono text-slate-200">
              <tr className="border-b border-edge/70">
                <td className="py-2 pr-3 font-sans text-slate-400">Net PnL</td>
                <td className="py-2 pr-3">{fmt(storedPnl)}</td>
                <td className="py-2 pr-3">{fmt(l0?.net_pnl)}</td>
                <td className="py-2 pr-3">{fmt(l3?.net_pnl)}</td>
                <td className={`py-2 ${storedPnl !== null && l3 ? (l3.net_pnl - storedPnl >= 0 ? "text-loom-blue" : "text-loom-amber") : "text-slate-500"}`}>
                  {storedPnl !== null && l3 ? fmt(l3.net_pnl - storedPnl) : "—"}
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-3 font-sans text-slate-400">{lang === "zh" ? "往返成交" : "Round trips"}</td>
                <td className="py-2 pr-3">{typeof summary.num_trades === "number" ? summary.num_trades : "—"}</td>
                <td className="py-2 pr-3">{l0?.num_trades ?? "—"}</td>
                <td className="py-2 pr-3">{l3?.num_trades ?? "—"}</td>
                <td className="py-2 text-slate-500">—</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-slate-500">
          {lang === "zh"
            ? "L0 是最乐观的收盘价复现，L3 包含费用与压力滑点；差异用于暴露成交假设，不代表未来表现。"
            : "L0 is the most optimistic close-fill replay; L3 adds fees and stress slippage. The diff exposes execution assumptions and is not a forecast."}
        </p>
      </div>
    </section>
  );
}

function TrustVerdict({ run, runId, ladder, card, cardStale, lang }: {
  run: Record<string, any> | null;
  runId: string | null;
  ladder: LadderReport | null;
  card: Scorecard | null;
  cardStale: boolean;
  lang: "zh" | "en";
}) {
  const l3 = ladder?.levels.find((level) => level.level === "L3");
  const coverage = typeof card?.evidence_coverage?.ratio === "number"
    ? card.evidence_coverage.ratio as number : null;
  const tradingActivity = card?.evidence_coverage?.trading_activity;
  const hasRoundTripEvidence = !!l3 && l3.num_trades > 0 && tradingActivity !== false;
  const params = run?.params ?? {};
  const hasReplayReceipt = !!run?.report?.summary?.replay;
  let tone = "is-pending";
  let title = lang === "zh" ? "结论尚未形成" : "Verdict not yet formed";
  let body = lang === "zh"
    ? "先完成保真度阶梯，再依据记录下来的假设判断。"
    : "Complete the fidelity ladder before judging the recorded assumptions.";
  if (!run?.report) {
    body = lang === "zh" ? "这次运行没有可供审计的报告。" : "This run has no report available for audit.";
  } else if (l3 && !hasRoundTripEvidence) {
    title = lang === "zh" ? "交易证据不足，无法形成结论" : "Insufficient trading evidence to form a verdict";
    body = lang === "zh"
      ? "L3 没有完整往返交易；零交易就是零表现证据，不能据此判断为正面、负面或通过。"
      : "L3 contains no completed round trips. Zero trades are zero performance evidence, so this run cannot be judged positive, negative, or passing.";
  } else if (l3 && l3.net_pnl < 0) {
    tone = "is-caution";
    title = lang === "zh" ? "当前现实成交假设下未能保持" : "Does not hold under the current realistic-fill assumptions";
    body = lang === "zh" ? "L3 压力回放为负；这只描述本次历史窗口。" : "The L3 stress replay is negative; this describes this historical window only.";
  } else if (l3 && l3.net_pnl === 0) {
    title = lang === "zh" ? "当前假设下没有可衡量的正负结果" : "No measurable positive or negative result under current assumptions";
    body = lang === "zh"
      ? "L3 净结果为零；保留这份回放作为证据，但不把它解释为正面结论或通过。"
      : "The L3 net result is zero. Keep the replay as evidence, but do not interpret it as a positive verdict or a pass.";
  } else if (l3 && (coverage === null || coverage < 0.75 || cardStale)) {
    tone = "is-qualified";
    title = lang === "zh" ? "当前假设下为正，但证据尚不完整" : "Positive under current assumptions, with incomplete evidence";
    body = lang === "zh" ? "需要补齐或刷新证据后，才能提高结论可信度。" : "Complete or refresh the evidence before increasing confidence in the conclusion.";
  } else if (l3) {
    tone = "is-ready";
    title = lang === "zh" ? "通过已测试假设，但不是未来预测" : "Holds under tested assumptions; not a forecast";
    body = lang === "zh" ? "结论仅绑定本次回放、参数与证据覆盖。" : "This verdict is bound to this replay, its parameters, and evidence coverage.";
  }

  return (
    <section className="panel al-eval-verdict">
      <div className={`al-trust-verdict ${tone}`}>
        <div className="hud-label">{lang === "zh" ? "可信结论" : "Trust verdict"}</div>
        <h2>{title}</h2>
        <p>{body}</p>
        {l3 && <div className="al-verdict-metric"><small>L3 net PnL</small><strong>{l3.net_pnl.toFixed(2)}</strong></div>}
      </div>
      <div className="al-reproduction-receipt">
        <div className="hud-label">{lang === "zh" ? "复现凭条" : "Reproduction receipt"}</div>
        <dl>
          <div><dt>Run</dt><dd>{runId ? runFileTag(runId) : "—"}</dd></div>
          <div><dt>{lang === "zh" ? "蓝图" : "Blueprint"}</dt><dd>{run?.blueprint_id ?? "—"}</dd></div>
          <div><dt>{lang === "zh" ? "市场" : "Market"}</dt><dd>{params.inst ?? "—"} · {params.bar ?? "—"}</dd></div>
          <div><dt>{lang === "zh" ? "窗口" : "Window"}</dt><dd>{dateOrDash(params.start_ms, lang)} → {dateOrDash(params.end_ms, lang)}</dd></div>
          <div><dt>{lang === "zh" ? "成本假设" : "Cost assumptions"}</dt><dd>{params.fee_rate ?? "—"} / {params.slippage_bps ?? "—"} bps</dd></div>
          <div><dt>{lang === "zh" ? "证据覆盖" : "Evidence coverage"}</dt><dd>{coverage === null ? "—" : `${Math.round(coverage * 100)}%`}{cardStale ? (lang === "zh" ? " · 待刷新" : " · stale") : ""}</dd></div>
          <div><dt>{lang === "zh" ? "回放账" : "Replay ledger"}</dt><dd>{hasReplayReceipt ? (lang === "zh" ? "已记录" : "Recorded") : (lang === "zh" ? "未提供" : "Not provided")}</dd></div>
        </dl>
        {runId && <a href={`#/terminal?run=${runId}`}>{lang === "zh" ? "打开逐事件证据" : "Open event-by-event evidence"} →</a>}
      </div>
    </section>
  );
}

export default function Eval() {
  const { t, lang } = useLang();
  // 授权握手要消费**头部切换器的**当前模式：翻到 offline 之后，那张按 live 口径开出
  // 的报价单连成立前提都没了（见下方 effect）。页面一律消费 context，不自拉 status。
  const { llmMode } = useRuntimeMode();
  const [runs, setRuns] = useState<Record<string, any>[]>([]);
  // 列表三态：加载中 / API 失败 / 真空——"先跑一个回测"只在真空态说（不谎报）。
  const [runsState, setRunsState] = useState<"loading" | "error" | "ready">("loading");
  const [sel, setSel] = useState<string | null>(null);
  // F6：Backtest Lab 的"在测谎仪打开此 run"深链——?run= 按 Terminal 的同一条纪律
  // 校验：不在列表里的 id 绝不静默采用（否则 RunPicker 谎报选中、getRun 404 无人接），
  // 如实提示后回退到默认选择。
  const [hashNotFound, setHashNotFound] = useState<string | null>(null);
  const [run, setRun] = useState<Record<string, any> | null>(null);
  const [runErr, setRunErr] = useState<string | null>(null);
  const [traceRows, setTraceRows] = useState<TraceRow[]>([]);
  const [traceEvidenceState, setTraceEvidenceState] = useState<GraphEvidenceState>("none");
  const [graphFocusNodeId, setGraphFocusNodeId] = useState<string | null>(() =>
    new URLSearchParams(location.hash.split("?")[1] ?? "").get("node"));
  // Package 3：选中 run 的训练/验证配对（无配对 = null，此时全页行为与既往逐字相同）。
  const [pair, setPair] = useState<Pair | null>(null);
  // runs 的 ref 镜像：配对要在换 run 的 effect（依赖只有 [sel]）里查列表行——读
  // state 会被 exhaustive-deps 逼进依赖数组，而把 runs 加进去会让整个换 run 流程
  // （清场 + getRun + 自动跑阶梯）在列表刷新时无谓重来一遍。
  const runsRef = useRef<Record<string, any>[]>([]);

  const [ladder, setLadder] = useState<LadderReport | null>(null);
  const [ladderErr, setLadderErr] = useState<string | null>(null);
  // W3（E8）：L3 的压力滑点（EvalFidelityIn.slippage_bps，后端默认 5.0）——此前
  // 前端从不发送，于是屏上那根 L3 柱子的假设无人知晓、也无从调。
  //  · slipInput 是输入框的原始串（受控输入不许被 Number() 吃掉中间态如 "" / "0."）；
  //  · slipRef 只跟踪**最后一个合法值**：换 run 的 effect 依赖只有 [sel, reloadTick]，
  //    读 state 会被 exhaustive-deps 逼进依赖数组，让敲一个字符就重跑整条换 run 流程；
  //  · ladderBps 记的是**产出屏上这份阶梯的那个数**（不是输入框此刻的数）——阶梯的
  //    自述必须与它自己被算出来时的假设一致，否则表头就在替一份旧结果撒谎。
  const [slipInput, setSlipInput] = useState("5");
  const slipRef = useRef(5);
  const [ladderBps, setLadderBps] = useState<number | null>(null);
  const slipNum = Number(slipInput);
  const slipValid = slipInput.trim() !== "" && Number.isFinite(slipNum) && slipNum >= 0;
  const [card, setCard] = useState<Scorecard | null>(null);
  const [cardErr, setCardErr] = useState<string | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [boardErr, setBoardErr] = useState<string | null>(null);
  // ── 审计 B（derived-state staleness）：派生面板的输入身份 ──────────────────
  // card 与 board 都是**快照**：算完之后它们的输入还能各自改变（重跑阶梯换了压力滑点、
  // 又跑了一份别的消融、换了上榜蓝图），而屏上的综合分/榜单不会重算，此前也一个字都不
  // 说。本页的立场是"绝不删用户的证据，只加标注"，所以这里存的是**建它时的输入身份**，
  // 渲染时与当前值比一比，不同就在面板上加一条琥珀条——数字全部留在屏上。
  const [cardInputs, setCardInputs] = useState<
    { ladderBps: number | null; ablationTag: string | null; runId: string | null } | null>(null);
  const [boardInputs, setBoardInputs] = useState<{ bpSel: string } | null>(null);
  // 这一榜**实际请求的**窗口（不是"应该"请求的窗口）——两端都缺时后端跑的是全量数据集，
  // 而屏上的文案说的是"同窗对比"。榜自己要把这件事说出来（见 LeaderboardTable）。
  const [boardWindow, setBoardWindow] = useState<
    { inst: string; bar: string; start_ms: number | null; end_ms: number | null } | null>(null);
  // 裁定 E·id42：后端拒收那条"已落库 run"行的理由（422/409/404 的结构化载荷）。
  // 这**不是**一次失败，是一次诚实的拒绝——所以它不走红色错误行，而是自己一块琥珀面板，
  // 把差异逐项列出来并给出真能走通的下一步（见 renderStoredRejection）。
  const [boardStoredRejection, setBoardStoredRejection] = useState<StoredRunRejection | null>(null);
  const [ablation, setAblation] = useState<AblationReport | null>(null);
  // 审计 B（evidence provenance）：消融报告的载荷里没有任何坐标（arms + guardrail_value
  // 而已），而写这个槽的有三条路——用户选的 bpSel × 选中 run 的窗口、授权重发的那一份、
  // 以及服务端硬用固定 demo 坐标的离线预设。产地由**发请求的这一方**记下来，否则屏上
  // 那张表（与被它翻成 ✓ 的记分卡证据格）就是一份无从归属的护栏数字。
  const [ablationScope, setAblationScope] = useState<AblationScope | null>(null);
  // 裁定 D·id67：屏上这份消融报告是不是一次**已授权的实时燃烧**换来的。三条写 ablation
  // 的路里只有 confirmAblationAuth 那一条是（另两条：未授权的常规请求——它要么零 LLM
  // 要么会被 409 挡下并不写结果槽；以及服务端固定坐标的离线 demo，零配额）。
  // 这个判据只决定"要不要在点开臂 run 之前把代价说出来"，不参与任何数字。
  const [ablationBurned, setAblationBurned] = useState(false);
  const [ablErr, setAblErr] = useState<string | null>(null);
  const [genealogy, setGenealogy] = useState<Genealogy | null>(null);
  const [evoErr, setEvoErr] = useState<string | null>(null);
  // 授权握手的报价单：每个重型区块各一张（消融 / 进化互不相干，一张共用的会让
  // 用户为消融签的字落到进化头上）。null = 没有待签也没有在飞的授权运行。
  const [ablAuth, setAblAuth] = useState<LiveAuth | null>(null);
  const [evoAuth, setEvoAuth] = useState<LiveAuth | null>(null);
  // 授权跑的取号器 + 「哪个 busy 槽正被一发真金白银的运行占着」的登记簿。
  // 用 ref 而非 state：换 run 的清场 effect 依赖只有 [sel]，读 state 会被
  // exhaustive-deps 逼进依赖数组，把整个换 run 流程（清场 + getRun + 配对 + 阶梯）
  // 变成每次燃烧状态变化都重跑一遍。
  const burnSeqRef = useRef(0);
  const burningRef = useRef<Record<string, number>>({});
  // 审计 B（burn lifecycle vs attribution）：一发**已付费**的授权运行，在它烧完之前用户
  // 换了 run——.finally 照 burn 号收尾（提示行撤下、busy 槽释放，这两件事是对的），而
  // .then/.catch 都在 runSeqRef 的归属闸门前掉头返回：于是那一发既不画表、也不报错、
  // 屏上一个字都没有。归属闸门必须留着（run-a 的表绝不许画在 run-b 名下），但"结局"是
  // 与归属无关的一件事——它挂在 burn 号上，说明它当时是**为哪条 run**报的价。
  const [burnOutcome, setBurnOutcome] = useState<
    { burn: number; runId: string | null; kind: "ok" | "err"; detail?: string } | null>(null);
  // per-request busy：每种请求各占一个槽——单一 busy 字符串会让先完成的请求把
  // 别人的在飞状态清掉（按钮撒谎复活、可双击重发重型端点）。
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const markBusy = (kind: string, on: boolean) =>
    setBusy((prev) => ({ ...prev, [kind]: on }));
  // Latest-wins 取号（Backtest refreshSeq 同族纪律）：每次换 run ++，所有异步
  // 写入（effect 的 getRun/evalFidelity + 各按钮 handler）落地前校验"仍是最新
  // 号"，被超越的整体放弃——A 的迟到响应绝不画在 B 名下。
  const runSeqRef = useRef(0);
  // FOLD 6：手动刷新——本页此前只在挂载时拉过一次运行列表，而最可能的首次使用流程
  // （发一对 → 训练段先完成 → 立刻来评估）里验证段还在跑：那条 run 的"无落库报告"
  // 会永久停在屏幕上，除非重开整页。reloadTick 参与换 run 的 effect 依赖：+1 就让
  // 同一个 sel 重走一遍（新取号 → getRun + 配对 + 阶梯），刷新因此天然遵守
  // runSeqRef 纪律，而不是另开一条会与换 run 抢写的旁路。
  const [reloadTick, setReloadTick] = useState(0);
  const [runsBusy, setRunsBusy] = useState(false);
  const [runsRefreshErr, setRunsRefreshErr] = useState<string | null>(null);
  // 蓝图库（排行榜上榜 + 消融/进化用——后两者是蓝图级实验，run 不带蓝图）。
  const [gallery, setGallery] = useState<{ id: string; name: string }[]>([]);
  const [bpSel, setBpSel] = useState<string>("");
  // W3（E6）：记分卡证据 chip 的三个落点。
  const runBlockRef = useRef<HTMLDivElement>(null);
  const fidelityRef = useRef<HTMLElement>(null);
  const ablationRef = useRef<HTMLElement>(null);
  const focusEvidence = (key: string) => {
    const where = EVIDENCE_BLOCK[key];
    const el: HTMLElement | null = where === "fidelity" ? fidelityRef.current
      : where === "ablation" ? ablationRef.current
        : runBlockRef.current;
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // 首取那一条路（挂载 + 重试共用）——与 Terminal 的 loadRuns 同构（审计 C 在那边落地
  // 的同一件事）：重试必须走**同一条**校验纪律（?run= 校验 + 默认选择），否则重试之后的
  // 深链行为会和刚进页面时不一样。刻意不做成 refreshRuns 的别名：那一支保留用户已有的
  // 选择，这一支重新决定它。
  const loadRuns = useCallback(() => listRuns().then((rs) => {
    setRuns(rs);
    runsRef.current = rs;
    setRunsState("ready");
      // 默认选 run：优先最新 completed；没有就退到最新"带报告"状态的行
      // （stopped/halted 同样可评——后端保真度闸门看 report_json 不看状态）；
      // 全无可评行才落到 runs[0]，此时下方区块会如实说明无报告，不再隐身。
      // 注：/api/runs 不带 report 字段，只能按状态词表判断（demoDefaults 笔记）。
    const completedFirst = (rs as RunListItem[])
      .find((r) => r.status === "completed")?.run_id;
    // F6：深链优先——但只在它真的存在于列表里时（同 Terminal.tsx 的校验）。
    const fromHash = new URLSearchParams(location.hash.split("?")[1] ?? "").get("run");
    const hashValid = fromHash != null && rs.some((r) => r.run_id === fromHash);
    // 每次都重下判定（不是"只置不清"，同 Terminal 的 loadRuns）：重试成功后那个 id 可能
    // 已经在列表里了（首取恰好撞上后端还没起来），此时我们**真的**聚焦了它，banner 那句
    // "已回退到默认选择"就成了假话。没有 ?run= 的导航一律不碰这个状态。
    if (fromHash) setHashNotFound(hashValid ? null : fromHash);
    setSel(hashValid ? fromHash : (completedFirst ?? pickDefaultRun(rs as RunListItem[])));
  }), []);

  useEffect(() => {
    loadRuns().catch(() => setRunsState("error"));
    // 不自动预选蓝图：蓝图上榜/消融/进化都是显式 opt-in——默认 bpSel=""（仅基线）。
    // 教训（review blocking）：自动预选 bps[0]（常是 LLM 委员会蓝图）会让排行榜
    // 默认一点就 offline replay-miss / live 409，把三条零 LLM 基线一起葬送。
    listBlueprints().then(setGallery).catch(() => {});
  }, [loadRuns]);

  // App 会在 #/eval?run=A -> #/eval?run=B 时复用同一个 Eval 实例。
  // 挂载时读取一次 hash 不够：地址已经点名 B，页面却仍展示 A，会让后续证据审计
  // 全部挂在错误的 run 名下。与 Terminal 使用同一套存在性校验；replaceState 写入
  // 当前选择不会派发 hashchange，因此不会形成回路。
  useEffect(() => {
    if (runsState !== "ready") return;
    const onHashChange = () => {
      if (!location.hash.startsWith("#/eval")) return;
      const params = new URLSearchParams(location.hash.split("?")[1] ?? "");
      const fromHash = params.get("run");
      if (!fromHash) return;
      if (!runs.some((row) => row.run_id === fromHash)) {
        setHashNotFound(fromHash);
        return;
      }
      setHashNotFound(null);
      setGraphFocusNodeId(params.get("node"));
      setSel((previous) => previous === fromHash ? previous : fromHash);
    };
    addEventListener("hashchange", onHashChange);
    return () => removeEventListener("hashchange", onHashChange);
  }, [runs, runsState]);

  // 审计 B（error recovery，与 Terminal 的 retryRuns 同构）：本页此前在首取失败与真空这
  // 两态直接 return 一屏死文字——而这两态恰恰是唯一没有别的出路的地方（挂载那一发没有
  // 重试，刷新键住在 ready 那一支的 DOM 里，压根还没渲染）。重试重走 loadRuns（含深链
  // 校验与默认选择）；loading 态刻意什么控件都不挂——那会造出一个与挂载请求赛跑、且
  // 永远走不出 loading 的按钮。ready 态的 refreshRuns 语义一字不动。
  const retryRuns = () => {
    if (runsBusy) return;
    setRunsBusy(true);
    setRunsState("loading");
    loadRuns()
      .catch(() => setRunsState("error"))
      .finally(() => setRunsBusy(false));
  };

  // 换 run：取新号 + 清空全部派生结果，拉 run 详情，自动跑保真度阶梯（零 LLM）。
  useEffect(() => {
    if (!sel) return;
    const seq = ++runSeqRef.current;
    setRun(null); setRunErr(null);
    setPair(null);
    setLadder(null); setLadderBps(null);
    setCard(null); setBoard(null); setAblation(null); setGenealogy(null);
    setLadderErr(null); setCardErr(null); setBoardErr(null); setAblErr(null); setEvoErr(null);
    // 结果槽清了，描述它们的伴随事实也必须一起清——否则新 run 会继承上一条 run 的
    // 消融产地/输入身份，那正是"陈旧标注"本身。
    setAblationScope(null); setAblationBurned(false);
    setCardInputs(null); setBoardInputs(null); setBoardWindow(null);
    // 报价单是**按上一个 run 的窗口**开的（inst/bar/start_ms/end_ms 都在 body 里）——
    // 换 run 之后它报的价与屏幕上的选择已经无关，留着等于让用户为别的窗口签字。
    // 但**已授权、正在烧真配额**的那一发不动：换 run 不是取消键，后端不会因为用户
    // 在下拉框里点了一下就停手。抹掉提示行 = 一场几分钟到几小时的付费运行变得完全
    // 无迹可循——与翻模式那条纪律逐字同构（见 llmMode effect），理由更重。
    setAblAuth((p) => (p && p.authorized ? p : null));
    setEvoAuth((p) => (p && p.authorized ? p : null));
    // 清 run 域的 busy，但**保留 demo 槽**：demo 是固定坐标、与 run 无关的请求，
    // 换 run 不许把它的在飞状态清掉——否则 demo 按钮换个 run 就复活、可双击重发
    // （review FOLD 2）。demo 槽只由它自己的 .finally 释放。
    setBusy((prev) => {
      const kept: Record<string, boolean> = {};
      if (prev.ablationDemo) kept.ablationDemo = true;
      if (prev.evolveDemo) kept.evolveDemo = true;
      // 同理保留**正在燃烧的授权跑**的槽：松开它，按钮就会撒谎复活，再点一次 =
      // 再烧一份真配额（而屏幕上没有任何东西说"上一发还在跑"）。槽由那一发自己的
      // 收尾（burn 号为准）释放，与 demo 槽同一条纪律。
      if (burningRef.current.ablation) kept.ablation = true;
      if (burningRef.current.evolve) kept.evolve = true;
      return kept;
    });
    getRun(sel).then((r) => {
      if (runSeqRef.current !== seq) return;
      setRun(r);
      // —— Package 3：配对（train ↔ valid）——
      // 选中 run 的 params 带了 split_group 就去已拉到的列表里找同组、异角色的那条；
      // 找到了再单独 getRun 它一次拿报告（列表行不带 report_json，架构笔记）。所有
      // 异步写入沿用同一张 runSeqRef 票据：换 run 之后迟到的对侧响应整体放弃——绝不
      // 把 A 的配对挂到 B 名下（那会让记分卡拿一段无关窗口冒充验证证据）。
      const self = splitDeclOf((r.params ?? {}) as Record<string, unknown>);
      if (self) {
        let siblingRow: Record<string, any> | undefined;
        let siblingDecl: SplitDecl | null = null;
        for (const row of runsRef.current) {
          if (row.run_id === sel) continue;
          const decl = splitDeclOf(paramsOfRow(row));
          if (decl && decl.group === self.group && decl.role !== self.role) {
            siblingRow = row;
            siblingDecl = decl;
            break;
          }
        }
        if (siblingRow && siblingDecl) {
          const sid = String(siblingRow.run_id);
          setPair({ selfRole: self.role, siblingId: sid, siblingRole: siblingDecl.role,
                    siblingParams: paramsOfRow(siblingRow), siblingReport: null,
                    siblingStatus: (siblingRow.status as string | undefined) ?? null });
          getRun(sid).then((sr) => {
            if (runSeqRef.current !== seq) return;
            setPair((prev) => (prev && prev.siblingId === sid
              ? { ...prev,
                  // getRun 的 params 是解析好的对象——优先它，列表行的解析只是兜底。
                  siblingParams: (sr.params as Record<string, unknown> | undefined)
                    ?? prev.siblingParams,
                  siblingReport: (sr.report as Record<string, unknown> | undefined) ?? null,
                  siblingStatus: (sr.status as string | undefined) ?? prev.siblingStatus }
              : prev));
          }).catch(() => {
            // 对侧详情拉不到：配对事实不变（chip 照旧、如实标注无报告），记分卡退回
            // 单段口径——不伪造一个验证窗。
          });
        }
      }
      // 保真度阶梯只要求有一份落库 report——halted/stopped 的 run 同样可评（后端
      // 已放开 completed 状态门槛）；无 report 的 run 由区块如实说明（不再隐身）。
      if (r.report) {
        markBusy("fidelity", true);
        // 用 run 自己的 cash/fee_rate 重放：阶梯的 L1（next-bar open）== PaperBroker
        // 契约只有在资金与费率跟 run 完全一致时才成立——拿默认 10k/0.0005 重放
        // 别人的 1k/0.001 成交序列，等于测谎仪自己先说谎（dd% 错 10 倍、费打半价）。
        // W3：压力滑点一并送上（此前从不发送，L3 的假设无人知晓）。
        const bps = slipRef.current;
        evalFidelity(sel, { ...econOf(r.params), slippage_bps: bps })
          .then((l) => {
            if (runSeqRef.current !== seq) return;
            setLadder(l);
            setLadderBps(bps);
          })
          .catch((e) => { if (runSeqRef.current === seq) setLadderErr(errText(e)); })
          .finally(() => { if (runSeqRef.current === seq) markBusy("fidelity", false); });
      }
    }).catch((e) => { if (runSeqRef.current === seq) setRunErr(errText(e)); });
    // reloadTick：刷新按钮重放同一次选择（见其声明处的说明）。
  }, [sel, reloadTick]);

  useEffect(() => {
    if (!sel) {
      setTraceRows([]);
      setTraceEvidenceState("none");
      return;
    }
    let alive = true;
    setTraceRows([]);
    setTraceEvidenceState("loading");
    getTrace(sel, undefined, undefined, 2_000)
      .then((rows) => {
        if (!alive) return;
        const next = rows as TraceRow[];
        setTraceRows(next);
        setTraceEvidenceState(next.length >= 2_000 ? "partial" : "complete");
      })
      .catch(() => {
        if (!alive) return;
        setTraceRows([]);
        setTraceEvidenceState("error");
      });
    return () => { alive = false; };
  }, [sel, reloadTick]);

  // 头部切换器翻模式 → 待签的报价单整体作废：它是按翻之前那套模式（live 真调用）
  // 算出来的，翻到 offline 之后连"需要授权"这个前提都没了。**已授权、正在燃烧配额
  // 的那一发不动**——它是真在跑（后端不会因为前端翻了个开关就停手），把长跑提示行
  // 抹掉才是撒谎。首帧不清（prev 与当前相同时直接返回），避免 null→live 的启动期
  // 取值被当成一次"翻转"。
  const prevModeRef = useRef(llmMode);
  useEffect(() => {
    if (prevModeRef.current === llmMode) return;
    prevModeRef.current = llmMode;
    // 与换 run 的清场逐字同构（那边多一步：还要留住 busy 槽）。
    setAblAuth((p) => (p && p.authorized ? p : null));
    setEvoAuth((p) => (p && p.authorized ? p : null));
  }, [llmMode]);

  // FOLD 6：重拉运行列表。选中项还在就**原样保留**（刷新是为了拿到新状态/新行，不是
  // 重置用户的选择），并 bump reloadTick 让选中 run 的详情、配对与阶梯一起重读；
  // 选中项已被清理才回落到默认选择（那是一次正当的换 run，effect 自会取新号）。
  // 失败不清空既有列表、不把整页换成错误屏——只在选择器旁给一行内联说明。
  const refreshRuns = () => {
    if (runsBusy) return;
    setRunsBusy(true);
    setRunsRefreshErr(null);
    listRuns().then((rs) => {
      setRuns(rs);
      // ref 同步写在 setSel/setReloadTick 之前：effect 重跑时配对读的必须是新行。
      runsRef.current = rs;
      if (sel && rs.some((r) => r.run_id === sel)) {
        setReloadTick((n) => n + 1);
      } else {
        const completedFirst = (rs as RunListItem[]).find((r) => r.status === "completed")?.run_id;
        setSel(rs.length ? (completedFirst ?? pickDefaultRun(rs as RunListItem[])) : null);
      }
    }).catch((e) => setRunsRefreshErr(errText(e)))
      .finally(() => setRunsBusy(false));
  };

  const params = (run?.params ?? {}) as Record<string, unknown>;
  const inst = (params.inst as string) ?? "BTC-USDT-SWAP";
  const bar = (params.bar as string) ?? "1m";
  // 审计 B（dead feature for its default input）：这条 run 到底有没有一段能切的窗口。
  // 进化的 train/valid 窗全从它导出——没有它，这一发 100% 会被后端拒（见 runEvolve），
  // 而**实盘会话恰恰没有窗口**（LiveParams.to_dict 只有 inst/bar/cash/fee_rate/mode），
  // 且它以 completed 落库、常常正是本页的默认选择：于是这个功能对它自己的默认输入是死的。
  // 一个判据同时喂给按钮的禁用、提示文案与 runEvolve 的保险丝——三处不许各算一遍。
  const runWindow = (() => {
    const s = Number(params.start_ms ?? NaN);
    const e = Number(params.end_ms ?? NaN);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
    return { start: s, end: e, mid: s + Math.floor((e - s) * 0.7) };
  })();

  // ── Package 3 review folds：配对 chip 要说的三件事 ──
  // FOLD 4：**验证段那一份**报告的 warmup_warning（不管它是自己还是对侧）——验证段
  // 自含预热，预热不足时它的表现天然偏差，评分（generalization/valid_performance）
  // 因此偏保守。这件事在按下记分卡**之前**就该说，而不是让用户对着一个低分猜原因。
  const validSegReport = pair
    ? (pair.selfRole === "valid"
        ? (run?.report as Record<string, unknown> | undefined) ?? null
        : pair.siblingReport)
    : null;
  const validSegWarmupShort =
    !!(validSegReport as { warmup_warning?: boolean } | null)?.warmup_warning;
  // FOLD 6：对侧还在跑 ≠ 对侧没有报告——前者等一会儿点刷新就有了。
  const siblingStillRunning = pair?.siblingStatus === "running";
  // chip 的说明句：有对侧报告 → 解封说明；对侧在跑 → 叫用户回来刷新；
  // FOLD 5：选中的是验证段而**训练段**没有报告 → 退回单段评分时必须点明"本段是验证
  // 窗，别把这个分当样本内读"（此前那句 pairNoSiblingReport 会把样本外数据说成
  // 样本内，正好说反）。
  const pairNote = pair === null ? null
    : pair.siblingReport ? t("pairHint")
      : siblingStillRunning ? t("pairSiblingRunning")
        : pair.selfRole === "valid" ? t("pairNoTrainReport")
          : t("pairNoSiblingReport");

  // W3（E8）：按当前压力滑点重跑阶梯。与换 run 的自动那一发共用同一条取号纪律
  // （runSeqRef）与同一个 busy 槽——换 run 之后迟到的这一发不许画在新 run 名下。
  const rerunFidelity = () => {
    if (!sel || !run?.report || !slipValid || busy.fidelity) return;
    const seq = runSeqRef.current;
    const bps = slipNum;
    slipRef.current = bps;
    markBusy("fidelity", true); setLadderErr(null);
    evalFidelity(sel, { ...econOf(run.params), slippage_bps: bps })
      .then((l) => {
        if (runSeqRef.current !== seq) return;
        setLadder(l);
        setLadderBps(bps);
      })
      .catch((e) => { if (runSeqRef.current === seq) setLadderErr(errText(e)); })
      .finally(() => { if (runSeqRef.current === seq) markBusy("fidelity", false); });
  };

  const buildScorecard = () => {
    if (!run?.report) return;   // 按钮已禁用；保险丝
    const seq = runSeqRef.current;
    markBusy("scorecard", true); setCardErr(null);
    // train_report = 训练段报告（BacktestReport 形状：summary+certificate+equity_curve）；
    // ladder 为可选证据碎片。评分数学只在后端一份（防口径漂移）。
    //
    // Package 3——角色不许弄反：后端 scorecard(train_report, valid_report) 用 train 算
    // 样本内表现、用 valid 算 valid_performance 与 generalization。所以：
    //   选中训练段 → 自己作 train_report，对侧（验证段）作 valid_report；
    //   选中验证段 → **对侧（训练段）作 train_report，自己作 valid_report**。
    // 交换两者等于把泛化算反（把样本内当样本外），比不带 valid_report 更坏。
    // 对侧报告缺失（getRun 失败 / 那条 run 无落库报告）时退回既往单段口径：自己作
    // train_report、不带 valid_report——综合分仍被封顶并标 in_sample_only，那是诚实
    // 的"缺证据"，不是伪造证据。
    const paired = pair?.siblingReport ? pair : null;
    const trainReport = paired && paired.selfRole === "valid" ? paired.siblingReport : run.report;
    const validReport = paired
      ? (paired.selfRole === "valid" ? run.report : paired.siblingReport)
      : null;
    // W1：把本页**已经算出来的**消融证据一并送进记分卡。EvalScorecardIn.ablation
    // 原样接收 AblationReport（scorecard.py 逐字嵌入卡里、并把 evidence_coverage
    // 的 ablation 勾翻 ✓：`ablation is not None`），所以整份 report 直接传，不拆子字段。
    // 无消融（本页未跑 / 换 run 已清）时 spread 一个空对象 = 什么都不加，body 与既往
    // 逐字相同（回归锁）。消融是选中 run 无关的**蓝图级**证据，配对与否都照带。
    evalScorecard({
      train_report: trainReport,
      ...(validReport ? { valid_report: validReport } : {}),
      ...(ablation ? { ablation } : {}),
      ladder: ladder ?? undefined,
    })
      .then((c) => {
        if (runSeqRef.current !== seq) return;
        setCard(c);
        // 审计 B：把**建这张卡时**的三个输入身份一起定格——压力滑点档（产出屏上这份
        // 阶梯的那个数）、被带进来的那份消融（含产地）、被评分的那条 run。渲染时与当前
        // 值比一比就知道这张卡还描不描述现在的输入。
        setCardInputs({
          ladderBps, ablationTag: ablationIdentity(ablation, ablationScope), runId: sel,
        });
      })
      .catch((e) => { if (runSeqRef.current === seq) setCardErr(errText(e)); })
      .finally(() => { if (runSeqRef.current === seq) markBusy("scorecard", false); });
  };

  /**
   * `opts.withStored`：这一发要不要把选中 run 自己那份落库报告作为一行请上榜
   * （默认要——那正是裁定 E·id42 的目的）。后端拒收之后用户可以选"不带这一行重跑"，
   * 那一条路走的就是 false。
   * `opts.coords`：照后端交回来的 `stored` 值重发（"把坐标调回该 run 自己的"）。
   */
  const runLeaderboard = (opts?: {
    withStored?: boolean;
    coords?: Partial<Record<"inst" | "bar" | "start_ms" | "end_ms" | "cash" | "fee_rate", unknown>>;
  }) => {
    if (!run) return;   // 按钮已禁用；同窗对比必须有 run 的真实坐标
    const withStored = opts?.withStored !== false;
    const seq = runSeqRef.current;
    markBusy("leaderboard", true); setBoardErr(null); setBoardStoredRejection(null);
    // 审计 B（asymmetry repair）：本页每个 handler 都在开跑前把自己的结果槽清空
    // （setAblation(null) / setGenealogy(null)），只有这一个没有——于是第二次请求失败时，
    // 第一榜还留在屏上，顶着 Block 壳画出的那行红字：一份旧结果冒充这次请求的结果。
    setBoard(null); setBoardInputs(null); setBoardWindow(null);
    // Package 3：配对时把**验证段自己的窗口**一并送上（EvalLeaderboardIn 的
    // valid_start_ms/valid_end_ms 早已支持，只是此前无人喂）——排行榜据此算
    // generalization_gap、摘掉 in_sample_only。
    //
    // 两个窗口必须各归其主，**与 buildScorecard 的交换完全同构**（blocking 修复）：
    // 选中的是验证段时（而它正是默认选择——验证段后发、列表在前、默认挑最新
    // completed），若 start_ms/end_ms 仍取自选中 run，train 窗就等于 valid 窗：每条
    // 基线在同一段上跑两遍，gap 恒等于 0.00 并以绿色 + in_sample_only=false 示人——
    // 一个凭空捏造的样本外结论，比旧的诚实 train_only 榜更坏，还翻倍算力。
    const trainParams = pair && pair.selfRole === "valid" ? pair.siblingParams : params;
    const validParams = pair
      ? (pair.selfRole === "valid" ? params : pair.siblingParams)
      : null;
    const num = (p: Record<string, unknown> | null, key: string): number | undefined =>
      typeof p?.[key] === "number" ? (p[key] as number) : undefined;
    const tStart = num(trainParams, "start_ms");
    const tEnd = num(trainParams, "end_ms");
    const vStart = num(validParams, "start_ms");
    const vEnd = num(validParams, "end_ms");
    // 两端都得是数字才带（半个窗口不是窗口，宁可退回 train_only 也不猜一头）；
    // 且两段窗口**必须真的不同**——完全重合的两段只会算出一个假的 gap=0，那正是上面
    // 那个 bug 的形状，对伪造/退化的组号也一并挡住。
    const sendValid = vStart !== undefined && vEnd !== undefined
      && !(vStart === tStart && vEnd === tEnd);
    // `coords`（"把坐标调回该 run 自己的"）：后端在 422 里把两边的值都交回来了，所以
    // 这条重发用的是**后端说的那条 run 的值**，不是前端另猜一份。cash/fee_rate 是 run
    // 侧的字段名，请求侧叫 initial_cash/fee_rate——在这里换名，别让调用方记两套。
    const ov = opts?.coords ?? {};
    const body: Record<string, unknown> = {
      inst, bar,
      // 训练窗归训练段（未配对时它就是选中 run 自己，与既往逐字相同）。
      start_ms: tStart ?? undefined, end_ms: tEnd ?? undefined,
      // 同窗还要同 economics：基线用 run 的真实 cash/fee 跑，否则费差直接改净利，
      // "同窗对比"就成了错位基准。一对里两段的 cash/fee 本就同源（同一份 config
      // 发射），取训练段的那份与训练窗保持同一出处。
      ...econOf(trainParams),
      ...(sendValid ? { valid_start_ms: vStart, valid_end_ms: vEnd } : {}),
      ...("inst" in ov ? { inst: ov.inst } : {}),
      ...("bar" in ov ? { bar: ov.bar } : {}),
      ...("start_ms" in ov ? { start_ms: ov.start_ms } : {}),
      ...("end_ms" in ov ? { end_ms: ov.end_ms } : {}),
      ...("cash" in ov ? { initial_cash: ov.cash } : {}),
      ...("fee_rate" in ov ? { fee_rate: ov.fee_rate } : {}),
    };
    // ── 裁定 E·id42：已落库 run 的那一行现在由**后端**建（契约见 EvalLeaderboardIn 的
    // stored_run_id / stored_valid_run_id，以及行上的 from_stored_run）。
    // 前端那份本地拼行 + 本地判不一致已删除：同一个映射不留两份实现，且不可比的判定必须
    // 走后端那条会**拒收**的路——一行用别的窗口量出来的 return_pct 混进同一次排序是假
    // 排名，不是带警告的对照。
    //
    // 槽位归属与上面两个窗口完全同构：stored_run_id 撑 train 槽，stored_valid_run_id 撑
    // valid 槽。契约硬性要求：本榜有验证窗时**必须**给 valid 槽（否则这一行会拿样本内数字
    // 与别人的验证窗数字同表排序），没有验证窗时**不许**给。
    const storedTrainId = pair && pair.selfRole === "valid" ? pair.siblingId : sel;
    const storedValidId = pair ? (pair.selfRole === "valid" ? sel : pair.siblingId) : null;
    // 客户端只挡两件**自己就能诚实判断**的事，好让那三条免费基线在这些情形下照旧可达
    // （后端对它们是 422，会把整榜一起拒掉）：实盘会话没有窗口、永远不能当排行榜的一行；
    // 非 completed 的报告是窗口前缀（熔断/停止那根就收束），不是跑满全窗的量。
    // 其余一切（窗口/经济学/滑点是否相符）一律交给后端裁定——那是它的契约，不猜。
    const eligible = (runId: string | null, p: Record<string, unknown> | null | undefined,
                      status: string | null | undefined): boolean =>
      !!runId && p?.mode !== "live" && (status ?? "") === "completed";
    const selfStatus = (run?.status as string | undefined) ?? null;
    const trainOk = pair && pair.selfRole === "valid"
      ? eligible(pair.siblingId, pair.siblingParams, pair.siblingStatus)
      : eligible(sel, params, selfStatus);
    const validOk = !sendValid || (pair
      ? (pair.selfRole === "valid"
          ? eligible(sel, params, selfStatus)
          : eligible(pair.siblingId, pair.siblingParams, pair.siblingStatus))
      : false);
    const sendStored = withStored && trainOk && validOk && !!storedTrainId;
    if (sendStored) {
      body.stored_run_id = storedTrainId;
      // 只在真的送了验证窗时才给 valid 槽（契约：没有验证窗时给它是 422）。
      if (sendValid && storedValidId) body.stored_valid_run_id = storedValidId;
      // stored_run_name 刻意不送：后端缺省取该 run 的 label，没有 label 才回落
      // "run <id>"——那是这一行**自己的**身份，比前端另编一个名字更诚实。
    }
    // 蓝图上榜是显式 opt-in：端点原生支持 blueprint 字段（EvalLeaderboardIn.
    // blueprint），用户在选择器里选了真蓝图才一并送上（默认"仅基线"不带字段，
    // 三条零 LLM 基线永远可达）。含 LLM 节点且非 offline 会 409、offline 录制
    // miss 会 422 replay_miss：都如实显示在错误行（守门不是回退）。
    // blueprint_name 用蓝图库的友好名（FOLD 1），排行不摆 slug。
    const bpName = gallery.find((g) => g.id === bpSel)?.name ?? bpSel;
    const req = bpSel
      ? getBlueprint(bpSel).then((blueprint) =>
          evalLeaderboard({ ...body, blueprint, blueprint_name: bpName }))
      : evalLeaderboard(body);
    req.then((b) => {
      if (runSeqRef.current !== seq) return;
      setBoard(b);
      setBoardInputs({ bpSel });
      // 记下**实际送出的**窗口（两端都缺 = 后端跑全量数据集，见 LeaderboardTable 的
      // requested 说明）。不是"应该"的窗口，是这一发真的带上的那个。
      setBoardWindow({
        inst: ("inst" in ov ? String(ov.inst) : inst),
        bar: ("bar" in ov ? String(ov.bar) : bar),
        start_ms: ("start_ms" in ov ? (ov.start_ms as number | null) : tStart ?? null),
        end_ms: ("end_ms" in ov ? (ov.end_ms as number | null) : tEnd ?? null),
      });
    })
      .catch((e) => {
        if (runSeqRef.current !== seq) return;
        // 后端拒收那一行（坐标不符 / 缺配对兄弟 / 无报告 / 找不到）**不是**一次失败：
        // 整榜确实没跑，但理由是结构化的、可行动的，红色错误行会把它说成"做不到"。
        const rejected = storedRunRejectionOf(e);
        if (rejected) { setBoardStoredRejection(rejected); return; }
        setBoardErr(errText(e));
      })
      .finally(() => { if (runSeqRef.current === seq) markBusy("leaderboard", false); });
  };

  // 重型评估端点的失败分诊：409 authorization_required **不是错误**，是一张报价单
  // ——渲染成红色错误行等于把"我可以做，但要花这么多钱，你签字吗"说成"做不了"。
  // sentBody=null（getBlueprint 就失败了，请求根本没发出）时没有可重发的原始 body，
  // 一律按普通错误显示，不去猜一个。
  const onEvalFailure = (
    e: unknown,
    sentBody: Record<string, unknown> | null,
    setAuth: (a: LiveAuth | null) => void,
    setErr: (s: string | null) => void,
  ) => {
    const quote = sentBody ? liveAuthRequiredOf(e) : null;
    if (quote) {
      setAuth({ estimate: quote.estimate, message: quote.message,
                body: sentBody!, authorized: false, burn: null });
      setErr(null);
      return;
    }
    // 422（超服务端调用上限）也走这里：detail 带着同一份 estimate + 缩窗建议，
    // 传 callsLabel 让 errText 把数字与建议一并说出来。
    setErr(errText(e, t("estLlmCalls")));
  };

  const runAblation = () => {
    if (!bpSel) { setAblErr(t("pickBlueprintFirst")); return; }
    if (!run) return;   // 按钮已禁用；数据窗口沿用选中 run
    const seq = runSeqRef.current;
    markBusy("ablation", true); setAblErr(null); setAblation(null); setAblationScope(null); setAblationBurned(false);
    setAblAuth(null);
    // 蓝图级实验：从蓝图库取选中蓝图（run 不带蓝图）。须含 committee 节点 + offline
    // LLM 录制，或 LIVE 下签字授权。数据窗口沿用选中 run 的 inst/bar/窗口（同数据对比）。
    // sentBody 留底：409 时确认键要原样重发**这一份**（+authorize_live），不重拼。
    let sentBody: Record<string, unknown> | null = null;
    getBlueprint(bpSel).then((blueprint) => {
      sentBody = { blueprint, inst, bar,
        start_ms: params.start_ms ?? undefined, end_ms: params.end_ms ?? undefined };
      return evalAblation(sentBody)
        .then((a) => {
          if (runSeqRef.current !== seq) return;
          setAblation(a);
          // 产地取自**真的送出去的那一份请求**（不是"现在选择器里是什么"）。
          setAblationScope(scopeOfSentBody(sentBody!));
        });
    })
      .catch((e) => {
        if (runSeqRef.current === seq) onEvalFailure(e, sentBody, setAblAuth, setAblErr);
      })
      .finally(() => { if (runSeqRef.current === seq) markBusy("ablation", false); });
  };

  const runEvolve = () => {
    if (!bpSel) { setEvoErr(t("pickBlueprintFirst")); return; }
    if (!run) return;   // 按钮已禁用；train/valid 窗沿用选中 run
    // 审计 B：没有窗口就不发——后端 EvolveIn 四个窗口字段全默认 None，而
    // `_windows_overlap((None,None),(None,None))` 恒为 True（max(-inf,-inf) <=
    // min(inf,inf)），于是必然 422 "train_window (None, None) and valid_window
    // (None, None) overlap"：一句在指责用户从没设过的参数。更糟的是 live 模式下
    // `_guard_live_eval` 在 evolve() **之前**开报价单——用户会为一发根本起不来的运行签字。
    // 按钮已按同一个判据禁用（见 Evolution Block）；这里是保险丝。
    if (!runWindow) return;
    const seq = runSeqRef.current;
    markBusy("evolve", true); setEvoErr(null); setGenealogy(null); setEvoAuth(null);
    // train/valid 窗须不重叠：拿选中 run 窗口前 70% train、后 30% valid。
    const win: Record<string, unknown> = {
      train_start_ms: runWindow.start, train_end_ms: runWindow.mid,
      valid_start_ms: runWindow.mid + 1, valid_end_ms: runWindow.end,
    };
    let sentBody: Record<string, unknown> | null = null;
    getBlueprint(bpSel).then((blueprint) => {
      sentBody = { blueprint, inst, bar, population: 4, generations: 3,
                   param_only: true, ...win };
      return evolve(sentBody)
        .then((g) => { if (runSeqRef.current === seq) setGenealogy(g); });
    })
      .catch((e2) => {
        if (runSeqRef.current === seq) onEvalFailure(e2, sentBody, setEvoAuth, setEvoErr);
      })
      .finally(() => { if (runSeqRef.current === seq) markBusy("evolve", false); });
  };

  // —— 签字：原样重发被拒的那一份 + authorize_live:true ——
  // busy 图是防重复发射的唯一闸门（与本区块的主按钮同一个槽）：在飞时确认键禁用 +
  // 这里再兜一层保险丝，一次签字绝不发两发。
  //
  // **两把闸门，各管一件事**（FOLD A）：
  //   · 结果归属 → runSeqRef：run-a 的窗口算出来的表绝不画到 run-b 名下。
  //   · 燃烧生命周期（撤下提示行 / 释放 busy 槽 / 注销登记）→ burn 号：一发已付费的
  //     运行是否还在烧，与"现在选中哪个 run"无关。把它也挂在 runSeqRef 上，换一次
  //     run 就会让提示行永远挂着、按钮永远禁用（seq 已变，收尾永远等不到）。
  // quoted_llm_calls：把用户**看着签字的那个数**回给后端。数据变了导致重新估算时，
  // 后端据此再开一张 409（新数字），而不是照着一份已经过期的同意直接烧下去。
  const confirmAblationAuth = () => {
    if (!ablAuth || ablAuth.authorized || busy.ablation) return;
    const seq = runSeqRef.current;
    const burn = ++burnSeqRef.current;
    burningRef.current.ablation = burn;
    // 这一发是**为哪条 run** 报的价——它的结局要能点名归属，即便用户此后换了选择。
    const quotedRun = sel;
    const quotedScope = scopeOfSentBody(ablAuth.body);
    markBusy("ablation", true); setAblErr(null); setBurnOutcome(null);
    setAblAuth({ ...ablAuth, authorized: true, burn });
    evalAblation({ ...ablAuth.body, authorize_live: true,
                   quoted_llm_calls: ablAuth.estimate.llm_calls })
      .then((a) => {
        // 结局先落（在归属闸门之前）：一发已经付过钱的运行跑完了，这件事与"现在选中
        // 哪条 run"无关，绝不能因为用户换了选择就整个消失。
        setBurnOutcome({ burn, runId: quotedRun, kind: "ok" });
        if (runSeqRef.current !== seq) return;
        setAblation(a);
        setAblationScope(quotedScope);
        // 裁定 D·id67：这一份是签过字、真烧过配额的——离页即失的代价要说在点击之前。
        setAblationBurned(true);
      })
      .catch((e) => {
        // 失败的理由同理——尤其是它：一发付费运行的失败原因被静默吞掉是最坏的一种。
        // 只有**终局**才写 burnOutcome：重新报价（409）不是终局，见下面那一支。
        if (!liveAuthRequiredOf(e)) {
          setBurnOutcome({ burn, runId: quotedRun, kind: "err",
                           detail: errText(e, t("estLlmCalls")) });
        }
        if (runSeqRef.current !== seq) return;
        // 重新报价（409）：数据变了，后端按新数字重开一张报价单——**那仍然不是错误**，
        // 回到待签态让用户看着新数字再签一次（burn:null，故下面的收尾不会把它清掉）。
        const requote = liveAuthRequiredOf(e);
        if (requote) {
          setAblAuth({ estimate: requote.estimate, message: requote.message,
                       body: ablAuth.body, authorized: false, burn: null });
          return;
        }
        // 授权之后被真拒（422 超上限最典型）：如实显示被拒的理由与规模。已经签过字的
        // 这一发不退回"待签"——那会让用户以为再点一次就能过。
        setAblErr(errText(e, t("estLlmCalls")));
      })
      .finally(() => {
        if (burningRef.current.ablation === burn) delete burningRef.current.ablation;
        markBusy("ablation", false);
        // 只撤下**这一发自己**的提示行：若上面的 catch 已经换上一张新报价单
        // （burn=null），它必须留在屏幕上。
        setAblAuth((p) => (p && p.burn === burn ? null : p));
      });
  };

  const confirmEvolveAuth = () => {
    if (!evoAuth || evoAuth.authorized || busy.evolve) return;
    const seq = runSeqRef.current;
    const burn = ++burnSeqRef.current;
    burningRef.current.evolve = burn;
    const quotedRun = sel;
    markBusy("evolve", true); setEvoErr(null); setBurnOutcome(null);
    setEvoAuth({ ...evoAuth, authorized: true, burn });
    evolve({ ...evoAuth.body, authorize_live: true,
             quoted_llm_calls: evoAuth.estimate.llm_calls })
      .then((g) => {
        setBurnOutcome({ burn, runId: quotedRun, kind: "ok" });
        if (runSeqRef.current !== seq) return;
        setGenealogy(g);
      })
      .catch((e2) => {
        if (!liveAuthRequiredOf(e2)) {
          setBurnOutcome({ burn, runId: quotedRun, kind: "err",
                           detail: errText(e2, t("estLlmCalls")) });
        }
        if (runSeqRef.current !== seq) return;
        const requote = liveAuthRequiredOf(e2);
        if (requote) {
          setEvoAuth({ estimate: requote.estimate, message: requote.message,
                       body: evoAuth.body, authorized: false, burn: null });
          return;
        }
        setEvoErr(errText(e2, t("estLlmCalls")));
      })
      .finally(() => {
        if (burningRef.current.evolve === burn) delete burningRef.current.evolve;
        markBusy("evolve", false);
        setEvoAuth((p) => (p && p.burn === burn ? null : p));
      });
  };

  // —— 离线 Demo 预设 ——
  // 不依赖选中 run 的坐标：直接对端点发 {demo:true}，服务端硬用固定 demo 坐标（后端
  // demo_coords）的**确定性录制回放**。离线（ALPHALOOM_OFFLINE=1）零配额即可渲染出
  // 消融表和进化谱系树。诚实标注：这是固定坐标的录制回放，不是任意配置实时算。
  // demo 占独立 busy 槽（ablationDemo/evolveDemo），换 run 的清场不碰它（见
  // effect 注释）；结果/错误仍按当前 run 取号落地——换 run 清场后迟到的 demo
  // 响应不许复活旧结果，但 busy 槽由自己的 .finally **无条件**释放（demo 与
  // run 无关，被换 run 卡成永久 disabled 同样是谎）。
  const runAblationDemo = () => {
    const seq = runSeqRef.current;
    markBusy("ablationDemo", true); setAblErr(null); setAblation(null); setAblationScope(null); setAblationBurned(false);
    evalAblation({ demo: true })
      .then((a) => {
        if (runSeqRef.current !== seq) return;
        setAblation(a);
        // 审计 B：这份表用的是服务端固定坐标，与屏上选中的 run 毫无关系——它写的是同一个
        // 结果槽、渲染成同一张表，还会把记分卡的 ablation 勾翻成 ✓。必须自报是 demo。
        setAblationScope(scopeOfDemoReport(a));
      })
      .catch((e) => { if (runSeqRef.current === seq) setAblErr(errText(e)); })
      .finally(() => markBusy("ablationDemo", false));
  };

  const runEvolveDemo = () => {
    const seq = runSeqRef.current;
    markBusy("evolveDemo", true); setEvoErr(null); setGenealogy(null);
    evolve({ demo: true })
      .then((g) => { if (runSeqRef.current === seq) setGenealogy(g); })
      .catch((e2) => { if (runSeqRef.current === seq) setEvoErr(errText(e2)); })
      .finally(() => markBusy("evolveDemo", false));
  };

  // 审计 W3（contract-mismatch）：demo 回放只在离线模式可达——后端把 demo=true 同样
  // 路过 _guard_live_eval，live 下 409 的 message 让用户"查看下方估算并带
  // authorize_live 重发"，而 demo 路径既不渲染估算也没有授权控件；none 下同样 409
  // 死路。按钮在非 offline 模式如实禁用 + 指路提示（llmMode 未知/null 时保守禁用）。
  const demoAvailable = llmMode === "offline";

  // ── 审计 B：派生面板的"还描述当前输入吗" ─────────────────────────────────
  // 数字一律留在屏上（本页从不删用户的证据）——变的只是它是否还声称自己是当前的。
  const currentAblationTag = ablationIdentity(ablation, ablationScope);
  const cardStale = !!card && !!cardInputs
    && (cardInputs.ladderBps !== ladderBps
      || cardInputs.ablationTag !== currentAblationTag
      || cardInputs.runId !== sel);
  const boardStale = !!board && !!boardInputs && boardInputs.bpSel !== bpSel;
  // 这份消融覆盖的蓝图/窗口是不是被评分的这条 run 的（demo 永远算不是）。比较用的是
  // **真的送出去的**那组坐标（inst/bar 已带上 run 缺键时的兜底），与 runAblation 同源。
  const ablationMismatch = ablationScopeMismatch(ablationScope, {
    blueprint_id: (run?.blueprint_id as string | null | undefined) ?? null,
    inst, bar,
    start_ms: (params.start_ms as number | undefined) ?? null,
    end_ms: (params.end_ms as number | undefined) ?? null,
  });

  // 恢复键（审计 B，与 Terminal 的 retryButton 同构）：失败态与真空态各挂一个；
  // loading 态刻意什么都不挂（见 retryRuns）。
  const retryButton = (
    <button onClick={retryRuns} disabled={runsBusy} data-testid="retry-runs"
            className="mt-2 block px-2 py-1 text-xs rounded bg-loom-blue/15 text-loom-blue
                       disabled:opacity-40">
      {runsBusy ? t("loading") : t("retry")}
    </button>
  );

  const frozenBlueprint = (run?.blueprint as Loom | null | undefined) ?? null;
  const traceVisitedNodes = useMemo(
    () => [...new Set(traceRows.map((row) => row.node_id).filter(Boolean))],
    [traceRows],
  );
  const traceMissingNodes = useMemo(() => {
    if (!frozenBlueprint || traceEvidenceState !== "complete") return [];
    const seen = new Set(traceVisitedNodes);
    return frozenBlueprint.nodes.map((node) => node.id).filter((id) => !seen.has(id));
  }, [frozenBlueprint, traceEvidenceState, traceVisitedNodes]);
  const openEvidenceNode = useCallback((nodeId: string) => {
    setGraphFocusNodeId(nodeId);
    if (sel) location.hash = `#/terminal?run=${encodeURIComponent(sel)}&node=${encodeURIComponent(nodeId)}`;
  }, [sel]);
  const graphSurface = useMemo<GraphSurfaceState>(() => ({
    lens: "verdict",
    documentState: runsState === "loading"
      ? "loading"
      : !sel || runErr
        ? "empty"
        : !run
          ? "loading"
          : frozenBlueprint ? "frozen" : "empty",
    evidenceState: traceEvidenceState,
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
    missingEvidenceNodeIds: traceMissingNodes,
    focus: { nodeId: graphFocusNodeId },
    onNodeSelect: openEvidenceNode,
    note: run && !frozenBlueprint
      ? (lang === "zh"
        ? "这条旧 Run 没有保存冻结蓝图；未把当前蓝图冒充为评估对象。"
        : "This legacy run has no stored frozen graph; the current blueprint is not substituted for it.")
      : traceEvidenceState === "partial"
        ? (lang === "zh"
          ? "节点覆盖只基于最近 2000 条 trace；未出现不等于全程缺失。"
          : "Node coverage uses the latest 2,000 trace rows; absence does not prove full-run absence.")
        : null,
  }), [frozenBlueprint, graphFocusNodeId, lang, openEvidenceNode, run, runErr, runsState, sel,
    traceEvidenceState, traceMissingNodes, traceVisitedNodes]);
  usePublishGraphSurface("eval", graphSurface);

  if (runsState === "loading")
    return <div role="status" className="p-10 text-slate-500">{t("loading")}</div>;
  if (runsState === "error")
    return (
      <div className="p-10" role="alert">
        <div className="text-xs font-mono text-loom-red">{t("runsLoadFailed")}</div>
        {retryButton}
      </div>);
  if (!runs.length)
    return (
      <div className="al-page al-eval h-full overflow-auto p-3">
        <FirstRunGuide
          testId="eval-first-run"
          eyebrow={lang === "zh" ? "结论必须有来源" : "Every conclusion needs a source"}
          title={t("evalNoRuns")}
          summary={lang === "zh"
            ? "评估实验室只评价已经落库的运行。先创建一份带窗口、成本和成交记录的证据，再判断结论是否可信。"
            : "Eval only scores persisted runs. First create evidence with a declared window, costs, and fills; then judge whether its conclusion is trustworthy."}
          steps={lang === "zh" ? [
            { marker: "1", title: "固定实验对象", detail: "在蓝图工坊保存要验证的蓝图版本。" },
            { marker: "2", title: "完成可复现回测", detail: "声明时间窗、资金、费率与滑点；需要时启用训练/验证分割。" },
            { marker: "3", title: "建立可信结论", detail: "在这里运行保真阶梯、基线对照、消融与证据覆盖评分。" },
          ] : [
            { marker: "1", title: "Freeze the subject", detail: "Save the blueprint version you intend to test in Studio." },
            { marker: "2", title: "Complete a reproducible backtest", detail: "Declare the window, cash, fees, and slippage; use train/valid split when needed." },
            { marker: "3", title: "Build a trusted conclusion", detail: "Run the fidelity ladder, baselines, ablation, and evidence coverage here." },
          ]}
          actions={lang === "zh" ? [
            { href: "#/backtest", label: "创建第一份回测证据", primary: true },
            { href: "#/studio", label: "先检查蓝图" },
          ] : [
            { href: "#/backtest", label: "Create the first backtest", primary: true },
            { href: "#/studio", label: "Inspect the blueprint first" },
          ]}
          retryLabel={runsBusy ? t("loading") : (lang === "zh" ? "回测已完成，刷新运行" : "Backtest complete — refresh runs")}
          retryBusy={runsBusy}
          onRetry={retryRuns}
          note={lang === "zh"
            ? "评估可能得出“证据不足”或“护栏有害”；系统不会承诺收益，也不会替你给出投资建议。"
            : "Eval may conclude that evidence is insufficient or a guardrail is harmful. It makes no return promise and gives no investment advice."}
        />
      </div>);

  return (
    <div className="al-page al-eval h-full overflow-auto p-3 space-y-3">
      <div className="flex items-baseline gap-3 flex-wrap">
        <div className="font-semibold text-loom-gold">{t("evalLab")}</div>
        <span className="text-xs text-slate-500">{t("evalIntro")}</span>
      </div>

      <div ref={runBlockRef} className="flex flex-wrap items-end gap-2">
        <RunPicker
          runs={runs as RunPickerItem[]}
          selectedId={sel}
          label={t("evalRun")}
          // 审计 B（stale UI state，与 Terminal 同修）：hashNotFound 此前只在挂载时置位、
          // 再也没有任何路径复位。于是那句"已回退到默认选择"在用户自己挑定一条 run 之后
          // 仍然挂着，一整个会话都在陈述一件不再为真的事。
          // 裁定 E·id50：上一句里"本页自己从不写 hash"的那半边不再成立——选择现在
          // 经 pinRunInUrl 写进 `?run=`。
          onSelect={(id) => {
            setHashNotFound(null);
            setGraphFocusNodeId(null);
            setSel(id);
            pinRunInUrl(id);
          }}
        />
        {/* FOLD 6：刷新——重拉运行列表并重读选中 run 的详情/配对/阶梯。首次使用流程
            里验证段常常还在跑，没有它那条"无落库报告"会永久停在屏幕上。 */}
        <button onClick={refreshRuns} disabled={runsBusy} title={t("refreshRunsHint")}
                data-testid="refresh-runs"
                className="px-2 py-1 text-xs rounded bg-loom-blue/15 text-loom-blue disabled:opacity-40">
          {runsBusy ? t("loading") : t("refresh")}
        </button>
        {/* W3（E4）：这一发的录制账（summary.replay）——后端在客户端无计数器时整键
            省略，那时这里什么都不渲染（缺席不等于 0/0）。 */}
        <ReplayBadge summary={(run?.report as { summary?: unknown } | undefined)?.summary} />
      </div>
      {runsRefreshErr && (
        <div data-testid="runs-refresh-error"
             className="panel p-2 text-xs text-loom-red font-mono border-loom-red/40">
          {t("runsLoadFailed")}: {runsRefreshErr}
        </div>)}
      {hashNotFound && (
        <div className="panel p-2 text-xs text-loom-amber border-loom-amber/40">
          {t("runNotFound")} · <span className="font-mono">{hashNotFound}</span>
        </div>)}
      {runErr && (
        <div className="panel p-2 text-xs text-loom-red font-mono border-loom-red/40">
          {t("runLoadFailed")}: {runErr}
        </div>)}

      {/* 审计 B（burn lifecycle vs attribution）：一发**已付费**的授权运行的结局。它与
          "现在选中哪条 run"无关，所以无条件渲染、并点名它是为哪条 run 报的价；结果表本身
          仍受 runSeqRef 归属闸门约束（绝不画到新 run 名下）。用户按 知道了 撤下。
          重新报价（409）不写这里——那不是终局。 */}
      {burnOutcome && (
        <div data-testid="burn-outcome"
             className={`panel p-2 text-xs flex flex-wrap items-center gap-2 ${
               burnOutcome.kind === "err"
                 ? "text-loom-red border-loom-red/40" : "text-loom-amber border-loom-amber/40"}`}>
          <span>
            {burnOutcome.kind === "ok" ? t("burnOutcomeOk") : t("burnOutcomeErr")}
            {burnOutcome.runId && (
              <>
                {" · "}{t("burnOutcomeFor")}{" "}
                <span className="font-mono">{runFileTag(burnOutcome.runId)}</span>
              </>)}
            {burnOutcome.detail && <span className="font-mono">{" · "}{burnOutcome.detail}</span>}
          </span>
          <button onClick={() => setBurnOutcome(null)} data-testid="burn-outcome-dismiss"
                  className="ml-auto rounded border border-edge bg-bg/40 px-1.5 py-0.5 text-xs text-slate-300">
            {t("dismiss")}
          </button>
        </div>)}

      {/* 1. 保真度阶梯（换 run 自动跑，零 LLM）——无报告 run 如实说明，不再隐身。
             W3：压力滑点输入框 + 重跑按钮（L3 的假设从此可调、且自述）。 */}
      <TrustVerdict run={run} runId={sel} ladder={ladder} card={card}
                    cardStale={cardStale} lang={lang} />
      <EvalEvidenceSupplement run={run} ladder={ladder} card={card}
                              cardStale={cardStale} ablation={ablation} lang={lang} />

      <Block title={t("fidelityTitle")} err={ladderErr} blockRef={fidelityRef}
             loading={!!busy.fidelity}
             onRun={rerunFidelity} runLabel={t("runFidelity")}
             disabled={!run?.report || !slipValid}
             disabledHint={run && !run.report ? t("evalNoReport") : t("stressSlippageHint")}
             controls={
               <label className="flex items-center gap-1 text-xs text-slate-500">
                 <span>{t("stressSlippage")}</span>
                 <input type="number" min={0} step={0.5} value={slipInput}
                        data-testid="fidelity-bps"
                        aria-label={t("stressSlippage")}
                        title={t("stressSlippageHint")}
                        onChange={(ev) => {
                          const raw = ev.target.value;
                          setSlipInput(raw);
                          const n = Number(raw);
                          // ref 只跟踪合法值：换 run 的自动那一发绝不带着 "" / 负数出门。
                          if (raw.trim() !== "" && Number.isFinite(n) && n >= 0) slipRef.current = n;
                        }}
                        className="w-16 rounded border border-edge bg-bg px-1 py-0.5 font-mono text-xs text-slate-100" />
                 <span className="font-mono">bps</span>
                 {!slipValid && (
                   <span data-testid="fidelity-bps-invalid" className="text-loom-red">
                     {t("stressSlippageHint")}
                   </span>)}
               </label>}>
        {run && !run.report && (
          <div className="panel p-2 text-xs text-slate-500">{t("evalNoReport")}</div>)}
        {busy.fidelity && !ladder && (
          <div className="text-xs text-slate-500">{t("fidelityTitle")} · {t("loading")}</div>)}
        {/* 表头回显的是**产出这份阶梯的那个数**（ladderBps），不是输入框此刻的数。 */}
        {ladder && <FidelityLadder report={ladder} slippageBps={ladderBps ?? undefined} />}
      </Block>

      {/* 2. 记分卡（run.report + ladder → 后端权威综合分）——阶梯在飞时禁用，
             防止把 ladder=null 拍进卡里、✗ fidelity 与已渲染的阶梯自相矛盾 */}
      <Block title={t("scorecardTitle")} err={cardErr} loading={!!busy.scorecard}
             onRun={buildScorecard} runLabel={t("runScorecard")}
             disabled={!run?.report || !!busy.fidelity}
             /* 审计 W3（misleading-copy）：三态诚实提示——run 载入但无报告 →
                evalNoReport；run 详情加载**失败**（runErr，永不重试）→ 说失败，
                而不是把一个已经死掉的请求说成"加载中…"；其余（真在载入 /
                阶梯在飞）→ loading。 */
             disabledHint={run && !run.report ? t("evalNoReport")
               : runErr ? `${t("runLoadFailed")}: ${runErr}` : t("loading")}>
        {/* Package 3：配对 chip——记分卡这一按之下会不会带上验证段，必须在按之前
            就看得见（无配对时整条不渲染，页面与既往逐字相同）。对侧无报告时如实
            标注：配上了对，但证据只有样本内那一半。 */}
        {pair && (
          <div data-testid="pair-chip"
               className="inline-flex flex-wrap items-center gap-1.5 rounded border border-loom-blue/40 bg-loom-blue/10 px-2 py-1 text-xs text-loom-blue">
            <span>
              {t("paired")}:{" "}
              {pair.siblingRole === "valid" ? t("splitValidSeg") : t("splitTrainSeg")}{" "}
              <span className="font-mono">…{pair.siblingId.slice(-6)}</span>
            </span>
            <span className="text-slate-500">{pairNote}</span>
            {/* FOLD 4：验证段预热不足——评分偏保守，按之前就说清楚（琥珀，非错误）。 */}
            {validSegWarmupShort && (
              <span data-testid="pair-valid-warmup" className="text-loom-amber">
                {t("pairValidWarmup")}
              </span>)}
          </div>)}
        {/* 审计 B：按下之前就说清楚"这一按会带进去哪份消融证据"——它是蓝图级证据，可能
            来自另一张蓝图/另一段窗口，也可能是那份固定坐标的离线 demo。事后在卡上补标注
            是必要的，但让人在按之前就知道更好。 */}
        <div data-testid="ablation-slot-chip" className="text-xs text-slate-500">
          <span className="hud-label text-xs mr-1">{t("ablationInSlot")}</span>
          {ablation
            ? (<>
                <span className="font-mono">
                  {ablationScope?.blueprint_id ?? ablationBlueprintOf(ablation) ?? "—"}
                </span>
                {ablationScope?.demo && <span className="text-loom-amber">{" · demo"}</span>}
                <span className={ablationMismatch ? "text-loom-amber" : "text-slate-500"}>
                  {" · "}{ablationMismatch ? t("ablationScopeMismatch") : t("ablationScopeMatch")}
                </span>
              </>)
            : <span>{t("ablationNone")}</span>}
        </div>
        {/* W3：证据 chip 可点（跳到产地区块）+ 记分卡按后端原样导出。 */}
        {card && (
          <ScorecardPanel card={card} shortId={sel ? runFileTag(sel) : ""}
                          onEvidenceFocus={focusEvidence}
                          ablationScope={ablationScope}
                          ablationMismatch={ablationMismatch}
                          stale={cardStale} />)}
      </Block>

      {/* 蓝图库选择器（排行榜上榜 + 消融/进化用——后两者是蓝图级实验，run 不带
          蓝图）。默认"仅基线"（空值）：蓝图参战一律显式 opt-in。 */}
      {gallery.length > 0 && (
        <div className="flex items-center gap-2 flex-wrap">
          <label htmlFor="eval-blueprint" className="hud-label">
            {lang === "zh" ? "实验蓝图" : "Experiment blueprint"}
          </label>
          <select id="eval-blueprint" value={bpSel} onChange={(ev) => setBpSel(ev.target.value)}
                  className="bg-panel border border-edge rounded text-xs px-2 py-1 text-slate-300">
            <option value="">{t("baselinesOnly")}</option>
            {gallery.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </div>)}

      {/* 3. 基线排行榜（三基线 + 选中蓝图上榜，同窗同 economics，零 LLM 基线） */}
      <Block title={t("leaderboardTitle")} err={boardErr} loading={!!busy.leaderboard}
             onRun={() => runLeaderboard()} runLabel={t("leaderboardTitle")}
             disabled={!run}>
        {/* 裁定 E·id42：后端拒收那条已落库 run 行的理由。整榜确实没跑（后端在入口就挡下
            了，一根 K 线都没读），但这是一次**诚实的拒绝**而不是一次失败——所以走琥珀而
            不是红色，逐项列出差异，并给出真能走通的下一步。 */}
        {boardStoredRejection && (
          <div data-testid="board-stored-rejection"
               className="rounded border border-loom-amber/40 bg-loom-amber/10 px-2 py-2
                          space-y-1.5 text-xs leading-snug text-loom-amber">
            <div className="font-semibold">{t("boardStoredRejected")}</div>
            {/* 后端自己那句解释原样端出（它把该做什么写得比前端能改写的更准）。 */}
            {boardStoredRejection.message && (
              <div className="text-loom-amber/90">{boardStoredRejection.message}</div>)}
            {boardStoredRejection.kind === "mismatch"
              && boardStoredRejection.mismatches.length > 0 && (
              <table className="font-mono text-xs" data-testid="board-mismatch-table">
                <thead>
                  <tr className="text-loom-amber/70">
                    <th className="pr-3 text-left font-normal">{t("boardMismatchField")}</th>
                    <th className="pr-3 text-left font-normal">{t("boardMismatchSlot")}</th>
                    <th className="pr-3 text-left font-normal">{t("boardMismatchStored")}</th>
                    <th className="text-left font-normal">{t("boardMismatchRequested")}</th>
                  </tr>
                </thead>
                <tbody>
                  {boardStoredRejection.mismatches.map((m, i) => (
                    <tr key={`${m.field}:${m.slot}:${i}`}>
                      <td className="pr-3">{m.field}</td>
                      <td className="pr-3 text-loom-amber/70">{m.slot}</td>
                      <td className="pr-3">{m.stored === null ? "—" : String(m.stored)}</td>
                      <td>{m.requested === null ? "—" : String(m.requested)}</td>
                    </tr>))}
                </tbody>
              </table>)}
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {/* "把坐标调回该 run 自己的"——只在**每一项**不符都真能靠改请求消除时才出现。
                  slippage_bps / mode / status 命中时这个按钮不出：本端点没有滑点字段，
                  实盘会话永远不能上榜，halted/stopped 的报告是窗口前缀。给一个点了也没用
                  的按钮比不给更糟。 */}
              {boardStoredRejection.kind === "mismatch"
                && storedMismatchResettable(boardStoredRejection.mismatches) && (
                <button type="button" data-testid="board-reset-to-run"
                        onClick={() => runLeaderboard({
                          coords: Object.fromEntries(
                            boardStoredRejection.mismatches.map((m) => [m.field, m.stored])),
                        })}
                        className="rounded border border-loom-amber/60 bg-loom-amber/15 px-2 py-0.5
                                   font-semibold text-loom-amber hover:text-loom-gold">
                  {t("boardResetToRun")}
                </button>)}
              {/* 永远给得出的那条出路：不带这一行重跑——三条零 LLM 基线照旧可达。 */}
              <button type="button" data-testid="board-retry-without-stored"
                      onClick={() => runLeaderboard({ withStored: false })}
                      className="rounded border border-edge bg-bg/40 px-2 py-0.5 font-semibold
                                 text-slate-300 hover:text-slate-100">
                {t("boardRetryWithoutStored")}
              </button>
            </div>
          </div>)}
        {board && (
          <LeaderboardTable board={board} requested={boardWindow} stale={boardStale} />)}
      </Block>

      {/* W3（E3）：录制库概览——摆在离线 Demo 的说明旁边，因为"离线零配额"这句话
          的底气全在这个库里。库不存在也照说（total:0 是一条事实，不是错误）。 */}
      <RecordingsCard />

      {/* 4. 委员会消融（选中 run 坐标：须 committee 蓝图 + offline LLM 录制；
             或点"跑离线 Demo"用固定 demo 坐标的确定性录制回放，离线零配额可渲染） */}
      <Block title={t("ablationTitle")} err={ablErr} loading={!!busy.ablation}
             onRun={runAblation} runLabel={t("ablationTitle")} blockRef={ablationRef}
             disabled={!run || !!busy.ablationDemo}>
        <div className="flex items-center gap-2 flex-wrap">
          {/* demo 与 run 域请求写同一个结果槽——互斥禁用，防并发互踩；
              非 offline 模式整体禁用（见 demoAvailable 注释）。 */}
          <button onClick={runAblationDemo}
                  disabled={!!busy.ablation || !!busy.ablationDemo || !demoAvailable}
                  title={demoAvailable ? t("demoPresetHint") : t("demoNeedsOffline")}
                  className="px-2 py-1 text-xs rounded bg-loom-gold/15 text-loom-gold disabled:opacity-40">
            {busy.ablationDemo ? t("loading") : t("demoPreset")}
          </button>
          {demoAvailable ? (
            <span className="text-xs text-slate-500">{t("demoPresetHint")}</span>
          ) : (
            <span data-testid="ablation-demo-needs-offline" className="text-xs text-loom-amber">
              {t("demoNeedsOffline")}
            </span>
          )}
        </div>
        {/* 授权握手：409 的报价单 / 已签字后的长跑提示行——都不是错误，不走红色。 */}
        {ablAuth && (
          <LiveAuthPanel auth={ablAuth} testid="ablation-auth" busy={!!busy.ablation}
                         onConfirm={confirmAblationAuth} onCancel={() => setAblAuth(null)} />)}
        {ablation && (
          <AblationTable report={ablation} shortId={sel ? runFileTag(sel) : ""}
                         scope={ablationScope} burned={ablationBurned} />)}
      </Block>

      {/* 5. 进化谱系树（选中 run 坐标：LLM 变异算子须 offline 录制；
             或点"跑离线 Demo"用固定 demo 坐标的确定性录制回放，离线零配额可渲染） */}
      {/* 审计 B（dead feature for its default input）：没有窗口的 run（实盘会话——而它
          常常正是默认选择）按下去 100% 会被后端拒，错误里还点着一个用户从没设过的参数名；
          live 模式下更糟：报价单在 evolve() 之前就开出，用户会为一发起不来的运行签字。
          按钮如实禁用 + 说清需要什么。demo 按钮不受影响（它用固定坐标，见下面 children）。 */}
      <Block title={t("evolutionTitle")} err={evoErr} loading={!!busy.evolve}
             onRun={runEvolve} runLabel={t("evolutionTitle")}
             disabled={!run || !!busy.evolveDemo || !runWindow}
             disabledHint={run && !runWindow ? t("evolveNeedsWindow") : undefined}>
        {run && !runWindow && (
          <div data-testid="evolve-needs-window"
               className="panel p-2 text-xs leading-snug text-loom-amber border-loom-amber/40">
            {t("evolveNeedsWindow")}
          </div>)}
        {/* 要买的东西长什么样，按之前就该看得见（只读回显，不新增控件）。 */}
        {runWindow && (
          <div data-testid="evolve-window-preview"
               className="text-xs font-mono text-slate-500">
            <span className="hud-label text-xs mr-1 font-sans">{t("evolveWindowPreview")}</span>
            {formatEvidenceMoment(runWindow.start, lang)} ~ {formatEvidenceMoment(runWindow.mid, lang)}
            {" · "}
            {formatEvidenceMoment(runWindow.mid + 1, lang)} ~ {formatEvidenceMoment(runWindow.end, lang)}
          </div>)}
        <div className="flex items-center gap-2 flex-wrap">
          {/* demo 与 run 域请求写同一个结果槽——互斥禁用，防并发互踩；
              非 offline 模式整体禁用（见 demoAvailable 注释）。 */}
          <button onClick={runEvolveDemo}
                  disabled={!!busy.evolve || !!busy.evolveDemo || !demoAvailable}
                  title={demoAvailable ? t("demoPresetHint") : t("demoNeedsOffline")}
                  className="px-2 py-1 text-xs rounded bg-loom-gold/15 text-loom-gold disabled:opacity-40">
            {busy.evolveDemo ? t("loading") : t("demoPreset")}
          </button>
          {demoAvailable ? (
            <span className="text-xs text-slate-500">{t("demoPresetHint")}</span>
          ) : (
            <span data-testid="evolve-demo-needs-offline" className="text-xs text-loom-amber">
              {t("demoNeedsOffline")}
            </span>
          )}
        </div>
        {evoAuth && (
          <LiveAuthPanel auth={evoAuth} testid="evolve-auth" busy={!!busy.evolve}
                         onConfirm={confirmEvolveAuth} onCancel={() => setEvoAuth(null)} />)}
        {genealogy && <GenealogyTree genealogy={genealogy} />}
      </Block>
    </div>
  );
}
