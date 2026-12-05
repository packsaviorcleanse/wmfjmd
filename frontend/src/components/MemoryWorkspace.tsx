// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/MemoryWorkspace.tsx —— T6：记忆与知识工作区（Terminal）。
//
// Agent 的两个"看不见的器官"第一次可以直接翻：
//   经验库    反思闭环平仓后写进 SQLite 的教训（按市场状态桶隔离检索）
//   知识语料  RAG 节点检索的那份内置 BM25 语料（引用 chip 的溯源终点）
//
// 版式取舍：Terminal 是一列 `panel` 竖排 + `hud-label` 抬头，没有 tab 栏；
// Backtest 的库存/扫参/切分则是**默认折叠 + 首次展开才拉**的块。这里两者各取
// 一半——外层是一个默认折叠的 panel（不抢 run 证据的版面，且天然给出懒加载的
// 触发点），内层两个 chip 式子页签（经验库 / 知识语料），因为这是**两个并列的
// 浏览器**而不是一个块的两段；每个子页签**各自**首次激活时才挂载并取自己的数据。
//
// 两条时序纪律：
// - 参数化重取（切库、换桶）走 per-effect alive 旗标（同 Terminal 的 AgentInsights）：
//   上一发的迟到响应整体作废，绝不画在新选择名下。
// - 一次性首取（库清单 / 语料清单）走 requested 旗标 + 真·挂载探针：StrictMode 的
//   双调用不会把它变成两发请求，也不会把第一发的结果误当成"已卸载"丢掉。
import { useEffect, useRef, useState } from "react";
import {
  getExperienceStats, listExperienceDbs, listExperienceLessons, listKnowledgeDocs,
  type ExperienceDb, type ExperienceLesson, type KnowledgeDocSummary,
} from "../lib/api";
import {
  EXPERIENCE_BUCKETS, formatStatValue, isPredictionOutcome, lessonExtras, lessonsCsv,
  lessonTime, pickDefaultExperienceDb, sortLessonsNewestFirst, statCells, type StatCell,
} from "../lib/memory";
import { downloadText } from "../lib/download";
import { errorText } from "../lib/runError";
import { KnowledgeDocPane, useKnowledgeDoc } from "./CitationChips";
import { useLang } from "../lib/i18n";

// 教训表一次取的上限。够翻，又不至于把整库拖进浏览器；取满即在标题上标 `+`。
const LESSON_LIMIT = 200;
const LESSON_PAGE_SIZE = 25;

type Tab = "xp" | "kb";

const TAB_BTN = "rounded border px-2 py-1 text-eyebrow font-semibold";
const TAB_ON = "border-loom-violet/50 bg-loom-violet/15 text-loom-violet";
const TAB_OFF = "border-edge bg-bg/40 text-slate-400 hover:text-slate-100";

/**
 * 真·挂载探针。StrictMode 会 mount→cleanup→mount 地跑一遍 effect：普通的
 * `let alive` 会让第一发（唯一一发，因为有 requested 旗标）的响应被判成过期丢掉。
 * 这个 ref 在第二遍重新置真，只有**真正卸载**时才落到 false。
 */
function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

/**
 * 结局词 → 颜色（审计 C · colour semantics）。
 *
 * 选定的色轴是**结局好坏**（这一发最后是好事还是坏事），不是过程对错。此前颜色由
 * `pnl >= 0` 驱动，而预测反思行的 pnl 是**市场往哪边走了多少 ATR**——与"这一发猜没猜
 * 中"按构造彼此独立：一个看跌判断被市场用 +0.81 ATR 驳回，是 `pred_miss` 配一个正数，
 * 于是"猜错了"被染成成功绿。真实库里这类行占一半（data/augur_reflective_xp.sqlite
 * 1007 行里 511 行的颜色与自己的判词相反）。
 *
 * 明确不动的部分：`reasonable_but_wrong` 留红、`lucky` 留绿。颜色通道该回答"过程是否
 * 站得住"而不是"结果是否好"，那是另一个产品问题，且会改变现有全部委员会行的观感。
 * 按当前这张表，data/experience.sqlite 的 244 行委员会记录渲染结果与改动前逐字相同。
 *
 * 值域是开放集（browse() 不限定 outcome 词表）——不认识的词元一律中性灰，不替库里
 * 某个我们没见过的词断言好坏。
 */
