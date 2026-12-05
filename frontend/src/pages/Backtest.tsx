// frontend/src/pages/Backtest.tsx
// Backtest Lab —— 与 Agent Desk 同构的证明优先布局（spec:
// docs/superpowers/specs/2026-07-11-backtest-lab-redesign-design.md）。
// 命令栏 → ProofHeader + ReplayCycle → 双轨主区（市场回放 | 证据工作区）。
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import CandleChart, { type Candle, type Fill } from "../components/CandleChart";
import EquityChart from "../components/EquityChart";
import GateView from "../components/GateView";
import { Badge, Metric } from "../components/live";
import { ProofHeader, type SealState } from "../components/live/ProofHeader";
import { EvidencePanel } from "../components/backtest/EvidencePanel";
import { ReplayCycle, type ReplayStatus } from "../components/backtest/ReplayCycle";
import { compileLoom, deleteMarketDataset, deleteRun, fetchMarketData, getBlueprint, getCandles,
         getMarketCatalog, getNodes, getRun, getTrace, importMarketData, labelRun, listBlueprints,
         listMarketDatasets, listRuns, pruneRuns, startRun, type MarketDataset } from "../lib/api";
import { buildBacktestRunBody, clampWindowValue, configFromRunParams, initialBacktestConfig,
         fromDatetimeLocal, newSplitGroupId, replayCandlesForCursor, splitWindow, SPLIT_RATIOS,
         toDatetimeLocal, type BacktestConfig, type MarketWindow, type SplitDeclaration,
         type SplitRatio } from "../lib/backtestConfig";
import { diffMetrics, extractMetrics, fmtMetric, fmtMetricValue, windowPreset,
         type RunMetrics } from "../lib/backtestCompare";
import { filterRunsForBlueprint, isLiveSessionRow, isStrategyFill, isValidWindow, MAX_COMPARE,
         runFileTag, shortRunId, statusChipClass, toCsv, toggleCompareSelection,
         type RunListRow } from "../lib/backtestHistory";
import { pickDefaultBlueprint, runDefaultsFromLoom, type GalleryItem } from "../lib/demoDefaults";
import { barToMs } from "../lib/liveDesk";
import { localize, type Loom, type NodeDef } from "../lib/loom";
import { OKX_BARS, parseCsvCandles } from "../lib/marketData";
import { finishEntry, mergeRail, progressEntry, startRunEntry, type LiveRuns } from "../lib/runManager";
import { BLUEPRINT_SWEEP_PREFIX, blueprintSweepOptions, DEFAULT_SWEEP_INPUT, loomWithNodeParam,
         parseSweepValues, suggestSweepInput, sweepLabel, sweepTargetFromKey,
         type SweepParseResult } from "../lib/sweepValues";
import { openRunSocket } from "../lib/ws";
import { useLang } from "../lib/i18n";
import { formatCount, formatDate, formatDateTime, formatTime } from "../lib/formatLocale";
import { useRuntimeMode } from "../lib/runtimeModeContext";
import { fingerprintLoom, usePublishGraphSurface, type GraphSurfaceState } from "../lib/graphContext";
import type { TraceRow } from "../lib/insights";

const EMPTY: Loom = { id: "empty", name: "No blueprint", nodes: [], edges: [], meta: {} };

// F-Task 2：数据 block 的 CSV 导入读取——FileReader 而非 File.prototype.text()，
// 后者在部分测试运行时（vitest/jsdom 的 File 实现）缺失；FileReader 是更广泛
// 支持（含真实浏览器与 jsdom）的读取路径。
function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("file read failed"));
    reader.readAsText(file);
  });
}

// B3（missing-UI W2）：客户端下载——把一段已经在手里的文本落成文件。后端没有导出
// 端点，也不该为了导出再造一条能失败的网络路径：这里的每一份内容都来自页面已经
// 取到并正在渲染的数据（Studio 的 onExport / LiveDesk 的分析导出同一配方）。
function downloadText(filename: string, mime: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// missing-UI W2 review（browser-verified）：成交面板的两个计数各有各的定义——面板
// 数的是 visibleFills（已载入 K 线窗口内、且回放已走到光标的那些），导出数的是
// fills（该 run 报告里的全部成交）。重开一条最后几笔成交落在已载入窗口之外的历史
// run 时，两者会差出几条（实测 55 vs 56）：两个裸数字并排却不说差在哪，等于让读者
// 自己去猜哪个才算数。差异存在时把这句理由写到屏幕上（面板 hover + 导出按钮 hover
// 共用同一句），谁都不改自己数的是什么。
// F-CSV（owner ruling id29 option B）：把测到的间隔说成人话。命中 OKX 词表里的某个
// 周期就用那个周期码（"1H"）——那是用户在 <select> 里看到的同一套词汇；命中不了
// （不规则导出、分钟以下、或某个我们不支持的周期）就如实报毫秒，绝不四舍五入到
// 一个我们其实没测到的周期码上。barToMs 是唯一的 bar→ms 真源（lib/liveDesk），
// 这里反向扫它而不是另抄一份表，两侧因此不可能对不上。
function describeBarSpacing(ms: number): string {
  const match = OKX_BARS.find((bar) => barToMs(bar) === ms);
  return match ?? `${ms}ms`;
}

const FILLS_WINDOW_REASON = {
  zh: "面板计数只含已载入 K 线窗口内的成交（回放中还要已走到光标处）；全部 = 该 run 报告里的成交总数",
  en: "The panel counts only fills inside the loaded candle window (and, mid-replay, only up to the cursor); "
    + "the total is every fill in this run's report",
} as const;

const COPY = {
  zh: {
    control: "BACKTEST CONTROL", title: "Backtest Lab",
    subtitle: "历史实验：选蓝图、市场、周期与精确窗口，然后回放证据。",
    blueprint: "蓝图", market: "市场", bar: "周期",
    dataReady: "K线", dataNone: "无数据窗口", compiled: "已编译", compileFail: "编译失败",
    // 审计 B（truncation honesty）：取数命中 5000 上限时手里这批是**升序截断**的样本，
    // 不是窗口的全部——徽章前面加 ≥、并把"总棒数不可知"这件事说出来。
    dataReadyCapped: (n: number) => `K线 ≥${n}`,
    dataCapTitle: "取数上限 5000（升序截断）：这个窗口的真实棒数比这个数大，具体多少本页无从知道",
    candlesTruncated:
      "K 线取数上限 5000：图表只覆盖本窗口最早的 5000 根，窗口总棒数不可知——进度分母显示 ?，"
      + "回放走过第 5000 根后图表不再跟随",
    progressUnknownTitle: "窗口总棒数不可知（K 线取数被 5000 上限截断）——不拿截断样本冒充分母",
    // 审计复审：0 根 K 线也是"数不清"，但理由完全不同——不能拿"被 5000 截断"去解释一个空数组。
    progressNoCandlesTitle: "这一发的 K 线一根都没取回来（数据集可能已在 run 之后被删、"
      + "端点失败，或落库参数缺 inst/bar），窗口总棒数无从得知——分母写 ?，"
      + "左边的游标来自这一发自己报的 idx，不夹紧",
    start: "开始", stop: "停止",
    stopNoSocket: "本页没有这条 run 的实时通道（断连或在别处启动），无法从这里停止",
    // review NOTE 7：WS 词表的 error:* 收场时用"断连/别处启动"的话术是指错了病因。
    stopRunFailed: "该 run 已以错误收场——没有仍在运行、可供停止的东西",
    // B1（missing-UI W2）：批量停止——扫参/切分一次能发到 4 路，逐个点 停止 是唯一
    // 收手方式。只对本页仍握着 socket 的 run 发 {"cmd":"stop"}，不关 socket、不清
    // 状态：各路的 onmessage/onClose 自己收场（与按行 停止 同一条路径）。
    stopAll: "全部停止",
    stopAllTitle: "向本页仍在跑的每一条 run 各发一次停止（各自的收场由它们自己的事件落地）",
    marketReplay: "市场回放", status: "状态", progress: "进度", equity: "权益",
    summary: "运行摘要",
    // B4：聚焦 run 的短 id chip 点一下复制**完整** id（title 里也是完整 id）——
    // 短 id 是给眼睛看的，贴进 curl/日志检索要的是全长那一串。
    copyRunId: "复制完整 run id", copied: "已复制",
    fills: "成交", noFills: "尚无成交；RiskGate 只放行盖章订单。", empty: "当前窗口暂无 K 线",
    // B③ 配套：制度性结算腿（backend SETTLEMENT_TAGS = eod_close | halt_close）。
    settlementLegs: (n: number) => `（含 ${n} 笔结算平仓）`,
    settlementLegsTitle:
      "结算平仓不是策略下的单，而是引擎强制的平仓：halt_close 是熔断棒上的清算，"
      + "eod_close 是数据耗尽后的收盘强平。它们计入成交笔数，但不构成"
      + "「这套策略下过单」——盖章判决已排除它们",
    setup: "SETUP", collapse: "折叠", expand: "展开",
    winStart: "开始", winEnd: "结束", cash: "资金", fee: "手续费",
    slippage: "滑点 (bps)",
    presetWeek: "最近一周", presetMonth: "最近一月", presetAll: "全量",
    invalidWindow: "窗口无效：开始时间晚于结束时间",
    evidence: "证据", gates: "门控", openTerminal: "在 Terminal 打开此 run →",
    // F6：run 在这里出生，测谎仪（保真度阶梯/记分卡）却只在 Eval 页——补一条带
    // ?run= 的直达链接，与 Terminal 链接并排。
    openEval: "在测谎仪打开此 run →",
    // 扫参（param sweep）：一维参数扫描——批量发射、自动命名、齐活自动对比。
    sweep: "扫参", sweepStart: "扫参启动", sweepParamLabel: "参数", sweepValuesLabel: "取值",
    sweepTooFew: "扫参取值：去重后至少 2 个", sweepTooMany: "扫参取值：去重后最多 4 个",
    sweepBadToken: (t: string) => `扫参取值无效："${t}"`,
    sweepOutOfRange: (t: string) => `扫参取值超界："${t}"`,
    sweepNotInt: (t: string) => `扫参取值须为整数："${t}"`,
    sweepProgress: (k: number, n: number) => `扫参中 ${k}/${n} 完成`,
    sweepLaunchStopped: (n: number, m: number, detail: string) =>
      `并发已满：已启动 ${n}/${m}（${detail}）`,
    // Package 2：发射失败不止 429——变异后的蓝图被编译打回（4xx）同样停止后续取值，
    // 但那不是"并发已满"，如实换一句话说，服务端 detail 原样带出。
    sweepLaunchFailed: (n: number, m: number, detail: string) =>
      `扫参中断：已启动 ${n}/${m}（${detail}）`,
    // A③：离开本页时 detach 保住了 arm，但自动对比作废了——说清"跑还在、对比没了、
    // 自己勾"，而不是让一轮扫参悄悄少一次比较。
    sweepDroppedOnLeave: (n: number) =>
      `上次离开本页时，这轮 ${n} 路扫参的自动对比已作废（各路照常在后端跑完并落库）。`
      + `要比较请在下面的运行历史里自行勾选。`,
    dismiss: "知道了",
    // Package 2：扫描目标分两组——成本参数（config 字段）与蓝图参数（节点的数值 param）。
    sweepGroupCost: "成本参数", sweepGroupBlueprint: "蓝图参数",
    sweepRange: (lo: string, hi: string) => `范围 ${lo} ~ ${hi}`,
    sweepNoBlueprintParams: "此蓝图没有可扫的数值参数",
    sweepNoSuggestion: "该参数无法自动建议取值——手动输入 2–4 个",
    // Package 3：训练/验证切分——一次发射两条 run（同蓝图同成本，只分窗口），
    // 带上 split_role/split_group，Eval 据此把验证段喂给记分卡的 valid_report。
    split: "训练/验证切分", splitRatioLabel: "比例",
    splitEnable: "启用（开始 发射一对）",
    splitBoundaryLine: (boundary: string, trainBars: number, validBars: number) =>
      `边界 ${boundary} · 训练 ~${trainBars} 根 / 验证 ~${validBars} 根`,
    splitNoWindow: "当前窗口无法切分（未设定或过短）——请先给出一段有效窗口",
    splitBoundaryOnly: (boundary: string) => `边界 ${boundary}`,
    splitBarsUnknown: "窗口超出预览上限，分段根数不可估",
    splitWarmupWarn: (validBars: number, warmup: number) =>
      `验证段 ~${validBars} 根 < 预热期 ${warmup} 根——验证段自含预热，过短将不足以出信号`,
    splitArmedHint: "切分已启用：开始 将发射 训练/验证 一对",
    splitArmedNoWindow: "切分已启用，但当前窗口切不动——开始 将只发一条 run",
    splitSweepConflict: "切分与扫参一次只能用一个",
    splitLabelTrain: (pct: number) => `训练 ${pct}%`,
    splitLabelValid: (pct: number) => `验证 ${pct}%`,
    splitValidFailed: (detail: string) =>
      `切分只发出一半：训练段已启动，验证段发射失败（${detail}）——记分卡仍将只有样本内证据`,
    // B③ 配套（诚实用词）：这个数是 report.bars ——**已处理**棒数，不是数据集大小。
    // 两者对跑完的 run 相等，但被熔断/按停的 run 只处理了窗口的一小截（B③ 之后
    // 熔断 run 的 report.bars 就是熔断棒的 index+1），管它叫"数据集"是在替一个
    // 截断值冒充窗口规模。后端也正是拿 report.bars 与 warmup_bars 比出这条警示的。
    warmupWarn: (bars: number, warmup: number) =>
      `已处理 ${bars} 根 < 预热期 ${warmup} 根——全程处于指标偏差期/闸门期`,
    haltedPrefix: "熔断", haltedUnknown: "无原因记录",
    history: "运行历史", historyEmpty: "此蓝图暂无历史运行", rerun: "重跑",
    // F2：命令栏/表头的 重跑 = 当前配置再跑一次（既有语义，标题点明）；按行 ↻ =
    // 用那条 run 自己冻结的参数与蓝图重跑，两者不是一回事。
    rerunCurrentTitle: "用当前配置重跑（表单里的窗口/成本/蓝图）",
    rerunFrozenTitle: "用该运行冻结的参数与蓝图重跑",
    rerunNoBlueprint: "该运行未保存冻结蓝图（旧记录）——已用当前画布上的蓝图重跑，参数仍取自该运行",
    // 审计 W3（misleading-copy）：什么都没发射的分支要有自己的话——上面那句
    // 过去被复用在这里，对着一次根本没发生的重跑说"已用当前画布上的蓝图重跑"。
    rerunNothingToLaunch: "该运行未保存冻结蓝图（旧记录），当前画布也是空的——没有可发射的蓝图，未执行重跑",
    rerunFailed: (m: string) => `重跑失败：${m}`,
    // 审计 W3：改名失败（run 已被清理 404 / 网络）不再静默吞掉——留在编辑态并内联说明。
    renameFailed: (m: string) => `改名失败：${m}`,
    // F5：历史轨默认 10 行，展开到 50——更早的运行不再悄悄变得不可重开/不可对比。
    showMore: "显示更多", showLess: "收起",
    colStatus: "状态", colCreated: "创建时间", colPnl: "净盈亏", colCmp: "对比",
    compare: "对比", compareHint: "勾选最多 4 个已完成的运行进行对比",
    // B5：清空对比勾选——勾满 4 个之后逐个取消是唯一退路。
    compareClear: "清空",
    // 审计 B（dead controls）：勾选解析只在**当前可见的**轨行里找——被收起/挤出上限的
    // 那些勾还占着 4 个名额，而清空键此前藏在"对比表已成形"的条件里，一起消失。
    compareOutOfView: (n: number) => `另有 ${n} 个勾选不在当前视图内（点 显示更多 让它们回到轨上）`,
    compareCapTitle: "对比最多 4 条：先取消一个已勾选的，或点 清空",
    baseline: "基线",
    // B2（missing-UI W2）：运行生命周期——按行删除（含落库报告与录制）与批量清理。
    // 删除是不可恢复的，两条路径都先 confirm 点名删的是什么。
    deleteRunLabel: "删除",
    deleteRunConfirm: (name: string) => `删除运行 ${name}？连同它的落库报告与录制一并删除，不可恢复。`,
    // 审计 B（run taxonomy）：实盘会话与回测共用 runs 表、共用 blueprint_id——轨上
    // 必须看得出是哪一种，而删一场实盘会话销毁的是它自己那份不可再生的分析库。
    liveSessionChip: "实盘",
    liveSessionChipTitle: "这一行是一场实盘会话（落库 params.mode=live），不是回测——它没有冻结的回测窗口",
    liveRerunBlocked: "实盘会话无法按它自己冻结的参数重跑：会话 params 里没有回测窗口/滑点/回放速度，"
      + "照发只会得到一条全量数据集的回测",
    deleteLiveConfirm: (name: string) =>
      `删除实盘会话 ${name}？连同它自己的分析库（live_<id>.sqlite：逐棒 LLM 分析与成交记录）一并删除，`
      + "不可再生、不可恢复。",
    pruneDoneSkippedLive: (n: number, skipped: number) =>
      `已清理 ${n} 条（另有 ${skipped} 场实盘会话被跳过——后端 prune 不动实盘行）`,
    deleteRunFailed: (m: string) => `删除失败：${m}`,
    // 409 run_active 是后端的稳定错误码——翻成人话，而不是把机器码摆给用户。
    deleteRunActive: "该 run 仍在运行——先停下来（或等它走到终态）再删",
    // 批量清理：后端 prune 作用于**整个运行库**（不限本蓝图），按钮上的计数却只
    // 数得到本蓝图轨上的行——这个差必须在 title 与 confirm 里说清楚，返回的 N 也
    // 因此可能大于按钮上的数字。
    pruneLabel: (n: number) => `清理失败/中断 ${n}`,
    pruneTitle: "清理所有 失败/中断 的运行（作用于整个运行库，不限本蓝图；按钮上的计数只数本蓝图轨上的行）",
    pruneConfirm: "清理所有 失败/中断 的运行？作用于整个运行库（不限本蓝图），不可恢复。",
    pruneDone: (n: number) => `已清理 ${n} 条`,
    pruneFailed: (m: string) => `清理失败：${m}`,
    // B3：导出——屏幕上的证据要能带走。成交导出的是聚焦 run 报告里的**全部**成交
    // （面板本身只显示最近 8 条）；报告导出的是这条 run 的落库 report 原样。
    exportFills: "成交 CSV", exportReport: "报告 JSON", exportCompare: "CSV",
    exportFillsTitle: `导出该 run 的全部成交（不是面板里列出的最近 8 条）——${FILLS_WINDOW_REASON.zh}`,
    // 面板计数与导出计数不一致时的屏上限定——不用悬停也看得出哪个是子集。
    fillsWindowGap: (visible: number, total: number) => `${visible} / 全部 ${total}`,
    fillsWindowReason: FILLS_WINDOW_REASON.zh,
    exportReportTitle: "导出该 run 的落库报告 JSON（原样，不裁剪）",
    exportCompareTitle: "导出下方对比表（已选运行 × 可见指标行）",
    // 审计 W2：对比表首列表头 + 历史轨 live 行的棒计数前缀。
    compareMetricTh: "指标",
    liveBarNo: (n: number) => `第 ${n} 根`,
    // F-Task 2：数据 block —— OKX 回补 + CSV 导入（inst/bar 取自本区块的输入，
    // 与命令栏的市场/周期选择器各自独立）。
    dataBlock: "数据", dataInst: "标的", dataCount: "数量", dataFetch: "拉取",
    // F4：定向回补——end_ms 后端早已支持（MarketFetchIn.end_ms），此前无入口，
    // 只能反复拉"最近 N 根"。留空 = 从此刻向前（与既往完全一致）。
    dataEnd: "截止时间", dataEndHint: "可选：从该时刻向前回补；留空=最新",
    dataFetching: "拉取中…", dataCsv: "CSV 导入", dataInstRequired: "请先填写标的",
    // 审计 B（label vs computation）：这个数是**写入行数**（okx_backfill 回的
    // len(candles)），store 用 INSERT OR REPLACE 落盘——同一个窗口再拉一次，N 一模一样
    // 而库存一根没长。"已入库"是在替一个覆盖写声称增量。
    dataInserted: (n: number) => `${n} 根已写入（同 ts 的旧值被覆盖）`,
    dataWrittenWindow: (start: string, end: string) => `窗口 ${start} ~ ${end}`,
    // W3：库存管理——精确存量数据集列表 + 按 (inst,bar) 删除。
    inventory: "库存", datasetDelete: "删除", datasetEmpty: "暂无数据集",
    datasetBars: (n: number) => `${n} 根`,
    dataDeleteConfirm: (inst: string, bar: string) =>
      `删除数据集 ${inst} · ${bar}？此操作不可恢复。`,
    dataDeleted: (n: number) => `已删除 ${n} 根`,
    // F-CSV（owner ruling id29 option B）：间隔不符只**问**，不拦——两个值都点名，
    // 用户自己判断哪个才是对的（同 dataDeleteConfirm 的 window.confirm 惯例）。
    dataSpacingConfirm: (detected: string, selected: string) =>
      `文件的实际间隔是 ${detected}，当前周期选择是 ${selected}。`
      + `按选中的周期导入会让派生周期全部错位（5m/15m/1H… 都由 1m 底料现合成）。仍要导入？`,
    // W2：市场 pin——蓝图切换不再悄悄重置用户手选的市场。
    pinHint: (dInst: string, dBar: string, pInst: string, pBar: string) =>
      `蓝图默认 ${dInst} · ${dBar}，沿用你选的 ${pInst} · ${pBar}`,
    pinRevert: "用蓝图默认",
    // 审计 B（launch atomicity）：发射被打回（429 并发已满等）时旧 run 的证据原样留在
    // 屏上——错误属于**这次发射**，不是那条 run 的状态，故另起一条自己的错误行。
    launchFailed: (m: string) => `发射失败：${m}`,
    // 审计 B（zero-bar run）：报告 bars=0 的 run——全零指标不是"平盘"，是一根棒都没跑过。
    // 审计复审（cause honesty）：判据只有 bars === 0，所以不指定原因——窗口没数据、
    // 第一根棒之前被按停（runner.py 的 should_stop 在 bars += 1 之前 break）都会落到这里。
    zeroBarsWarn: "这条 run 处理了 0 根棒——下面的全零指标不是一个结果。报告没说为什么是 0 根"
      + "（窗口在库里没有数据、第一根棒之前就被按停，都会落到这里）",
    // 审计 B（run lifecycle）：socket 断了但后端那条 run 还在跑——如实说，别标错、别藏。
    railDisconnected: "本页与这条 run 的实时通道已断（后端可能仍在跑）——无法从这里停止",
  },
  en: {
    control: "BACKTEST CONTROL", title: "Backtest Lab",
    subtitle: "Historical experiment: choose a blueprint, market, bar, and exact window; then replay the evidence.",
    blueprint: "Blueprint", market: "Market", bar: "Bar",
    dataReady: "candles", dataNone: "no data window", compiled: "compiled", compileFail: "compile failed",
    dataReadyCapped: (n: number) => `candles ≥${n}`,
    dataCapTitle: "Candle fetch caps at 5000 (earliest-first truncation): this window holds more bars "
      + "than that, and this page cannot know how many",
    candlesTruncated:
      "Candle fetch caps at 5000: the chart covers only the earliest 5000 bars of this window, so the "
      + "window's true bar count is unknown — the progress denominator reads ?, and the chart stops "
      + "tracking past bar 5000",
    progressUnknownTitle: "The window's total bar count is unknown (the candle fetch hit the 5000 cap) — "
      + "a truncated sample is not passed off as the denominator",
    progressNoCandlesTitle: "None of this run's candles could be loaded (the dataset may have been deleted "
      + "after it ran, the endpoint may have failed, or the stored params carry no inst/bar), so the "
      + "window's total bar count is unknown — the denominator reads ?, and the cursor on the left is the "
      + "run's own reported idx, unclamped",
    start: "Start", stop: "Stop",
    stopNoSocket: "This page has no live link to this run (disconnected or started elsewhere); it cannot be stopped from here",
    stopRunFailed: "This run already ended in an error — there is nothing still running to stop",
    stopAll: "Stop all",
    stopAllTitle: "Send one stop to every run this page is still tracking (each run settles through its own events)",
    marketReplay: "Market replay", status: "status", progress: "progress", equity: "equity",
    summary: "Summary",
    copyRunId: "Copy the full run id", copied: "copied",
    fills: "Fills", noFills: "No fill yet; RiskGate only lets stamped orders reach execution.",
    settlementLegs: (n: number) => ` (incl. ${n} settlement close)`,
    settlementLegsTitle:
      "A settlement close is not an order the strategy placed — the engine forces it: "
      + "halt_close liquidates on the circuit-break bar, eod_close flattens when the data "
      + "runs out. They count as fills, but they do not make it true that this strategy "
      + "traded — the seal verdict excludes them",
    empty: "No candles in this window",
    setup: "SETUP", collapse: "collapse", expand: "expand",
    winStart: "Start", winEnd: "End", cash: "Cash", fee: "Fee",
    slippage: "Slippage (bps)",
    presetWeek: "Last week", presetMonth: "Last month", presetAll: "Full range",
    invalidWindow: "Invalid window: start is after end",
    evidence: "Evidence", gates: "Gates", openTerminal: "Open this run in Terminal →",
    openEval: "Open this run in the lie detector →",
    sweep: "Sweep", sweepStart: "Start sweep", sweepParamLabel: "Param", sweepValuesLabel: "Values",
    sweepTooFew: "sweep values: at least 2 after dedupe",
    sweepTooMany: "sweep values: at most 4 after dedupe",
    sweepBadToken: (t: string) => `invalid sweep value: "${t}"`,
    sweepOutOfRange: (t: string) => `sweep value out of range: "${t}"`,
    sweepNotInt: (t: string) => `sweep value must be an integer: "${t}"`,
    sweepProgress: (k: number, n: number) => `sweeping ${k}/${n} done`,
    sweepLaunchStopped: (n: number, m: number, detail: string) =>
      `concurrency full: launched ${n}/${m} (${detail})`,
    sweepLaunchFailed: (n: number, m: number, detail: string) =>
      `sweep stopped: launched ${n}/${m} (${detail})`,
    sweepDroppedOnLeave: (n: number) =>
      `Leaving this page dropped the auto-comparison for that ${n}-arm sweep `
      + `(each arm still finished and was stored on the backend). `
      + `Tick the rows you want to compare in the run history below.`,
    dismiss: "Dismiss",
    sweepGroupCost: "Cost params", sweepGroupBlueprint: "Blueprint params",
    sweepRange: (lo: string, hi: string) => `range ${lo} ~ ${hi}`,
    sweepNoBlueprintParams: "No numeric blueprint params to sweep",
    sweepNoSuggestion: "No suggested values for this param — type 2–4 values",
    split: "Train/valid split", splitRatioLabel: "Ratio",
    splitEnable: "Enable (Start launches a pair)",
    splitBoundaryLine: (boundary: string, trainBars: number, validBars: number) =>
      `boundary ${boundary} · train ~${trainBars} bars / valid ~${validBars} bars`,
    splitNoWindow: "This window cannot be split (unset or too short) — set a valid window first",
    splitBoundaryOnly: (boundary: string) => `boundary ${boundary}`,
    splitBarsUnknown: "Window exceeds the preview limit — per-segment bar counts cannot be estimated",
    splitWarmupWarn: (validBars: number, warmup: number) =>
      `valid segment ~${validBars} bars < warmup ${warmup} — the valid segment carries its own warmup; `
      + "too short and it cannot produce a signal",
    splitArmedHint: "Split armed: Start launches a train/valid pair",
    splitArmedNoWindow: "Split armed, but this window cannot be split — Start will launch a single run",
    splitSweepConflict: "Split and sweep: only one at a time",
    splitLabelTrain: (pct: number) => `train ${pct}%`,
    splitLabelValid: (pct: number) => `valid ${pct}%`,
    splitValidFailed: (detail: string) =>
      `Only half the split launched: the train segment started, the valid segment failed (${detail}) — `
      + "the scorecard will still have in-sample evidence only",
    warmupWarn: (bars: number, warmup: number) =>
      `processed ${bars} bars < warmup ${warmup} — the whole run sits in the indicator bias window`,
    haltedPrefix: "Circuit-broken", haltedUnknown: "no reason recorded",
    history: "Run history", historyEmpty: "No runs yet for this blueprint", rerun: "Rerun",
    rerunCurrentTitle: "Rerun with the current config (the window/costs/blueprint in the form)",
    rerunFrozenTitle: "Rerun with this run's frozen params and blueprint",
    rerunNoBlueprint: "This run has no frozen blueprint (legacy record) — reran with the blueprint "
      + "currently on the canvas; the params still came from that run",
    rerunNothingToLaunch: "This run has no frozen blueprint (legacy record) and the canvas is empty — "
      + "nothing to launch, so no rerun was started",
    rerunFailed: (m: string) => `Rerun failed: ${m}`,
    renameFailed: (m: string) => `Rename failed: ${m}`,
    showMore: "Show more", showLess: "Show less",
    colStatus: "Status", colCreated: "Created", colPnl: "Net PnL", colCmp: "Cmp",
    compare: "Compare", compareHint: "Check up to 4 completed runs to compare",
    compareClear: "clear",
    compareOutOfView: (n: number) =>
      `${n} selected run(s) are outside the current view — press Show more to bring them back onto the rail`,
    compareCapTitle: "Compare holds at most 4 runs: uncheck one, or press clear",
    baseline: "baseline",
    deleteRunLabel: "Delete",
    deleteRunConfirm: (name: string) =>
      `Delete run ${name}? Its recorded report and recording go with it. This cannot be undone.`,
    liveSessionChip: "LIVE",
    liveSessionChipTitle: "This row is a live session (params.mode=live as stored), not a backtest — "
      + "it carries no frozen backtest window",
    liveRerunBlocked: "A live session cannot be rerun from its own frozen params: the session's params "
      + "carry no backtest window, slippage or playback speed, so launching it would just produce a "
      + "full-dataset backtest",
    deleteLiveConfirm: (name: string) =>
      `Delete live session ${name}? Its own analysis store (live_<id>.sqlite: the per-bar LLM analysis `
      + "and fills) goes with it. That store cannot be regenerated, and this cannot be undone.",
    pruneDoneSkippedLive: (n: number, skipped: number) =>
      `Cleared ${n} runs (${skipped} live session(s) skipped — the backend prune never touches live rows)`,
    deleteRunFailed: (m: string) => `Delete failed: ${m}`,
    deleteRunActive: "This run is still running — stop it (or wait for a terminal status) before deleting it",
    pruneLabel: (n: number) => `Clear failed/interrupted ${n}`,
    pruneTitle: "Clear every failed/interrupted run (store-wide, not just this blueprint; "
      + "the count on the button only counts this blueprint's rows)",
    pruneConfirm: "Clear every failed/interrupted run? This is store-wide (not just this blueprint) "
      + "and cannot be undone.",
    pruneDone: (n: number) => `Cleared ${n} runs`,
    pruneFailed: (m: string) => `Prune failed: ${m}`,
    exportFills: "Fills CSV", exportReport: "Report JSON", exportCompare: "CSV",
    exportFillsTitle: `Exports every fill of this run (not just the last 8 the panel lists) — ${FILLS_WINDOW_REASON.en}`,
    fillsWindowGap: (visible: number, total: number) => `${visible} / ${total} total`,
    fillsWindowReason: FILLS_WINDOW_REASON.en,
    exportReportTitle: "Export this run's recorded report JSON, verbatim",
    exportCompareTitle: "Export the comparison table below (selected runs × visible metric rows)",
    compareMetricTh: "metric",
    liveBarNo: (n: number) => `bar ${n}`,
    dataBlock: "Data", dataInst: "Instrument", dataCount: "Count", dataFetch: "Fetch",
    dataEnd: "End at", dataEndHint: "Optional: backfill backwards from this moment; empty = latest",
    dataFetching: "Fetching…", dataCsv: "CSV import", dataInstRequired: "Instrument required",
    dataInserted: (n: number) => `${n} candles written (existing timestamps overwritten)`,
    dataWrittenWindow: (start: string, end: string) => `window ${start} ~ ${end}`,
    inventory: "Inventory", datasetDelete: "Delete", datasetEmpty: "No datasets stored",
    datasetBars: (n: number) => `${n} bars`,
    dataDeleteConfirm: (inst: string, bar: string) =>
      `Delete dataset ${inst} · ${bar}? This cannot be undone.`,
    dataDeleted: (n: number) => `${n} candles deleted`,
    dataSpacingConfirm: (detected: string, selected: string) =>
      `The file's actual spacing is ${detected}, but the selected bar is ${selected}. `
      + `Importing under the selected bar misaligns every derived timeframe `
      + `(5m/15m/1H… are synthesized from the 1m base). Import anyway?`,
    pinHint: (dInst: string, dBar: string, pInst: string, pBar: string) =>
      `Blueprint default ${dInst} · ${dBar}; keeping your ${pInst} · ${pBar}`,
    pinRevert: "Use blueprint default",
    launchFailed: (m: string) => `Launch failed: ${m}`,
    zeroBarsWarn: "This run processed 0 bars — the all-zero metrics below are not a result. The report does "
      + "not say why it was 0 (an empty stored window, or a stop before the first bar, both land here)",
    railDisconnected: "This page lost its live link to this run (the backend may still be running it) — "
      + "it cannot be stopped from here",
  },
} as const;

type HistoryRow = RunListRow & { report?: Record<string, unknown> | null };

// 指标标签双语（审计 W2）：摘要条与对比表共用——键仍是机器词（data-testid /
// RunMetrics 字段不动），仅展示标签按 lang 取。en 与既有屏上文案逐字一致。
const COMPARE_METRIC_LABELS: [keyof RunMetrics, { zh: string; en: string }][] = [
  ["net_pnl", { zh: "净盈亏", en: "Net PnL" }],
  ["return_pct", { zh: "收益率 %", en: "Return %" }],
  ["max_dd", { zh: "最大回撤", en: "Max DD" }],
  ["trades", { zh: "成交数", en: "Trades" }],
  ["win_rate", { zh: "胜率", en: "Win rate" }],
  ["profit_factor", { zh: "盈亏比", en: "Profit factor" }],
  ["slippage_bps", { zh: "滑点 bps", en: "Slippage bps" }],
];

// 审计 B（metric honesty）：对比表的 delta 此前一律按**符号**着色——于是回撤变深
// （+0.132）与净利变多用的是同一个 loom-green，而这个文件在别处（净利符号、买入侧、
// 数据集就绪）用绿只表示"更好"。方向表把"更大"与"更好"分开：
//  · higher：净利/收益率/胜率/盈亏比——越大越好；
//  · lower ：最大回撤——越大越坏；
//  · neutral：成交数（无好坏）与滑点 bps（用户自己在扫参里选的成本档，不是成绩）。
const METRIC_DIRECTION: Record<keyof RunMetrics, "higher" | "lower" | "neutral"> = {
  net_pnl: "higher",
  return_pct: "higher",
  win_rate: "higher",
  profit_factor: "higher",
  max_dd: "lower",
  trades: "neutral",
  slippage_bps: "neutral",
};

/** delta 的着色：按指标方向判"改善/恶化"，无好坏的指标一律中性（不占绿也不占红）。 */
function deltaToneClass(key: keyof RunMetrics, delta: number): string {
  const dir = METRIC_DIRECTION[key];
  if (dir === "neutral" || delta === 0) return "text-slate-400";
  const better = dir === "higher" ? delta > 0 : delta < 0;
  return better ? "text-loom-green" : "text-loom-red";
}

type CompileIssue = { code: string; message: string; node_id?: string };
type WorkspaceTab = "evidence" | "gates";
// W1：一个 run 的市场窗口参数——结果属于 RUN，config 表单只是发射台。图表跟着
// 聚焦 run 的参数取 K 线，而不是 config 预览窗口。
type RunParams = { inst: string; bar: string; start_ms?: number; end_ms?: number };
// W1：改配置/重开历史 run 后，命令栏 停止 只该对"还能停"的 run 亮着——后端词表
// 的终态 + WS 词表的 done 都不可停（点了也只是对早已关闭的 socket 空发）。
// 审计 W1（dead-control major）：终态之外还有三个可达状态里 socks 没这条 socket——
// disconnected / error:*（onClose 与 error 分支都会删 socket）、跨会话打开的
// running 历史行（本页从未有过它的 socket）。后端停 run 的唯一通道是这条 WS 的
// {"cmd":"stop"}（backend/alphaloom/api 无 REST stop 端点），没有 socket 就真的
// 停不了：按钮如实禁用并给 title 说明，而不是点了空发一个可选链 no-op。
const TERMINAL_STATUSES = new Set(["done", "completed", "halted", "stopped", "failed", "interrupted"]);
// 扫参 tracker：一轮扫参的全部状态挂在同一个对象上——ref 存它做身份校验（蓝图
// 切换/清理后迟到的 finalize 必须整体放弃），sweepView 存同一对象做渲染镜像。
// F5：历史轨的默认视图仍是 10 行（改动前的硬上限）；显示更多 展开到 50。上限存在
// 的理由未变（每行都要懒取一次 getRun），只是不再把更早的运行永久挡在页面外。
const HISTORY_CAP_DEFAULT = 10;
const HISTORY_CAP_EXPANDED = 50;
// 预览 K 线的取数上限（GET /api/market/candles 的 limit）。它是**升序截断**的：一个月
// 的 1m 数据只会回到最早的 5000 根，窗口后半段一根都没有。Package 3 的分段棒数据此
// 判断"数得清 / 数不清"——数不清时绝不拿截断的样本去下结论（reviewer FOLD 1）。
const PREVIEW_CANDLE_LIMIT = 5000;
type SweepTracker = {
  ids: string[];        // 已成功发射的 run_id（顺序 = 取值顺序）
  blueprintId: string;
  launching: boolean;   // 发射循环仍在进行——完成检查须等它收尾
  finalizing: boolean;  // finalize 已启动——防重入
};
// ── A③：detach 时作废的扫参对比，留给下一次挂载的一条便签 ──────────────────
// 文档化的 key（与 studioHandoff 的 PENDING_STUDIO_LOOM_KEY 同一套习惯：
// sessionStorage、读到即删、坏数据一律当没有）。存的是"哪张蓝图、几路 arm"——
// 不是 tracker 本身：见 releaseAllSockets 里为什么不恢复 tracker。
const SWEEP_DROPPED_KEY = "alphaloom.backtest.sweepDropped";

/** detach 时把"这轮扫参的自动对比作废了"记一笔。失败静默（便签是尽力而为）。 */
function stashDroppedSweep(sweep: SweepTracker | null): void {
  if (!sweep || !sweep.ids.length) return;
  try {
    sessionStorage.setItem(SWEEP_DROPPED_KEY,
      JSON.stringify({ blueprintId: sweep.blueprintId, arms: sweep.ids.length }));
  } catch { /* 隐私模式 / 配额满：没有便签也不能拦住 detach */ }
}

/**
 * 只**读**，不删（形状不对/坏 JSON → null，照 consumePendingStudioLoom 的纪律）。
 *
 * 审计复审：此前这个函数是"读到即删"，而调用它的 effect 在删完之后才拿 blueprintId
 * 去比对。重挂载强制载入 pickDefaultBlueprint（本页不持久化蓝图选择），所以在非默认
 * 蓝图 B 上扫参后离开再回来，effect 第一次以 A 的身份跑：便签被读出来、删掉、比对
 * 失败、一个字都没上屏。之后再选回 B，键已经不存在——那四路 arm 照常跑完落库，用户
 * 从头到尾不知道自己的对比被作废了。这正是同一文件 724-732 引的 owner 裁定明令禁止
 * 的"静默丢"。
 *
 * 所以判据与销毁分开：比对成功、话已经说出去了，才由 clearDroppedSweep 撤键；
 * 不匹配就原样留着，等它描述的那张蓝图被选中。键在 sessionStorage 里，随标签页消亡，
 * 不会长期累积。
 */
function peekDroppedSweep(): { blueprintId: string; arms: number } | null {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(SWEEP_DROPPED_KEY);
  } catch {
    return null;
  }
  if (raw == null) return null;
  try {
    const parsed = JSON.parse(raw) as { blueprintId?: unknown; arms?: unknown };
    if (typeof parsed?.blueprintId !== "string" || typeof parsed?.arms !== "number") return null;
    if (!parsed.blueprintId || !Number.isFinite(parsed.arms) || parsed.arms <= 0) return null;
    return { blueprintId: parsed.blueprintId, arms: parsed.arms };
  } catch {
    return null;
  }
}