const OUTCOME_TINT: Record<string, string> = {
  pred_hit: "text-loom-green",
  pred_miss: "text-loom-red",
  reasonable_and_right: "text-loom-green",
  lucky: "text-loom-green",
  reasonable_but_wrong: "text-loom-red",
  bad_process: "text-loom-red",
};

/**
 * 这一格有没有样本：`n` 明确为 0 即"这个（桶 × 方向）一个带预测方向的样本都没有"。
 * 后端 aggregate() 对未采样的方向恒发 `{n:0, hits:0, rate:0.0}`（experience_store.py），
 * 那个 0.0 是**未定义**而不是 0%——见 StatsStrip 的说明。
 */
function cellHasNoSample(cell: StatCell): boolean {
  const n = cell.metrics.find((m) => m.key === "n");
  return n !== undefined && n.value === 0;
}

/** 桶徽章：桶是经验检索的隔离键，值原样显示（那是库里的键，不翻译）。 */
function BucketBadge({ bucket }: { bucket: string }) {
  return (
    <span className="shrink-0 rounded border border-loom-violet/35 bg-loom-violet/10
                     px-1.5 py-0.5 font-mono text-eyebrow text-loom-violet">
      {bucket}
    </span>
  );
}

/**
 * 统计条：aggregate() 的输出忠实摊平——键名、数值原样，前端不换算不重算。
 *
 * 唯一的例外，也是这一层作为**呈现者**唯一有权做的换算（审计 C · undefined vs zero）：
 * 一个 `n` 为 0 的格子，它的 `rate` 打印成 `n/a` 而不是 `0`。后端 aggregate() 对没被
 * 采样过的方向恒发 `{n:0, hits:0, rate:0.0}`（experience_store.py），端点又把三个桶
 * × 三个方向全量发出（app.py），于是默认库 data/experience.sqlite（244 行，pred_dir
 * 全为 NULL）会在「命中率统计」下画出九格 "n 0 · hits 0 · rate 0"——与一个真实的
 * 0% 命中率在屏幕上完全无法分辨。那个 0.0 的含义是"没有样本，算不出来"。后端自己的
 * 散文格式化器早就是这么说的（rag_nodes.py 打印 `n/a (0)`），这里与它对齐。
 * `n 0 · hits 0` 照旧原样打印——那两个数是真的。
 *
 * 契约面一个字不动：statCells/walkStats 仍是形状无关的摊平器，
 * ExperienceStore.aggregate() 与 /api/experience/stats 的三键契约（被
 * CalibrationRetrieveNode 与后端契约锁测试钉住）也一律不动。
 */