/** 便签的使命完成（那句话已经上屏）——撤键。 */
function clearDroppedSweep(): void {
  try {
    sessionStorage.removeItem(SWEEP_DROPPED_KEY);
  } catch { /* 没有 storage 就没有便签可清 */ }
}

// F2：按行重跑继承源行标签时加的后缀——复现与原件在轨上一眼可分。
const RERUN_LABEL_SUFFIX = " ↻";
// B2（missing-UI W2）：批量清理的白名单——与后端 RunsPruneIn 的 Literal 一字不差
// （failed | interrupted）。completed/stopped/halted 是带报告的证据行，running 是
// 活体，都只能走逐个 DELETE 的知情路径；这里也据此数按钮上的可清理条数。
const PRUNABLE_STATUSES = new Set(["failed", "interrupted"]);

export default function Backtest() {
  const { lang } = useLang();
  const l = COPY[lang];
  const [gallery, setGallery] = useState<GalleryItem[]>([]);
  const [catalog, setCatalog] = useState<MarketWindow[]>([]);
  const [blueprint, setBlueprint] = useState<Loom>(EMPTY);
  const [config, setConfig] = useState<BacktestConfig>(() => initialBacktestConfig(EMPTY, []));
  const [candles, setCandles] = useState<Candle[]>([]);
  const [fills, setFills] = useState<Fill[]>([]);
  const [equityCurve, setEquityCurve] = useState<[number, number][]>([]);
  const [runState, setRunState] = useState<{ id?: string; bar?: number; equity?: number; status?: string }>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cert, setCert] = useState<Record<string, unknown> | null>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [compileErrors, setCompileErrors] = useState<CompileIssue[]>([]);
  const [compileWarnings, setCompileWarnings] = useState<CompileIssue[]>([]);
  // 运行模式来自 App 的 context（runtimeModeContext.ts 的铁律：页面一律消费
  // context，不自拉）——此前本页 mount 时 getStatus 一次，头部 离线/实时/无LLM
  // 切换后徽章永远举着旧模式的牌子（审计 W1 major，本页是最后一个自拉页）。
  const { llmMode } = useRuntimeMode();
  const [warmupWarning, setWarmupWarning] = useState(false);
  const [setupOpen, setSetupOpen] = useState(true);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("evidence");
  // ⑦ 诚实状态：熔断原因 / 失败时后端落库的原始 error 串（而非 ws 泛化消息）。
  const [haltReason, setHaltReason] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  // Fix B：聚焦/最近完成 run 的落库 report.summary——done 时与 fills/equity_curve
  // 同一次 getRun 拿到，驱动图表区下方的摘要条（win rate/回撤/交易数等）。
  const [runSummary, setRunSummary] = useState<Record<string, unknown> | null>(null);
  // B3（missing-UI W2）：聚焦 run 的**整份**落库 report——报告 JSON 导出要的是取回
  // 来那一份原样，而不是被 summary/fills/equity 三个 state 拆散后再拼回去的赝品。
  // 与 runSummary 同寿命（同一次 getRun 写入，同一批清空）。
  const [runReport, setRunReport] = useState<Record<string, unknown> | null>(null);
  // review #4：聚焦 run 报告里冻结的 certificate.warmup_bars（runner.py 落库
  // compiled.certificate.to_dict()）——预热横幅的分母应随 RUN 的证书走：重开的
  // 历史 run 可能是另一个 bar 基准，当前 config 的编译证书对它不成立。报告没带
  // 证书（极老 run）时退回当前编译证书。
  const [runWarmupBars, setRunWarmupBars] = useState<number | null>(null);
  // ① 运行历史轨（本蓝图，≤10 行）+ ③ 对比勾选 + ② 内联改名。
  const [historyRows, setHistoryRows] = useState<HistoryRow[]>([]);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  // 审计 W3：改名失败的内联说明（422/404）——空 catch 的静默无事发生是撒谎。
  const [renameError, setRenameError] = useState<string | null>(null);
  // B2（missing-UI W2）：生命周期——按行删除 / 批量清理的内联反馈。删除的 409
  // （run_active）与 404（已被别处清掉）都必须看得见，不能是一次"点了没反应"。
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [pruneBusy, setPruneBusy] = useState(false);
  const [pruneResult, setPruneResult] = useState<string | null>(null);
  // B4：短 id chip 复制成功后的短暂闪烁（Studio 的 copy JSON 同配方）。存的是**被
  // 复制的那个 id** 而不是一个裸布尔：闪烁期间焦点若已易主，新 chip 不该顶着一句
  // 描述别人的"已复制"。
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  // F5：显示更多——state 驱动按钮文案，ref 供 refreshHistory 读（后者必须保持空依赖
  // 的稳定 identity：它进了历史轨 effect 与扫参 finalize 的依赖数组）。
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const historyLimitRef = useRef(HISTORY_CAP_DEFAULT);
  // F2：按行重跑用的诚实提示——该 run 没有落库冻结蓝图（旧记录）时，说清楚用了
  // 当前画布蓝图；重跑本身失败（429/网络）时给出原始消息。
  const [rerunNote, setRerunNote] = useState<string | null>(null);
  const [rerunError, setRerunError] = useState<string | null>(null);
  // E-Task 3：并发运行——socks 按 run_id 存活跳 socket；liveRuns 是 runManager 维护的纯
  // 状态（每个 run 的 running/bar/equity）；focusedId 决定哪个 run 的事件继续喂主图表/
  // 回放视图，其它并发 run 的事件只更新 liveRuns（驱动历史轨的 live 行），不碰
  // runState/fills/equityCurve。focusedIdRef 与 focusedId state 同步写入——WS 回调在
  // openRunSocket 时创建一次、此后常驻，必须靠 ref 读到"当前"聚焦目标，否则闭包里的
  // focusedId 会定格在开跑那一刻（陈旧闭包）。
  const socks = useRef(new Map<string, ReturnType<typeof openRunSocket>>());
  // A③：**按 run** 记"这条停在断点上了"。为什么不能读 liveRuns/runState：
  //  · runState.status 只描述**聚焦**那一条，而扫参一次能发 4 路——非聚焦的那几路
  //    暂停了它一个字都不会说；
  //  · runManager 的 LiveRun.status 词表里根本没有 paused（running|done|error|
  //    disconnected），而给它加一个会连坐 progressEntry 的 `status !== "running"`
  //    早退（resume 后的每一棒都会变成 no-op），那是另一场重构，不该由本任务夹带。
  // 所以一个独立的 ref：卸载清理是空依赖闭包，只有 ref 能读到"此刻"的真值。
  // 维护点与 socket 同寿命——paused 事件加，bar/done/error/onClose 删。
  const pausedRunsRef = useRef(new Set<string>());
  const [liveRuns, setLiveRuns] = useState<LiveRuns>({});
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const focusedIdRef = useRef<string | null>(null);
  const didInit = useRef(false);
  // W1：发射时按 run_id 捕获参数（POST 用的 config 快照）——聚焦 run 的图表 K 线
  // 从这里取窗口，而不是从随时会被编辑的 config 表单。条目随 socks 一起清理
  // （releaseAllSockets 的两种模式/loadBlueprint）；重开的历史 run 走 getRun 的 params 兜底。
  const runParamsRef = useRef(new Map<string, RunParams>());
  const runBlueprintsRef = useRef(new Map<string, Loom>());
  // W1：聚焦 run 的 K 线（按该 run 的参数取）——与 config 预览的 candles 分离。
  // focusedId 存在时图表读这份，否则读 config 预览（与既往完全一致）。
  const [runCandles, setRunCandles] = useState<Candle[]>([]);
  // Completed runs remain inspectable: null follows the run's recorded cursor, while a number is
  // an operator-selected historical bar. This is a view-only evidence cursor; it never mutates a run.
  const [reviewCursorBar, setReviewCursorBar] = useState<number | null>(null);
  const [focusedBlueprint, setFocusedBlueprint] = useState<Loom | null>(null);
  const [focusedRunParams, setFocusedRunParams] = useState<RunParams | null>(null);
  const [cursorTraceRows, setCursorTraceRows] = useState<TraceRow[]>([]);
  const [cursorTraceState, setCursorTraceState] = useState<"none" | "loading" | "complete" | "error">("none");
  const [graphFocusNodeId, setGraphFocusNodeId] = useState<string | null>(null);
  const [runActiveNodeIds, setRunActiveNodeIds] = useState<string[]>([]);
  // W2：用户在命令栏手选市场即"钉住"（ref 供 loadBlueprint 等稳定回调读，state
  // 供渲染 hint）——切蓝图时 pinned 市场仍在目录里就沿用，不再悄悄重置回蓝图默认。
  // 理由：录制回放型 LLM 蓝图依赖各自录制窗口的 demo 预设——hint 让 pin 与预设的
  // 冲突显式可见、一键回退，而不是彼此静默互相覆盖。
  const marketPinRef = useRef<{ inst: string; bar: string } | null>(null);
  const [marketPin, setMarketPin] = useState<{ inst: string; bar: string } | null>(null);
  // W3：库存（数据集清单）——首次展开才拉（懒加载），fetch/import/delete 成功后刷新。
  const [datasetsOpen, setDatasetsOpen] = useState(false);
  const [datasets, setDatasets] = useState<MarketDataset[] | null>(null);
  // 扫参（param sweep）：一维参数扫描——SETUP 里默认折叠的块（同 库存 的开合习惯）。
  // sweepRef 是活动 tracker（身份校验用）；sweepView 镜像同一对象供渲染——ids 在发射
  // 循环里原地 push，每次发射的 setLiveRuns 都会触发重渲，镜像自然跟上。
  // Package 2：扫描目标不再只有三个成本参数——sweepParamKey 是选择器的 value
  //（成本参数用裸键，蓝图参数用 `bp:节点.参数`），配合懒取的节点注册表解析成
  // SweepTarget。nodeDefs=null 表示还没拉过（首次展开才拉，同 库存 的懒加载习惯）。
  const [sweepOpen, setSweepOpen] = useState(false);
  const [sweepParamKey, setSweepParamKey] = useState<string>("slippage_bps");
  const [sweepInput, setSweepInput] = useState(DEFAULT_SWEEP_INPUT);
  const [nodeDefs, setNodeDefs] = useState<Record<string, NodeDef> | null>(null);
  const nodeDefsLoading = useRef(false);
  // 换参数时的预填规则要知道"输入框里现在这串是不是上一个参数的自动预填"——用户
  // 手打过的取值不该因为换了个参数就被抹掉。初值 = slippage_bps 的自动预填。
  const sweepAutoInputRef = useRef(DEFAULT_SWEEP_INPUT);
  const [sweepView, setSweepView] = useState<SweepTracker | null>(null);
  const [sweepStopMsg, setSweepStopMsg] = useState<string | null>(null);
  // A③：上一次离开本页时被 detach 作废的那轮扫参对比——重挂载后如实说一句。与
  // sweepStopMsg 分开是因为它描述的是**上一次**会话，不是这一次的发射；混在一条里
  // 会让"这批发射失败了"与"上批的对比没了"互相顶掉。
  const [sweepDroppedNote, setSweepDroppedNote] = useState<string | null>(null);
  const sweepRef = useRef<SweepTracker | null>(null);
  // Package 3：训练/验证切分——SETUP 里默认折叠的块（同 扫参/库存 的开合习惯）。
  // splitOpen 只管"看不看得见"；splitArmed 才是"开始 会不会发射一对"——把它们分开，
  // 是因为展开一个块去读预览绝不该悄悄改变 ▶ 开始 的语义。armed 时证明层常驻一条
  // 提示，SETUP 自动折叠后这件事仍然可见。
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitArmed, setSplitArmed] = useState(false);
  const [splitRatio, setSplitRatio] = useState<SplitRatio>(0.7);
  // 一对里只发出去一半（验证段 429/网络失败）——训练段照常跑，但必须如实说这对是
  // 残的，否则 Eval 里"怎么没配上对"变成一个无从追溯的谜。
  const [splitLaunchError, setSplitLaunchError] = useState<string | null>(null);
  // 审计 B（launch atomicity）：发射被服务端打回（429 并发已满 / 变异蓝图 4xx / 网络）
  // 是**这次发射**的失败，不是屏上那条 run 的状态。此前它被写进 runState.status
  // （`error: …`），于是一次没有发生的发射把上一条 run 的状态字、进度、回放环全部顶
  // 掉，而它的图表/归属 chip/轨上高亮还在——四处各说一个 run。独立错误行 + 证据清空
  // 与焦点交接原子化（见 launchConfiguredRun），两半一起才算修好。
  const [launchError, setLaunchError] = useState<string | null>(null);
  // FOLD 2（reviewer）：发射世代号——releaseAllSockets（切蓝图 stop / 卸载 detach，
  // 两种模式都推进）每次 ++。一对
  // 是**两次 await 分开的**发射，中途页面可能已经易主；扫参循环靠 tracker 身份校验
  // 收手，这里靠同一条纪律：验证段 POST 前与焦点交接前各校验一次，陈旧闭包绝不再
  // 往后端发一条没人跟踪、也停不掉的 run。
  const launchEpochRef = useRef(0);
  // liveRuns 的 ref 镜像：完成检查既被 liveRuns effect 触发、也在发射循环收尾时手动
  // 触发——后者读 state 会拿到陈旧闭包，读 ref 永远是最新。
  const liveRunsRef = useRef<LiveRuns>({});
  // F-Task 2：数据 block —— 独立于命令栏的市场/周期选择器（那两个驱动回放窗口；
  // 这里的 inst/bar 是"要往 store 里灌哪个标的"，两组输入互不联动）。busy/msg/error
  // 是拉取与 CSV 导入两条路径共用的内联反馈——同一时刻只会有一条在跑。
  const [dataInst, setDataInst] = useState("");
  const [dataBar, setDataBar] = useState<string>(OKX_BARS[0]);
  const [dataCount, setDataCount] = useState(1000);
  // F4：可选的回补锚点（datetime-local 串；空串 = 不带 end_ms = 从此刻向前）。
  const [dataEnd, setDataEnd] = useState("");
  const [dataBusy, setDataBusy] = useState(false);
  const [dataMsg, setDataMsg] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);

  // ── A③（owner ruling，ids 21/62）：收口一批 socket 的**两种**语义 ────────────
  //
  // 这里刻意是**一条代码路径承载两种行为**，所以理由必须写在代码里，否则下一个
  // 审计者只会读到一处不一致：
  //
  //  · mode="stop"（切蓝图）——先 send("stop") 再 close。这一杀是**故意**的：
  //    W1 决策 5「run 属于蓝图」，换图即换叙事，把上一张图的 run 留在后端跑着
  //    只会在轨上、对比里、Eval 里各留一具无主的尸体。
  //
  //  · mode="detach"（卸载 / 切页签）——只 close，**不**发 stop。send("stop") 不是
  //    前端断开监听：它经 WS 转成 {"cmd":"stop"} → service 置 _stopped → 棒循环
  //    截断 → 落库成 `stopped` + 一份**残缺**的 report。于是"点一下别的页签"
  //    销毁了整轮扫参的计算，而按 F5 反而保住它们（刷新不发 stop）——正是
  //    useLiveSession 已被裁定为 Round-2 major 并用 detach() 修掉的那个语义倒置。
  //
  //  · detach 模式下的**例外**：停在断点上的 run 仍然 stop+close。理由不是对称性，
  //    而是这两种 run 的处境根本不同——running 的 run 每一棒都在产出，detach 保住
  //    的是真东西；paused 的 run 定义上一根棒都没再产出，stop 它什么都不销毁，而
  //    detach 它则会让一个没人 resume 的 worker 槽（service.py 只有 4 个）永久
  //    阻塞在 _gate.wait 上。所以：detach 保住计算，stop 释放死锁。
  //
  // 两种模式共用清场（socks/runParams/世代号），因为那些都描述"本页此刻还跟踪着
  // 什么"，与后端那条 run 的存亡无关。
  const releaseAllSockets = useCallback((mode: "stop" | "detach") => {
    for (const [runId, socket] of socks.current.entries()) {
      if (mode === "stop" || pausedRunsRef.current.has(runId)) socket.send("stop");
      socket.close();
    }
    socks.current.clear();
    pausedRunsRef.current.clear();
    // W1：发射时捕获的参数快照与 socks 同寿命清理——重开历史 run 不依赖它
    // （getRun 的 params 兜底），不留跨蓝图的悬空条目。
    runParamsRef.current.clear();
    runBlueprintsRef.current.clear();
    // A③ 的诚实账（owner ruling：扫参的对比"要么持久化、要么如实丢掉并留个可见的
    // 说明"——绝不许静默丢）。这里选**如实丢掉**，理由是机制性的而非省事：
    // maybeFinalizeSweep 的成立条件是每一路 arm 在 liveRuns 里**都有条目且都已离开
    // running**（那是本页自己的 socket 事件攒出来的账）。detach 之后重挂载，早已
    // 跑完的那几路根本没有 socket 可重连，liveRuns 里就永远缺它们的条目：把 tracker
    // 原样恢复只会得到一个永不 finalize 的僵尸，或者逼我从历史行去**重构**终态、
    // 拿一份半播种的账去自动勾选对比——那比不勾更坏（一次看起来权威的错对比）。
    // 所以：arm 照常在后端跑完并落库（detach 的全部意义），自动对比如实作废，
    // 重挂载后在扫参块里说清楚"跑还在、对比没了、勾选框在这儿"。
    if (mode === "detach") stashDroppedSweep(sweepRef.current);
    // 扫参 tracker 同寿命清理（蓝图切换/卸载）：在飞的 finalize 之后靠身份校验
    // （sweepRef.current !== sweep）整体放弃，不写陈旧的 compareIds。
    sweepRef.current = null;
    setSweepView(null);
    setSweepStopMsg(null);
    // 切分的残对提示与 sweepStopMsg 同寿命：它描述的是刚刚那一批发射，蓝图一换
    // 就不再描述屏幕上的任何东西。发射失败提示同理（同一批发射的事实）。
    setSplitLaunchError(null);
    setLaunchError(null);
    // FOLD 2：世代号 ++——在飞的切分对（两次 POST 之间）据此当场收手。
    launchEpochRef.current += 1;
  }, []);

  const closeAllSockets = useCallback(() => releaseAllSockets("stop"), [releaseAllSockets]);

  // W1：聚焦 run 的 K 线按"该 run 的参数"取——与 a7dfe7c 的陈旧 getRun 护栏同
  // 纪律：异步落地前焦点可能已易主，focusedIdRef 不再指向本 run 就整体放弃写入。
  const loadRunCandles = useCallback((runId: string, params?: RunParams) => {
    if (!params || !params.inst || !params.bar) {
      if (focusedIdRef.current === runId) setRunCandles([]);
      return;
    }
    // limit 与预览同一个常量（后端无论如何也会 clamp 到 5000）——"取满即被截断"这个
    // 判断（windowTotalBars）必须与真实上限同源，不能靠两处各写一个 5000 对上。
    getCandles(params.inst, params.bar,
               { start: params.start_ms, end: params.end_ms, limit: PREVIEW_CANDLE_LIMIT })
      .then((rows) => { if (focusedIdRef.current === runId) setRunCandles(rows); })
      .catch(() => { if (focusedIdRef.current === runId) setRunCandles([]); });
  }, []);

  const loadBlueprint = useCallback(async (id: string, windows = catalog) => {
    // W1 决策 5（有意保留）：run 属于蓝图——切蓝图时轨会重过滤，焦点与主区结果
    // 一并清空，这与"改配置不清结果"（updateConfig）是两条不同的边界。
    closeAllSockets();
    setLiveRuns({});
    focusedIdRef.current = null;
    setFocusedId(null);
    setFocusedBlueprint(null);
    setFocusedRunParams(null);
    setCursorTraceRows([]);
    setCursorTraceState("none");
    setGraphFocusNodeId(null);
    setRunActiveNodeIds([]);
    setRunCandles([]);
    const loom = await getBlueprint(id);
    setBlueprint(loom);
    // W2：用户钉住的市场若仍在目录里，切蓝图沿用 inst/bar/窗口（夹紧到该市场
    // 边界）与 cash/fee/slippage——只有蓝图相关的其余默认从新蓝图重derive；钉住
    // 的市场已从目录消失时清 pin、整体退回蓝图默认（与既往一致）。
    const base = initialBacktestConfig(loom, windows);
    const pin = marketPinRef.current;
    const pinnedMarket = pin
      ? windows.find((w) => w.inst === pin.inst && w.bar === pin.bar)
      : undefined;
    if (pin && pinnedMarket) {
      setConfig((prev) => ({
        ...base,
        inst: pinnedMarket.inst,
        bar: pinnedMarket.bar,
        start_ms: clampWindowValue(prev.start_ms, pinnedMarket) ?? pinnedMarket.start_ms,
        end_ms: clampWindowValue(prev.end_ms, pinnedMarket) ?? pinnedMarket.end_ms,
        cash: prev.cash,
        fee_rate: prev.fee_rate,
        slippage_bps: prev.slippage_bps,
      }));
    } else {
      if (pin) {
        marketPinRef.current = null;
        setMarketPin(null);
      }
      setConfig(base);
    }
    setFills([]);
    setEquityCurve([]);
    setRunState({});
    setWarmupWarning(false);
    setHaltReason(null);
    setRunError(null);
    setRunSummary(null);
    setRunReport(null);
    setRunWarmupBars(null);
    setCompareIds([]);
    setEditingId(null);
    // B2：删除/清理的反馈描述的是**上一张蓝图**那条轨——换图即撤下，同
    // rerunNote/splitLaunchError 的同寿命纪律。
    setDeleteError(null);
    setPruneResult(null);
  }, [catalog, closeAllSockets]);

  // 历史轨拉取：blueprint_id 客户端过滤 + 截 10 行，再对每行懒取完整 run（拿
  // summary 里的净 PnL/熔断原因）。/api/runs 列表本身不带 report_json（架构笔记）；
  // 单行 getRun 失败（网络抖动/极端情况）容错为 report:null——状态照常渲染，不崩。
  // isStale: 调用方（effect）在卸载/重触发后置真，让飞行中的 await 落地时
  // 放弃写状态——refreshHistory 本身仍是空依赖的稳定引用，只是多接一个可选的
  // "还作数吗"探针，不改变已有零参调用点（run() 里的两处 fire-and-forget）。
  // refreshSeq（latest-wins 合并）：并发 run 各自 done/error 都会 fire 一次本函数，
  // 两次飞行中的调用会交错——旧调用的 enriched 写入若落在新调用之后，轨上会短暂
  // 回退到缺最新完成 run 的旧行（last-write-wins 竞态）。入口 ++refreshSeq 取号，
  // 两笔 setHistoryRows 前都校验"仍是最新号"——被超越的调用静默放弃写入，最新
  // 一次总是完整跑完落地（乐观行"done → refreshHistory 落地后出现"的契约不变）。
  const refreshSeq = useRef(0);
  // 返回值（扫参新增）：成功落地时把 enriched 行回给调用方——扫参 finalize 要据
  // 刷新后的**后端词表**状态挑 completed 的 run 勾进对比；被超越/失败/过期时回
  // null，调用方宁可跳过也不用陈旧快照。既有 fire-and-forget 调用点不受影响。
  const refreshHistory = useCallback(async (
    blueprintId: string, isStale?: () => boolean,
  ): Promise<HistoryRow[] | null> => {
    const seq = ++refreshSeq.current;
    if (!blueprintId) { setHistoryRows([]); return null; }
    let rows: RunListRow[];
    try {
      rows = (await listRuns()) as RunListRow[];
    } catch {
      return null;
    }
    if (isStale?.() || seq !== refreshSeq.current) return null;
    // F5：上限从 ref 读——显示更多 只改 ref + 重新触发一次刷新，refreshHistory 本身
    // 保持空依赖的稳定 identity（它在历史轨 effect 与 maybeFinalizeSweep 的依赖里）。
    const filtered = filterRunsForBlueprint(rows, blueprintId, historyLimitRef.current);
    setHistoryRows(filtered);
    const enriched = await Promise.all(filtered.map(async (row): Promise<HistoryRow> => {
      try {
        const full = await getRun(row.run_id);
        return {
          ...row,
          status: full.status ?? row.status,
          error: full.error ?? row.error,
          report: (full.report as Record<string, unknown> | undefined) ?? null,
        };
      } catch {
        return { ...row, report: null };
      }
    }));
    if (isStale?.() || seq !== refreshSeq.current) return null;
    setHistoryRows(enriched);
    return enriched;
  }, []);

  useEffect(() => {
    if (didInit.current) return;
    didInit.current = true;
    let alive = true;
    Promise.all([listBlueprints(), getMarketCatalog()])
      .then(([items, windows]) => {
        if (!alive) return;
        setGallery(items);
        setCatalog(windows);
        const id = pickDefaultBlueprint(items) ?? items[0]?.id;
        if (id) void loadBlueprint(id, windows);
      })
      .catch((err) => { if (alive) setLoadError(String((err as Error).message ?? err)); });
    return () => {
      alive = false;
      // StrictMode 双挂载：didInit 是跨模拟重挂载持久的 ref，而 alive 会把首轮
      // fetch 的 setGallery/setCatalog 全部拦掉——不复位 didInit 的话，二次挂载
      // 直接 return，蓝图下拉永远为空、开始按钮永久禁用（仅 dev 可见，prod 无双挂载）。
      didInit.current = false;
      // A③（owner ruling ids 21/62）：卸载 = **detach**，不是 kill。切页签是导航，
      // 不是"停止"；此前这一行 stop 掉了每一路在飞的 run，而按 F5 反而保住它们。
      // 断点上暂停的那些仍然 stop（否则 worker 槽死锁）——两种语义的完整理由写在
      // releaseAllSockets 上。detach 的前置条件（重挂载重连）是下面那个 effect。
      releaseAllSockets("detach");
    };
    // deps 必须为空：此前依赖 [loadBlueprint]（身份随 catalog 变），init 里 setCatalog
    // 每次都造新数组 → effect 循环重跑；配合上面的 didInit 复位会退化成每秒重拉
    // 列表并把用户选中的蓝图重置回默认。init 调 loadBlueprint(id, windows) 显式传
    // windows，不读闭包里的 catalog，陈旧闭包无害。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 证明层数据：蓝图/周期变化即重编译（证书的 bars_per_day 随周期变）。
  // 此前本页从不编译——ProofHeader/证书/警示全都无从谈起。
  useEffect(() => {
    if (!blueprint.nodes.length) {
      setCert(null); setOrder([]); setCompileErrors([]); setCompileWarnings([]);
      return;
    }
    let alive = true;
    compileLoom(blueprint, config.bar)
      .then((r) => {
        if (!alive) return;
        setCompileErrors(r.errors);
        setCompileWarnings(r.warnings ?? []);
        setCert(r.ok ? r.certificate : null);
        setOrder(r.ok ? r.order : []);
      })
      .catch((err) => {
        if (!alive) return;
        setCompileErrors([{ code: "COMPILE_UNREACHABLE", message: String((err as Error).message ?? err) }]);
        setCert(null); setOrder([]); setCompileWarnings([]);
      });
    return () => { alive = false; };
  }, [blueprint, config.bar]);

  useEffect(() => {
    if (!config.inst || !config.bar) { setCandles([]); return; }
    let cancelled = false;
    getCandles(config.inst, config.bar,
               { start: config.start_ms, end: config.end_ms, limit: PREVIEW_CANDLE_LIMIT })
      .then((rows) => { if (!cancelled) setCandles(rows); })
      .catch(() => { if (!cancelled) setCandles([]); });
    return () => { cancelled = true; };
  }, [config.inst, config.bar, config.start_ms, config.end_ms]);

  // ① 历史轨：挂载后蓝图一到位就拉一次；切蓝图（下拉）也随之刷新——两者都走
  // blueprint.id 变化这一条路径，"on mount" 只是它的第一次触发。
  useEffect(() => {
    if (blueprint.id === EMPTY.id) { setHistoryRows([]); return; }
    let alive = true;
    void refreshHistory(blueprint.id, () => !alive);
    return () => { alive = false; };
  }, [blueprint.id, refreshHistory]);

  // W1（run-centric 结果绑定）：改配置不再清空结果/焦点——结果属于 RUN，config
  // 表单只是发射台。此前（a7dfe7c 及更早）改配置会把 fills/equity/摘要/焦点全部
  // 清掉：证据被销毁、图表可能跨配置错绑。现在聚焦 run 的图表 K 线取自该 run 的
  // 发射参数（runParamsRef/getRun params），config 编辑只影响预览与启动前检查
  //（预览 K 线 effect 与编译 effect 都依赖 config，自动重跑）。
  const updateConfig = useCallback((next: BacktestConfig) => {
    setConfig(next);
  }, []);

  // SETUP 自动开合（spec 决策 3）：开跑折叠；done/stopped/error/disconnected 展开。
  const status = runState.status;
  // 审计 W1：命令栏 停止 只对"本页真握着活 socket"的 run 亮——disconnected、
  // error:*、跨会话重开的 running 历史行都没有 socket，唯一的停止通道（WS
  // cmd:"stop"）不存在，点了只会是可选链 no-op。禁用 + title 如实说明。socks 是
  // ref，但摘 socket 的每条路径（onClose/error/done/重开历史行）都伴随 runState
  // 写入，渲染必然跟上这里的读值。
  const focusedSocket = focusedId ? socks.current.get(focusedId) : undefined;
  // review NOTE 7：WS 词表的 `error: <msg>` 不在 TERMINAL_STATUSES（那是后端词表
  // + done）——错误收场的 run 也没有 socket，但病因不是"断连/别处启动"，而是
  // run 已经失败。两种"停不了"各说各的真话（title 分流见按钮处）。
  const statusIsWsError = !!status && status.startsWith("error");
  const stopBlockedNoSocket = !!status && !TERMINAL_STATUSES.has(status)
    && !statusIsWsError && !focusedSocket;
  useEffect(() => {
    if (status === "running") setSetupOpen(false);
    else if (status && status !== "paused") setSetupOpen(true);
  }, [status]);

  // ── A③：一条 run 的 WS 布线（提取自 launchConfiguredRun）─────────────────────
  // 现在有**两个**调用方，所以它必须只有一份：
  //   1. launchConfiguredRun —— 刚 POST 出去的新 run；
  //   2. 下面的重连 effect —— 重挂载后，历史轨上仍是 `running` 的行。
  // 后者是 detach 语义的**前置条件**：不重连的话，detach 保下来的 run 在本页既看不见
  // 进度、也停不掉（后端停 run 的唯一通道就是这条 WS 的 {"cmd":"stop"}），那才是把
  // 一个 major 换成另一个。ws_run 接受 store 里任何 run_id 并重放 event_log，所以
  // 重连本身不需要新后端。
  // blueprintId 从参数进（不读闭包）：refreshHistory 要按**发射当时**那张蓝图过滤。
  const attachRunSocket = useCallback((run_id: string, blueprintId: string) => {
    const socket = openRunSocket(run_id, (ev) => {
      const isFocused = focusedIdRef.current === run_id;
      if (ev.type === "bar") {
        // A③：棒又流起来了 = 已经不在断点上（step/resume 之后后端并不发 resumed 帧——
        // 同 Studio M1 的判据）。这个 delete 必须对**所有** run 生效、与聚焦无关：
        // 卸载时的 stop/detach 分流读的就是这个集合。
        pausedRunsRef.current.delete(run_id);
        setLiveRuns((s) => progressEntry(s, run_id, ev.idx, ev.equity));
        if (isFocused) {
          setRunState((s) => ({ ...s, bar: ev.idx, equity: ev.equity }));
          setRunActiveNodeIds((ev.active as string[] | undefined) ?? []);
          if (typeof ev.ts === "number" && typeof ev.equity === "number") {
            setEquityCurve((curve) => [...curve, [ev.ts, ev.equity]]);
          }
          setFills((prev) => [...prev, ...((ev.fills as Fill[] | undefined) ?? [])]);
        }
      } else if (ev.type === "paused") {
        // A③：记账对所有 run 生效（卸载分流要用）；runState 仍只描述聚焦那一条。
        pausedRunsRef.current.add(run_id);
        if (isFocused) setRunState((s) => ({ ...s, status: "paused" }));
      } else if (ev.type === "done") {
        pausedRunsRef.current.delete(run_id);
        setLiveRuns((s) => finishEntry(s, run_id, "done"));
        if (isFocused) {
          // `ev.status`：后端若在 done 帧里带上真终态（halted/stopped/completed）就用
          // 它；今天不带 → undefined → 退回 "done"（既有行为逐字不变）。终审在下面那笔
          // getRun 里（落库状态是唯一真源）。
          setRunState((s) => ({
            ...s, status: typeof ev.status === "string" ? ev.status : "done",
          }));
          getRun(run_id).then((r) => {
            // 陈旧写入护栏（review blocking）：isFocused 是 WS 事件当刻的快照——这个
            // getRun 落地之前用户可能已经点了另一条 live 行（focusRun 清空了主区）。
            // 焦点已易主就整体放弃写入，否则 A 的 fills/曲线/摘要会顶着 B 的归属
            // chip 重新污染主图表与摘要条。
            if (focusedIdRef.current !== run_id) return;
            const report = r.report as {
              fills?: Fill[]; equity_curve?: [number, number][]; warmup_warning?: boolean;
              certificate?: { warmup_bars?: number };
              summary?: Record<string, unknown> & { halted?: boolean; halt_reason?: string };
            } | undefined;
            setFills(report?.fills ?? []);
            setEquityCurve(report?.equity_curve ?? []);
            setWarmupWarning(!!report?.warmup_warning);
            // review #4：预热横幅分母用报告冻结的证书——mid-run 改过 bar 时当前
            // 编译证书已不对应这条 run。
            setRunWarmupBars(typeof report?.certificate?.warmup_bars === "number"
              ? report.certificate.warmup_bars : null);
            // Fix B：完整 summary 落进状态——摘要条与下面的 halted 读的是同一次
            // getRun，不额外发请求；没有 summary 的 report（极老 run）落 null，不渲染。
            setRunSummary(report?.summary ?? null);
            // B3：整份 report 原样留一份（报告 JSON 导出的唯一来源）。
            setRunReport((r.report as Record<string, unknown> | undefined) ?? null);
            // ⑦ halted 是"正常完成"的子态，不是崩溃——从落库的 summary 读熔断原因，
            // 而不是把它塞进泛化的状态字符串。
            setHaltReason(report?.summary?.halted ? (report.summary.halt_reason || "") : null);
            // 审计 B（terminal status honesty）：WS 的 done 帧只说"棒循环结束了"，说不出
            // **怎么**收场——service.py 早已三分 halted/stopped/completed 并落库，帧里却
            // 没有这个字段。这一笔 getRun 本来就在飞（上面的报告就是它取的），顺手把落库
            // 的那个词读回来当终审：回放环的头部与历史轨的 chip 因此说同一句话，而"跑完
            // 整个窗口却零成交"的 ⟦不下单⟧ 也不再盖在一条第 40 根就被按停的 run 上。
            const stored = typeof r.status === "string" ? r.status : null;
            if (stored) setRunState((s) => ({ ...s, status: stored }));
          }).catch(() => {});
        }
        socks.current.get(run_id)?.close();
        socks.current.delete(run_id);
        void refreshHistory(blueprintId);
      } else if (ev.type === "error") {
        pausedRunsRef.current.delete(run_id);
        setLiveRuns((s) => finishEntry(s, run_id, "error"));
        if (isFocused) {
          setRunState((s) => ({ ...s, status: `error: ${ev.message}` }));
          // ⑦ ws 的 error 消息是泛化提示（如"compile failed"）；落库的 error 字段
          // 才是真正的诊断串——GET /api/runs/{id} 补拉一次，拿不到就退回 ws 消息。
          // review #2：与 done 分支同一条 a7dfe7c 护栏——这笔 getRun 落地前用户
          // 可能已重开/聚焦另一条 run，焦点易主就放弃写入（catch 同理）。
          getRun(run_id)
            .then((r) => {
              if (focusedIdRef.current !== run_id) return;
              setRunError(r.error ?? String(ev.message ?? ""));
            })
            .catch(() => {
              if (focusedIdRef.current !== run_id) return;
              setRunError(String(ev.message ?? ""));
            });
        }
        socks.current.get(run_id)?.close();
        socks.current.delete(run_id);
        void refreshHistory(blueprintId);
      } else if (ev.type === "status") {
        if (isFocused) setRunState((s) => ({ ...s, status: ev.status }));
      }
    }, () => {
      // 意外断开（非我们主动 stop+close）：聚焦态里的 running/paused 才标 disconnected；
      // liveRuns 里若这条还挂着 running 也一并标 disconnected，并把 socket 从 map 里
      // 摘掉——避免 releaseAllSockets 之后再对一个已经断开的连接重复 send/close。
      //
      // 审计 B（run lifecycle honesty）：这里此前记的是 `error`。socket 断了不等于 run
      // 失败——后端那条 run 还在照常迭代 candles（bridge.stopped() 只由显式
      // {"cmd":"stop"} 置真），于是一条健康的 run 同时被标成失败、又因为乐观行只按
      // running 合成而整行从轨上消失：既停不掉、也看不见。disconnected 是它真实的处境。
      if (focusedIdRef.current === run_id) {
        setRunState((s) => {
          if (s.status !== "running" && s.status !== "paused") return s;
          return { ...s, status: "disconnected" };
        });
      }
      setLiveRuns((s) => {
        const entry = s[run_id];
        if (!entry || entry.status !== "running") return s;
        return finishEntry(s, run_id, "disconnected");
      });
      socks.current.delete(run_id);
      // A③：socket 没了，"它停在断点上"这条记账也就无处施力（发不出 stop）——与
      // socks 同寿命地摘掉，不留一个永远命中不了的 id。
      pausedRunsRef.current.delete(run_id);
      // 后端那一行仍是 running——立刻刷一次轨，让它以后端自己的状态出现，而不是等某条
      // 别的 run 跑完才顺带刷到。
      void refreshHistory(blueprintId);
    });
    socks.current.set(run_id, socket);
    return socket;
  }, [refreshHistory]);

  // ── A③：重挂载重连（detach 语义的前置条件）─────────────────────────────────
  // 轨上每一条仍是 `running` 的行都重开一路 socket。ws_run 会重放该 run 的
  // event_log，所以进度/权益/轨上的实时行都自然回填；更要紧的是 停止 又通了——
  // 后端停 run 的唯一通道就是这条 WS，没有 socket 的 running 行是真的停不掉。
  //
  // 顺带修掉一个**既有**的洞：F5 之后（以及从别的标签页/上一次会话留下的）running
  // 行此前永远没有 socket，页面只能诚实地把 停止 禁用（那句"本页没有这条 run 的
  // 实时通道"）。现在它有了，所以那个禁用不再是关于这类行的真话——它仍然为
  // disconnected / error 收场的行说真话（那两条路径都会把 socket 摘掉且不重连）。
  //
  // 一次性，但**按蓝图**一次（reattachedBlueprints）：这是"接管本页离开期间的遗留"，
  // 不是一条常驻的同步循环。
  //
  // 审计复审：此前这里是一个**全局**一次性闸门（`didReattach` 布尔），由挂载时**恰好**
  // 载入的那张蓝图烧掉——而挂载永远载入 pickDefaultBlueprint（本页不持久化蓝图选择）。
  // 于是：在非默认蓝图 B 上开跑 → 切页签（detach，run 在后端继续）→ 回来，挂载落在
  // 默认蓝图 A，A 的轨上只要有过任何一条历史行，闸门就被烧掉且无物可连；再选回 B 时
  // B 那条 `running` 行永远拿不到 socket——没有进度、没有权益、行上连一个（哪怕禁用的）
  // 停止 都没有。后端停 run 的唯一通道就是这条 WS，那条 run 于是真的停不掉，一直占着
  // worker 槽和 LLM 预算。A③ 因此只对"挂载时恰好选中的那张蓝图"成立。
  //
  // 改成按 blueprint.id 记账之后，1113-1115 那条**有意**的决定原样成立：切蓝图时
  // loadBlueprint 先 closeAllSockets()（mode "stop"，真把旧蓝图的 run 停了），而被切
  // 走的那张蓝图已经在集合里，不会被重连回来；被切**去**的那张蓝图的 run 本页从没杀过，
  // 重连它不会把任何刚杀掉的东西拽回来。
  //
  // 实盘会话行跳过：live.py 把会话写进同一张 runs 表、同一个 blueprint_id，但它的
  // 实时通道是 /ws/live/<id>（LiveDesk 的），拿 /ws/runs/ 去连是连错了门。
  //
  // 闸门看的是**行自己的 blueprint_id**，不是当前选中的那个：切蓝图之后 historyRows
  // 在 refreshHistory 落地之前还是上一张蓝图的行，拿它们既会白烧掉新蓝图的闸门，又会
  // 把刚被 closeAllSockets 停掉的旧 run 当成新蓝图的 run 重连回来——正好是上面那条
  // 有意决定要防的事。
  const reattachedBlueprints = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (blueprint.id === EMPTY.id) return;
    if (reattachedBlueprints.current.has(blueprint.id)) return;
    const rows = historyRows.filter((row) => row.blueprint_id === blueprint.id);
    if (!rows.length) return;
    reattachedBlueprints.current.add(blueprint.id);
    for (const row of rows) {
      if (row.status !== "running") continue;
      if (isLiveSessionRow(row)) continue;
      if (socks.current.has(row.run_id)) continue;
      // startedMs 用落库的 created_ms：pickFocused 的"最近发起"排序因此仍然按真实
      // 时间，而不是按"我今天什么时候重连的"。
      setLiveRuns((s) => startRunEntry(s, row.run_id, row.created_ms ?? Date.now()));
      attachRunSocket(row.run_id, blueprint.id);
    }
    // 焦点**不**自动交给重连的 run：它的证据（fills/曲线/K 线窗口）本页没有，
    // 硬接管只会让主区顶着一个空图表说自己是这条 run。轨上的实时行 + 可用的
    // 停止 就是这次重连要给的东西；用户点行仍走既有的重开路径。
  }, [historyRows, blueprint.id, attachRunSocket]);

  // A③：上一次离开时被作废的扫参对比——只在便签描述的正是这张蓝图时才上屏（换了蓝图
  // 那句话就不再描述屏幕上的任何东西）。
  //
  // 审计复审：**先比对、后撤键**。此前是"读到即删"再比对，于是重挂载被强制载入的默认
  // 蓝图会顺手把别张蓝图的便签吃掉（详见 peekDroppedSweep 的说明）。现在不匹配就把键
  // 留着，等用户选回那张蓝图时这句话仍在。
  useEffect(() => {
    if (blueprint.id === EMPTY.id) return;
    const dropped = peekDroppedSweep();
    if (!dropped || dropped.blueprintId !== blueprint.id) return;
    clearDroppedSweep();
    setSweepDroppedNote(l.sweepDroppedOnLeave(dropped.arms));
    // 只在蓝图 id 落定后跑（l 随语言变，但这句提示落定后不该被语言切换重取——
    // 键已经撤了，重取只会把它清掉）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blueprint.id]);

  // ④ 重跑：同一个 run()，无论从命令栏 ▶ 还是历史轨的重跑按钮触发——都是"当前
  // config 再走一遍既有 run 流程"，不切页、不复制逻辑。⑤ 窗口非法（start>end）
  // 时两个入口一起拦，不静默夹紧、不悄悄拿一个错的窗口去跑。
  // E-Task 3：不再在开跑前关掉上一个 socket——每次 run() 都新开一路，加进 socks
  // map；新开的这个 run 立刻成为 focused（"最近一次发起的 run"这一既有单跑语义原样
  // 泛化到并发场景）。WS 回调按 run_id 闭包，用 focusedIdRef（而非直接读 focusedId
  // state）判断"此刻是否仍是聚焦目标"——避免陈旧闭包；非聚焦 run 的事件只喂
  // liveRuns（驱动历史轨的实时行），绝不碰 runState/fills/equityCurve。
  // 扫参重构：run() 与 runSweep() 共用的发射核——POST + 参数快照 + 乐观行 + 焦点
  // 接管 + socket 布线，一条 run 的全部既有不变量原样保留（runParamsRef 捕获、
  // startRunEntry、socks map、焦点跟随最新发起、done/error 的 a7dfe7c 护栏与
  // refreshHistory）。POST 失败原样抛给调用方：run() 转成内联 error 状态，扫参
  // 停止后续取值并给 并发已满 提示。
  // F2：loomOverride——按行重跑要发射那条 run 自己冻结的蓝图（GET /api/runs/{id}
  // 的 blueprint 字段），而不是画布上可能已被 Studio 改过的当前蓝图。刷新历史轨仍
  // 用**当前**蓝图 id（轨按它过滤；重跑的 run 属于同一张蓝图，落库归属不变）。
  // Package 3：split——这一路在一对 train/valid 里的角色声明。它**不进**
  // BacktestConfig：config 是可编辑的发射台表单（还要被 configFromRunParams 从落库
  // params 还原），而 split_role/split_group 是一次**发射**的事实。副作用之一是刻意
  // 的：按行 ↻ 重跑一条训练段 run 不会再声明 split_group——单独重跑一条并不构成一
  // 对，硬继承组号只会在 Eval 里配出一个三方悬案。
  const launchConfiguredRun = useCallback(async (
    cfg: BacktestConfig, loomOverride?: Loom, split?: SplitDeclaration,
  ): Promise<string> => {
    const loom = loomOverride ?? blueprint;
    // FOLD 2 同款世代号护栏（审计复审 NOTE）：POST 是一个 await，卸载/切蓝图完全可能
    // 落在它中间。releaseAllSockets 只能关**已经在** socks 里的连接，所以恢复执行后
    // 无条件 attachRunSocket 会给一个已卸载的实例开一路真 WebSocket，并把它塞进那个
    // 死闭包的 socks——本页再也关不到它，而下一次挂载的重连会为同一条 run 开第二路
    // （后端因此注册两个队列、每个事件扇出两份）。切分路径的两处检查（1255/1265）已经
    // 是这个纪律，只是没覆盖发射器自己开的那一路。
    // 收手时**不**发 stop：卸载语义就是 detach——run 留在后端跑完并落一份完整报告。
    const epoch = launchEpochRef.current;
    // 审计 B（launch atomicity）：POST **先**出门。这一行之前一个证据 setter 都不许跑——
    // startRun 抛出（429 并发已满是最常见的一发）时屏幕必须原样留着上一条 run 的全部
    // 证据，而不是留下一个被清空一半、四处各指一个 run 的状态。
    const { run_id } = await startRun(buildBacktestRunBody(loom, cfg, [], split));
    if (launchEpochRef.current !== epoch) return run_id;
    setLiveRuns((s) => startRunEntry(s, run_id, Date.now()));
    // 清证据 + 交焦点 = 同一步（此前分散在 run()/rerunHistoricalRun() 的 POST 之前）。
    setFills([]);
    setEquityCurve([]);
    setWarmupWarning(false);
    setHaltReason(null);
    setRunError(null);
    setRunSummary(null);
    setRunReport(null);
    setRunWarmupBars(null);
    // W1：发射时把 POST 用的窗口参数按 run_id 捕获——此后 config 表单怎么改，这条
    // run 的图表都按它自己的参数取 K 线，不再从 config 预览窗口错绑。
    const launchParams: RunParams = {
      inst: cfg.inst, bar: cfg.bar,
      ...(cfg.start_ms !== undefined ? { start_ms: cfg.start_ms } : {}),
      ...(cfg.end_ms !== undefined ? { end_ms: cfg.end_ms } : {}),
    };
    runParamsRef.current.set(run_id, launchParams);
    runBlueprintsRef.current.set(run_id, loom);
    focusedIdRef.current = run_id;
    setFocusedId(run_id);
    setFocusedBlueprint(loom);
    setFocusedRunParams(launchParams);
    setCursorTraceRows([]);
    setCursorTraceState("loading");
    setGraphFocusNodeId(null);
    setRunActiveNodeIds([]);
    setRunState({ id: run_id, status: "running", bar: -1 });
    setRunCandles([]);
    loadRunCandles(run_id, launchParams);
    attachRunSocket(run_id, blueprint.id);
    return run_id;
  }, [blueprint, refreshHistory, loadRunCandles]);

  const run = useCallback(async () => {
    if (!blueprint.nodes.length || compileErrors.length) return;
    if (!isValidWindow(config.start_ms, config.end_ms)) return;
    // 审计 B：证据的清空搬进了 launchConfiguredRun（POST 落地之后，与焦点交接同一步）。
    // 这里只撤下**上一次发射**留下的那几条通知——它们描述的是发射，不是证据。
    setRerunNote(null);
    setRerunError(null);
    setSplitLaunchError(null);
    setLaunchError(null);
    // Package 3：切分启用 → 一次发射**一对**。sweepRef 非空是保险丝（互斥已在按钮
    // 层生效）：绝不把一对 train/valid 插进一轮在飞的扫参批里。窗口切不动
    // （splitWindow 回 null）时退回单跑——预览行早已如实说过切不了，此时再拦一次
    // 只会让 开始 变成一个沉默的死按钮。
    const split = splitArmed && !sweepRef.current
      ? splitWindow(config.start_ms, config.end_ms, splitRatio)
      : null;
    if (!split) {
      try {
        await launchConfiguredRun(config);
      } catch (err) {
        // 429（并发上限）等发射失败走**自己**那条错误行——绝不写 runState：一次没有
        // 发生的发射不该把屏上那条 run 的状态字改成 error（它没有 error）。
        setLaunchError(l.launchFailed(String((err as Error).message ?? err)));
      }
      return;
    }
    // 一对：同蓝图、同成本、同速度——**只有窗口不同**（cfg 覆写单个字段），组号
    // 客户端生成一次两路共用。串行发射（与扫参同纪律）：训练段先出门，它是这对的
    // 主叙事。
    const group = newSplitGroupId();
    const trainPct = Math.round(splitRatio * 100);
    const trainCfg: BacktestConfig = { ...config, end_ms: split.trainEnd };
    const validCfg: BacktestConfig = { ...config, start_ms: split.validStart };
    // FOLD 2：这一对绑在当前发射世代上——切蓝图/卸载（releaseAllSockets 的任一模式）
    // 会把号推进，
    // 之后的每一步都当场收手。
    const epoch = launchEpochRef.current;
    let trainId: string;
    try {
      trainId = await launchConfiguredRun(trainCfg, undefined, { role: "train", group });
    } catch (err) {
      // 训练段就没出去：这一对完全没有发生——发射错误行，不动 runState。
      setLaunchError(l.launchFailed(String((err as Error).message ?? err)));
      return;
    }
    // 训练段发射落地时页面已易主（切蓝图）：不再打标签、不再发验证段、不接管焦点。
    // 训练段本身已经在后端跑着——与扫参循环中途切蓝图后那些已发射的 arm 同一处境
    // （既有语义），但绝不能再拿一个死闭包**新增**一条 run。
    if (launchEpochRef.current !== epoch) return;
    // 自动命名走既有 label 端点，fire-and-forget（同扫参）：轨上一眼分得出哪条是
    // 训练段、哪条是验证段，失败也不影响这次发射本身。
    labelRun(trainId, l.splitLabelTrain(trainPct)).catch(() => {});
    try {
      const validId = await launchConfiguredRun(validCfg, undefined, { role: "valid", group });
      labelRun(validId, l.splitLabelValid(100 - trainPct)).catch(() => {});
    } catch (err) {
      setSplitLaunchError(l.splitValidFailed(String((err as Error).message ?? err)));
    }
    if (launchEpochRef.current !== epoch) return;
    // 焦点跟随**训练段**：launchConfiguredRun 把焦点交给最新发起的一路（此刻是验证
    // 段），但记分卡的主报告是训练段，主区应当讲它的故事。交回焦点后按训练段自己的
    // 窗口重取 K 线——验证段那笔在飞的 loadRunCandles 落地时 focusedIdRef 已不指向
    // 它，靠既有护栏整体放弃写入（a7dfe7c 同族）。
    //
    // FOLD 3（reviewer）：只在训练段**仍在跑**时接管。instant 回放 / 极短窗口下它可能
    // 在验证段 POST 落地之前就已经 done——那时它的 WS done 早已过去（且当时它确实是
    // 焦点，报告/摘要都已画好），再硬写一个 running/bar -1 就永远没有人来纠正，一条
    // 已完成的 run 会以"运行中·第 -1 根"的样子挂在屏幕上。这种情形干脆不接管：主区
    // 留在验证段（它的 WS 还会继续喂），训练段在轨上点一下就能按既有重开路径打开。
    const trainEntry = liveRunsRef.current[trainId];
    if (trainEntry?.status !== "running") return;
    focusedIdRef.current = trainId;
    setFocusedId(trainId);
    setFocusedBlueprint(runBlueprintsRef.current.get(trainId) ?? blueprint);
    setFocusedRunParams(runParamsRef.current.get(trainId) ?? {
      inst: trainCfg.inst, bar: trainCfg.bar,
      ...(trainCfg.start_ms !== undefined ? { start_ms: trainCfg.start_ms } : {}),
      end_ms: split.trainEnd,
    });
    setCursorTraceRows([]);
    setCursorTraceState("loading");
    setGraphFocusNodeId(null);
    setRunActiveNodeIds([]);
    setRunState({ id: trainId, status: "running",
                  bar: trainEntry.bar ?? -1, equity: trainEntry.equity });
    setRunCandles([]);
    loadRunCandles(trainId, {
      inst: trainCfg.inst, bar: trainCfg.bar,
      ...(trainCfg.start_ms !== undefined ? { start_ms: trainCfg.start_ms } : {}),
      end_ms: split.trainEnd,
    });
  }, [blueprint.nodes.length, compileErrors.length, config, launchConfiguredRun,
      splitArmed, splitRatio, loadRunCandles, l]);

  // E-Task 3：点击一行仍在跑的 live 行——把主图表/回放视图切换到它，往后它的事件
  // 才会更新 runState/fills/equityCurve；不倒放它错过的历史帧（spec 明确不要求补放：
  // "focus only switches which run's WS feeds the main charts going forward"）。
  const focusRun = useCallback((id: string) => {
    focusedIdRef.current = id;
    setFocusedId(id);
    setFocusedBlueprint(runBlueprintsRef.current.get(id) ?? null);
    setFocusedRunParams(runParamsRef.current.get(id) ?? null);
    setCursorTraceRows([]);
    setCursorTraceState("loading");
    setGraphFocusNodeId(null);
    setRunActiveNodeIds([]);
    // F2：切走焦点 = 上一次重跑的诚实提示不再描述主区内容——撤下，不留悬空说明。
    setRerunNote(null);
    setRerunError(null);
    const entry = liveRuns[id];
    setRunState({ id, status: "running", bar: entry?.bar, equity: entry?.equity });
    setFills([]);
    setEquityCurve([]);
    setWarmupWarning(false);
    setHaltReason(null);
    setRunError(null);
    setRunSummary(null);
    setRunReport(null);
    setRunWarmupBars(null);
    // W1：聚焦 live 行同时把主图表切到这条 run 自己的 K 线窗口（发射时捕获的参数）。
    setRunCandles([]);
    loadRunCandles(id, runParamsRef.current.get(id));
  }, [liveRuns, loadRunCandles]);

  // W1.4（历史 run 可重开）：点已结束行的行体——聚焦它并从落库 report 载回
  // fills/equity/摘要/熔断原因/预热，从该 run 的参数（发射快照，或 getRun 的
  // params 兜底）取它自己的窗口 K 线。无 report 的 run（failed/interrupted）照样
  // 聚焦，但诚实空态：不伪造摘要条，error/status 展示照旧。所有异步写入沿用
  // a7dfe7c 护栏：落地时焦点已易主就整体放弃。
  const openHistoricalRun = useCallback((row: HistoryRow) => {
    const id = row.run_id;
    focusedIdRef.current = id;
    setFocusedId(id);
    setFocusedBlueprint(null);
    setFocusedRunParams(null);
    setCursorTraceRows([]);
    setCursorTraceState("loading");
    setGraphFocusNodeId(null);
    setRunActiveNodeIds([]);
    setRerunNote(null);
    setRerunError(null);
    setRunState({ id, status: row.status ?? undefined });
    setFills([]);
    setEquityCurve([]);
    setWarmupWarning(false);
    setHaltReason(null);
    setRunError(row.error ?? null);
    setRunSummary(null);
    setRunReport(null);
    setRunWarmupBars(null);
    setRunCandles([]);
    getRun(id).then((r) => {
      if (focusedIdRef.current !== id) return;
      const frozenBlueprint = r.blueprint ?? null;
      setFocusedBlueprint(frozenBlueprint);
      if (frozenBlueprint) runBlueprintsRef.current.set(id, frozenBlueprint);
      const report = r.report as {
        fills?: Fill[]; equity_curve?: [number, number][]; warmup_warning?: boolean;
        certificate?: { warmup_bars?: number };
        summary?: Record<string, unknown> & { halted?: boolean; halt_reason?: string };
      } | undefined;
      if (report) {
        setFills(report.fills ?? []);
        setEquityCurve(report.equity_curve ?? []);
        setWarmupWarning(!!report.warmup_warning);
        setRunSummary(report.summary ?? null);
        // B3：整份 report 原样留一份（报告 JSON 导出的唯一来源）。
        setRunReport((r.report as Record<string, unknown> | undefined) ?? null);
        setHaltReason(report.summary?.halted ? (report.summary.halt_reason || "") : null);
        // review #4：预热横幅分母取这条 run 报告里冻结的证书（runner 落库
        // compiled.certificate.to_dict()），不用当前 config 的编译证书。
        setRunWarmupBars(typeof report.certificate?.warmup_bars === "number"
          ? report.certificate.warmup_bars : null);
      }
      setRunError((r.error as string | null | undefined) ?? row.error ?? null);
      // review #1（复盘进度诚实化）：processed-bar 数 = 落库 equity_curve 长度
      //（runner.py 保证曲线长度 == 已处理棒数；halted/stopped 少于窗口棒数时不虚
      // 报满进度——所以不能用 chartCandles.length）。空曲线不设 bar，进度留 0。
      const curve = report?.equity_curve ?? [];
      setRunState({
        id,
        status: (r.status as string | undefined) ?? row.status ?? undefined,
        ...(curve.length
          ? { bar: curve.length - 1, equity: curve[curve.length - 1]?.[1] }
          : {}),
      });
      // 参数来源：优先本会话发射时的快照；重开更早的历史 run 用 getRun 的 params
      //（POST /api/runs 的 body 减 blueprint，后端原样落库——listRuns 只带未解析的
      // params_json 串，getRun 才给解析好的对象，故以 getRun 为准）。
      const p = r.params as Record<string, unknown> | undefined;
      const fromRun: RunParams | undefined =
        p && typeof p.inst === "string" && typeof p.bar === "string"
          ? { inst: p.inst, bar: p.bar,
              ...(typeof p.start_ms === "number" ? { start_ms: p.start_ms } : {}),
              ...(typeof p.end_ms === "number" ? { end_ms: p.end_ms } : {}) }
          : undefined;
      const frozenParams = runParamsRef.current.get(id) ?? fromRun;
      setFocusedRunParams(frozenParams ?? null);
      loadRunCandles(id, frozenParams);
    }).catch(() => {});
  }, [loadRunCandles]);

  // F2（按行重跑）：用**那条 run 自己冻结的**参数与蓝图再跑一遍——而不是表头 重跑
  // 的"当前 config"语义（后者原样保留）。参数来自 getRun 的 params（POST body 减
  // blueprint，后端原样落库），蓝图来自 GET /api/runs/{id} 的 blueprint 字段（冻结
  // 的 loom）。发射走同一条 launchConfiguredRun 核——runParamsRef 捕获、乐观行、
  // 焦点接管、socket 布线、done/error 护栏与 refreshHistory 全部原样复用。
  // 诚实边界：老记录（后端加 blueprint 字段之前落库的 run）拿不到冻结蓝图——不假装
  // 复现，改用当前画布蓝图 + 一条明说这件事的提示；参数仍然是该 run 的。
  const rerunHistoricalRun = useCallback(async (row: HistoryRow) => {
    setRerunNote(null);
    setRerunError(null);
    let frozen: Record<string, unknown>;
    try {
      frozen = await getRun(row.run_id);
    } catch (err) {
      setRerunError(l.rerunFailed(String((err as Error).message ?? err)));
      return;
    }
    const params = frozen.params as Record<string, unknown> | undefined;
    const cfg = configFromRunParams(params, config);
    // blueprint：后端增量字段——已解析的冻结 loom，或 null（旧记录）。形状校验按
    // nodes 数组走，缺了就当没有，不把半个对象送去 POST。
    const raw = frozen.blueprint as Loom | null | undefined;
    const frozenLoom = raw && Array.isArray(raw.nodes) && raw.nodes.length ? raw : null;
    if (!frozenLoom) {
      if (!blueprint.nodes.length) {
        // 既无冻结蓝图、当前画布也是空的——没有可发射的图，如实说明而不是发个空 POST。
        // 审计 W3：这里曾复用 rerunNoBlueprint（"已用当前画布上的蓝图重跑"）——对着
        // 一次没发生的发射说过去时。什么都没启动的分支用自己的话。
        setRerunError(l.rerunNothingToLaunch);
        return;
      }
      setRerunNote(l.rerunNoBlueprint);
    }
    // 审计 B：与 run() 同纪律——主区预清搬进 launchConfiguredRun（POST 落地之后）。
    // 这里若先清，一次被 429 打回的重跑就会把源 run 的证据白白销毁。
    try {
      const runId = await launchConfiguredRun(cfg, frozenLoom ?? undefined);
      // 标签继承：源行的标签是这条 run 唯一的人类可读身份（扫参 arm 的
      // `ema.period=14` 尤其如此——冻结蓝图里的那个取值只有标签在说）。不继承的话
      // 重跑出来的行在轨上只剩一个短 id，"这是哪一路的复现"当场丢失。加 ↻ 后缀
      // 区分复现与原件；已经带后缀的（重跑的重跑）不再叠加，避免标签无限长。
      // 源行没有标签就不打——不给一条本来无名的 run 编造名字。
      if (row.label) {
        const inherited = row.label.endsWith(RERUN_LABEL_SUFFIX)
          ? row.label : `${row.label}${RERUN_LABEL_SUFFIX}`;
        // fire-and-forget，与扫参的自动命名同纪律：失败不影响这次重跑本身。
        labelRun(runId, inherited).catch(() => {});
      }
    } catch (err) {
      // 重跑发射失败走本入口自己的错误行（rerunError），不动 runState——被打回的重跑
      // 不是屏上那条 run 的状态。
      setRerunError(l.rerunFailed(String((err as Error).message ?? err)));
    }
  }, [blueprint.nodes.length, config, l, launchConfiguredRun]);

  // ── 扫参（param sweep）──────────────────────────────────────────────────
  // 完成检查：一轮扫参的全部 run 到达 liveRuns 词表的终态（done/error——断线兜底
  // 也会 finishEntry）后，显式 refreshHistory 拿**后端词表**的状态，把 completed
  // 的 run 整批勾进对比。await 之后的身份校验沿用本页 refreshSeq/焦点护栏纪律：
  // tracker 已被清（蓝图切换）或已换代——整体放弃，不写陈旧 compareIds。
  const maybeFinalizeSweep = useCallback(async () => {
    const sweep = sweepRef.current;
    if (!sweep || sweep.launching || sweep.finalizing || !sweep.ids.length) return;
    const live = liveRunsRef.current;
    if (!sweep.ids.every((id) => live[id] !== undefined && live[id].status !== "running")) return;
    sweep.finalizing = true;
    const rows = await refreshHistory(sweep.blueprintId);
    if (sweepRef.current !== sweep) return;
    sweepRef.current = null;
    setSweepView(null);
    // rows=null：本次刷新被更新的调用超越/失败——宁可跳过自动对比，也不用陈旧快照。
    if (!rows) return;
    const completed = sweep.ids.filter((id) =>
      rows.find((r) => r.run_id === id)?.status === "completed");
    setCompareIds(completed);
  }, [refreshHistory]);

  // liveRuns 镜像 + 每次变化都探一次完成检查（sweepRef 为空时是 no-op）。
  useEffect(() => {
    liveRunsRef.current = liveRuns;
    void maybeFinalizeSweep();
  }, [liveRuns, maybeFinalizeSweep]);

  // ── Package 2：扫描目标（成本参数 | 蓝图参数）────────────────────────────
  // 节点注册表懒取：首次展开扫参块才拉（同 库存）。失败保持 null——下次展开再试，
  // 而不是把"没拉到"渲染成"这张图没有可扫的参数"。
  const loadNodeDefs = useCallback(async () => {
    if (nodeDefs !== null || nodeDefsLoading.current) return;
    nodeDefsLoading.current = true;
    try {
      const defs = await getNodes();
      setNodeDefs(Object.fromEntries(defs.map((d) => [d.type, d])));
    } catch {
      // 静默：扫参块照常只提供成本参数，不伪造蓝图参数清单。
    } finally {
      nodeDefsLoading.current = false;
    }
  }, [nodeDefs]);

  // 选项清单随**当前画布蓝图** × 缓存的注册表重新推导——切蓝图即换一批可扫参数。
  const sweepOptions = useMemo(
    () => (nodeDefs ? blueprintSweepOptions(blueprint, nodeDefs) : []),
    [blueprint, nodeDefs]);
  const sweepTarget = useMemo(
    () => sweepTargetFromKey(sweepParamKey, sweepOptions), [sweepParamKey, sweepOptions]);

  // 换扫描参数：给一份确定性的建议预填（成本参数仍是设计钉死的 0,5,15,25；蓝图
  // 参数按 ParamSpec 默认值推导）。只在输入框为空、或还原样留着上一个参数的自动
  // 预填时才覆盖。
  const selectSweepParam = useCallback((key: string) => {
    setSweepParamKey(key);
    const target = sweepTargetFromKey(key, sweepOptions);
    // 审计 W3 + review SHOULD-FIX 1：资金/费率预填各按当前 config 推导——共享的
    // "0, 5, 15, 25" 对 cash 违反开下界（自我红牌+启动键死锁）、对 fee_rate 是
    // 0%~2500% 的荒诞费率；那串默认只属于滑点（bps 量纲）。
    const suggestion = target
      ? suggestSweepInput(target, { cash: config.cash, feeRate: config.fee_rate }) : "";
    // previousAuto 必须在这里定格：setSweepInput 的 updater 是**稍后**在更新队列里
    // 跑的，那时 ref 早已指向新建议，直接读 ref 会把每一次比较都判成"用户改过"。
    const previousAuto = sweepAutoInputRef.current;
    setSweepInput((prev) =>
      (prev.trim() === "" || prev === previousAuto) ? suggestion : prev);
    sweepAutoInputRef.current = suggestion;
  }, [sweepOptions, config.cash, config.fee_rate]);

  // 陈旧选择复位：选中的蓝图参数在新蓝图里已不存在（切蓝图/画布改图）——退回
  // slippage_bps，绝不拿一个悬空的 nodeId 去发射。注册表还没拉到时不判（选项为空
  // 只是"还不知道"）。
  useEffect(() => {
    if (!nodeDefs || !sweepParamKey.startsWith(BLUEPRINT_SWEEP_PREFIX)) return;
    if (sweepOptions.some((o) => o.key === sweepParamKey)) return;
    selectSweepParam("slippage_bps");
  }, [nodeDefs, sweepParamKey, sweepOptions, selectSweepParam]);

  const sweepParsed = useMemo<SweepParseResult>(
    () => (sweepTarget
      ? parseSweepValues(sweepInput, sweepTarget)
      : { ok: false, code: "too_few" }),
    [sweepInput, sweepTarget]);
  // 这个参数根本推不出建议取值（spec 没有数值默认值 / 边界把候选值挤成一个）——
  // 输入框会被留空，此时"去重后至少 2 个"是在指责用户还没做的事。空 + 无建议
  // 才走中性提示；用户自己清空一个**有**建议的参数仍走正常校验（那确实是错）。
  const sweepHasSuggestion = useMemo(
    () => (sweepTarget
      ? suggestSweepInput(sweepTarget, { cash: config.cash, feeRate: config.fee_rate }) !== ""
      : false),
    [sweepTarget, config.cash, config.fee_rate]);
  const sweepAwaitingInput = !sweepParsed.ok && !sweepHasSuggestion && sweepInput.trim() === "";

  // 逐值串行发射：成本参数覆写 config 的那一个字段；蓝图参数则**深拷贝当前 loom、
  // 把该节点的该 param 换成本路取值**，cfg 一字未改地传出去（launchConfiguredRun
  // 的 loomOverride 就是 F2 按行重跑用的同一条口子）。每一路都走 launchConfiguredRun
  //（run() 的全部不变量），run_id 一回来就 fire-and-forget 打标签
  //（slip=5 / ema.period=10 …）。发射失败：停止后续取值、内联提示、不重试；已发射
  // 的照常跑完并参与收尾对比。
  const runSweep = useCallback(async () => {
    if (!blueprint.nodes.length || compileErrors.length) return;
    if (!isValidWindow(config.start_ms, config.end_ms)) return;
    if (sweepRef.current) return;
    // Package 3：切分与扫参互斥（按钮层已禁用；这里是保险丝）——两者都在批量发射
    // 同一张蓝图，混在一起既算不清哪条属于哪一批，也会把并发额度一起挤爆。
    if (splitArmed) return;
    const target = sweepTarget;
    if (!target) return;
    const parsed = parseSweepValues(sweepInput, target);
    if (!parsed.ok) return;
    setSweepStopMsg(null);
    setLaunchError(null);
    // 审计 B：主区预清同样交给 launchConfiguredRun（首值 POST 落地之后）——首值就被
    // 429 打回时，上一条 run 的证据必须原样留着。
    const tracker: SweepTracker = {
      ids: [], blueprintId: blueprint.id, launching: true, finalizing: false,
    };
    sweepRef.current = tracker;
    setSweepView(tracker);
    for (const value of parsed.values) {
      // 发射循环中途 tracker 被摘下（切蓝图/卸载都走 releaseAllSockets）——当场收手。
      // 否则后续 arm 会拿**旧蓝图闭包**继续 POST，写进一个已经与页面脱钩的 tracker
      // 和刚被清空的 socks map（run 在后端跑着、前端既不跟踪也停不掉），而按钮
      // 此刻已重新可点，还能叠上第二个并发的发射循环。
      if (sweepRef.current !== tracker) break;
      // 成本参数：覆写 config 的那一个字段，蓝图照发。蓝图参数：cfg 原样，改的是
      // 一份**独立深拷贝**的 loom（共享引用会让后一路的赋值回头改掉已发出去的那份）。
      const cfg = target.kind === "cost" ? { ...config, [target.param]: value } : config;
      const loomOverride = target.kind === "blueprint"
        ? loomWithNodeParam(blueprint, target.nodeId, target.param, value)
        : undefined;
      let runId: string;
      try {
        runId = await launchConfiguredRun(cfg, loomOverride);
      } catch (err) {
        // 429 才是"并发已满"；其余（变异后的蓝图被编译打回等 4xx/网络）如实换一句
        // 话说，两者都原样带出服务端 detail、都不重试。
        const detail = String((err as Error).message ?? err);
        const copy = (err as { status?: number }).status === 429
          ? l.sweepLaunchStopped : l.sweepLaunchFailed;
        setSweepStopMsg(copy(tracker.ids.length, parsed.values.length, detail));
        break;
      }
      tracker.ids.push(runId);
      // 自动命名走既有 label 端点；失败非致命——refreshHistory 落地时短 id 兜底。
      labelRun(runId, sweepLabel(target, value)).catch(() => {});
    }
    tracker.launching = false;
    if (!tracker.ids.length) {
      // 一路都没发出去（首值即 429）：没有可跟踪的扫参，撤下 tracker。
      if (sweepRef.current === tracker) {
        sweepRef.current = null;
        setSweepView(null);
      }
      return;
    }
    // 极端时序：发射循环收尾时已有 run 全部终态（如全部秒 error）——补一次检查。
    void maybeFinalizeSweep();
  }, [blueprint, compileErrors.length, config, sweepInput, sweepTarget, splitArmed,
      launchConfiguredRun, maybeFinalizeSweep, l]);

  // ── 派生视图 ──
  // W1：图表数据源随焦点切换——聚焦某条 run 时读该 run 参数取来的 runCandles，
  // 未聚焦时读 config 预览的 candles（与既往完全一致）。命令栏的 K线 badge 与
  // ProofHeader 的 windowBars 仍描述发射台（config 预览窗口），不随焦点走。
  const chartCandles = focusedId ? runCandles : candles;
  const running = status === "running" || status === "paused";
  useEffect(() => { setReviewCursorBar(null); }, [focusedId]);
  useEffect(() => { if (running) setReviewCursorBar(null); }, [running]);
  const displayCursorBar = reviewCursorBar ?? runState.bar;
  useEffect(() => {
    if (!focusedId || displayCursorBar === undefined || displayCursorBar < 0) {
      setCursorTraceRows([]);
      setCursorTraceState(focusedId ? "loading" : "none");
      return;
    }
    let cancelled = false;
    setCursorTraceState("loading");
    const timer = window.setTimeout(() => {
      getTrace(focusedId, undefined, displayCursorBar, 2_000)
        .then((rows) => {
          if (cancelled || focusedIdRef.current !== focusedId) return;
          setCursorTraceRows(rows as TraceRow[]);
          setCursorTraceState("complete");
        })
        .catch(() => {
          if (cancelled || focusedIdRef.current !== focusedId) return;
          setCursorTraceRows([]);
          setCursorTraceState("error");
        });
    }, running ? 180 : 40);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [displayCursorBar, focusedId, running]);
  const cursorBoundView = running || reviewCursorBar !== null;
  const visibleCandles = cursorBoundView
    ? replayCandlesForCursor(chartCandles, displayCursorBar) : chartCandles;
  const visibleEquity = cursorBoundView && displayCursorBar !== undefined
    ? equityCurve.slice(0, Math.min(equityCurve.length, displayCursorBar + 1))
    : equityCurve;
  const visibleLastTs = visibleCandles.at(-1)?.ts;
  const visibleFills = visibleLastTs === undefined
    ? [] : fills.filter((f) => f.ts <= visibleLastTs);
  // missing-UI W2 review：面板计数（窗口内）与导出计数（全量）不相等——差异本身要
  // 上屏（见 FILLS_WINDOW_REASON）。两者相等时不加任何限定：制造一个不存在的差别
  // 与藏起一个真实的差别同样是噪音。
  const fillsWindowed = fills.length !== visibleFills.length;
  // ── B③ 配套（backend SETTLEMENT_TAGS：eod_close | halt_close）────────────────
  // 熔断棒的清算腿与数据耗尽后的收盘强平**不是策略下的单**，而是引擎强制的平仓。
  // 计数照实数（它们确实各是一笔成交，数它不撒谎），但要点名——否则读者会把
  // "成交 · 1" 读成"这套策略下过一单"。判决类的读法（盖章）在下面另行排除。
  const settlementFills = fills.filter((f) => !isStrategyFill(f));
  // ── 审计 B（truncation honesty）：窗口总棒数 ────────────────────────────────
  // K 线取数（config 预览与聚焦 run 两条路）上限 5000，且是**升序截断**的：装满上限时
  // 手里这批只覆盖窗口最早的一段，它的长度不是这个窗口的棒数。此前进度、回放环的总
  // 数、K线徽章与 ProofHeader 的 windowBars 全都拿它当"总棒数"——20850 根的窗口于是
  // 在第 5000 根就显示 5000/5000·100%，而 run 才走了不到四分之一，图表也从此不再跟随。
  // 前端没有别的口径可问（GET /api/market/candles 只回行，不回总数），所以照本页
  // 既有的 FOLD 1 纪律：数得清就报数，数不清就承认数不清（undefined → 分母写 ?）。
  const chartCandlesTruncated = chartCandles.length >= PREVIEW_CANDLE_LIMIT;
  // 聚焦 run 报告里的**已处理棒数**（runner.py 的 report.bars，随 done 帧一同落库）。
  // 它不是窗口总棒数（被按停的 run 只处理了一部分），所以只用在它确实描述的事上：
  // 预热横幅的数据集棒数、"这条 run 一根棒都没跑"的诚实空态，以及下面那条"手里这 0 根
  // K 线是不是一个可信的分母"的反证。
  const runBars = typeof (runReport as { bars?: unknown } | null)?.bars === "number"
    ? (runReport as { bars: number }).bars : undefined;
  // 审计复审：**0 根 K 线不是一个可信的分母**。同一条"数得清就报数"的规矩此前只把
  // ">= 5000" 当成数不清，于是 length 0 变成一个**确定的总数 0**，而 `Math.min(0, bar+1)`
  // 把一个真实游标（runState.bar 来自 report.equity_curve.length - 1，与 K 线数组无关）
  // 夹成 0——一条真跑了 300 根的 halted run 于是读成 `progress 0 / 0` 加一条空进度条，
  // 与"这条 run 一根棒都没跑"（下面那条 runBars === 0 的琥珀提示）在屏上无从分辨。
  //
  // 手里 0 根有两种来路，本页只有一种能分辨的旁证：这一发自己的证据。
  // loadRunCandles 的缺参守卫与 `.catch` 都写 setRunCandles([])（数据集在 run 之后被删、
  // 端点失败、落库 params 缺 inst|bar），而报告里的 bars / 权益曲线会当场反驳那个 0。
  // 所以：有反证 → 承认数不清（分母 `?`、进度条不定态、游标不夹紧）；没有反证
  // （发射台上一个真的空窗口、还没跑过任何 run）→ 逐字保持 `0 / 0`，那时它是真话。
  const runEvidenceHasBars = (runState.bar !== undefined && runState.bar >= 0)
    || (runBars !== undefined && runBars > 0);
  const chartCandlesUnusable = chartCandles.length === 0 && runEvidenceHasBars;
  const windowTotalBars: number | undefined =
    chartCandlesTruncated || chartCandlesUnusable ? undefined : chartCandles.length;
  const previewTruncated = candles.length >= PREVIEW_CANDLE_LIMIT;
  const progress = displayCursorBar === undefined
    ? 0
    : windowTotalBars === undefined
      // 分母不可知时不夹紧：游标是 WS 自己报的真实 idx，夹到截断长度才是撒谎。
      ? Math.max(0, displayCursorBar + 1)
      : Math.min(windowTotalBars, Math.max(0, displayCursorBar + 1));
  const visibleEquityValue = reviewCursorBar !== null
    ? visibleEquity.at(-1)?.[1]
    : runState.equity;

  // 审计 B（run-status vocabulary honesty）：后端 runs_store 的终态词表
  // （completed|halted|failed|stopped|interrupted）此前只有 completed 被认；其余一律
  // 落到 "idle"——于是一条被按停的 run 顶着"未启动"三个字，底下摊着它自己 300 根的
  // 证据。只有"根本没有状态"才是 idle。
  const replayStatus: ReplayStatus = !status ? "idle"
    : status === "running" ? "running"
      : status === "paused" ? "paused"
        // W1.4：重开的历史 run 顶着后端词表的 completed——回放环渲染与 WS 词表的
        // done 同态（终态、全量可见）。
        : status === "done" || status === "completed" ? "done"
          : status === "stopped" ? "stopped"
            : status === "halted" ? "halted"
              : status === "failed" ? "failed"
                : status === "interrupted" ? "interrupted"
                  : status === "disconnected" ? "disconnected"
                    : status.startsWith("error") ? "error" : "idle";

  // 盖章语义（spec）：首成交 → sealed；跑完零成交 → blocked（⟦不下单⟧）；
  // 运行中未成交 → pending；编译失败走 compileFailed prop，不占 seal。
  // W1.4：重开的 completed 历史 run 与 WS 的 done 同义——零成交同样诚实 ⟦不下单⟧。
  //
  // 审计 B（terminal status honesty）：⟦不下单⟧ 是一句关于**整个窗口**的判决——"这套
  // 策略在这段行情里一次都没下单"。因此它只能盖给真正走到窗口尽头的 run
  // （done/completed）。被操作员按停（stopped）或被熔断闸门切断（halted）的 run 只跑过
  // 窗口的一小截，拿它零成交去下这个判决，说的是一段它从未走过的行情；failed/
  // interrupted 同理。这些收场一律不盖章（seal=idle，ProofHeader 不渲染任何判决），
  // 而不是改盖一个"看起来更完整"的戳。
  //
  // B③ 配套（kill-switch 熔断棒清算）：⟦已盖章⟧ 说的是"策略下过一单、且它过了
  // RiskGate 的章"。熔断清算腿（halt_close）与收盘强平（eod_close）都不是策略下的
  // 单——引擎强平的那一笔若能点亮这个戳，一条从未主动交易过的 run 就会顶着"已盖章"
  // 出现在证明层、并以此进 Eval。所以判决只看**策略成交**（后端自己的 reflection /
  // fidelity 用的是同一个 SETTLEMENT_TAGS 集合）。
  // 注意这不会把 halted 误导向 ⟦不下单⟧：那个戳只盖 done/completed（见上），被熔断
  // 切断的 run 落在 idle 上——不下任何判决，这正是它应得的。
  const firstFill = visibleFills.find(isStrategyFill) ?? fills.find(isStrategyFill);
  const sealState: SealState = firstFill ? "sealed"
    : status === "done" || status === "completed" ? "blocked"
      : running ? "pending" : "idle";
  const sealedAt = firstFill ? formatTime(firstFill.ts, lang) : undefined;

  const marketOptions = useMemo(() => [...new Set(catalog.map((w) => w.inst))], [catalog]);
  const barOptions = useMemo(
    () => [...new Set(catalog.filter((w) => w.inst === config.inst).map((w) => w.bar))],
    [catalog, config.inst]);

  // W2：只有走命令栏市场/周期选择器的手动编辑才落 pin——config 被程序性 derive
  //（初始载入/切蓝图/删数据集回退）时都不算用户钉住。
  const updateFromMarket = (inst: string, bar: string) => {
    const window = catalog.find((w) => w.inst === inst && w.bar === bar)
      ?? catalog.find((w) => w.inst === inst) ?? catalog[0];
    const nextInst = window?.inst ?? inst;
    const nextBar = window?.bar ?? bar;
    marketPinRef.current = { inst: nextInst, bar: nextBar };
    setMarketPin({ inst: nextInst, bar: nextBar });
    // 审计 B（launcher window handling）：这是**两个**选择器共用的 onChange，而它们改的
    // 不是同一件事。只换周期时用户手设的窗口必须留着——周期选择器声称的作用域是"换个
    // 分辨率看同一段"，顺手把窗口抹掉是它没说过的事；而 sqlite_source.catalog 给每个
    // 派生周期的边界与它的 1m 底料**完全相同**，所以派生周期上这个夹紧是 no-op，无损
    // 保留（只有物理存在、跨度更窄的那种 bar 会真的夹一刀，而那时夹紧正是对的答案）。
    // 换标的则保持既有行为（整段重置到新市场边界）：两个市场的窗口只是部分重叠时夹紧
    // 会塌成一段退化区间，反而触发 windowInvalid/WARMUP_WINDOW，看着像另一个 bug。
    const barOnlyChange = nextInst === config.inst;
    updateConfig({
      ...config,
      inst: nextInst,
      bar: nextBar,
      ...(window
        ? (barOnlyChange
            ? { start_ms: clampWindowValue(config.start_ms, window) ?? window.start_ms,
                end_ms: clampWindowValue(config.end_ms, window) ?? window.end_ms }
            : { start_ms: window.start_ms, end_ms: window.end_ms })
        : {}),
    });
  };
  // W2：蓝图自己的默认市场——pin 与它不一致时在市场选择器旁亮一行提示 + 一键回退。
  const blueprintDefaults = useMemo(() => runDefaultsFromLoom(blueprint), [blueprint]);
  const pinHintVisible = !!marketPin
    && config.inst === marketPin.inst && config.bar === marketPin.bar
    && (blueprintDefaults.inst !== marketPin.inst || blueprintDefaults.bar !== marketPin.bar);
  const revertMarketPin = () => {
    marketPinRef.current = null;
    setMarketPin(null);
    // 回退 = 重新从蓝图默认 derive 一份 config（含 demo 窗口预设），纯发射台操作。
    setConfig(initialBacktestConfig(blueprint, catalog));
  };
  const setNumber = (key: "cash" | "fee_rate" | "slippage_bps", value: string) => {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) updateConfig({ ...config, [key]: parsed });
  };

  // F-Task 2：数据 block —— 拉取（OKX 历史回补）与 CSV 导入共享同一条内联反馈
  // （dataMsg/dataError/dataBusy）。两者成功后都要刷新市场目录（既有
  // getMarketCatalog），让命令栏的市场下拉马上拿到新入库的标的——不重启、不刷页。
  const refreshCatalogAfterImport = async () => {
    try {
      const windows = await getMarketCatalog();
      setCatalog(windows);
    } catch {
      // 目录刷新失败不该盖掉刚拿到的成功提示——静默忽略，用户仍能看到"N 根已入库"。
    }
  };
  // W3：库存清单——懒加载（首次展开才拉），此后 fetch/import/delete 成功各刷一次。
  // 失败走数据 block 既有的内联错误行；不打断刚展示的成功提示以外的其它状态。
  const refreshDatasets = async () => {
    try {
      const r = await listMarketDatasets();
      setDatasets(r.datasets);
    } catch (err) {
      setDataError(String((err as Error).message ?? err));
    }
  };
  // 已经加载过才随成功操作刷新——保持"首次展开才拉"的懒加载契约。
  const refreshDatasetsIfLoaded = () => {
    if (datasets !== null) void refreshDatasets();
  };
  const toggleDatasets = () => {
    const opening = !datasetsOpen;
    setDatasetsOpen(opening);
    if (opening && datasets === null) void refreshDatasets();
  };
  const handleDeleteDataset = async (row: MarketDataset) => {
    // window.confirm 点名 inst+bar——删除不可恢复，必须显式确认。
    if (!window.confirm(l.dataDeleteConfirm(row.inst, row.bar))) return;
    setDataBusy(true); setDataMsg(null); setDataError(null);
    try {
      const r = await deleteMarketDataset(row.inst, row.bar);
      setDataMsg(l.dataDeleted(r.deleted));
      void refreshDatasets();
      // 目录刷新拿返回值：要据此判断"删的正是当前选中的市场且它已消失"。
      let windows = catalog;
      try {
        windows = await getMarketCatalog();
        setCatalog(windows);
      } catch {
        // 与 refreshCatalogAfterImport 同策略：目录刷新失败不盖掉成功提示。
      }
      // 审计（backtest）：判据只看"当前选中的市场在刷新后的目录里还在不在"，不再要求
      // 删掉的那一行**恰好等于**当前选中行。目录里的非 1m 窗口是后端从 1m 底料现合成的
      // （sqlite_source.catalog），而库存列表只列物理存在的 (inst,bar)——选着 BTC·5m
      // 去删 BTC·1m 时，row.bar='1m' ≠ config.bar='5m'，旧判据整个不触发，可 5m 已经
      // 随底料一起蒸发了：指令栏还指着一个不存在的市场，预览零行，而 ▶ 开始 依然可点，
      // 于是能起一发跑了 0 根棒、却以 completed 落库进历史与对比的"真实"空跑。
      // 不会误触发：config 只可能来自当时非空的目录（initialBacktestConfig /
      // updateFromMarket 都在目录里解析），删掉无关数据集不会让它落空。
      const stillExists = windows.some((w) => w.inst === config.inst && w.bar === config.bar);
      if (!stillExists) {
        // 当前市场已从目录消失：回落到目录首项，并清掉 W2 pin——钉着一个已不存在
        // 的市场只会让下一次蓝图切换再空指一次。
        marketPinRef.current = null;
        setMarketPin(null);
        const first = windows[0];
        if (first) {
          setConfig((c) => ({
            ...c, inst: first.inst, bar: first.bar,
            start_ms: first.start_ms, end_ms: first.end_ms,
          }));
        }
      }
    } catch (err) {
      setDataError(String((err as Error).message ?? err));
    } finally {
      setDataBusy(false);
    }
  };
  const handleFetchData = async () => {
    const inst = dataInst.trim();
    if (!inst) { setDataMsg(null); setDataError(l.dataInstRequired); return; }
    setDataBusy(true); setDataMsg(null); setDataError(null);
    try {
      // F4：截止时间留空 → 不带 end_ms（后端从此刻向前分页，与既往完全一致）；
      // 填了才带，让 OKX 回补锚定在那个历史时刻上（MarketFetchIn.end_ms）。
      const endMs = fromDatetimeLocal(dataEnd);
      const r = await fetchMarketData({
        inst, bar: dataBar, max_candles: dataCount,
        ...(endMs !== undefined ? { end_ms: endMs } : {}),
      });
      // 审计 B（label vs computation）：`inserted` 数的是**写入行数**——store 用
      // INSERT OR REPLACE（sqlite_source.insert_candles），同一个窗口再拉一次会得到
      // 一模一样的 N 而库存一根没长。文案因此说"已写入 / 同 ts 被覆盖"，不说"已入库"。
      // 顺带把响应里本来就带着、此前被整个丢掉的窗口报出来（null/null = 空结果）。
      const window = typeof r.start_ms === "number" && typeof r.end_ms === "number"
        ? l.dataWrittenWindow(formatDateTime(r.start_ms, lang),
                              formatDateTime(r.end_ms, lang))
        : null;
      setDataMsg(window ? `${l.dataInserted(r.inserted)} · ${window}` : l.dataInserted(r.inserted));
      await refreshCatalogAfterImport();
      refreshDatasetsIfLoaded();
    } catch (err) {
      setDataError(String((err as Error).message ?? err));
    } finally {
      setDataBusy(false);
    }
  };
  const handleCsvFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // 允许重新选同一个文件也能再次触发 change
    if (!file) return;
    const inst = dataInst.trim();
    if (!inst) { setDataMsg(null); setDataError(l.dataInstRequired); return; }
    setDataBusy(true); setDataMsg(null); setDataError(null);
    try {
      // FileReader 而非 File.prototype.text()——后者在测试环境（vitest/jsdom）的
      // File 实现上缺失，前者是更广泛支持（含 jsdom）的读取路径。
      const text = await readFileAsText(file);
      const parsed = parseCsvCandles(text);
      if (!parsed.ok) { setDataError(parsed.error); return; }
      // F-CSV（owner ruling id29 option B）：**问，不拦**。文件测到的间隔与选中的周期
      // 不符是这个页面最贵的一个静默错误——1m 底料被 catalog() 现合成成 5m/15m/1H…，
      // 一份错标的 CSV 会把这个标的的每一个派生周期一起毒掉（且库存里看着很健康）。
      // 但它也不该硬拦：带缺口的真实导出、或"就是要把粗粒度数据归到粗周期下"都是
      // 合法的。所以点名两个值让用户裁决，确认即照原样发（**绝不**替他改 dataBar：
      // 悄悄改掉一个显式选择是另一种谎）。
      // 间隔未知（<2 行）时不问——没有测到的东西不能拿来质问用户。
      const selectedBarMs = barToMs(dataBar);
      if (parsed.modalDeltaMs !== null && parsed.modalDeltaMs !== selectedBarMs
          && !window.confirm(
            l.dataSpacingConfirm(describeBarSpacing(parsed.modalDeltaMs), dataBar))) {
        return;
      }
      const r = await importMarketData({ inst, bar: dataBar, candles: parsed.candles });
      setDataMsg(l.dataInserted(r.inserted));
      await refreshCatalogAfterImport();
      refreshDatasetsIfLoaded();
    } catch (err) {
      setDataError(String((err as Error).message ?? err));
    } finally {
      setDataBusy(false);
    }
  };

  // ⑤ 窗口档：从选中 inst/bar 的市场目录窗口算 start/end；手动改出的非法窗口
  // （start>end）不在这里静默夹紧——只在下面渲染一条内联提示，run() 也据此拦截。
  const windowInvalid = !isValidWindow(config.start_ms, config.end_ms);
  const applyWindowPreset = (kind: "week" | "month" | "all") => {
    const market = catalog.find((w) => w.inst === config.inst && w.bar === config.bar);
    if (!market) return;
    const { start_ms, end_ms } = windowPreset(kind, market);
    updateConfig({ ...config, start_ms, end_ms });
  };

  // ② 内联改名：点标签进入编辑，Enter 保存（POST /api/runs/{id}/label 成功后
  // 本地更新列表），Esc/失焦放弃——失败时不落地本地改动、也不丢用户输入。
  // 审计 W3（contract-mismatch）：失败不再是空 catch 的静默无事发生——留在编辑态
  // 并内联给出 j() 拆好的可读消息（422 校验/404 已清理的 run）。输入框另带
  // maxLength=120，镜像后端 RunLabelIn 的 max_length（schemas.py）。
  const startEdit = (row: HistoryRow) => {
    setEditingId(row.run_id);
    setEditValue(row.label ?? "");
    setRenameError(null);
  };
  const cancelEdit = () => { setEditingId(null); setRenameError(null); };
  const saveEdit = async (runId: string) => {
    const value = editValue.trim();
    try {
      await labelRun(runId, value);
      setHistoryRows((rows) => rows.map((r) => (r.run_id === runId ? { ...r, label: value } : r)));
      setEditingId(null);
      setRenameError(null);
    } catch (err) {
      // 保留编辑态方便重试；失败原因内联可见，不把失败的改动写进本地列表。
      setRenameError(l.renameFailed(String((err as Error).message ?? err)));
    }
  };

  // F5：显示更多 / 收起——改上限（ref）后重新拉一次轨。上限只影响"取哪些行"，
  // 对比勾选（compareIds）与 live 行合成（railRows/mergeRail）都不受它影响。
  // 审计 B：被收起的行若还勾在对比里，compareRows 找不到它——此前这件事被静默吸收
  // （表悄悄少几列、基线悄悄换人、清空键一起消失）。现在勾选数与可解析行数不等时
  // 屏上如实报差额并指向本按钮，清空键也不再依赖表是否成形。
  const toggleHistoryExpanded = () => {
    const next = !historyExpanded;
    setHistoryExpanded(next);
    historyLimitRef.current = next ? HISTORY_CAP_EXPANDED : HISTORY_CAP_DEFAULT;
    if (blueprint.id !== EMPTY.id) void refreshHistory(blueprint.id);
  };

  // ③ 对比：勾选行的完整 report 已经在历史轨懒取阶段拿到了，这里只挑出来算指标。
  const compareRows = compareIds
    .map((id) => historyRows.find((r) => r.run_id === id))
    .filter((r): r is HistoryRow => !!r);
  const baseMetrics = extractMetrics(compareRows[0]?.report ?? null);

  // Fix B：done 时落库的 summary → 摘要条指标（win_rate 展示为百分比）。
  const summaryMetrics = runSummary ? extractMetrics({ summary: runSummary }) : null;

  // review #4：预热横幅分母——优先聚焦 run 报告冻结的 certificate.warmup_bars
  //（bar 基准随 run 走），报告没带证书时退回当前编译证书。
  const warmupBars = runWarmupBars
    ?? Number((cert as { warmup_bars?: number } | null)?.warmup_bars ?? 0);

  // E-Task 3：一个刚发起的 run 在它自己完成/failed 之前不会出现在 historyRows
  // 里（那要等 refreshHistory 拉到）——所以先给 liveRuns 里还没进历史轨的 run_id
  // 合成一行乐观占位（optimistic row），再一起交给 mergeRail 叠加 live 进度。
  // 已经在 historyRows 里的 run（多半是它 done/error 后 refreshHistory 落地了）
  // 不重复合成——mergeRail 直接把 live 状态叠在那一行上。
  // Fix 1（review）：liveRuns 的 status 词表是 WS 自己的（running/done/error），不是
  // 后端 /api/runs 的词表（completed/failed/halted/...）——finishEntry 是同步的，
  // refreshHistory 是异步的，两者落地之间有个窗口。乐观行只在仍 running 时合成；
  // 一旦 finishEntry 把它标成 done/error，就不再合成占位行，让它在 refreshHistory
  // 落地前"消失"，而不是顶着一个 WS 词表的 status 冒充后端状态渲染出来
  // （之前 statusChipClass 会落灰、对比勾选框也不会出现——两边词表对不上）。
  // 审计 B（run lifecycle）：disconnected 的乐观行也要合成——本页丢了 socket，但后端
  // 那条 run 还在跑。藏起来等于让一条仍在消耗并发额度、且再也停不掉的 run 从屏幕上
  // 消失；如实显示它 + 明说停不了，才是它真实的处境。
  const railRows = useMemo(() => {
    const liveOnlyRows: HistoryRow[] = Object.keys(liveRuns)
      .filter((id) => (liveRuns[id].status === "running" || liveRuns[id].status === "disconnected")
        && !historyRows.some((r) => r.run_id === id))
      .map((id) => ({
        run_id: id, blueprint_id: blueprint.id, status: liveRuns[id].status,
        created_ms: liveRuns[id].startedMs, label: null, error: null, report: null,
      }))
      // 多个同时在跑的乐观占位行也按最新在前排——与下面 historyRows 既有的
      // created_ms DESC 约定保持一致。
      .sort((a, b) => (b.created_ms ?? 0) - (a.created_ms ?? 0));
    return mergeRail([...liveOnlyRows, ...historyRows], liveRuns);
  }, [historyRows, liveRuns, blueprint.id]);

  // Fix C：主图表当前归属的 run——图表区头部的短 id chip；label（若已命名）从轨上
  // 行取。只做归属标注，不改任何图表绑定逻辑。
  const focusedLabel = focusedId
    ? railRows.find((r) => r.run_id === focusedId)?.label ?? null
    : null;

  // ── B1（missing-UI W2）：批量停止 ──────────────────────────────────────────
  // 扫参/切分一次能发出 4 路，逐个点 停止 是此前唯一的收手方式。可停的定义与命令栏
  // 停止 同一条纪律：后端停 run 的唯一通道是 WS 的 {"cmd":"stop"}，本页没有 socket
  // 就真的停不了——所以只数**本页握着 socket 且仍在跑**的那些 run。socks 是 ref，
  // 但摘 socket 的每条路径（done/error/onClose）都伴随 liveRuns 写入，渲染必然跟上。
  const liveStoppableCount = Object.keys(liveRuns)
    .filter((id) => liveRuns[id].status === "running" && socks.current.has(id)).length;
  const stopAllRuns = () => {
    // closeAllSockets 的循环体减去清场：只发 stop，不 close socket、不清任何状态——
    // 每条 run 由它自己的 onmessage(done/error) / onClose 如实收场（与按行 停止
    // 完全同路）。抢在这里替它们把状态改了，只会造出一批与后端不符的假终态。
    for (const socket of socks.current.values()) socket.send("stop");
  };

  // ── B2（missing-UI W2）：运行生命周期 ──────────────────────────────────────
  // 焦点落在一条即将消失的 run 上时的诚实收场：主区证据整批撤下，不留一个指向已
  // 删除 run 的归属 chip / 摘要条 / 图表（幽灵焦点）。与 loadBlueprint 的清空同组。
  const clearFocusedEvidence = () => {
    focusedIdRef.current = null;
    setFocusedId(null);
    setFocusedBlueprint(null);
    setFocusedRunParams(null);
    setCursorTraceRows([]);
    setCursorTraceState("none");
    setGraphFocusNodeId(null);
    setRunActiveNodeIds([]);
    setRunState({});
    setFills([]);
    setEquityCurve([]);
    setRunCandles([]);
    setWarmupWarning(false);
    setHaltReason(null);
    setRunError(null);
    setRunSummary(null);
    setRunReport(null);
    setRunWarmupBars(null);
  };

  // 按行删除：running 行不给这个控件——后端 DELETE 对活体直接 409（不做隐式 stop），
  // 摆一个必然失败的 × 只是把死路做成按钮。confirm 点名删的是哪条（标签或短 id）。
  const handleDeleteRun = async (row: HistoryRow) => {
    const name = row.label || shortRunId(row.run_id);
    // 实盘会话删掉的不是"报告与录制"，而是它自己那份不可再生的分析库
    // （live_<id>.sqlite：逐棒 LLM 分析 + 成交）——confirm 必须点名真正被销毁的东西。
    if (!window.confirm(isLiveSessionRow(row) ? l.deleteLiveConfirm(name) : l.deleteRunConfirm(name))) return;
    setDeleteError(null);
    setPruneResult(null);
    try {
      await deleteRun(row.run_id);
    } catch (err) {
      const e = err as { status?: number; message?: string };
      // 409 run_active 是后端的稳定错误码——翻成人话；其余（404 已被别处清掉、
      // 网络）原样带出服务端消息。
      setDeleteError(e.status === 409
        ? l.deleteRunActive
        : l.deleteRunFailed(String(e.message ?? err)));
      return;
    }
    setCompareIds((ids) => ids.filter((id) => id !== row.run_id));
    // 发射快照与 run 同寿命：run 已经不在了，留着只会让某次 loadRunCandles 拿一个
    // 死 id 的窗口去取 K 线。
    runParamsRef.current.delete(row.run_id);
    if (focusedIdRef.current === row.run_id) clearFocusedEvidence();
    if (blueprint.id !== EMPTY.id) void refreshHistory(blueprint.id);
  };

  // 批量清理：白名单只有 failed/interrupted（后端 RunsPruneIn 的 Literal——带报告
  // 的证据行与活体都不许一把梭）。后端作用于**整个运行库**，返回的 N 因此可能大于
  // 按钮上本蓝图的计数——如实报后端给的那个数，不拿本地计数冒充。
  // 审计 B：实盘会话行不算——后端 runs_prune 显式跳过 params.mode=="live" 的行
  // （app.py `_is_live_session`），把它们数进按钮就会得到"清理失败/中断 2"点下去
  // 回一句"已清理 0 条"而按钮上的 2 一动不动。
  const prunableCount = historyRows
    .filter((r) => PRUNABLE_STATUSES.has(r.status ?? "") && !isLiveSessionRow(r)).length;
  const handlePruneRuns = async () => {
    if (!window.confirm(l.pruneConfirm)) return;
    setPruneBusy(true);
    setDeleteError(null);
    setPruneResult(null);
    // 聚焦 run 正属于被清理的那两类：它的证据随这一刀作废——先记下，成功后再撤，
    // 不要在请求还可能失败的时候就把屏幕清空。
    const focusedDoomed = !!focusedId
      && PRUNABLE_STATUSES.has(railRows.find((r) => r.run_id === focusedId)?.status ?? "");
    try {
      const r = await pruneRuns(["failed", "interrupted"]);
      // 后端在响应里报了被跳过的实盘会话数（app.py 的 `skipped_live_sessions`），此前
      // 被前端整个丢掉——于是"已清理 0 条"成了一句无从解释的话。>0 时如实说清楚。
      // （lib/api.ts 的返回类型属于另一位负责人的文件，这里按调用点读这个附加键。）
      const skipped = (r as { skipped_live_sessions?: unknown }).skipped_live_sessions;
      setPruneResult(typeof skipped === "number" && skipped > 0
        ? l.pruneDoneSkippedLive(r.deleted_count, skipped)
        : l.pruneDone(r.deleted_count));
      if (focusedDoomed) clearFocusedEvidence();
      if (blueprint.id !== EMPTY.id) void refreshHistory(blueprint.id);
    } catch (err) {
      setDeleteError(l.pruneFailed(String((err as Error).message ?? err)));
    } finally {
      setPruneBusy(false);
    }
  };

  // ── B3（missing-UI W2）：导出 ──────────────────────────────────────────────
  // 成交 CSV：聚焦 run 的**全部**成交（fills 就是报告里那一整份；面板只显示最近
  // 8 条，导出若跟着面板走等于把证据裁掉一刀）。
  const exportFillsCsv = () => {
    if (!focusedId || !fills.length) return;
    const rows: unknown[][] = [["ts", "side", "qty", "price", "fee", "tag"]];
    for (const f of fills) rows.push([f.ts, f.side, f.qty, f.price, f.fee, f.tag]);
    downloadText(`alphaloom_${runFileTag(focusedId)}_trades.csv`, "text/csv", toCsv(rows));
  };
  // 报告 JSON：getRun 取回来那一份原样（不裁剪、不重排键）——它是这条 run 的完整
  // 落库证据，导出的东西要能被 Eval/外部工具当作同一份读。
  const exportReportJson = () => {
    if (!focusedId || !runReport) return;
    downloadText(`alphaloom_${runFileTag(focusedId)}_report.json`, "application/json",
                 JSON.stringify(runReport, null, 2));
  };
  // 对比 CSV：表上看得见的那些行与列。指标标签取当前界面语言（导出的表头就是屏上
  // 的表头），数值走与表格同一条 fmtMetricValue——导出的数字与屏幕上的一字不差。
  // 只导出基准值（不含 delta 括号）：CSV 是给下游算的，差值它自己会减。
  const exportCompareCsv = () => {
    if (compareRows.length < 2) return;
    const rows: unknown[][] = [[
      l.compareMetricTh,
      ...compareRows.map((r) => r.label || shortRunId(r.run_id)),
    ]];
    for (const [key, label] of COMPARE_METRIC_LABELS) {
      rows.push([label[lang], ...compareRows.map((r) =>
        fmtMetricValue(key, extractMetrics(r.report ?? null)[key]))]);
    }
    downloadText("alphaloom_compare.csv", "text/csv", toCsv(rows));
  };

  // ── B4（missing-UI W2）：短 id chip 点击复制**完整** run id ────────────────
  // 短 id 是给眼睛看的；贴进 curl / 日志检索 / Terminal 的 ?run= 要的是全长那一串。
  const copyFocusedRunId = () => {
    if (!focusedId) return;
    const id = focusedId;
    void navigator.clipboard?.writeText(id).then(() => {
      setCopiedRunId(id);
      window.setTimeout(() => setCopiedRunId((c) => (c === id ? null : c)), 1500);
    }).catch(() => { /* 剪贴板被浏览器拒绝：不闪一个假的"已复制" */ });
  };

  // 扫参进度 K：已到终态的 run 数（liveRuns 词表——rail 同源，不猜后端状态）。
  const sweepFinished = sweepView
    ? sweepView.ids.filter((id) =>
        liveRuns[id] !== undefined && liveRuns[id].status !== "running").length
    : 0;

  // ── Package 3：切分预览 ────────────────────────────────────────────────────
  // 边界随发射台窗口（config）与比例走——它是"点 开始 会发出什么"的预告，不描述任何
  // 已完成的 run。
  const splitBoundary = useMemo(
    () => splitWindow(config.start_ms, config.end_ms, splitRatio),
    [config.start_ms, config.end_ms, splitRatio]);
  // 每段棒数按**已载入预览 K 线的真实 ts**归段，而不是拿总数乘比例臆算（不均匀的
  // 数据集里后者能差出几倍）。
  // FOLD 1（reviewer）：预览取数是**升序截断**的——装满上限时手里这批只覆盖窗口最早
  // 的一段，据它归段会得出"训练 ~5000 / 验证 ~0"并进而亮起一条断言式的预热警示，
  // 而那两个数字与事实无关。数不清就承认数不清（返回 null）：边界仍是纯算术、照旧
  // 给出，棒数与依赖棒数的警示一律撤下，不拿截断样本去断言。
  const splitBarsUnknown = candles.length >= PREVIEW_CANDLE_LIMIT;
  const splitBars = useMemo(() => {
    if (!splitBoundary) return null;
    if (candles.length >= PREVIEW_CANDLE_LIMIT) return null;
    let train = 0;
    let valid = 0;
    for (const candle of candles) {
      if (candle.ts <= splitBoundary.trainEnd) train += 1;
      else if (candle.ts >= splitBoundary.validStart) valid += 1;
    }
    return { train, valid };
  }, [candles, splitBoundary]);
  // 预热分母用**当前编译证书**（cert），不是 warmupBars——后者优先取聚焦 run 报告里
  // 冻结的证书，那描述的是一条已经跑完的 run，而这里预告的是即将发射的一对。
  const certWarmupBars = Number((cert as { warmup_bars?: number } | null)?.warmup_bars ?? 0);
  const splitValidTooShort = !!splitBars && certWarmupBars > 0 && splitBars.valid < certWarmupBars;
  // 互斥的两个方向（各自渲染同一条理由，谁被挡住谁说话）。
  const sweepBlockedBySplit = splitArmed;
  const splitBlockedBySweep = !!sweepView;

  const focusBacktestNode = useCallback((nodeId: string) => {
    setGraphFocusNodeId(nodeId);
    setWorkspaceTab("gates");
    if (!focusedId || cursorTraceRows.some((row) => row.node_id === nodeId)) return;
    getTrace(focusedId, nodeId, undefined, 1).then((rows) => {
      if (focusedIdRef.current !== focusedId) return;
      const latest = (rows as TraceRow[]).at(-1);
      if (latest) setReviewCursorBar(latest.event_idx);
    }).catch(() => {});
  }, [cursorTraceRows, focusedId]);

  const graphBlueprint = focusedId ? focusedBlueprint : blueprint;
  const graphMarket = focusedId ? focusedRunParams : config;
  const graphVisitedNodes = useMemo(
    () => [...new Set(cursorTraceRows.map((row) => row.node_id).filter(Boolean))],
    [cursorTraceRows],
  );
  const graphMissingNodes = useMemo(() => {
    if (cursorTraceState !== "complete" || !graphBlueprint) return [];
    const seen = new Set(graphVisitedNodes);
    return graphBlueprint.nodes.map((node) => node.id).filter((id) => !seen.has(id));
  }, [cursorTraceState, graphBlueprint, graphVisitedNodes]);
  const graphSurface = useMemo<GraphSurfaceState>(() => ({
    lens: "time",
    documentState: focusedId
      ? focusedBlueprint ? "frozen" : "empty"
      : !blueprint.nodes.length ? "empty" : compileErrors.length ? "blocked" : cert ? "compiled" : "draft",
    evidenceState: cursorTraceState,
    blueprint: graphBlueprint,
    blueprintId: graphBlueprint?.id ?? null,
    blueprintName: graphBlueprint?.name ?? null,
    fingerprint: fingerprintLoom(graphBlueprint),
    draftBlueprintId: focusedBlueprint ? blueprint.id : null,
    draftFingerprint: focusedBlueprint ? fingerprintLoom(blueprint) : null,
    runId: focusedId,
    runStatus: runState.status ?? null,
    market: graphMarket
      ? { inst: graphMarket.inst, bar: graphMarket.bar,
          startMs: graphMarket.start_ms, endMs: graphMarket.end_ms }
      : null,
    order: focusedId ? [] : order,
    activeNodeIds: runActiveNodeIds,
    visitedNodeIds: graphVisitedNodes,
    missingEvidenceNodeIds: graphMissingNodes,
    focus: {
      nodeId: graphFocusNodeId ?? cursorTraceRows.at(-1)?.node_id ?? runActiveNodeIds.at(-1) ?? null,
      eventIdx: displayCursorBar ?? null,
      barIdx: displayCursorBar ?? null,
      ts: visibleCandles.at(-1)?.ts ?? null,
    },
    onNodeSelect: focusBacktestNode,
    note: focusedId && !focusedBlueprint
      ? (lang === "zh"
        ? "这条旧 Run 没有保存冻结蓝图；未用当前草稿冒充历史图。"
        : "This legacy run has no stored frozen graph; the current draft is not substituted for it.")
      : null,
  }), [blueprint, cert, compileErrors.length, cursorTraceRows, cursorTraceState, displayCursorBar,
    focusBacktestNode, focusedBlueprint, focusedId, graphBlueprint, graphFocusNodeId, graphMarket,
    graphMissingNodes, graphVisitedNodes, lang, order, runActiveNodeIds, runState.status, visibleCandles]);
  usePublishGraphSurface("backtest", graphSurface);

  return (
    // overflow-auto 全断点保留（与 LiveDesk 同修）：矮视口下页面可滚，装得下时无滚动条
    <div className="al-page al-backtest h-full min-h-0 overflow-auto p-2">
      <div className="grid min-h-full auto-rows-auto gap-2">
        {/* ── COMMAND BAR ── */}
        <section className="panel px-3 py-2">
          <div className="flex flex-wrap items-center gap-3">
            <div className="mr-auto min-w-[220px]">
              <div className="hud-label text-loom-blue">{l.control}</div>
              <div className="font-display text-lg font-semibold text-slate-100">{l.title}</div>
              <div className="max-w-[520px] truncate text-ascription text-slate-500">{l.subtitle}</div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {/* 审计 B：取数装满 5000 上限时这个数是**下界**，不是窗口的 K 线数——
                    徽章因此写 ≥N 并在 hover 里说清上限与截断方向。 */}
                <span data-testid="candles-badge"
                      title={previewTruncated ? l.dataCapTitle : undefined}>
                  <Badge text={candles.length
                    ? (previewTruncated ? l.dataReadyCapped(candles.length)
                        : `${l.dataReady} ${candles.length}`)
                    : l.dataNone}
                         tone={candles.length ? "green" : "slate"} />
                </span>
                <Badge text={compileErrors.length ? l.compileFail : l.compiled}
                       tone={compileErrors.length ? "slate" : "green"} />
                {!compileErrors.length && compileWarnings.length > 0 && (
                  <span className="rounded bg-loom-amber/15 px-1.5 py-0.5 text-xs text-loom-amber"
                        title={compileWarnings.map((w) => w.message).join("\n")}>
                    ⚠ {compileWarnings.length}
                  </span>
                )}
                <Badge text={`LLM ${llmMode ?? "?"}`} tone={llmMode === "live" ? "green" : "blue"} />
              </div>
              {loadError && (
                <div className="max-w-[520px] truncate font-mono text-ascription text-cinnabar">{loadError}</div>
              )}
            </div>
            <label className="min-w-[200px] space-y-1">
              <span className="hud-label">{l.blueprint}</span>
              <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                      value={blueprint.id === EMPTY.id ? "" : blueprint.id}
                      onChange={(e) => void loadBlueprint(e.target.value)}>
                {gallery.map((item) => (
                  <option key={`${item.source}:${item.id}`} value={item.id}>{item.name}</option>
                ))}
              </select>
            </label>
            <label className="min-w-[150px] space-y-1">
              <span className="hud-label">{l.market}</span>
              <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                      value={config.inst}
                      onChange={(e) => updateFromMarket(e.target.value, config.bar)}>
                {(marketOptions.length ? marketOptions : [config.inst]).map((inst) => (
                  <option key={inst} value={inst}>{inst}</option>
                ))}
              </select>
              {/* W2：pin 提示——录制回放型 LLM 蓝图依赖各自录制窗口的 demo 预设；
                  钉住的市场压过了蓝图默认时把这件事亮出来 + 一键回退，而不是
                  pin 与预设互相静默覆盖。 */}
              {pinHintVisible && marketPin && (
                <span className="block max-w-[220px] text-xs leading-4 text-slate-500">
                  {l.pinHint(blueprintDefaults.inst, blueprintDefaults.bar, marketPin.inst, marketPin.bar)}
                  <button type="button" onClick={revertMarketPin}
                          className="ml-1 text-loom-blue hover:underline">
                    {l.pinRevert}
                  </button>
                </span>
              )}
            </label>
            <label className="w-20 space-y-1">
              <span className="hud-label">{l.bar}</span>
              <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                      value={config.bar}
                      onChange={(e) => updateFromMarket(config.inst, e.target.value)}>
                {(barOptions.length ? barOptions : [config.bar]).map((bar) => (
                  <option key={bar} value={bar}>{bar}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-[112px_72px] gap-2">
              {/* 主行动 verdigris——gold 只属于盖章 */}
              {/* Fix A：单步/继续已移除——本页 run() 恒传空断点（buildBacktestRunBody(..., [])），
                  后端只在断点非空时挂 pause 钩子，这里发起的 run 永远不会 pause，那两个
                  按钮点了也没有任何效果（误导性控件）。Studio 的合法 stepping 不受影响
                  （WS 协议与 ws.ts 原样保留）。 */}
              <button type="button" onClick={() => void run()}
                      disabled={!blueprint.nodes.length || !!compileErrors.length || windowInvalid}
                      className="rounded border border-verdigris/60 bg-verdigris/15 px-3 py-2 text-ascription font-semibold text-verdigris disabled:opacity-30">
                ▶ {l.start}
              </button>
              {/* 审计 W1：无 socket 的"可停"状态如实禁用（predicate 见 status 旁）。 */}
              <button type="button" onClick={() => focusedSocket?.send("stop")}
                      disabled={!status || TERMINAL_STATUSES.has(status) || !focusedSocket}
                      title={statusIsWsError ? l.stopRunFailed
                        : stopBlockedNoSocket ? l.stopNoSocket : undefined}
                      className="rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-2 text-ascription text-cinnabar disabled:opacity-30">
                {l.stop}
              </button>
            </div>
          </div>
        </section>

        {/* ── PROOF 层 ── */}
        <section className="panel al-experiment-declaration" aria-label={lang === "zh" ? "实验声明" : "Experiment declaration"}>
          <div className="al-declaration-heading">
            <div>
              <div className="hud-label text-loom-blue">{lang === "zh" ? "实验声明" : "Experiment declaration"}</div>
              <h2>{blueprint.name || blueprint.id}</h2>
            </div>
            <span className={compileErrors.length ? "is-pending" : "is-ready"}>
              {compileErrors.length
                ? (lang === "zh" ? "发射前需修正" : "Fix before launch")
                : (lang === "zh" ? "可进入历史回放" : "Ready for historical replay")}
            </span>
          </div>
          <div className="al-declaration-grid">
            <div><small>{lang === "zh" ? "市场与周期" : "Market & bar"}</small><strong>{config.inst} · {config.bar}</strong></div>
            <div><small>{lang === "zh" ? "历史窗口" : "Historical window"}</small><strong>{typeof config.start_ms === "number" ? formatDate(config.start_ms, lang) : "—"} → {typeof config.end_ms === "number" ? formatDate(config.end_ms, lang) : "—"}</strong></div>
            <div><small>{lang === "zh" ? "起始资金" : "Starting cash"}</small><strong>{formatCount(Number(config.cash), lang)}</strong></div>
            <div><small>{lang === "zh" ? "手续费 / 滑点" : "Fee / slippage"}</small><strong>{config.fee_rate} / {config.slippage_bps} bps</strong></div>
            <div><small>{lang === "zh" ? "LLM 条件" : "LLM condition"}</small><strong>{llmMode ?? "?"}</strong></div>
            <div><small>{lang === "zh" ? "证据边界" : "Evidence boundary"}</small><strong>{compileErrors.length ? (lang === "zh" ? "待编译" : "Pending compile") : (lang === "zh" ? "按冻结配置回放" : "Replay frozen config")}</strong></div>
          </div>
          <div className="al-window-track" aria-hidden="true"><i /><span /></div>
          <p>{lang === "zh"
            ? "结果只描述这段历史数据与当前假设；它不是预测，也不构成投资建议。"
            : "Results describe this historical window and these assumptions only; they are neither a forecast nor investment advice."}</p>
        </section>

        <div className="space-y-2">
          {/* 审计 B：windowBars 是 ProofHeader 拿去乘每棒 token 成本的乘数——取数被
              5000 截断时它比真实窗口小几倍，那条"本窗口 ≤N tok"于是低报同样的倍数。
              数不清就不传：ProofHeader 自会退回它的按日口径（per-day form）。 */}
          <ProofHeader lang={lang} certificate={cert} order={order}
                       compileFailed={!!compileErrors.length} seal={sealState}
                       sealedAt={sealedAt} market={`${config.inst} · ${config.bar}`}
                       mode="backtest"
                       windowBars={previewTruncated ? undefined : candles.length}
                       barMs={barToMs(config.bar)} />
          {warmupWarning && warmupBars > 0 && (
            <div className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
              {/* W1：预热警示描述的是聚焦 run 的数据集棒数。审计 B：优先用报告自己带的
                  已处理棒数（report.bars——后端就是拿它与 warmup_bars 比出这条警示的），
                  没有报告时才退回手里这批 K 线的长度。 */}
              {l.warmupWarn(runBars ?? chartCandles.length, warmupBars)}
            </div>
          )}
          {/* 审计 B：图表在第 5000 根之后不再跟随回放——这件事必须自解释，否则它只是
              一个"图卡住了"的谜（进度还在涨）。 */}
          {chartCandlesTruncated && (
            <div data-testid="candles-truncated"
                 className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
              {l.candlesTruncated}
            </div>
          )}
          {/* ⑦ 诚实状态：熔断读 summary.halt_reason（正常完成的子态，非崩溃——ochre
              而非 cinnabar）；failed 把落库的 error 串整个亮出来，不是裸状态 chip。 */}
          {haltReason !== null && (
            <div className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
              {l.haltedPrefix}: {haltReason || l.haltedUnknown}
            </div>
          )}
          {runError !== null && (
            <div className="whitespace-pre-wrap rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 font-mono text-ascription text-cinnabar">
              {runError}
            </div>
          )}
          {/* 扫参状态放证明层而非 SETUP 内：首路发射就把 SETUP 自动折叠了——进度
              与 并发已满 必须保持可见，不能藏在折叠块里。 */}
          {sweepView && sweepView.ids.length > 0 && (
            <div data-testid="sweep-progress"
                 className="rounded border border-loom-blue/40 bg-loom-blue/10 px-2 py-1 font-mono text-ascription text-loom-blue">
              {l.sweepProgress(sweepFinished, sweepView.ids.length)}
            </div>
          )}
          {sweepStopMsg && (
            <div data-testid="sweep-stopped"
                 className="whitespace-pre-wrap rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 font-mono text-ascription text-cinnabar">
              {sweepStopMsg}
            </div>
          )}
          {/* A③：detach 作废的扫参对比——琥珀（提示，不是错误：arm 都活着，只是这一
              次比较没了）。带一个撤下控件，读过就不必一直占着证明层。 */}
          {sweepDroppedNote && (
            <div data-testid="sweep-dropped"
                 className="flex items-start gap-2 whitespace-pre-wrap rounded border border-amber-400/40 bg-amber-400/10 px-2 py-1 font-mono text-ascription text-amber-300">
              <span className="flex-1">{sweepDroppedNote}</span>
              <button type="button" data-testid="sweep-dropped-dismiss"
                      onClick={() => setSweepDroppedNote(null)}
                      className="shrink-0 underline decoration-dotted">{l.dismiss}</button>
            </div>
          )}
          {/* Package 3：切分启用的提示同样放证明层——首次发射就把 SETUP 折叠了，
              而 ▶ 开始 此刻的语义（发一对，而不是一条）必须始终可见。窗口切不动时
              这条横幅如实换话：勾着不等于就能切，开始 此刻仍只会发一条。 */}
          {splitArmed && (splitBoundary ? (
            <div data-testid="split-armed"
                 className="rounded border border-loom-blue/40 bg-loom-blue/10 px-2 py-1 text-ascription text-loom-blue">
              {l.splitArmedHint}
            </div>
          ) : (
            <div data-testid="split-armed-no-window"
                 className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
              {l.splitArmedNoWindow}
            </div>
          ))}
          {/* 审计 B：发射被打回（429 并发已满 / 4xx / 网络）有自己这一行——它描述的是
              **这次发射**，不是屏上那条 run 的状态。此前它被写进 runState.status，于是
              一次没有发生的发射把上一条 run 的状态字与进度一起顶掉，而它的图表、归属
              chip 与轨上高亮都还在。 */}
          {launchError && (
            <div data-testid="launch-error"
                 className="whitespace-pre-wrap rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 font-mono text-ascription text-cinnabar">
              {launchError}
            </div>
          )}
          {splitLaunchError && (
            <div data-testid="split-launch-error"
                 className="whitespace-pre-wrap rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 font-mono text-ascription text-cinnabar">
              {splitLaunchError}
            </div>
          )}
          {/* F2：按行重跑的诚实说明——冻结蓝图缺失时用了当前画布蓝图（琥珀，非错误）；
              重跑本身失败（getRun/POST）时给原始消息（朱），与 run() 的内联错误同族。 */}
          {rerunNote && (
            <div data-testid="rerun-note"
                 className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
              {rerunNote}
            </div>
          )}
          {rerunError && (
            <div data-testid="rerun-error"
                 className="whitespace-pre-wrap rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 font-mono text-ascription text-cinnabar">
              {rerunError}
            </div>
          )}
          {/* F1：速度组在回放中锁死——playback_ms 在发射时已冻结进 POST body，
              WS 协议没有 speed 命令，运行中点它只会改高亮、不改节奏。 */}
          <ReplayCycle lang={lang} status={replayStatus} cursor={progress}
                       total={windowTotalBars} currentTs={visibleLastTs}
                       equity={visibleEquityValue} speed={config.speed} locked={running}
                       onSeek={!running && windowTotalBars !== undefined && windowTotalBars > 0
                         ? (cursor) => setReviewCursorBar(cursor - 1) : undefined}
                       onSpeed={(speed) => setConfig((c) => ({ ...c, speed }))} />
          <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
            {lang === "zh" ? `回测状态：${status ?? "idle"}` : `Backtest status: ${status ?? "idle"}`}
          </span>
        </div>

        {/* ── MAIN 双轨 ── */}
        <section className="grid min-h-0 grid-cols-1 gap-2 xl:grid-cols-[minmax(0,1.1fr)_minmax(420px,0.9fr)] 2xl:grid-cols-[minmax(720px,1.1fr)_minmax(520px,0.9fr)]">
          <section className="grid min-h-[560px] grid-rows-[minmax(280px,1fr)_auto_auto_auto] gap-2 xl:min-h-0">
            {/* flex-col + fill 图表（与 LiveDesk 行情面板同修）：固定高图表不再被裁 */}
            <div className="panel flex min-h-0 flex-col overflow-hidden p-2">
              <div className="mb-2 flex items-center gap-3">
                <div className="mr-auto flex items-center gap-2">
                  <div className="hud-label">{l.marketReplay}</div>
                  {/* Fix C：并发聚焦可见——主图表归属哪个 run，用短 id chip 标出来
                      （live 聚焦与完成后仍在展示的 run 都适用）。 */}
                  {/* B4：chip 点一下把**完整** run id 送进剪贴板（title 也是完整
                      id）——短 id 只够认人，贴进 curl / 日志检索要全长那一串。
                      剪贴板被拒时不闪假的"已复制"（Studio 复制 JSON 同纪律）。 */}
                  {focusedId && (
                    <button type="button" data-testid="focused-run-chip"
                            onClick={copyFocusedRunId}
                            title={focusedId} aria-label={l.copyRunId}
                            className="rounded border border-loom-blue/40 bg-loom-blue/12 px-1.5 py-0.5 font-mono text-xs text-loom-blue hover:bg-loom-blue/20">
                      run {shortRunId(focusedId)}{focusedLabel ? ` · ${focusedLabel}` : ""}
                      {copiedRunId === focusedId
                        && <span className="ml-1 text-loom-green">{l.copied}</span>}
                    </button>
                  )}
                </div>
                <Metric label={l.status} value={status ?? "idle"}
                        tone={status === "running" ? "green" : "slate"} />
                {/* 审计 B：分母是**窗口的**棒数，不是手里这批 K 线的长度——数不清就
                    写 ?（hover 说明为什么），绝不拿被截断的样本冒充"总棒数"。
                    数不清有两个理由，各说自己那句真话：取满 5000 上限，还是这一发的
                    K 线一根都没取回来（拿"被 5000 截断"去解释一个空数组是另一句假话）。 */}
                <span data-testid="progress-metric"
                      title={windowTotalBars === undefined
                        ? (chartCandlesTruncated ? l.progressUnknownTitle : l.progressNoCandlesTitle)
                        : undefined}>
                  <Metric label={l.progress}
                          value={`${progress} / ${windowTotalBars ?? "?"}`} tone="amber" />
                </span>
                <Metric label={l.equity} value={runState.equity?.toFixed(2) ?? "-"} tone="green" />
              </div>
              <div className="min-h-0 flex-1">
                {chartCandles.length ? (
                  <CandleChart candles={visibleCandles} fills={visibleFills} height={280} fill />
                ) : (
                  <div className="grid h-full min-h-[220px] place-items-center text-xs text-slate-500">{l.empty}</div>
                )}
              </div>
            </div>

            <div className="grid min-h-0 grid-cols-[1fr_1fr] gap-2">
              <div className="panel flex min-h-0 flex-col overflow-hidden p-3">
                <div className="hud-label mb-2">{l.equity}</div>
                <div className="min-h-0 flex-1">
                  <EquityChart curve={visibleEquity} height={96} fill />
                </div>
              </div>
              <div className="panel overflow-hidden p-3">
                <div className="mb-2 flex items-center gap-2">
                  {/* review（browser-verified）：面板数窗口内、导出数全量——不一致时
                      把两个数并排写出来（55 / 全部 56），理由进 hover。相等时逐字
                      回到既有的单个计数。 */}
                  <div className="hud-label mr-auto" data-testid="fills-count"
                       title={fillsWindowed ? l.fillsWindowReason : undefined}>
                    {l.fills} · {fillsWindowed
                      ? l.fillsWindowGap(visibleFills.length, fills.length)
                      : visibleFills.length}
                    {/* B③ 配套：结算腿（熔断清算 / 收盘强平）在计数里，但不是策略下的
                        单——点名它有几笔，否则"成交 · 1"会被读成"策略下过一单"。 */}
                    {settlementFills.length > 0 && (
                      <span data-testid="fills-settlement-note"
                            className="ml-1 text-loom-amber"
                            title={l.settlementLegsTitle}>
                        {l.settlementLegs(settlementFills.length)}
                      </span>
                    )}
                  </div>
                  {/* B3a：导出的是这条 run 的**全部**成交（fills 全量），而不是面板
                      里显示的最近 8 条——按钮上的计数因此写全量数，避免让人以为
                      导出的就是眼前这几行。回放中（visibleFills 还没走完）也一样：
                      导出的永远是报告里那一整份。 */}
                  {fills.length > 0 && (
                    <button type="button" data-testid="export-fills-csv"
                            onClick={exportFillsCsv} title={l.exportFillsTitle}
                            className="rounded border border-edge bg-bg/40 px-1.5 py-0.5 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                      {l.exportFills} {fills.length}
                    </button>
                  )}
                </div>
                {visibleFills.length ? (
                  <div className="max-h-[96px] space-y-0.5 overflow-auto">
                    {visibleFills.slice(-8).map((fill, idx) => (
                      <div key={`${fill.ts}-${idx}`}
                           className="grid grid-cols-[64px_44px_1fr_1fr_72px] gap-2 font-mono text-xs text-slate-300">
                        <span>{formatTime(fill.ts, lang, { hour: "2-digit", minute: "2-digit" })}</span>
                        <span className={fill.side === "buy" ? "text-loom-green" : "text-loom-red"}>{fill.side}</span>
                        <span>{fill.qty.toFixed(4)}</span>
                        <span>{fill.price.toFixed(2)}</span>
                        <span className="truncate">{fill.tag}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-slate-500">{l.noFills}</div>
                )}
              </div>
            </div>

            {/* ── 运行摘要（Fix B）：done 后从落库 report.summary 渲染——win rate 以
                百分比示人；零成交 run 诚实归零（win rate 显 —，不藏卡片）；
                slippage_bps 自述只在后端给出时出现，不臆造 0。 ── */}
            {summaryMetrics && (
              <div className="panel p-3" data-testid="run-summary">
                <div className="mb-2 flex items-center gap-2">
                  <div className="hud-label mr-auto">{l.summary}</div>
                  {/* B3b：整份落库报告的 JSON 导出——摘要条只挑了 7 个指标显示，
                      报告里还有 fills/equity_curve/证书/委员会轨迹。有 report 才亮
                      （极老 run 的 summary 可能存在而 report 为空）。 */}
                  {runReport && (
                    <button type="button" data-testid="export-report-json"
                            onClick={exportReportJson} title={l.exportReportTitle}
                            className="rounded border border-edge bg-bg/40 px-1.5 py-0.5 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                      {l.exportReport}
                    </button>
                  )}
                </div>
                {/* 审计 B（backend 半边已落地：report.bars 随 done 帧与落库报告同行）：
                    bars=0 的 completed run——窗口在库里根本没有数据（派生周期覆盖不到、
                    数据集被删等）——它的全零指标不是"平盘"，是"一根棒都没跑过"。此前
                    这条 run 与一次真实的零收益运行在屏上完全一样。 */}
                {runBars === 0 && (
                  <div data-testid="run-zero-bars"
                       className="mb-2 rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
                    {l.zeroBarsWarn}
                  </div>
                )}
                <div className="grid grid-cols-3 gap-2 lg:grid-cols-6">
                  {COMPARE_METRIC_LABELS
                    .filter(([key]) => key !== "slippage_bps" || summaryMetrics.slippage_bps !== undefined)
                    .map(([key, label]) => {
                      const v = summaryMetrics[key];
                      const accent = key === "net_pnl" && v !== undefined
                        ? (v >= 0 ? "text-loom-green" : "text-loom-red")
                        : "text-slate-200";
                      const text = key === "win_rate" && summaryMetrics.trades === 0 ? "—"
                        : key === "slippage_bps" ? `${fmtMetric(v)} bps`
                          : fmtMetricValue(key, v);
                      return (
                        <div key={key} data-testid={`summary-${key}`}
                             className="rounded border border-edge/60 bg-bg/30 p-2">
                          <div className="hud-label">{label[lang]}</div>
                          <div className={`font-mono text-sm ${accent}`}>{text}</div>
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            {/* ── SETUP（可折叠；开跑自动折叠、结束自动展开） ── */}
            <div className="panel p-3">
              <div className="mb-2 flex items-center gap-2">
                <div className="hud-label mr-auto">{l.setup}</div>
                <button type="button" onClick={() => setSetupOpen((open) => !open)}
                        className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300">
                  {setupOpen ? l.collapse : l.expand}
                </button>
              </div>
              {setupOpen && (
                <div className="space-y-2">
                  {/* ⑤ 窗口档：算出的 start/end 直接进 config；无效手动窗口另起一行提示。 */}
                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" onClick={() => applyWindowPreset("week")}
                            className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                      {l.presetWeek}
                    </button>
                    <button type="button" onClick={() => applyWindowPreset("month")}
                            className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                      {l.presetMonth}
                    </button>
                    <button type="button" onClick={() => applyWindowPreset("all")}
                            className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                      {l.presetAll}
                    </button>
                  </div>
                  {windowInvalid && (
                    <div className="font-mono text-ascription text-cinnabar">{l.invalidWindow}</div>
                  )}
                  <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
                    <label className="space-y-1">
                      <span className="hud-label">{l.winStart}</span>
                      <input type="datetime-local"
                             className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                             value={toDatetimeLocal(config.start_ms)}
                             onChange={(e) => updateConfig({ ...config, start_ms: fromDatetimeLocal(e.target.value) })} />
                    </label>
                    <label className="space-y-1">
                      <span className="hud-label">{l.winEnd}</span>
                      <input type="datetime-local"
                             className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                             value={toDatetimeLocal(config.end_ms)}
                             onChange={(e) => updateConfig({ ...config, end_ms: fromDatetimeLocal(e.target.value) })} />
                    </label>
                    <label className="space-y-1">
                      <span className="hud-label">{l.cash}</span>
                      <input type="number" min="0" step="100"
                             className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                             value={config.cash}
                             onChange={(e) => setNumber("cash", e.target.value)} />
                    </label>
                    <label className="space-y-1">
                      <span className="hud-label">{l.fee}</span>
                      <input type="number" min="0" step="0.0001"
                             className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                             value={config.fee_rate}
                             onChange={(e) => setNumber("fee_rate", e.target.value)} />
                    </label>
                    <label className="space-y-1">
                      <span className="hud-label">{l.slippage}</span>
                      <input type="number" min="0" step="1" aria-label="slippage-bps"
                             className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                             value={config.slippage_bps}
                             onChange={(e) => setNumber("slippage_bps", e.target.value)} />
                    </label>
                  </div>

                  {/* ── 训练/验证切分（Package 3）：把发射台窗口按比例切成两段，
                      开始 一次发射一对 run（同蓝图同成本，只分窗口），并在 POST body
                      里声明 split_role/split_group。Eval 据组号配对，把验证段的报告
                      喂进记分卡的 valid_report——这是解开"综合分永远封顶 61.25 +
                      in_sample_only"的唯一入口。默认折叠（同 扫参/库存 的开合习惯）；
                      预览行给出真实边界与两段的近似棒数，验证段短于证书预热期时出
                      琥珀警示（验证段自含预热，不共享训练段的指标状态）。 ── */}
                  <div className="space-y-2 border-t border-edge/60 pt-2">
                    <div className="flex items-center gap-2">
                      <div className="hud-label mr-auto">{l.split}</div>
                      <button type="button" aria-label={`${l.split} · ${splitOpen ? l.collapse : l.expand}`}
                              aria-expanded={splitOpen} aria-controls="backtest-split-panel" data-testid="split-toggle"
                              onClick={() => setSplitOpen((open) => !open)}
                              className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300">
                        {splitOpen ? l.collapse : l.expand}
                      </button>
                    </div>
                    {splitOpen && (
                      <div id="backtest-split-panel" className="space-y-2" data-testid="split-block">
                        <div className="flex flex-wrap items-center gap-3">
                          <label className="flex items-center gap-1.5 text-xs text-slate-300">
                            {/* 展开 ≠ 启用：这个勾才改变 ▶ 开始 的语义。扫参在飞时
                                禁用（互斥），理由在下面一行如实给出。 */}
                            <input type="checkbox" aria-label="split-enable"
                                   checked={splitArmed}
                                   disabled={splitBlockedBySweep}
                                   onChange={(e) => setSplitArmed(e.target.checked)} />
                            {l.splitEnable}
                          </label>
                          <label className="flex items-center gap-1.5">
                            <span className="hud-label">{l.splitRatioLabel}</span>
                            <select aria-label="split-ratio" value={String(splitRatio)}
                                    onChange={(e) => setSplitRatio(Number(e.target.value) as SplitRatio)}
                                    className="rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100">
                              {SPLIT_RATIOS.map((r) => (
                                <option key={r} value={String(r)}>
                                  {`${Math.round(r * 100)}/${100 - Math.round(r * 100)}`}
                                </option>
                              ))}
                            </select>
                          </label>
                        </div>
                        {/* 诚实预览：切不动就说切不动（窗口未设定/过短），不摆一条
                            假边界。边界本身是纯算术（永远算得出）；分段棒数在预览取数
                            被截断时不可知——那时只报边界，并另起一行说明棒数不可估
                            （FOLD 1），而不是拿截断样本报一组假数字。 */}
                        {splitBoundary ? (
                          <div data-testid="split-preview"
                               className="font-mono text-ascription text-slate-400">
                            {splitBars
                              ? l.splitBoundaryLine(
                                  formatDateTime(splitBoundary.validStart, lang),
                                  splitBars.train, splitBars.valid)
                              : l.splitBoundaryOnly(
                                  formatDateTime(splitBoundary.validStart, lang))}
                          </div>
                        ) : (
                          <div data-testid="split-no-window" className="text-ascription text-slate-500">
                            {l.splitNoWindow}
                          </div>
                        )}
                        {splitBoundary && splitBarsUnknown && (
                          <div data-testid="split-bars-unknown"
                               className="text-ascription text-slate-500">
                            {l.splitBarsUnknown}
                          </div>
                        )}
                        {splitValidTooShort && splitBars && (
                          <div data-testid="split-warmup-warn"
                               className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
                            {l.splitWarmupWarn(splitBars.valid, certWarmupBars)}
                          </div>
                        )}
                        {splitBlockedBySweep && (
                          <div data-testid="split-blocked-by-sweep"
                               className="text-ascription text-slate-500">
                            {l.splitSweepConflict}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* ── 扫参（param sweep）：一维参数扫描——选一个成本参数**或蓝图
                      参数**、给 2–4 个取值，逐值批量发射（成本参数覆写 config；蓝图
                      参数发射各自变异的 loom 拷贝）；run_id 一回来就自动命名
                      （slip=5 / ema.period=10 …），全部终态后自动整批勾进对比。默认
                      折叠（同 库存 的开合习惯），首次展开才拉节点注册表（ParamSpec
                      的来源），发射与收尾状态显示在上方证明层。 ── */}
                  <div className="space-y-2 border-t border-edge/60 pt-2">
                    <div className="flex items-center gap-2">
                      <div className="hud-label mr-auto">{l.sweep}</div>
                      <button type="button" aria-label={`${l.sweep} · ${sweepOpen ? l.collapse : l.expand}`}
                              aria-expanded={sweepOpen} aria-controls="backtest-sweep-panel" data-testid="sweep-toggle"
                              onClick={() => {
                                const opening = !sweepOpen;
                                setSweepOpen(opening);
                                if (opening) void loadNodeDefs();
                              }}
                              className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300">
                        {sweepOpen ? l.collapse : l.expand}
                      </button>
                    </div>
                    {sweepOpen && (
                      <div id="backtest-sweep-panel" className="space-y-2">
                        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                          <label className="space-y-1">
                            <span className="hud-label">{l.sweepParamLabel}</span>
                            <select aria-label="sweep-param" value={sweepParamKey}
                                    onChange={(e) => selectSweepParam(e.target.value)}
                                    className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100">
                              <optgroup label={l.sweepGroupCost}>
                                <option value="slippage_bps">{l.slippage}</option>
                                <option value="fee_rate">{l.fee}</option>
                                <option value="cash">{l.cash}</option>
                              </optgroup>
                              {/* 蓝图参数：当前画布蓝图里每个节点的每个数值参数
                                  （int/float 且无 choices）。title 带 spec 的
                                  标签/说明/单位与真实边界——选项名保持 节点.参数
                                  这一可核对的短形。 */}
                              {sweepOptions.length > 0 && (
                                <optgroup label={l.sweepGroupBlueprint}>
                                  {sweepOptions.map((o) => {
                                    const label = localize(o.spec.label, lang, o.param);
                                    const help = localize(o.spec.help, lang, "");
                                    const title = [
                                      `${label}${o.spec.unit ? ` (${o.spec.unit})` : ""}`,
                                      help,
                                      l.sweepRange(o.spec.min === null ? "-" : String(o.spec.min),
                                                   o.spec.max === null ? "-" : String(o.spec.max)),
                                    ].filter(Boolean).join(" · ");
                                    return (
                                      <option key={o.key} value={o.key} title={title}>
                                        {`${o.nodeId}.${o.param}`}
                                      </option>
                                    );
                                  })}
                                </optgroup>
                              )}
                            </select>
                          </label>
                          <label className="space-y-1 md:col-span-2">
                            <span className="hud-label">{l.sweepValuesLabel}</span>
                            <input type="text" aria-label="sweep-values" value={sweepInput}
                                   onChange={(e) => setSweepInput(e.target.value)}
                                   className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100" />
                          </label>
                          <label className="flex items-end">
                            {/* 与 ▶ 开始 同禁用条件 + 取值非法 + 已有一轮在扫
                                + Package 3 互斥（切分已启用）。 */}
                            <button type="button" onClick={() => void runSweep()}
                                    disabled={!blueprint.nodes.length || !!compileErrors.length
                                              || windowInvalid || !sweepParsed.ok || !!sweepView
                                              || sweepBlockedBySplit}
                                    className="w-full rounded border border-verdigris/60 bg-verdigris/15 px-3 py-1.5 text-ascription font-semibold text-verdigris disabled:opacity-30">
                              {l.sweepStart}
                            </button>
                          </label>
                        </div>
                        {sweepBlockedBySplit && (
                          <div data-testid="sweep-blocked-by-split"
                               className="text-ascription text-slate-500">
                            {l.splitSweepConflict}
                          </div>
                        )}
                        {/* 空输入且这个参数推不出建议：中性提示（用户什么都还没
                            做，不该迎面一行红字）；其余不合法一律走既有报错。 */}
                        {sweepAwaitingInput ? (
                          <div className="text-ascription text-slate-500">{l.sweepNoSuggestion}</div>
                        ) : !sweepParsed.ok && (
                          <div className="font-mono text-ascription text-cinnabar">
                            {sweepParsed.code === "nan" ? l.sweepBadToken(sweepParsed.token ?? "")
                              : sweepParsed.code === "not_int" ? l.sweepNotInt(sweepParsed.token ?? "")
                                : sweepParsed.code === "bounds" ? l.sweepOutOfRange(sweepParsed.token ?? "")
                                  : sweepParsed.code === "too_many" ? l.sweepTooMany
                                    : l.sweepTooFew}
                          </div>
                        )}
                        {/* 注册表已到位、蓝图也已载入，却一个数值参数都没有：说清楚
                            是"这张图没有"，而不是让蓝图参数组无声消失。蓝图还没
                            到位（EMPTY）时不下这个结论——那时只是还不知道。 */}
                        {nodeDefs !== null && blueprint.nodes.length > 0
                          && sweepOptions.length === 0 && (
                          <div className="text-ascription text-slate-500">
                            {l.sweepNoBlueprintParams}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* ── 数据 block（F-Task 2）：OKX 回补 + CSV 导入——两条路径共用
                      inst/bar（本区块自己的输入，独立于上方命令栏的市场/周期选择器）
                      和同一行内联反馈；成功后都刷新市场目录，让新入库的标的立刻出现
                      在命令栏的市场下拉里。 ── */}
                  <div className="space-y-2 border-t border-edge/60 pt-2">
                    <div className="flex items-center gap-2">
                      <div className="hud-label mr-auto">{l.dataBlock}</div>
                      {/* W3：库存开关——数量在首次展开加载后才可知（懒加载契约）。 */}
                      <button type="button" onClick={toggleDatasets}
                              className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                        {l.inventory}{datasets !== null ? ` ${datasets.length}` : ""}
                      </button>
                    </div>
                    {datasetsOpen && (
                      <div className="space-y-1" data-testid="dataset-inventory">
                        {(datasets ?? []).length === 0 ? (
                          <div className="text-xs text-slate-500">{l.datasetEmpty}</div>
                        ) : (
                          (datasets ?? []).map((d) => (
                            <div key={`${d.inst}:${d.bar}`}
                                 className="flex items-center gap-2 rounded border border-edge/60 bg-bg/30 px-2 py-1 font-mono text-xs text-slate-300">
                              <span className="mr-auto truncate">
                                {d.inst} · {d.bar} · {l.datasetBars(d.count)} ·{" "}
                                {new Date(d.start_ms).toISOString().slice(0, 10)}
                                {" ~ "}
                                {new Date(d.end_ms).toISOString().slice(0, 10)}
                              </span>
                              <button type="button" disabled={dataBusy}
                                      onClick={() => void handleDeleteDataset(d)}
                                      className="rounded border border-cinnabar/40 bg-cinnabar/10 px-1.5 py-0.5 text-xs text-cinnabar disabled:opacity-30">
                                {l.datasetDelete}
                              </button>
                            </div>
                          ))
                        )}
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                      <label className="space-y-1">
                        <span className="hud-label">{l.dataInst}</span>
                        {/* Fix E1：占位示例用带 -SWAP 的合约名——应用里所有真实标的都是
                            *-SWAP 形态，裸 "BTC-USDT" 会误导用户拉不存在的现货标的。 */}
                        <input type="text" placeholder="BTC-USDT-SWAP" disabled={dataBusy}
                               className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                               value={dataInst}
                               onChange={(e) => setDataInst(e.target.value)} />
                      </label>
                      <label className="space-y-1">
                        <span className="hud-label">{l.bar}</span>
                        <select className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                                disabled={dataBusy}
                                value={dataBar}
                                onChange={(e) => setDataBar(e.target.value)}>
                          {OKX_BARS.map((bar) => (
                            <option key={bar} value={bar}>{bar}</option>
                          ))}
                        </select>
                      </label>
                      <label className="space-y-1">
                        <span className="hud-label">{l.dataCount}</span>
                        <input type="number" min="1" max="10000" step="1" disabled={dataBusy}
                               className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100"
                               value={dataCount}
                               onChange={(e) => {
                                 // 与 setNumber 同守卫（review fix）：清空/粘贴非数字时 Number()
                                 // 给出 NaN 或 0——不提交，保留上一个合法值，而不是让
                                 // fetchMarketData 带着 NaN/0 的 max_candles 出门。
                                 const parsed = Number(e.target.value);
                                 if (Number.isFinite(parsed)) setDataCount(parsed);
                               }} />
                      </label>
                      <label className="flex items-end">
                        <button type="button" onClick={() => void handleFetchData()}
                                disabled={dataBusy}
                                className="w-full rounded border border-verdigris/60 bg-verdigris/15 px-3 py-1.5 text-ascription font-semibold text-verdigris disabled:opacity-30">
                          {dataBusy ? l.dataFetching : l.dataFetch}
                        </button>
                      </label>
                    </div>
                    {/* F4：定向回补的可选锚点——留空 = 最新 N 根（既往行为原样）。 */}
                    <label className="block space-y-1">
                      <span className="hud-label">{l.dataEnd}</span>
                      <input type="datetime-local" aria-label="fetch-end" disabled={dataBusy}
                             className="w-full rounded border border-edge bg-bg px-2 py-1 text-xs text-slate-100 md:max-w-[240px]"
                             value={dataEnd}
                             onChange={(e) => setDataEnd(e.target.value)} />
                      <span className="block text-xs leading-4 text-slate-500">{l.dataEndHint}</span>
                    </label>
                    <label className="block space-y-1">
                      <span className="hud-label">{l.dataCsv}</span>
                      <input type="file" accept=".csv,text/csv" disabled={dataBusy}
                             className="block w-full text-xs text-slate-300"
                             onChange={(e) => void handleCsvFile(e)} />
                    </label>
                    {dataMsg && (
                      <div className="font-mono text-ascription text-loom-green">{dataMsg}</div>
                    )}
                    {dataError && (
                      <div className="whitespace-pre-wrap font-mono text-ascription text-cinnabar">{dataError}</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* ── 证据工作区 ── */}
          {/* 证据工作区不再内滚（同 LiveDesk 工作区之修）：内容自然生长、页面滚动 */}
          <section className="panel flex min-h-[420px] flex-col gap-2 p-3">
            <div className="flex items-center gap-2">
              {(["evidence", "gates"] as WorkspaceTab[]).map((tab) => (
                <button key={tab} type="button" onClick={() => setWorkspaceTab(tab)}
                        className={`rounded border px-3 py-1.5 text-xs font-semibold ${
                          workspaceTab === tab
                            ? "border-loom-blue/70 bg-loom-blue/20 text-loom-blue"
                            : "border-edge bg-bg/40 text-slate-400 hover:text-slate-100"
                        }`}>
                  {tab === "evidence" ? l.evidence : l.gates}
                </button>
              ))}
            </div>
            <div className="flex-1">
              {workspaceTab === "evidence" ? (
                <EvidencePanel lang={lang} runId={runState.id} status={status} />
              ) : (
                <GateView loom={blueprint} />
              )}
            </div>
            {/* Terminal 路由（App.tsx）以 hash 前缀匹配 #/terminal；Terminal.tsx 解析
                ?run= 查询预选 run——有 run 就带上，让"在 Terminal 打开此 run"名副其实。
                F6：测谎仪（保真度阶梯/记分卡）住在 Eval 页，而 run 在这里出生——
                聚焦 run 已落库报告时并排给一条 #/eval?run= 直达链接（Eval 同样按
                Terminal 的校验纪律处理未知 id）。没有报告就不亮：Eval 的阶梯需要
                可重放的成交序列，链一个空 run 只是把死路推给下一页。 */}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {runState.id && runSummary && (
                <a href={`#/eval?run=${runState.id}`} data-testid="open-eval"
                   className="font-mono text-eyebrow text-loom-blue hover:underline">
                  {l.openEval}
                </a>
              )}
              <a href={runState.id ? `#/terminal?run=${runState.id}` : "#/terminal"}
                 className="font-mono text-eyebrow text-loom-blue hover:underline">
                {l.openTerminal}
              </a>
            </div>
          </section>
        </section>

        {/* ── 运行历史 + 对比（D-Task 4）── */}
        <section className="panel space-y-3 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="hud-label mr-auto">{l.history}</div>
            {/* B1：批量停止——扫参/切分一次能发出 4 路，此前逐个点行内 停止 是唯一
                收手方式。只在**两条以上**可停的 live run 时出现：一条时行内 停止
                已经够用，摆一个"全部"只是多一个说法相同的按钮。 */}
            {liveStoppableCount > 1 && (
              <button type="button" data-testid="stop-all-runs"
                      onClick={stopAllRuns} title={l.stopAllTitle}
                      className="rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 text-eyebrow font-semibold text-cinnabar hover:bg-cinnabar/20">
                {l.stopAll} {liveStoppableCount}
              </button>
            )}
            {/* B2b：批量清理失败/中断——计数为 0 时不出现（没有可清理的东西，
                一个恒禁用的按钮只是噪音）。计数只数本蓝图轨上的行，后端 prune 却
                是库级的——差异写在 title 与 confirm 里，结果行报后端给的真数。 */}
            {prunableCount > 0 && (
              <button type="button" data-testid="prune-runs" disabled={pruneBusy}
                      onClick={() => void handlePruneRuns()} title={l.pruneTitle}
                      className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-eyebrow font-semibold text-ochre hover:bg-ochre/20 disabled:opacity-30">
                {l.pruneLabel(prunableCount)}
              </button>
            )}
            {/* F5：显示更多——默认 10 行（既有视图），展开到 50。只在轨已经装满
                默认上限时才出现（没被截断就没有"更多"可显示，不摆无效控件）。 */}
            {(historyExpanded || historyRows.length >= HISTORY_CAP_DEFAULT) && (
              <button type="button" onClick={toggleHistoryExpanded} data-testid="history-show-more"
                      className="rounded border border-edge bg-bg/40 px-2 py-1 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                {historyExpanded ? l.showLess : l.showMore}
              </button>
            )}
            {/* ④ 重跑：复用同一个 run()——当前 config 再走一遍既有流程，不切页。
                F2：标题点明"当前配置"语义——按行的 ↻ 才是那条 run 的冻结重放。 */}
            <button type="button" onClick={() => void run()} title={l.rerunCurrentTitle}
                    disabled={!blueprint.nodes.length || !!compileErrors.length || windowInvalid}
                    className="rounded border border-verdigris/60 bg-verdigris/15 px-3 py-1.5 text-ascription font-semibold text-verdigris disabled:opacity-30">
              ↻ {l.rerun}
            </button>
          </div>
          {/* B2：生命周期的内联反馈——删除的 409/404 与批量清理的失败都必须看得见
              （不是"点了没反应"）；清理成功报后端返回的真实条数。 */}
          {deleteError && (
            <div data-testid="run-delete-error"
                 className="whitespace-pre-wrap rounded border border-cinnabar/40 bg-cinnabar/10 px-2 py-1 font-mono text-ascription text-cinnabar">
              {deleteError}
            </div>
          )}
          {pruneResult && (
            <div data-testid="prune-result" className="font-mono text-ascription text-loom-green">
              {pruneResult}
            </div>
          )}
          {railRows.length === 0 ? (
            <div className="text-xs text-slate-500">{l.historyEmpty}</div>
          ) : (
            <div className="space-y-1">
              <div className="grid grid-cols-[24px_1fr_100px_150px_90px_84px] gap-2 px-1 text-eyebrow text-slate-500">
                <span>{l.colCmp}</span><span /><span>{l.colStatus}</span>
                <span>{l.colCreated}</span><span>{l.colPnl}</span><span />
              </div>
              {railRows.map((row) => {
                const metrics = extractMetrics(row.report ?? null);
                const summary = (row.report as { summary?: { halt_reason?: string } } | null)?.summary;
                // E-Task 3：live 行（这条 run 的 socket 仍开着、runManager 里仍是
                // running）渲染进度而非历史指标——不给对比勾选框，标签点击改为聚焦
                // 而非改名，末列多一个按行 停止（只发给这条 run 自己的 socket，不
                // 影响其它并发 run）。
                const isLive = row.live?.status === "running";
                // 审计 B：socket 断了但后端可能仍在跑——不是 live 行（没有进度可喂）、
                // 也不是历史行（没有报告可重开、更不该给 ↻/×）。它有自己的一行。
                const isDisconnected = row.live?.status === "disconnected";
                // 审计 B：实盘会话与回测同表同蓝图，轨上此前完全无从分辨。
                const isLiveSession = isLiveSessionRow(row);
                const atCompareCap = !compareIds.includes(row.run_id)
                  && compareIds.length >= MAX_COMPARE;
                // Fix C：focused 行高亮——主图表正在展示的那条 run（live 或已完成）
                // 在轨上有明确的视觉归属；配色沿用工作区页签的 loom-blue 词汇。
                const isFocused = row.run_id === focusedId;
                return (
                  <div key={row.run_id}
                       // W1.4：行体点击——live 行照旧切流（现在也一并载入它的窗口
                       // K 线）；已结束行重开（getRun → 报告 + 该 run 参数的 K 线）。
                       // 对比勾选框/标签按钮/改名输入/按行 停止 都 stopPropagation，
                       // 不误触重开。
                       // 断连行不重开：它没有报告可载，而 getRun 回来的 running 状态
                       // 会被写成一条本页其实跟踪不了的"运行中"。
                       onClick={() => {
                         if (isLive) focusRun(row.run_id);
                         else if (!isDisconnected) openHistoricalRun(row);
                       }}
                       data-run-row={row.run_id}
                       data-focused={isFocused ? "true" : undefined}
                       data-disconnected={isDisconnected ? "true" : undefined}
                       title={isDisconnected ? l.railDisconnected : undefined}
                       className={`grid grid-cols-[24px_1fr_100px_150px_90px_84px] cursor-pointer items-center gap-2 rounded border px-1 py-1 ${
                         isFocused ? "border-loom-blue/70 bg-loom-blue/10" : "border-edge/60 bg-bg/30"
                       }${isDisconnected ? " opacity-60" : ""}`}>
                    <span>
                      {row.status === "completed" && !isLive && (
                        // 已达上限时这一下点了也不会生效（toggleCompareSelection 原样返回
                        // 同一个数组）——如实禁用 + title 说明，而不是摆一个静默 no-op。
                        <input type="checkbox" aria-label={`compare ${row.run_id}`}
                               checked={compareIds.includes(row.run_id)}
                               disabled={atCompareCap}
                               title={atCompareCap ? l.compareCapTitle : undefined}
                               onClick={(e) => e.stopPropagation()}
                               onChange={() => setCompareIds((ids) => toggleCompareSelection(ids, row.run_id))} />
                      )}
                    </span>
                    <span className="min-w-0">
                      {editingId === row.run_id ? (
                        <>
                          {/* maxLength 镜像后端 RunLabelIn.max_length=120——超长直接
                              打不进去，而不是发出去吃 422；失败（404 已清理等）留在
                              编辑态并内联说明（审计 W3）。 */}
                          <input autoFocus value={editValue} aria-label="rename run"
                                 maxLength={120}
                                 onClick={(e) => e.stopPropagation()}
                                 onChange={(e) => setEditValue(e.target.value)}
                                 onBlur={cancelEdit}
                                 onKeyDown={(e) => {
                                   if (e.key === "Enter") void saveEdit(row.run_id);
                                   else if (e.key === "Escape") cancelEdit();
                                 }}
                                 className="w-full rounded border border-loom-blue/50 bg-bg px-1 py-0.5 text-xs text-slate-100" />
                          {renameError && (
                            <span data-testid="rename-error"
                                  className="block truncate font-mono text-xs text-cinnabar"
                                  title={renameError}>
                              {renameError}
                            </span>
                          )}
                        </>
                      ) : (
                        // B4：这颗按钮的既有语义不变（live 行聚焦 / 已结束行改名）
                        // ——只补一个显示完整 run id 的 title，让轨上的短 id 有处
                        // 可核对。要复制完整 id 走图表区那颗归属 chip。
                        <button type="button" title={row.run_id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (isLive) focusRun(row.run_id);
                                  else startEdit(row);
                                }}
                                className="max-w-full truncate text-left text-xs text-slate-200 hover:underline">
                          {row.label || shortRunId(row.run_id)}
                        </button>
                      )}
                    </span>
                    <span className="flex flex-wrap items-center gap-1 justify-self-start">
                      <span className={`rounded border px-1.5 py-0.5 font-mono text-xs ${statusChipClass(row.status)}`}
                            title={row.status === "halted" ? (summary?.halt_reason || l.haltedUnknown) : undefined}>
                        {row.status ?? "unknown"}
                      </span>
                      {/* 审计 B：实盘会话与回测共用 runs 表、共用 blueprint_id——类别
                          必须看得见（它的 ↻ 也据此撤下，见末列）。 */}
                      {isLiveSession && (
                        <span data-testid={`live-session-chip-${row.run_id}`}
                              title={l.liveSessionChipTitle}
                              className="rounded border border-loom-violet/40 bg-loom-violet/12 px-1 py-0.5 font-mono text-xs text-loom-violet">
                          {l.liveSessionChip}
                        </span>
                      )}
                    </span>
                    {isLive ? (
                      <>
                        <span className="font-mono text-xs text-slate-500">{l.liveBarNo(row.live?.bar ?? 0)}</span>
                        <span className="font-mono text-xs text-slate-300">
                          {row.live?.equity !== undefined ? row.live.equity.toFixed(2) : "-"}
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="font-mono text-xs text-slate-500">
                          {row.created_ms ? formatDateTime(row.created_ms, lang) : "—"}
                        </span>
                        <span className="font-mono text-xs text-slate-300">{fmtMetric(metrics.net_pnl)}</span>
                      </>
                    )}
                    <span className="flex items-center justify-start gap-1">
                      {isLive ? (
                        <button type="button"
                                onClick={(e) => { e.stopPropagation(); socks.current.get(row.run_id)?.send("stop"); }}
                                className="rounded border border-cinnabar/40 bg-cinnabar/10 px-1.5 py-0.5 text-xs text-cinnabar">
                          {l.stop}
                        </button>
                      ) : isDisconnected ? (
                        // 审计 B：唯一的停止通道是这条 run 自己的 WS（后端无 REST stop）——
                        // socket 已经没了就真的停不了。按钮如实禁用并说明，而不是藏起整行。
                        <button type="button" disabled aria-label={`stop ${row.run_id}`}
                                title={l.stopNoSocket}
                                onClick={(e) => e.stopPropagation()}
                                className="rounded border border-cinnabar/40 bg-cinnabar/10 px-1.5 py-0.5 text-xs text-cinnabar opacity-30">
                          {l.stop}
                        </button>
                      ) : row.status === "running" ? (
                        // 审计复审：后端说这一行仍在 running，但本页没有它的 socket
                        // ——实盘会话行（它的通道是 /ws/live/<id>）、别的标签页或上一次
                        // 会话启动的 run、重连失败的 run 都落在这里。此前末列最后一个
                        // 分支的条件是 `row.status !== "running"`，于是这一格**什么都不
                        // 渲染**：用户看到一行写着"运行中"、却连一颗（哪怕禁用的）停止
                        // 都没有的行。与断连行同一副口吻：如实禁用并说明为什么。
                        <button type="button" disabled aria-label={`stop ${row.run_id}`}
                                data-testid={`stop-nosocket-${row.run_id}`}
                                title={l.stopNoSocket}
                                onClick={(e) => e.stopPropagation()}
                                className="rounded border border-cinnabar/40 bg-cinnabar/10 px-1.5 py-0.5 text-xs text-cinnabar opacity-30">
                          {l.stop}
                        </button>
                      ) : (
                        <>
                          {/* F2：按行重跑——用这条 run 冻结的参数与蓝图。stopPropagation
                              与勾选框/改名同纪律：点 ↻ 不该顺手把行体的"重开"也触发了。
                              审计 B：实盘会话没有这颗键——configFromRunParams 复现不出一
                              场实盘（会话 params 没有窗口/滑点/回放速度），点下去只会得到
                              一条"全量数据集回测"顶着"用它冻结的参数重跑"的标题。 */}
                          {isLiveSession ? (
                            <span data-testid={`rerun-blocked-${row.run_id}`}
                                  title={l.liveRerunBlocked}
                                  className="rounded border border-edge bg-bg/40 px-1.5 py-0.5 text-xs text-slate-500">
                              ↻
                            </span>
                          ) : (
                            <button type="button" aria-label={`rerun ${row.run_id}`}
                                    title={l.rerunFrozenTitle}
                                    onClick={(e) => { e.stopPropagation(); void rerunHistoricalRun(row); }}
                                    className="rounded border border-verdigris/50 bg-verdigris/10 px-1.5 py-0.5 text-xs text-verdigris">
                              ↻
                            </button>
                          )}
                          {/* B2a：按行删除——只在非 running 行出现（后端 DELETE 对
                              活体直接 409，不做隐式 stop）。confirm 点名标签或短 id；
                              同样 stopPropagation，点 × 不该顺手重开这条 run。 */}
                          <button type="button" aria-label={`delete ${row.run_id}`}
                                  title={l.deleteRunLabel}
                                  onClick={(e) => { e.stopPropagation(); void handleDeleteRun(row); }}
                                  className="rounded border border-cinnabar/40 bg-cinnabar/10 px-1.5 py-0.5 text-xs text-cinnabar">
                            ×
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          {/* ③ 对比面板：EquityChart 只吃单序列 curve——低手术量退路是最多 MAX_COMPARE(4)
              个小图堆叠（各自 x=timestamp），而非塞进一张图的多序列覆叠。 */}
          {/* 审计 B（dead controls）：外层条件从"表已成形"改成"有勾选"——勾选解析只在
              当前可见的轨行里找（compareRows），而勾选本身与视图无关。四个勾都落在被收起
              的行上时，此前整块（连同唯一能松开它们的 清空 键）一起消失，而每个可见的
              复选框都因为已达上限而变成静默 no-op：四个名额被看不见的 run 锁死，没有出路。 */}
          {compareIds.length > 0 && (
            <div className="space-y-2 border-t border-edge/60 pt-2">
              <div className="flex items-center gap-2">
                <div className="hud-label mr-auto">{l.compare}</div>
                {/* B3c：对比表导出——已选运行 × 可见指标行，数值与屏上一字不差
                    （同一条 fmtMetricValue）。表还没成形（<2 条）时不亮：一列的
                    "对比表"没有可导出的比较。 */}
                {compareRows.length > 1 && (
                  <button type="button" data-testid="export-compare-csv"
                          onClick={exportCompareCsv} title={l.exportCompareTitle}
                          className="rounded border border-edge bg-bg/40 px-1.5 py-0.5 text-eyebrow font-semibold text-slate-300 hover:text-slate-100">
                    {l.exportCompare}
                  </button>
                )}
                {/* B5：清空勾选——勾满 4 个之后逐个取消是此前唯一的退路。 */}
                {compareIds.length > 0 && (
                  <button type="button" data-testid="compare-clear"
                          onClick={() => setCompareIds([])}
                          className="text-eyebrow text-loom-blue hover:underline">
                    {l.compareClear}
                  </button>
                )}
              </div>
              {/* 视图外的勾选：说清楚有几个、去哪儿能把它们找回来（显示更多），
                  而不是让表悄悄少两列、基线悄悄换人。 */}
              {compareIds.length > compareRows.length && (
                <div data-testid="compare-out-of-view"
                     className="rounded border border-ochre/40 bg-ochre/10 px-2 py-1 text-ascription text-ochre">
                  {l.compareOutOfView(compareIds.length - compareRows.length)}
                </div>
              )}
              {compareRows.length < 2 && (
                <div className="text-eyebrow text-slate-500">{l.compareHint}</div>
              )}
              {compareRows.length > 0 && (
              <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${compareRows.length}, minmax(0, 1fr))` }}>
                {compareRows.map((row) => (
                  <div key={row.run_id} className="rounded border border-edge/60 bg-bg/30 p-2">
                    <div className="mb-1 truncate text-eyebrow text-slate-300">
                      {row.label || shortRunId(row.run_id)}
                      {row.run_id === compareRows[0].run_id && ` · ${l.baseline}`}
                    </div>
                    <EquityChart
                      curve={(row.report as { equity_curve?: [number, number][] } | null)?.equity_curve ?? []}
                      height={90} />
                  </div>
                ))}
              </div>
              )}
              {compareRows.length > 1 && (
                <div className="overflow-auto">
                  <table className="w-full font-mono text-xs text-slate-300">
                    <thead>
                      <tr className="text-slate-500">
                        <th className="px-1 text-left font-normal">{l.compareMetricTh}</th>
                        {compareRows.map((row) => (
                          <th key={row.run_id} className="px-1 text-right font-normal">
                            {row.label || shortRunId(row.run_id)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {COMPARE_METRIC_LABELS.map(([key, label]) => (
                        <tr key={key}>
                          <td className="px-1 text-slate-500">{label[lang]}</td>
                          {compareRows.map((row, idx) => {
                            const metrics = extractMetrics(row.report ?? null);
                            // Fix E2：按指标格式化——win_rate 以百分比示人（值与
                            // delta 皆是），其余指标沿用裸数字。
                            if (idx === 0) {
                              return (
                                <td key={row.run_id} className="px-1 text-right">
                                  {fmtMetricValue(key, metrics[key])}
                                </td>
                              );
                            }
                            const diff = diffMetrics(baseMetrics, metrics)[key];
                            return (
                              <td key={row.run_id} className="px-1 text-right">
                                {fmtMetricValue(key, diff.other)}
                                {diff.delta !== undefined && (
                                  // 着色按指标方向（METRIC_DIRECTION），不按符号——
                                  // 回撤变深不许穿绿。符号本身照旧原样给出。
                                  <span className={deltaToneClass(key, diff.delta)}>
                                    {" "}({diff.delta >= 0 ? "+" : ""}{fmtMetricValue(key, diff.delta)})
                                  </span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