function StatsStrip({ stats }: { stats: unknown }) {
  const { t } = useLang();
  const cells = statCells(stats);
  // 全部格子都没有样本 = 这个库里没有任何带预测方向的样本，也就是 xpStatsEmpty
  // 描述的那个状态。此前只有 `cells.length === 0` 才走到它，而真实端点永远发满
  // 九格——那句诚实文案在生产里根本到不了。
  if (!cells.length || cells.every(cellHasNoSample))
    return <div className="text-eyebrow text-slate-500">{t("xpStatsEmpty")}</div>;
  return (
    <div className="flex flex-wrap gap-1" data-testid="xp-stats">
      {cells.map((cell) => {
        const noSample = cellHasNoSample(cell);
        return (
          <div key={cell.path.join(".") || "*"}
               className="rounded border border-edge/70 bg-bg/35 px-2 py-1">
            <div className="hud-label text-eyebrow">
              {cell.path.join(" · ") || t("xpStatsOverall")}
            </div>
            <div className="mt-0.5 font-mono text-eyebrow text-slate-300">
              {cell.metrics.map((m) => `${m.key} ${
                m.key === "rate" && noSample ? "n/a" : formatStatValue(m.value)}`).join(" · ")}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** 一行教训：桶 + 时间 + 结局（按结局着色）+ 盈亏/位移 + 教训正文（本行的主角）。 */
function LessonRow({ row }: { row: ExperienceLesson }) {
  const { t } = useLang();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const pnl = typeof row.pnl === "number" ? row.pnl : null;
  // 审计 C（unit honesty）：预测反思行的 pnl 是 ATR 位移，不是钱——标签与着色都得
  // 按行的身份走（判据与 Terminal 的判定卡共用 isPredictionOutcome，不可能漂移）。
  const isMove = isPredictionOutcome(row.outcome);
  const time = lessonTime(row.ts);
  const lesson = typeof row.lesson === "string" ? row.lesson : "";
  const extras = lessonExtras(row);
  // T4：正文此前只活在一个 <button> 里（为了展开/收起），于是**选不中、拷不走**——
  // 一条教训能被读到却带不出这一页。复制键与展开键各是一个按钮，互不吞事件。
  // review fold 7（两处诚实缺口）：
  //  ① 没有剪贴板 API 时 `navigator.clipboard?.writeText()` 求值成 undefined，
  //     Promise.resolve(undefined) 照样兑现 → 什么都没复制却闪"已复制"。现在只有
  //     真的拿到一个写入 Promise 才可能报喜。
  //  ② "已复制"此前**永久**焊死（无复位定时器）——本轮其他复制口子都会复位，
  //     这一个会让一行教训永远顶着"已复制"，看着像还没读走的剪贴板内容。
  const copyTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  const copy = () => {
    if (!lesson) return;
    const write = navigator.clipboard?.writeText(lesson);
    if (!write) return;                 // 无剪贴板 API：不谎报"已复制"
    write.then(() => {
      setCopied(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => { /* 剪贴板被策略/浏览器拒了：同样不谎报 */ });
  };
  return (
    <div className="rounded border border-edge/60 bg-bg/30 px-2 py-1.5 space-y-1"
         data-testid="xp-lesson">
      <div className="flex flex-wrap items-center gap-2">
        <BucketBadge bucket={typeof row.bucket === "string" ? row.bucket : "-"} />
        {/* 旧行没有 ts（experience_store 的祖父条款）——如实留白，不编时间 */}
        <span className="font-mono text-eyebrow text-slate-500">{time ?? t("xpNoTime")}</span>
        {typeof row.outcome === "string" && row.outcome && (
          <span className={`font-mono text-eyebrow ${
            OUTCOME_TINT[row.outcome] ?? "text-slate-400"}`}>
            {row.outcome}
          </span>)}
        {pnl !== null && (isMove
          // 位移是中性的：市场往上走还是往下走，本身既不好也不坏。给它染上钱的
          // 绿红，是把"这是钱"那句谎话又说了一遍。
          ? <span className="font-mono text-eyebrow text-slate-400">
              {t("moveAtr")} {pnl.toFixed(2)} ATR
            </span>
          : <span className={`font-mono text-eyebrow ${
              pnl >= 0 ? "text-loom-green" : "text-loom-red"}`}>
              {t("pnl")} {pnl.toFixed(2)}
            </span>)}
        {typeof row.trade_key === "string" && row.trade_key && (
          <span className="ml-auto truncate font-mono text-eyebrow text-slate-600">
            {row.trade_key}
          </span>)}
        <button type="button" onClick={copy} disabled={!lesson}
                data-testid="xp-lesson-copy"
                aria-label={t("copyLesson")}
                title={lesson ? t("copyLesson") : t("copyLessonEmpty")}
                className={`${row.trade_key ? "" : "ml-auto "}shrink-0 rounded border border-edge
                            bg-bg/40 px-1.5 py-0.5 text-eyebrow text-slate-400
                            hover:text-slate-100 disabled:opacity-40`}>
          {copied ? t("copiedFlash") : "⧉"}
        </button>
      </div>
      {/* 教训正文——这一行的主角：默认两行截断，title 给全文，点一下摊开 */}
      <button type="button" onClick={() => setExpanded((v) => !v)}
              title={lesson || t("xpLessonEmpty")}
              aria-expanded={expanded}
              className={`block w-full text-left text-xs leading-snug text-slate-200
                          ${expanded ? "" : "line-clamp-2"}`}>
        {lesson || <span className="text-slate-500">{t("xpLessonEmpty")}</span>}
      </button>
      {typeof row.config_summary === "string" && row.config_summary && (
        <div className="truncate font-mono text-eyebrow text-slate-500">{row.config_summary}</div>)}
      {/* 后端多给的键（预测方向/命中标记…）原样端出，不悄悄吞 */}
      {extras.length > 0 && (
        <div className="flex flex-wrap gap-x-2 font-mono text-eyebrow text-slate-500">
          {extras.map((e) => <span key={e.key}>{e.key} {e.value}</span>)}
        </div>)}
    </div>
  );
}

/**
 * 经验库浏览器：库选择 + 桶过滤 + 统计条 + 教训表。
 * 只在首次激活时挂载（父组件负责），此后即使折叠也保持挂载——取回的数据不重取。
 */
function ExperienceBrowser() {
  const { t, lang } = useLang();
  const mounted = useMounted();
  const [dbs, setDbs] = useState<ExperienceDb[] | null>(null);
  const [dbsErr, setDbsErr] = useState<string | null>(null);
  const [db, setDb] = useState<string | null>(null);
  const [bucket, setBucket] = useState("");        // "" = 全部桶
  const [lessons, setLessons] = useState<ExperienceLesson[] | null>(null);
  const [lessonsErr, setLessonsErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [stats, setStats] = useState<unknown>(null);
  const [statsErr, setStatsErr] = useState<string | null>(null);
  // 审计 W3（misleading-copy）：统计在飞时曾直接渲染 xpStatsEmpty（"库内尚无带预测
  // 方向的样本"）——那句断言只在**载完且真空**时才诚实。in-flight/未选库 → 加载中。
  const [statsLoading, setStatsLoading] = useState(false);
  const [visibleLessonCount, setVisibleLessonCount] = useState(LESSON_PAGE_SIZE);
  // 懒加载契约：库清单只取一次（同 Backtest 库存的"首次展开才拉"）。
  const dbsRequested = useRef(false);

  useEffect(() => {
    if (dbsRequested.current) return;
    dbsRequested.current = true;
    listExperienceDbs()
      .then((r) => {
        if (!mounted.current) return;
        const rows = r.dbs ?? [];
        setDbs(rows);
        setDb(pickDefaultExperienceDb(rows));
      })
      .catch((e) => { if (mounted.current) setDbsErr(errorText(e)); });
  }, [mounted]);

  // 教训：库或桶一变就重取（桶作为查询参数下发——过滤是库的活，不在前端筛）。
  useEffect(() => {
    if (!db) return;
    let alive = true;
    setVisibleLessonCount(LESSON_PAGE_SIZE);
    setLoading(true); setLessons(null); setLessonsErr(null);
    listExperienceLessons({ db, bucket: bucket || undefined, limit: LESSON_LIMIT })
      .then((r) => { if (alive) setLessons(sortLessonsNewestFirst(r.lessons ?? [])); })
      .catch((e) => { if (alive) setLessonsErr(errorText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [db, bucket]);

  // 统计是整库口径，与桶过滤无关——只跟着库走。
  useEffect(() => {
    if (!db) return;
    let alive = true;
    setStats(null); setStatsErr(null); setStatsLoading(true);
    getExperienceStats(db)
      .then((s) => { if (alive) setStats(s); })
      .catch((e) => { if (alive) setStatsErr(errorText(e)); })
      .finally(() => { if (alive) setStatsLoading(false); });
    return () => { alive = false; };
  }, [db]);

  // "库清单已经有答案了，可还是一个库都没得选" —— 统计与教训两条 effect 的早退条件
  // （if (!db) return）在这个状态下是终态而非过渡态。清单在飞时 dbs 仍是 null，故它
  // 为假，加载中照旧。
  const noStore = dbsErr !== null || (dbs !== null && db === null);
  const visibleLessons = lessons?.slice(0, visibleLessonCount) ?? [];

  const buckets: { value: string; label: string }[] = [
    { value: "", label: t("xpBucketAll") },
    ...EXPERIENCE_BUCKETS.map((b) => ({ value: b as string, label: b as string })),
  ];

  return (
    <div className="space-y-2" data-testid="experience-browser">
      <div className="text-eyebrow leading-snug text-slate-500">{t("xpIntro")}</div>
      {dbsErr && (
        <div className="font-mono text-eyebrow text-loom-red">{t("xpDbsFailed")}: {dbsErr}</div>)}
      {/* 库选择器：条数如实挂在选项上（哪个库是空的，选之前就看得见） */}
      {dbs !== null && (
        dbs.length === 0 ? (
          <div className="text-eyebrow text-slate-500">{t("xpNoDbs")}</div>
        ) : (
          <label className="flex flex-wrap items-center gap-2">
            <span className="hud-label text-eyebrow">{t("xpDb")}</span>
            <select value={db ?? ""} onChange={(e) => setDb(e.target.value)}
                    aria-label={t("xpDb")}
                    className="rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100">
              {dbs.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.file} · {t("xpLessonCount")} {d.lessons}
                </option>))}
            </select>
          </label>
        ))}
      {/* 桶过滤 chip：桶是检索隔离键，过滤即"只看这个市场状态下学到的东西" */}
      <div className="flex flex-wrap items-center gap-1">
        <span className="hud-label mr-1 text-eyebrow">{t("regimeBucket")}</span>
        {buckets.map((b) => (
          <button key={b.value || "all"} type="button" onClick={() => setBucket(b.value)}
                  aria-pressed={bucket === b.value}
                  className={`${TAB_BTN} font-mono ${bucket === b.value ? TAB_ON : TAB_OFF}`}>
            {b.label}
          </button>))}
      </div>
      {/* 统计条：后端 aggregate() 的口径，原样端上来。四态：失败 → 失败；**根本没有库**
          → 不渲染；在飞或库清单还没回来 → 加载中；载完 → StatsStrip（真空时它的
          xpStatsEmpty 才诚实）。
          审计（terminal）：第二态是这一轮补的。统计 effect 首句就是 if (!db) return，
          db 为 null 时那一发请求**从未发出**、也永远不会发，而 stats 恒为 null 已足以
          让渲染停在「加载中」——新克隆（data/experience.sqlite 尚不存在 → dbs: []）与
          库清单请求失败两条路都会撞上，屏幕上一行是「未发现经验库文件」/清单错误，
          紧挨着下一行是一个永远转下去的「加载中」。
          判据不能写成 db === null：清单还没回来时 db 同样是 null，那是**合法**的在飞
          窗口，把它一并抹掉会退回 W3 修的老毛病。要的是"清单已回来，仍然没有库可选"。
          选择不渲染而不是新写一句文案：正下方的教训块（lessons !== null 门）在同一状态
          下本来就是静默的，与它对齐即可，两种语言都不必新增词条。 */}
      <div className="space-y-1">
        <div className="hud-label text-eyebrow">{t("xpStats")}</div>
        {statsErr
          ? <div className="font-mono text-eyebrow text-loom-red">{t("xpStatsFailed")}: {statsErr}</div>
          : noStore
            ? null
            : statsLoading || stats === null
              ? <div className="text-eyebrow text-slate-500" data-testid="xp-stats-loading">{t("loading")}</div>
              : <StatsStrip stats={stats} />}
      </div>
      {/* 教训表（最新在上） */}
      {lessonsErr && (
        <div className="font-mono text-eyebrow text-loom-red">{t("xpLessonsFailed")}: {lessonsErr}</div>)}
      {loading && <div className="text-eyebrow text-slate-500">{t("loading")}</div>}
      {!loading && !lessonsErr && lessons !== null && (
        lessons.length === 0
          ? <div className="text-eyebrow text-slate-500" data-testid="xp-empty">{t("xpEmpty")}</div>
          : (
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <div className="hud-label text-eyebrow">
                  {t("xpLessons")} ({visibleLessons.length}/{lessons.length}{lessons.length >= LESSON_LIMIT ? "+" : ""})
                </div>
                {/* T3：导出的是**当前这一批已取回的行**（受 LESSON_LIMIT 截断，与标题
                    上的 `+` 说同一件事）——标题里把条数说清楚，别让人以为拿到了整库。 */}
                <button type="button" data-testid="xp-lessons-csv"
                        title={`${t("exportLessonsHint")}: ${lessons.length}${
                          lessons.length >= LESSON_LIMIT ? "+" : ""}`}
                        onClick={() => downloadText(
                          `alphaloom_lessons_${db ?? "unknown"}.csv`,
                          "text/csv", lessonsCsv(lessons))}
                        className="rounded border border-edge bg-bg/40 px-2 py-0.5
                                   text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                  {t("exportCsv")}
                </button>
              </div>
              {visibleLessons.map((row, i) => (
                <LessonRow key={`${String(row.bucket ?? "")}:${String(row.trade_key ?? i)}`}
                           row={row} />))}
              {lessons.length > LESSON_PAGE_SIZE && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {visibleLessonCount < lessons.length && (
                    <button type="button" data-testid="xp-lessons-more"
                            onClick={() => setVisibleLessonCount((count) => Math.min(count + LESSON_PAGE_SIZE, lessons.length))}
                            className="rounded border border-loom-blue/40 bg-loom-blue/10 px-2 py-1 text-xs font-semibold text-loom-blue">
                      {lang === "zh"
                        ? `再显示 ${Math.min(LESSON_PAGE_SIZE, lessons.length - visibleLessonCount)} 条`
                        : `Show ${Math.min(LESSON_PAGE_SIZE, lessons.length - visibleLessonCount)} more`}
                    </button>
                  )}
                  {visibleLessonCount > LESSON_PAGE_SIZE && (
                    <button type="button" data-testid="xp-lessons-collapse"
                            onClick={() => setVisibleLessonCount(LESSON_PAGE_SIZE)}
                            className="rounded border border-edge bg-bg/40 px-2 py-1 text-xs text-slate-400">
                      {lang === "zh" ? "收起到最近 25 条" : "Collapse to latest 25"}
                    </button>
                  )}
                </div>
              )}
            </div>
          ))}
    </div>
  );
}

/** 知识语料浏览器：清单 + 全文阅读面板（与引用 chip 共用同一个阅读器）。 */
function KnowledgeBrowser() {
  const { t } = useLang();
  const mounted = useMounted();
  const [docs, setDocs] = useState<KnowledgeDocSummary[] | null>(null);
  const [docsErr, setDocsErr] = useState<string | null>(null);
  const requested = useRef(false);
  const view = useKnowledgeDoc();

  useEffect(() => {
    if (requested.current) return;
    requested.current = true;
    listKnowledgeDocs()
      .then((r) => { if (mounted.current) setDocs(r.docs ?? []); })
      .catch((e) => { if (mounted.current) setDocsErr(errorText(e)); });
  }, [mounted]);

  return (
    <div className="space-y-2" data-testid="knowledge-browser">
      {/* 诚实说明：这就是 RAG 节点检索的那一份语料，不多不少 */}
      <div className="text-eyebrow leading-snug text-slate-500">{t("kbIntro")}</div>
      {docsErr && (
        <div className="font-mono text-eyebrow text-loom-red">{t("kbFailed")}: {docsErr}</div>)}
      {docs !== null && docs.length === 0 && (
        <div className="text-eyebrow text-slate-500" data-testid="kb-empty">{t("kbEmpty")}</div>)}
      {docs !== null && docs.length > 0 && (
        <div className="space-y-1">
          {docs.map((d) => (
            <button key={d.id} type="button" onClick={() => view.open(d.id)}
                    data-testid="kb-doc"
                    aria-expanded={view.openId === d.id}
                    className={`block w-full rounded border px-2 py-1.5 text-left ${
                      view.openId === d.id
                        ? "border-loom-violet/50 bg-loom-violet/10"
                        : "border-edge/60 bg-bg/30 hover:border-edge"}`}>
              <div className="flex items-center gap-2">
                <span className="truncate text-xs font-semibold text-slate-100">{d.title}</span>
                <span className="ml-auto shrink-0 font-mono text-eyebrow text-slate-500">
                  {d.id} · {t("kbChars")} {d.chars}
                </span>
              </div>
              <div className="mt-0.5 line-clamp-2 text-eyebrow leading-snug text-slate-400">
                {d.preview}
              </div>
            </button>))}
        </div>)}
      <KnowledgeDocPane view={view} />
    </div>
  );
}

/**
 * 记忆与知识工作区。默认折叠——展开即为两个浏览器的懒加载触发点。
 *
 * 它刻意**不属于任何一个 run**：教训与语料是跨 run 的资产，所以挂在 run 证据
 * 之外，不随选中的 run 变化，也不因为某个 run 没有报告就消失。
 * 页签一旦激活就保持挂载（只是隐藏），于是折叠/来回切都不会把已取回的数据丢掉重拉。
 */
export default function MemoryWorkspace() {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("xp");
  const [seenXp, setSeenXp] = useState(false);
  const [seenKb, setSeenKb] = useState(false);

  const toggle = () => {
    const opening = !open;
    setOpen(opening);
    if (opening && tab === "xp") setSeenXp(true);
    if (opening && tab === "kb") setSeenKb(true);
  };
  const pick = (next: Tab) => {
    setTab(next);
    if (next === "xp") setSeenXp(true); else setSeenKb(true);
  };

  return (
    <div className="panel p-3 space-y-2" data-testid="memory-workspace">
      <div className="flex flex-wrap items-center gap-2">
        <div className="hud-label text-loom-violet">{t("memoryWorkspace")}</div>
        <button type="button" onClick={toggle} aria-expanded={open}
                className="ml-auto rounded border border-edge bg-bg/40 px-2 py-1
                           text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
          {open ? t("collapse") : t("expand")}
        </button>
      </div>
      {!open && (
        <div className="text-eyebrow leading-snug text-slate-500">{t("memoryWorkspaceHint")}</div>)}
      {open && (
        <div className="flex flex-wrap gap-1">
          <button type="button" onClick={() => pick("xp")} aria-pressed={tab === "xp"}
                  className={`${TAB_BTN} ${tab === "xp" ? TAB_ON : TAB_OFF}`}>
            {t("xpBrowser")}
          </button>
          <button type="button" onClick={() => pick("kb")} aria-pressed={tab === "kb"}
                  className={`${TAB_BTN} ${tab === "kb" ? TAB_ON : TAB_OFF}`}>
            {t("kbBrowser")}
          </button>
        </div>)}
      {seenXp && (
        <div className={open && tab === "xp" ? "" : "hidden"}><ExperienceBrowser /></div>)}
      {seenKb && (
        <div className={open && tab === "kb" ? "" : "hidden"}><KnowledgeBrowser /></div>)}
    </div>
  );
}
