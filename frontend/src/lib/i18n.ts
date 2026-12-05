// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/i18n.ts
import { useSyncExternalStore } from "react";

const dict = {
  zh: { language: "语言", tagline: "图就是 Agent", loadingApp: "正在初始化子系统…",
        studio: "蓝图工坊", liveDesk: "Agent 座舱", backtestLab: "回测实验室", terminal: "证据台", evidence: "证据台", run: "回测运行", runEvidence: "运行证据", compileOk: "编译通过",
        compileFail: "编译失败", cost: "成本证书", save: "保存",
        warmupBars: "预热期（根）",
        inputTokensPerBar: "输入 token/bar（估）", inputEstimatePartial: "部分覆盖",
        // 审计 A：这两行此前是硬编码英文，且"daily token ceiling"报的其实只有
        // **输出** token（cost.py 的 Σ(次/bar × max_tokens) × bars_per_day）——
        // 与 ProofHeader 一样，把口径写进标签，输入另起一行且只敢标"~估"。
        llmCallsPerBar: "LLM 调用/bar",
        outputTokenCeilingPerDay: "输出 token 上界/日",
        inputTokensPerDay: "输入 token/日（估）",
        worstLatency: "最差延迟", deterministicRatio: "确定性",
        resume: "继续", step: "单步", stop: "停止", paused: "已暂停",
        // 审计（terminal）：这个键的唯一消费方是 Terminal 那张成交明细表的表头，它数的
        // 是 report.fills（每次执行一笔，开仓平仓各算一次）；而同屏上方 SummaryCards 的
        // numTrades 数的是 num_trades = 完成的**回合**数（paper.py:135）。两处此前 en 是
        // 同一个词 "Trades"、zh 只差一个字，同一块屏上两个不同的数看着像漏计或重复计。
        // 改的是表头这一侧（num_trades 是跨面对比/排行榜引用的指标名，不动）。
        trades: "成交明细",
        // F8：断点可在运行中布防/撤防（后端 pause 钩子恒接线）——原先的
        // breakpointLockedHint/Tip（"断点需在开跑前设置"）已不再成立，随锁一并删除。
        equity: "权益", noRuns: "暂无运行", breakpointHint: "点节点圆点设断点（运行中也可增删）",
        // —— Studio 编辑器诚实（Round 3 审计）——
        confirmOverwrite: "覆盖当前画布?", importFailed: "导入失败：",
        importBadJson: "无法解析 .loom 文件", importMissingArrays: "不是有效的 .loom 蓝图（缺少 nodes/edges）",
        importBadNode: "不是有效的 .loom 蓝图（节点缺少 id/type）",
        importBadEdge: "不是有效的 .loom 蓝图（边缺少 from/to）",
        importTooNew: "此蓝图 schema_version 需要更新版 AlphaLoom",
        badJson: "JSON 格式有误",
        // 与 badJson 分开说：语法没错、形状不对（null / 数组 / 标量都进不了 params）。
        paramsMustBeObject: "参数必须是一个 JSON 对象（不能是 null、数组或标量）",
        saveAsIdLabel: "换个蓝图 id 另存",
        saveAsIdHint: "此 id 被预设占用——换一个再保存", saveAsAction: "另存", cancel: "取消",
        // —— Terminal/Evidence 诚实状态（Round 1 审计）——
        marketFills: "行情 · 成交", runStillRunning: "run 仍在运行，报告尚未生成——请稍后再来查看",
        terminalNoReport: "此 run 无落库报告——无可展示的成交与权益",
        unknownError: "未知错误（run 未留下错误信息）",
        runNotFound: "链接指向的 run 已不存在（可能已被清理）——已回退到默认选择",
        runLoadFailed: "run 详情加载失败", runsLoadFailed: "运行列表加载失败——请检查后端后重试",
        candlesLoadFailed: "K 线加载失败", traceTailNote: "统计自尾部 2000 行轨迹",
        // 审计 C（silent truncation）：/api/market/candles 的 limit 被后端 clamp 到
        // 5000，且它扫的是**升序** ORDER BY ts——取满即意味着拿到的是窗口里最早的
        // 5000 根，更晚的棒连同落在那里的成交标记一起没画。同屏的权益曲线与成交明细
        // 却是整段 run 的，静默截断在这里等于把一张残图冒充完整证据。
        candlesTruncated: "只画了本 run 窗口最早的 5000 根 K 线——更晚的棒与其成交标记未显示",
        // 审计 C（error honesty）：后端没起来时 fetch 自己 reject，浏览器的原文
        //（Chrome "Failed to fetch" / Firefox "NetworkError …"）此前被原样端到界面上
        // ——不同浏览器不同措辞、两种语言都是英文、且完全不说明发生了什么。
        serverUnreachable: "无法连接 AlphaLoom 后端服务——请确认后端已启动后重试",
        netPnl: "净盈亏", returnPct: "收益率 %", maxDd: "最大回撤", numTrades: "成交数",
        profitFactor: "盈亏比",
        copilot: "Copilot 助手", copilotHint: "用一句话描述你想要的策略",
        generate: "生成蓝图", explain: "解释图", optimize: "优化图", apply: "应用", discard: "放弃",
        applyRun: "应用并回测", thinking: "思考中…", diffPreview: "变更预览",
        added: "新增", removed: "删除", changed: "改动", nodes: "节点", edges: "边",
        signalInspect: "信号详情", rationale: "决策理由", confidence: "置信度",
        citations: "引用", committee: "委员会", selectNodeHint: "选中节点查看其信号轨迹",
        noTrace: "该节点暂无信号轨迹（先回测）", copilotError: "生成失败",
        // —— Copilot 自修复轨迹 / 模型出处 / 优化前提（Copilot 升级）——
        repairTrail: "修复轨迹", blueprintReady: "蓝图已生成", optimizeReady: "优化方案已生成",
        copilotOffline: "离线回放", copilotNoLlm: "未接入 LLM",
        optimizeNeedsReport: "提示：先跑一次回测，优化会读取报告提建议",
        // —— Copilot 直播进度（流式）：措辞刻意与后端 notes 同形，直播行换成权威 notes 时不跳戏 ——
        copilotLiveTrail: "实时进度", copilotAttempt: "尝试", copilotCalling: "调用模型",
        copilotCompiling: "编译中", copilotCompileFailed: "编译失败",
        copilotBadJson: "回复不是合法 JSON", copilotCompiled: "编译通过",
        copilotBadSource: "回复不是合法节点源码",
        // —— T4「文字→节点」作者面板 ——
        customNode: "自定义节点", customNodeAuthor: "自定义节点作者",
        customNodeIntro: "一句话描述这个节点做什么 → 生成源码 → 你来改 → 注册进节点库",
        nodeNlHint: "例：计算 20 根 K 线的收盘价 z-score，输出 series",
        // 审计 W3 + review：完整镜像后端 CopilotNodeIn 校验的守卫提示——
        // 原始串至少 3 个字符（不 strip 计数）且不能全为空白。
        nodeNlTooShort: "描述至少 3 个字符且不能全为空白（与后端校验一字不差）",
        generateNodeCode: "生成节点代码", nodeSource: "节点源码",
        nodeSourceHint: "可直接编辑或粘贴源码——不生成也能注册；注册的是编辑器里这一份",
        nodeSourceEmpty: "先生成或粘贴一段节点源码",
        registerNode: "注册", registering: "注册中…",
        nodeDraftReady: "代码已生成（尚未注册）", nodeDraft: "草稿",
        nodeRegistered: "已注册", nodeRegisterFailed: "注册失败",
        nodeRejected: "沙箱拒绝了这段源码", nodeRejectReason: "原因码",
        nodeRejectLine: "行", nodeRejectHint: "沙箱只放行确定性纯计算：改掉上面这一处再注册",
        nodeSessionScope: "自定义节点注册在当前服务进程内，重启后失效——请自行保存源码",
        sandboxChip: "沙箱",
        gateView: "门控视图", graphView: "节点视图",
        insights: "Agent 洞察", reflection: "反思", memory: "记忆",
        memoryOn: "已启用经验库", memoryOff: "未启用经验库",
        // 审计（terminal / honesty）：轨迹**读失败**此前也落在 noAgentData 上——那是一句
        // 关于 run 内容的正面断言（"这一发没有委员会/反思数据"），与"我们没读到证据"
        // 恰好相反，而这里正是证据面。错误态与空态自此分开：noAgentData 只留给
        // 请求成功且 hasAny === false。契约照抄 EvidencePanel（Backtest 那位同门）。
        insightsLoadFailed: "洞察加载失败",
        noAgentData: "此 run 无委员会/反思数据", loadingInsights: "加载轨迹中…",
        verdictReasonableRight: "合理且正确", verdictReasonableWrong: "合理但错误",
        verdictLucky: "侥幸", verdictBadProcess: "过程有误", lesson: "教训",
        // 预测反思（reflection.py 的 pred_hit/pred_miss）：判的是**读盘方向**对不对，
        // 不是钱赚没赚——所以不用"正确/错误"那两个已被四象限占用的词。
        verdictPredHit: "预测命中", verdictPredMiss: "预测落空",
        regimeBucket: "市场状态", pnl: "盈亏", verdicts: "反思判定",
        // 审计 C（unit honesty）：预测反思（pred_hit/pred_miss）借用了 pnl 这一列存
        // **下一根棒的带符号位移**（reflection.py 的「复用 pnl 字段存幅度」，单位是
        // ATR），而不是钱。这类行的量值改挂这个标签、并带 ATR 后缀；"ATR" 两种语言
        // 都不翻（那是单位名）。
        moveAtr: "移动",
        // 审计 C（scope honesty）：这张卡是该委员会节点**最后一次**表决的快照
        //（insights.ts 每节点只留 event_idx 最大的那条），紧挨着的判定块却是窗口内
        // 全部判定——不带限定词的「委员会」会被读成整段 run 的委员会记录。
        committeeLatest: "委员会 · 最新一次表决",
        committeeLatestNote: "该节点最近一次表决的快照，不是整段 run 的汇总",
        // —— T6：记忆与知识（经验库浏览 · 语料浏览 · 引用可打开）——
        memoryWorkspace: "记忆与知识", expand: "展开", collapse: "收起",
        memoryWorkspaceHint: "展开可翻阅经验库教训与 RAG 检索的知识语料（展开时才加载）",
        xpBrowser: "经验库", kbBrowser: "知识语料",
        xpIntro: "反思闭环在平仓后写入的教训，按市场状态桶隔离——下次同状态复现时才被召回。",
        xpDb: "库文件", xpLessonCount: "教训", xpNoDbs: "未发现经验库文件",
        xpDbsFailed: "经验库清单加载失败", xpBucketAll: "全部",
        xpStats: "命中率统计", xpStatsOverall: "整库",
        xpStatsEmpty: "无统计数据（库内尚无带预测方向的样本）",
        xpStatsFailed: "统计加载失败", xpLessons: "教训", xpLessonsFailed: "教训加载失败",
        xpEmpty: "无教训——反思闭环会在平仓后写入",
        xpLessonEmpty: "（此行无教训正文）", xpNoTime: "无时间戳",
        kbIntro: "这是 RAG 检索节点搜索的那份内置 BM25 语料——引用即出自此处，点条目读全文。",
        kbChars: "字符", kbEmpty: "语料为空", kbFailed: "语料清单加载失败",
        knowledgeDoc: "语料原文", closeDoc: "关闭", openCitedDoc: "打开引用的语料",
        docNotFound: "未找到该文档——引用指向的语料已不在库中（陈旧引用）",
        docLoadFailed: "语料加载失败",
        // —— Runs & Eval 区（D4-T7）——
        evalLab: "评估实验室", evalIntro: "诚实评估套件：保真度阶梯 · 记分卡 · 基线排行榜 · 委员会消融 · 进化谱系",
        evalRun: "选择 Run", evalNoRuns: "先完成一次回测",
        evalNoReport: "此 run 无落库报告——保真度阶梯与记分卡需要可重放的成交序列",
        pickBlueprintFirst: "先选择一张蓝图",
        baselinesOnly: "仅基线",
        fidelityTitle: "保真度阶梯 L0–L3（回测测谎仪）",
        fidelityHint: "同一成交序列在四档成交模型下重放——回测在哪一档开始撒谎",
        optimismGap: "乐观差距", optimismGapHint: "L0 − L3 净利：回测比最真实成交假设乐观多少",
        level: "档位", loading: "加载中…", noData: "无数据",
        scorecardTitle: "蓝图记分卡", composite: "综合分",
        evidenceCoverage: "证据覆盖", weights: "权重", showCritique: "查看批判",
        hideCritique: "收起批判", missingEvidence: "缺证据",
        leaderboardTitle: "基线排行榜",
        // 裁定 E·id42：原文"蓝图必须打得过无脑基线——打不过如实垫底"承诺的是一场
        // 本区块并不执行的对比——默认只有三条基线，选中的那条 run 根本不在榜上。
        // 措辞改成只说本区块真做的事：在 run 的坐标上现算基线；蓝图要上榜得显式选，
        // 且那是**另跑一发**；选中 run 自己那份落库报告可作为带出处标记的一行加入。
        leaderboardHint: "在选中 run 的坐标上现算无脑基线。蓝图上榜须显式选择，且那是另跑一发；"
          + "选中 run 自己那份落库报告以带出处标记的一行加入，不重算",
        inSampleOnly: "仅样本内", luckBaseline: "运气基线", generalizationGap: "泛化差距",
        winRate: "胜率", rank: "名次",
        ablationTitle: "委员会消融", ablationHint: "三臂对比——LLM 软护栏值多少钱",
        demoPreset: "▶ 跑离线 Demo",
        demoPresetHint: "固定 demo 坐标的确定性录制回放（离线零配额，非任意配置实时算）",
        // 审计 W3：demo 回放只在离线模式可达（后端把 demo 请求同样路过实时授权
        // 闸门，live/none 下必 409/422 死路）——按钮如实禁用并指路，而不是让 409
        // 的"在下方查看估算"指向一个永远不会渲染的估算块。
        demoNeedsOffline: "离线 Demo 需要离线回放模式——先把顶部运行模式切到「离线」",
        arm: "臂", vetoes: "否决", guardrailValue: "护栏价值",
        guardrailHelped: "护栏有正价值", guardrailHurt: "护栏帮倒忙（如实展示）",
        evolutionTitle: "进化谱系树", evolutionHint: "LLM 变异 → 编译守门 → 适应度 → 谱系（种群/代数硬锁定）",
        // —— F3：胜者可落地（此前进化出的策略只能死在屏幕上）——
        saveWinner: "★ 保存为蓝图", savingWinner: "保存中…",
        winnerSaved: "已存入蓝图库（工坊/回测的蓝图下拉里可见）",
        winnerSaveFailed: "保存失败",
        winnerNoLoom: "此胜者节点未携带蓝图（后端未返回 blueprint_json）——无可保存的图",
        // —— W2：把胜者直接开进 Studio 画布（不落盘，跨页交接）——
        openInStudio: "在 Studio 打开",
        openInStudioHint: "把胜者蓝图直接载入 Studio 画布（不保存到蓝图库，可再改）",
        winner: "胜者", validFitness: "验证适应度", trainFitness: "训练适应度",
        validTrades: "验证成交", statusOk: "一次过", statusRepaired: "修复后过",
        statusStillborn: "死胎（编译未过）", statusRuntimeError: "运行期崩溃",
        seedBlueprint: "种子蓝图", gen: "代", paramOnly: "仅参数变异",
        runFidelity: "跑保真度阶梯", runScorecard: "生成记分卡", noEvidence: "无证据",
        genealogyEmpty: "无谱系数据（运行进化实验）",
        // —— Package 3：训练/验证配对（Backtest Lab 的切分发射在 run params 里留下
        //    split_role/split_group，这里据组号把两段接起来）——
        paired: "已配对", splitTrainSeg: "训练段", splitValidSeg: "验证段",
        pairNoSiblingReport: "对侧段无落库报告——记分卡仍只有样本内证据",
        pairHint: "记分卡将带上验证段报告：综合分不再被样本内封顶，泛化按真实证据计",
        // FOLD 5：选中验证段而训练段无报告——退回单段评分时必须点明本段是验证窗，
        // 别把这个分当样本内读（旧文案会把样本外说成样本内，正好说反）。
        pairNoTrainReport: "配对训练段无报告——退回单段评分（本段是验证窗，勿作样本内解读）",
        // FOLD 6：对侧还在跑 ≠ 对侧没有报告。
        pairSiblingRunning: "兄弟段仍在运行——完成后点刷新",
        // FOLD 4：验证段自含预热，预热不足时它的表现天然偏差 → 评分偏保守。
        pairValidWarmup: "验证段预热不足，评分偏保守",
        refresh: "刷新",
        // 审计 C（error recovery）：刷新键此前只活在「列表已取回且非空」那一支——
        // 而首取失败与真空这两态才是唯一需要重试的地方（哈希深链也只在 ready 后才
        // 生效）。retry 是那两态的恢复键，与 ready 态的 refresh 语义不同：它重走首取
        // 那条路（含 ?run= 校验与默认选择），而不是"保留选择再拉一遍"。
        retry: "重试",
        refreshRunsHint: "重拉运行列表，并重读选中 run 的详情、配对与保真度阶梯",
        // —— 授权实时评估：LIVE 模式下先看报价单、再签字烧配额（后端 409 握手）——
        // 措辞纪律：数字一律来自后端 estimate，前端不推算、不四舍五入到"看起来便宜"。
        liveAuthTitle: "需要授权：这一发会烧真配额",
        estLlmCalls: "预计 LLM 调用", estCallsUnit: "次",
        estInputTokens: "估算输入 token",
        estTokensUnknown: "成本证书不完整，无法估算 token",
        estWall: "预计耗时", unitMinutes: "分钟", unitHours: "小时",
        estBasis: "估算依据",
        estBasisNote: "口径（含哪些臂走缓存、不计费）以后端估算器为准，下行照录",
        // 审计 W1（misleading-copy major）：不承诺"永久离线重放"——replay key 含
        // 模型 id，offline 客户端钉死 spark-x1，live 录制在离线模式下永远 miss
        //（app.py:1070-1074 已实测）。真实经济学：录制缓存让**实时模式**重跑同
        // 坐标近乎免费；离线重放模式不覆盖这些录制。
        liveAuthWarning: "确认即消耗真实讯飞配额；调用会录制入缓存——之后在实时模式下重跑同一蓝图 + 窗口会命中缓存、几乎不再花钱（离线重放模式不覆盖这些录制）。",
        liveAuthConfirm: "确认并开始（烧真配额）",
        authRunning: "实时评估运行中，预计", authRunningKeepOpen: "期间请勿关闭页面",
        // —— 审计 W2：硬编码英文 UI 清扫（zh 界面此前混出英文的字面量补进词典）——
        liveModeTip: "真实端点——实时调用消耗真实配额",
        compileErrors: "编译错误",
        backToForm: "← 表单", applyJson: "应用 JSON", rawJson: "原始 JSON",
        advancedParams: "高级",
        paramRequired: "必填", paramNotANumber: "不是数字", paramInvalidChoice: "无效选项",
        noStructuralChange: "无结构变化",
        nodeParams: "参数", nodeParamsHide: "收起",
        nodeParamsShowTip: "查看参数", nodeParamsHideTip: "收起参数",
        nodeNoParams: "无参数", nodeParamsUnit: "个参数",
        toggleNodeParams: "切换节点参数", breakpointDot: "断点",
        colTime: "时间", colSide: "方向", colQty: "数量",
        colPrice: "价格", colFee: "手续费", colTag: "标签",
        runsUnit: "个运行", unknown: "未知", unknownBlueprint: "未知蓝图",
        vetoBadge: "否决", noVetoBadge: "无否决",
        roleStrategist: "策略师", roleRiskOfficer: "风控官", roleChair: "主席",
        compValidPerf: "验证表现", compGeneralization: "泛化",
        compFidelity: "保真度", compDeterminism: "确定性",
        evValidWindow: "验证窗口", evFidelityLadder: "保真度阶梯",
        evCostCert: "成本证书", evAblation: "消融", evTrading: "交易活动",
        thName: "名称", thReturnPct: "收益率 %", thNetPnl: "净盈亏",
        thMaxDd: "最大回撤", thTrades: "成交数",
        armFull: "全委员会", armNoRiskOfficer: "− 风控官", armNoRag: "− RAG",
        guardrailMissingArms: "（缺 full / no_risk_officer 臂）",
        levelDescL0: "朴素收盘价成交（最乐观）",
        levelDescL1: "次棒开盘成交（PaperBroker）",
        levelDescL2: "棒内路径代理",
        levelDescL3: "手续费 + 滑点（最严苛）",
        pop: "种群", fit: "适应度", survivedBadge: "存活",
        // —— 审计 W2 复审收尾：小写 gen（谱系规模行的原字面量）+ Studio 另存输入的读屏名 ——
        genLower: "代", newBlueprintIdAria: "新蓝图 id",
        // —— missing-UI W1：Studio 逃生口 / 生命周期 / 画布可发现性 ——
        stopNoRun: "没有进行中的运行",
        deleteBlueprint: "删除蓝图",
        // review fold 5：两句确认文案已搬进 Studio 的 STUDIO_COPY——它们要点名
        // 删的是哪一张/哪个 type，词典的值只能是字符串、带不了参数。
        presetImmutable: "预设蓝图不可删除",
        builtinImmutable: "内置节点不可删除（只有沙箱注册的自定义节点能删）",
        deletedBaseHint: "此蓝图已从库中删除——画布保留，保存可重新入库",
        renameBlueprintAria: "蓝图名", renameBlueprintTip: "点击改名（保存 时落库）",
        duplicateNode: "复制节点",
        copyJson: "复制 JSON", copiedFlash: "已复制",
        edgeMenuDelete: "删除连线", edgeMenuToggleFeedback: "切换反馈边",
        edgeMenuInsert: "在连线中插入节点",
        edgeInsertNoMatch: "没有同时兼容两端数据类型的节点",
        edgeInsertImpact: "影响预览",
        edgeInsertImpactNote: "原连线将替换为两条连线；新节点采用默认参数，随后重新编译并刷新成本证书。",
        edgeInsertApply: "应用插入",
        edgeInsertCancel: "返回节点列表",
        edgeHint: "选中连线按 Backspace 删除；右键连线出菜单",
        removeCustomNode: "移除自定义节点",
        // review fold 4：此前 zh 说"服务端本次生成会自行终止"——**那是假话**。断开
        // HTTP 只结束客户端的等待，后端那条自修复循环照跑到底（实时模式下继续烧真
        // 配额）。zh/en 现在说同一件事实：跑完但结果丢弃、不落画布。
        copilotCancelled: "已取消等待——服务端仍会把本次生成跑完（实时模式下照常消耗配额），结果不会应用",
        // —— missing-UI W2：头部运行模式芯片的模型身份（Copilot 走另一个模型时的悬停说明）——
        copilotModel: "Copilot 模型",
        deterministicChip: "确定性",
        // —— missing-UI W3：Eval/Terminal 的证据下钻、出处与运行导航 ——
        // E1：消融臂 run 已真落库（后端 aab0eb3），臂里的 run_id 不再是死链。
        // 裁定 D·id67：这句原文是"（已落库，可深链）"——"已落库"说的是**那条 run**，
        // 而用户读到的是"这一页是安全的"。上面这张消融表只活在本页内存里，点开链接
        // 就没了。措辞把主语钉死在 run 上，并明说本页的报告不随之保留。
        armRunHint: "在 Terminal 打开这条臂 run（这条 **run** 已落库、可深链；"
          + "上面这份消融报告不落库，离页即失——先导出）",
        // E2：排行榜行证据（后端随行发来排序窗那份报告的曲线与成交笔数）。
        rowEvidenceHint: "点开看这一行的权益曲线与成交笔数",
        noEquityCurve: "此行未携带权益曲线——无可画的证据（不画空图充数）",
        fillsUnit: "笔成交",
        // 审计（eval / honesty）：后端 leaderboard.py 把行曲线上限在 500 点，并随行发
        // equity_curve_points（抽样前真实点数）与 equity_curve_downsampled——那两个字段
        // 存在的唯一理由就是"UI 据此说实话，绝不静默截断"，而 UI 此前根本没读。
        // 不写死"约 3 棒"：抽样步长随总点数变，说得出的只有"采样点之间的东西不在图上"。
        curveSampled: "已抽样：两个采样点之间的回撤谷与尖峰不在这张图上",
        curvePointsUnit: "点",
        // E3：录制库概览——"离线零配额"这句话的底气来源，第一次摆上台面。
        recordingsTitle: "录制库", recordingsUnit: "条调用",
        recordingsHint: "离线零配额回放的全部底气都来自这个库——里面有什么，这里就说什么",
        recordingsEmpty: "未发现录制库——离线回放没有可重放的调用",
        recordingsFailed: "录制库概览加载失败",
        // E4：这一发的录制账（后端 summary.replay；客户端无计数器时整键省略 → 不渲染）。
        replayLabel: "回放", replayCachedWord: "命中", replayLiveWord: "实调",
        replayBadgeHint: "这一发的 LLM 调用有多少命中录制缓存、多少是真调（后端 summary.replay）",
        // E5：资产指纹（report.asset_manifest：编译期磁盘字节的 sha256）。
        provenance: "资产指纹",
        provenanceHint: "编译时磁盘上这些节点资产的 sha256——报告随身携带的出处证据",
        // E6/E7：证据 chip 跳转 + 导出。
        evidenceChipHint: "跳到产出这条证据的区块",
        exportJson: "导出 JSON",
        exportScorecardHint: "把这张记分卡按后端返回的原样导出为 JSON",
        exportAblationHint: "把这份消融报告按后端返回的原样导出为 JSON",
        // E8：L3 的压力滑点（EvalFidelityIn.slippage_bps，此前从未被发送过）。
        stressSlippage: "压力滑点",
        stressSlippageHint: "L3 档叠加的压力滑点（bps，独立于 run 自身滑点，勿为对齐而重复计）",
        // T1/T2：Terminal 刷新与运行筛选。
        refreshRunsTerminalHint: "重拉运行列表，并重读选中 run 的详情与 K 线",
        filterRuns: "筛选运行（id / 蓝图 / 备注）", filterNoMatch: "无匹配运行",
        runLabelWord: "备注",
        // T3/T4：教训导出与复制。
        exportCsv: "导出 CSV",
        exportLessonsHint: "导出当前已取回的教训（受一次取回上限截断影响）",
        copyLesson: "复制教训正文", copyLessonEmpty: "此行无教训正文可复制",
        // ── 审计 B（evidence scoping / metric naming）：Eval 面的证据必须自述产地 ──
        // 阶梯的 dd 与 run 报告的 max_drawdown 同名同单位、基数却不同：阶梯的权益曲线
        // **每笔成交一个点**（fidelity.py::_replay_level），PaperBroker 的曲线每根 bar
        // 一个点。前者是"成交时点采样的已实现回撤"，两笔成交之间的浮亏根本没有采样点，
        // 因此系统性地更小。后端 docstring 已经把这条写成契约，屏上也必须说。
        ladderDd: "dd@成交",
        ladderDdHint: "阶梯的权益曲线只在**成交时点**采样（每笔成交一个点），run 报告与排行榜的"
          + "最大回撤是逐棒盯市——两者基数不同，系统性地不可直接比较（L1 精确复现的是 broker 的"
          + "净利与逐回合账本，不是它的采样频率）",
        // 零回合的阶梯：四档全零被画成四根绿柱 + "乐观差距 0.00"，读起来像"这次回测
        // 一点都不乐观"，而事实是没有任何东西可测。
        ladderNoRoundTrips: "0 个完成回合可重放——阶梯没有可测量的乐观度",
        // 消融/记分卡的证据产地（蓝图级证据允许跨 run 复用，但必须点名它是哪一份）。
        ablationScope: "证据产地",
        ablationScopeDemo: "离线 Demo 预设——固定坐标的录制回放，与所选 run 无关",
        ablationScopeFullHistory: "全量历史（未限定窗口）",
        ablationScopeMismatch: "这份消融覆盖的蓝图/窗口与被评分的 run 不同——它是蓝图级证据，不是这条 run 自己的",
        ablationScopeMatch: "与所选 run 同蓝图同窗口",
        ablationInSlot: "待带入记分卡的消融",
        ablationNone: "无（记分卡将如实缺这一维证据）",
        // 排行榜/消融的窗口自述：run 没有窗口时后端收到 None/None，于是基线跑的是该
        // 标的在库里的**全部**K 线——与"同窗对比"这句话正好相反。
        boardWindowLabel: "对比窗口",
        boardWholeDataset: "所选 run 没有窗口——这些基线跑的是该标的在库里的全部数据，不是这条 run 自己的那一段",
        boardRankingWindow: "排序窗",
        // 派生面板的输入变了：数字留在屏上（本页从不删用户的证据），但不再声称当前。
        staleInputs: "构建它的输入已变——请重新构建",
        // 进化必须有显式窗口（实盘会话没有，而它正是默认选择）。
        evolveNeedsWindow: "进化需要一条带显式起止窗口发射的 run：本页据它切 70/30 的训练/验证窗。"
          + "所选 run 没有窗口（实盘会话不带窗口），后端会因此拒绝这一发——离线 Demo 不受影响（它用固定坐标）。",
        evolveWindowPreview: "训练/验证窗",
        // 已付费授权的那一发：换 run 之后它的结局此前既不画表也不报错，整个消失。
        burnOutcomeOk: "已授权的这一发跑完了（结果属于当时报价的那条 run）",
        burnOutcomeErr: "已授权的这一发失败了",
        burnOutcomeFor: "报价对应 run",
        dismiss: "知道了",
        // 录制库概览是**挂载那一刻**的快照，而这张卡的说明是现在时——补一个读数时刻
        // 与一颗重取键，让"里面有什么这里就说什么"重新成立。
        recordingsAsOf: "读数时刻",
        recordingsRefresh: "重新读取录制库概览",
        // 谱系胜者的训练侧成交数：fitness 0.00 既可能是"从未交易"也可能是"打平"。
        trainTrades: "训练成交",
        // 资产指纹的语义边界（后端 compiler.py 已如实收窄，屏上此前只说了前半句）。
        provenanceScopeNote: "它证明的是「编译那一刻磁盘上是哪个版本」，不是「决策真正读到的字节」："
          + "本进程首次加载之后才改动的文件仍会吐旧字节（节点侧是进程级缓存），而节点填了"
          + " persona/stage1/stage2_prompt 参数时被指纹的文件对这次 run 一个字节都没贡献",
        // 确定性比率的基数（后端 graph/cost.py：**节点实例**的无权重计数）。
        deterministicRatioHint: "确定性**节点实例**的占比（无权重计数，非按决策权重）——"
          + "8 个确定性支撑节点 + 1 个 LLM 决策节点 = 88.9%，哪怕每一次交易决策都由 LLM 生成",
        deterministicLlmNote: "决策路径上有 LLM 调用：这一发只能通过录制回放复现",
        // bars=0 的 run：全零不是"平盘"，是一根棒都没跑过。
        //
        // 审计复审：此前括号里写的是"窗口在库里没有数据"——那是**猜的一个原因**，而这句
        // 话的判据只有 `bars === 0`。同一个 0 还可以来自：第一根棒之前就被按停
        // （runner.py 的 should_stop 在 `bars += 1` 之前 break）、实盘会话在第一根收线
        // 之前被停（live.py 的 bars 只数确认棒），以及后端数据分辨率变更之后的其它路径。
        // 报告里没有"为什么是 0"这个字段，所以这里只陈述知道的事，并把可能的来源列出来
        // 而不指定其中一个。
        zeroBarsNotice: "这条 run 处理了 0 根棒——下面的全零指标不是一个结果。报告没说为什么是 0 根"
          + "（窗口在库里没有数据、第一根棒之前就被按停、实盘还没等到第一根收线，都会落到这里）",
        // 裁定 C先③（未附着的实盘会话）与 F·id5（幂等停止）的那批文案**不在这里**：
        // 它们只在 LiveDesk 一页上屏，而 LiveDesk 只读它自己的 labels[lang]（从不调
        // 共享字典的 t()）。822ad8b 把同一批 8 个键同时写进了两边，于是共享字典里躺着
        // 16 条永远查不到的条目——今天两份逐字相同，唯一的效果就是漂移：改了 LiveDesk
        // 里那句上屏的话，这里那份会无声地陈旧。所以按本分支既有的做法（6a25924
        // "drop dead zh-only helper"）删掉，单一出处留在 LiveDesk.tsx。
        // 其中 `stopNotActive` 连 LiveDesk 里都没有对应件：后端答 not_active 时
        // useLiveSession 直接按落库 run 记录如实收场（真实终态 + 报告 + 轨迹刷新），
        // 那句解释后端账务的话对用户没有可行动的信息，一并删掉而不是补一处新 UI。
        // —— 裁定 E·id19：未写入 .loom 的参数（值来自节点注册表默认）——
        paramInherited: "继承自默认",
        paramInheritedHint: "这个值来自节点注册表的默认，**没有**写进 .loom；"
          + "改动一次即成为作者显式设定的值。注册表默认变了，这个字段也会跟着变。",
        // —— 裁定 E·id53：确定性声明须以经验库为条件 ——
        deterministicGivenStore: "确定性（以经验库为条件）",
        deterministicExternalStateNote: "这一发读写一个进程外的共享经验库（SQLite）："
          + "同一张蓝图在别的窗口/资金上跑过之后，检索回来的教训会变，提示词字节随之变，"
          + "这一发就不再复现。下面这些节点依赖该外部状态：",
        // —— 裁定 E·id42：选中 run 自己那份落库报告上榜 ——
        boardStoredRow: "来自落库 run",
        boardStoredRowHint: "这一行不是本次现算的——它是选中 run 自己落库的那份报告。"
          + "若引擎/数据/成交模型在它跑完之后变过，这一行与它的对手是由不同版本的代码量出来的。",
        // 分割配对（train/valid 两槽）时排名指标出自 **valid** 槽——徽章必须点名那一条，
        // train 那一条只再撑着泛化差额。
        boardStoredRankedOn: "排名依据 valid 槽",
        boardStoredTrainSlot: "train 槽",
        boardStoredRowSplitHint: "这一行不是本次现算的，而且它由**两条**已落库 run 撑着："
          + "屏上的收益率/回撤/胜率/成交数/权益曲线来自 valid 槽那份报告（后端就是按它排名的），"
          + "泛化差额另取 train 槽那一份。若引擎/数据/成交模型在它们跑完之后变过，"
          + "这一行与它的对手是由不同版本的代码量出来的。",
        // 后端拒收这一行的理由（422/409/404）——不是失败，是一次诚实的拒绝。
        boardStoredRejected: "这条已落库 run 没能上榜（整榜未运行）",
        boardMismatchField: "字段", boardMismatchSlot: "槽位",
        boardMismatchStored: "该 run 的值", boardMismatchRequested: "本榜请求的值",
        boardResetToRun: "把坐标调回该 run 自己的，重跑",
        boardRetryWithoutStored: "不带这一行重跑",
        // —— 裁定 D·id67：离页会丢掉这份报告 ——
        ablationExportPrompt: "这份消融报告是一次已授权的实时燃烧算出来的，且只存在于本页内存里"
          + "——离开本页（含点开下面的臂 run）就得再花一次配额才能拿回。先导出 JSON。",
        // —— 熔断强平（后端 halt 在熔断棒上平掉持仓，tag=halt_close）——
        fillHaltClose: "熔断强平",
        fillHaltCloseHint: "这不是策略下的单：熔断触发后，系统在熔断棒上按市价平掉了未平持仓" },
  en: { language: "Language", tagline: "the graph is the agent", loadingApp: "initializing subsystem…",
        studio: "Blueprint Studio", liveDesk: "Agent Desk", backtestLab: "Backtest Lab", terminal: "Terminal", evidence: "Evidence", run: "Run backtest", runEvidence: "Run evidence", compileOk: "Compiled",
        compileFail: "Compile failed", cost: "Cost certificate", save: "Save",
        warmupBars: "warmup (bars)",
        inputTokensPerBar: "input tok/bar (est)", inputEstimatePartial: "partial coverage",
        // audit A: the old "daily token ceiling" label counted OUTPUT tokens only
        llmCallsPerBar: "llm calls/bar",
        outputTokenCeilingPerDay: "output token ceiling/day",
        inputTokensPerDay: "input tok/day (est)",
        worstLatency: "worst latency", deterministicRatio: "deterministic",
        resume: "Resume", step: "Step", stop: "Stop", paused: "Paused",
        // see the zh note: this heading counts fills (executions), the summary card
        // counts completed round trips — they must not share the word "Trades".
        trades: "Fills",
        equity: "Equity", noRuns: "No runs yet",
        breakpointHint: "Click a node's dot to set a breakpoint (works mid-run too)",
        // —— Studio editor honesty (Round 3 audit) ——
        confirmOverwrite: "Overwrite the current canvas?", importFailed: "Import failed: ",
        importBadJson: "Could not parse the .loom file", importMissingArrays: "Not a valid .loom blueprint (missing nodes/edges)",
        importBadNode: "Not a valid .loom blueprint (a node is missing id/type)",
        importBadEdge: "Not a valid .loom blueprint (an edge is missing from/to)",
        importTooNew: "This blueprint's schema_version needs a newer AlphaLoom",
        badJson: "bad JSON",
        paramsMustBeObject: "params must be a JSON object (not null, an array, or a scalar)",
        saveAsIdLabel: "Save under a new blueprint id",
        saveAsIdHint: "That id is reserved by a preset — pick another and save", saveAsAction: "Save as", cancel: "Cancel",
        // —— Terminal/Evidence honest states (Round 1 audit) ——
        marketFills: "market · fills",
        runStillRunning: "Run is still in progress — no report yet; check back once it finishes",
        terminalNoReport: "This run left no recorded report — no trades or equity to display",
        unknownError: "unknown error (run left no error message)",
        runNotFound: "The run in this link no longer exists (likely pruned) — fell back to the default selection",
        runLoadFailed: "Failed to load run", runsLoadFailed: "Failed to load runs — check the backend and retry",
        candlesLoadFailed: "Failed to load candles", traceTailNote: "stats from the tail 2000 trace rows",
        candlesTruncated: "Only the earliest 5000 bars of this run's window are charted — later bars and their fill markers are not shown",
        serverUnreachable: "Cannot reach the AlphaLoom server — start the backend and retry",
        netPnl: "Net PnL", returnPct: "Return %", maxDd: "Max DD", numTrades: "Trades",
        profitFactor: "Profit factor",
        copilot: "Copilot", copilotHint: "Describe the strategy you want in one line",
        generate: "Generate", explain: "Explain", optimize: "Optimize", apply: "Apply", discard: "Discard",
        applyRun: "Apply & run", thinking: "Thinking…", diffPreview: "Change preview",
        added: "added", removed: "removed", changed: "changed", nodes: "nodes", edges: "edges",
        signalInspect: "Signal detail", rationale: "Rationale", confidence: "Confidence",
        citations: "Citations", committee: "Committee", selectNodeHint: "Select a node to view its signal trace",
        noTrace: "No signal trace for this node (run a backtest first)", copilotError: "Generation failed",
        // —— Copilot repair trail / model provenance / optimize precondition ——
        repairTrail: "Repair trail", blueprintReady: "Blueprint ready", optimizeReady: "Optimization ready",
        copilotOffline: "Offline replay", copilotNoLlm: "No LLM",
        optimizeNeedsReport: "Tip: run a backtest first — Optimize reads the report to ground its suggestions",
        // —— Copilot live progress (streaming): worded to match the backend notes, so the
        //    live line → authoritative note swap reads as one continuous record ——
        copilotLiveTrail: "Live progress", copilotAttempt: "attempt", copilotCalling: "calling the model",
        copilotCompiling: "compiling", copilotCompileFailed: "compile failed",
        copilotBadJson: "reply was not valid JSON", copilotCompiled: "compiled OK",
        copilotBadSource: "reply was not valid node source",
        // —— T4 text-to-node author panel ——
        customNode: "Custom node", customNodeAuthor: "Custom node author",
        customNodeIntro: "Describe the node in one line → generate source → edit it → register into the library",
        nodeNlHint: "e.g. z-score of the close over the last 20 candles, output a series",
        // 审计 W3 + review: mirrors the backend CopilotNodeIn validation exactly —
        // raw length >= 3 (counted without stripping) and not all whitespace.
        nodeNlTooShort: "Describe the node in at least 3 characters, not all whitespace (exactly what the backend accepts)",
        generateNodeCode: "Generate node code", nodeSource: "Node source",
        nodeSourceHint: "Edit or paste source directly — generating is optional; what gets registered is what is in this editor",
        nodeSourceEmpty: "Generate or paste node source first",
        registerNode: "Register", registering: "Registering…",
        nodeDraftReady: "Code drafted (not registered yet)", nodeDraft: "Draft",
        nodeRegistered: "Registered", nodeRegisterFailed: "Registration failed",
        nodeRejected: "The sandbox rejected this source", nodeRejectReason: "Reason code",
        nodeRejectLine: "line", nodeRejectHint: "The sandbox only admits deterministic pure computation: fix the spot above, then register",
        nodeSessionScope: "Custom nodes are registered inside the running server process and are lost on restart — save the source yourself",
        sandboxChip: "Sandbox",
        gateView: "Gate View", graphView: "Graph View",
        insights: "Agent insights", reflection: "Reflection", memory: "Memory",
        memoryOn: "Experience store engaged", memoryOff: "No experience store",
        insightsLoadFailed: "Failed to load insights",
        noAgentData: "No committee / reflection data in this run", loadingInsights: "Loading trace…",
        verdictReasonableRight: "reasonable & right", verdictReasonableWrong: "reasonable but wrong",
        verdictLucky: "lucky", verdictBadProcess: "bad process", lesson: "Lesson",
        verdictPredHit: "prediction hit", verdictPredMiss: "prediction missed",
        regimeBucket: "Regime", pnl: "PnL", verdicts: "Verdicts",
        moveAtr: "Move",
        committeeLatest: "Committee · latest deliberation",
        committeeLatestNote: "a snapshot of this node's most recent deliberation, not a run-wide aggregate",
        // —— T6: memory & knowledge (experience browser · corpus browser · openable citations) ——
        memoryWorkspace: "Memory & knowledge", expand: "Expand", collapse: "Collapse",
        memoryWorkspaceHint: "Expand to browse the experience store's lessons and the knowledge corpus the RAG node searches (loaded on first open)",
        xpBrowser: "Experience store", kbBrowser: "Knowledge corpus",
        xpIntro: "Lessons the reflection loop writes after a position closes, isolated per regime bucket — only recalled when that regime returns.",
        xpDb: "Store file", xpLessonCount: "lessons", xpNoDbs: "No experience store files found",
        xpDbsFailed: "Failed to load experience stores", xpBucketAll: "all",
        xpStats: "Hit-rate stats", xpStatsOverall: "store",
        xpStatsEmpty: "No stats yet (no sample in this store carries a predicted direction)",
        xpStatsFailed: "Failed to load stats", xpLessons: "Lessons",
        xpLessonsFailed: "Failed to load lessons",
        xpEmpty: "No lessons yet — the reflection loop writes them once a position closes",
        xpLessonEmpty: "(this row carries no lesson text)", xpNoTime: "no timestamp",
        kbIntro: "This is the built-in BM25 corpus the RAG retrieval node searches — citations come from here; click an entry to read the full text.",
        kbChars: "chars", kbEmpty: "The corpus is empty", kbFailed: "Failed to load the corpus",
        knowledgeDoc: "Source document", closeDoc: "Close", openCitedDoc: "Open the cited document",
        docNotFound: "Document not found — the cited source is no longer in the corpus (stale citation)",
        docLoadFailed: "Failed to load the document",
        // —— Runs & Eval area (D4-T7) ——
        evalLab: "Eval Lab", evalIntro: "Honest evaluation suite: fidelity ladder · scorecard · baseline leaderboard · committee ablation · evolution genealogy",
        evalRun: "Pick a run", evalNoRuns: "Complete a backtest first",
        evalNoReport: "This run has no recorded report — the fidelity ladder and scorecard need a replayable fill sequence",
        pickBlueprintFirst: "pick a blueprint first",
        baselinesOnly: "baselines only",
        fidelityTitle: "Fidelity ladder L0–L3 (backtest lie detector)",
        fidelityHint: "Same fill sequence replayed under four fill models — where the backtest starts lying",
        optimismGap: "Optimism gap", optimismGapHint: "L0 − L3 net PnL: how much rosier the backtest is than the most realistic fills",
        level: "Level", loading: "Loading…", noData: "No data",
        scorecardTitle: "Blueprint scorecard", composite: "Composite",
        evidenceCoverage: "Evidence coverage", weights: "Weights", showCritique: "Show critique",
        hideCritique: "Hide critique", missingEvidence: "missing evidence",
        leaderboardTitle: "Baseline leaderboard",
        // ruling E/id42: this promised "The blueprint must beat brainless baselines — if it can't, it
        // ranks below, as-is", a comparison this block does not perform: by default the board holds
        // three baselines and the selected run is not on it at all. Say only what the block does.
        leaderboardHint: "Computes brainless baselines now, on the selected run's coordinates. Putting a "
          + "blueprint on the board is an explicit opt-in and is a fresh run; the selected run's own stored "
          + "report joins as a labelled row, not recomputed",
        inSampleOnly: "in-sample only", luckBaseline: "luck", generalizationGap: "Generalization gap",
        winRate: "Win rate", rank: "Rank",
        ablationTitle: "Committee ablation", ablationHint: "Three arms — what the LLM soft-guardrail is worth",
        demoPreset: "▶ Run offline demo",
        demoPresetHint: "Deterministic replay of the fixed demo coordinates' recordings (offline, zero-quota — not a live compute of an arbitrary config)",
        // 审计 W3: the demo replay is reachable only in offline mode (the backend routes
        // demo requests through the live-authorization gate; live/none dead-ends in 409/422).
        demoNeedsOffline: "The offline demo needs Offline replay mode — switch the header runtime mode to Offline first",
        arm: "Arm", vetoes: "Vetoes", guardrailValue: "Guardrail value",
        guardrailHelped: "guardrail helped", guardrailHurt: "guardrail hurt (shown as-is)",
        evolutionTitle: "Evolution genealogy tree", evolutionHint: "LLM mutation → compile gate → fitness → genealogy (population/generations hard-locked)",
        // —— F3: the winner becomes a real artifact (it used to die on screen) ——
        saveWinner: "★ Save as blueprint", savingWinner: "Saving…",
        winnerSaved: "Saved to the blueprint gallery (visible in Studio / Backtest pickers)",
        winnerSaveFailed: "Save failed",
        winnerNoLoom: "This winner node carries no blueprint (the backend returned no blueprint_json) — nothing to save",
        // —— W2: open the winner straight onto the Studio canvas (no disk save, cross-page handoff) ——
        openInStudio: "Open in Studio",
        openInStudioHint: "Load the winner blueprint straight onto the Studio canvas (not saved to the gallery; edit freely)",
        winner: "Winner", validFitness: "Valid fitness", trainFitness: "Train fitness",
        validTrades: "Valid trades", statusOk: "first-try", statusRepaired: "repaired",
        statusStillborn: "stillborn (compile gate)", statusRuntimeError: "runtime crash",
        seedBlueprint: "seed blueprint", gen: "Gen", paramOnly: "param-only",
        runFidelity: "Run fidelity ladder", runScorecard: "Build scorecard", noEvidence: "no evidence",
        genealogyEmpty: "No genealogy data (run an evolution experiment)",
        // —— Package 3: train/valid pairing ——
        paired: "Paired", splitTrainSeg: "train segment", splitValidSeg: "valid segment",
        pairNoSiblingReport: "the other segment has no recorded report — the scorecard still has in-sample evidence only",
        pairHint: "The scorecard will carry the valid-segment report: the composite is no longer capped to in-sample, and generalization is scored on real evidence",
        pairNoTrainReport: "the paired train segment has no recorded report — falling back to single-segment scoring (this run is the valid window; do not read its score as in-sample)",
        pairSiblingRunning: "the sibling segment is still running — hit refresh once it finishes",
        pairValidWarmup: "the valid segment ran short of warmup — its score is conservative",
        refresh: "Refresh",
        retry: "Retry",
        refreshRunsHint: "Refetch the run list and re-read the selected run's detail, pairing, and fidelity ladder",
        // —— Authorized live evaluation: read the quote first, then sign for the quota ——
        liveAuthTitle: "Authorization required — this run burns real quota",
        estLlmCalls: "Estimated LLM calls", estCallsUnit: "calls",
        estInputTokens: "Estimated input tokens",
        estTokensUnknown: "The cost certificate is incomplete — tokens cannot be estimated",
        estWall: "Estimated wall time", unitMinutes: "min", unitHours: "hr",
        estBasis: "Basis",
        estBasisNote: "What counts as a call (including which arms replay from cache for free) is the backend estimator's call, quoted verbatim below",
        // 审计 W1：same truth as zh —— live 录制的 replay key 钉着 live 模型 id，
        // offline 模式（spark-x1）永远重放不了它们；只承诺实时模式下的缓存命中。
        liveAuthWarning: "Confirming spends real iFlytek quota. The calls are recorded into the cache, so re-running the same blueprint + window in live mode hits the cache at almost no cost (offline replay mode does not cover these recordings).",
        liveAuthConfirm: "Confirm and start (burns real quota)",
        authRunning: "Live evaluation running — estimated",
        authRunningKeepOpen: "keep this page open until it finishes",
        // —— 审计 W2：en 值与既有屏上英文逐字一致（byte-identical），最小化测试扰动 ——
        liveModeTip: "real endpoint - live calls burn real quota",
        compileErrors: "compile errors",
        backToForm: "← form", applyJson: "apply JSON", rawJson: "raw JSON",
        advancedParams: "advanced",
        paramRequired: "required", paramNotANumber: "not a number", paramInvalidChoice: "invalid choice",
        noStructuralChange: "no structural change",
        nodeParams: "params", nodeParamsHide: "hide",
        nodeParamsShowTip: "show params", nodeParamsHideTip: "hide params",
        nodeNoParams: "no params", nodeParamsUnit: "params",
        toggleNodeParams: "Toggle node params", breakpointDot: "breakpoint",
        colTime: "time", colSide: "side", colQty: "qty",
        colPrice: "price", colFee: "fee", colTag: "tag",
        runsUnit: "runs", unknown: "unknown", unknownBlueprint: "unknown blueprint",
        vetoBadge: "veto", noVetoBadge: "no veto",
        roleStrategist: "strategist", roleRiskOfficer: "risk officer", roleChair: "chair",
        compValidPerf: "valid perf", compGeneralization: "generalization",
        compFidelity: "fidelity", compDeterminism: "determinism",
        evValidWindow: "valid window", evFidelityLadder: "fidelity ladder",
        evCostCert: "cost cert", evAblation: "ablation", evTrading: "trading",
        thName: "name", thReturnPct: "return %", thNetPnl: "net pnl",
        thMaxDd: "max dd", thTrades: "trades",
        armFull: "full committee", armNoRiskOfficer: "− risk officer", armNoRag: "− RAG",
        guardrailMissingArms: "(missing full / no_risk_officer arm)",
        levelDescL0: "naive close (most optimistic)",
        levelDescL1: "next-bar open (PaperBroker)",
        levelDescL2: "intrabar path proxy",
        levelDescL3: "fees + slippage (harshest)",
        pop: "pop", fit: "fit", survivedBadge: "survived",
        // —— 审计 W2 复审收尾：en 恢复原小写 "gen"（既有 gen 键是 "Gen"，不动它）——
        genLower: "gen", newBlueprintIdAria: "new blueprint id",
        // —— missing-UI W1: Studio escape hatches / lifecycle / canvas discoverability ——
        stopNoRun: "no run in progress",
        deleteBlueprint: "Delete blueprint",
        presetImmutable: "presets are immutable",
        builtinImmutable: "built-in nodes cannot be deleted (sandbox-registered only)",
        deletedBaseHint: "deleted from the gallery — canvas kept; Save re-adds it",
        renameBlueprintAria: "blueprint name", renameBlueprintTip: "click to rename (persists on Save)",
        duplicateNode: "Duplicate",
        copyJson: "Copy JSON", copiedFlash: "copied",
        edgeMenuDelete: "Delete edge", edgeMenuToggleFeedback: "Toggle feedback edge",
        edgeMenuInsert: "Insert a node into this edge",
        edgeInsertNoMatch: "No node is compatible with both endpoint types",
        edgeInsertImpact: "Impact preview",
        edgeInsertImpactNote: "The original edge becomes two edges; the new node starts with defaults, then compilation and the cost certificate refresh.",
        edgeInsertApply: "Apply insertion",
        edgeInsertCancel: "Back to compatible nodes",
        edgeHint: "select an edge + Backspace deletes; right-click an edge for the menu",
        removeCustomNode: "Remove custom node",
        // review fold 4: same truth as zh — the server keeps going (and keeps
        // spending quota in live mode); only the client's wait was cancelled.
        copilotCancelled: "Cancelled — the server still finishes this generation (live mode keeps spending quota); nothing is applied",
        // —— missing-UI W2: header runtime-chip model identity ——
        copilotModel: "Copilot model",
        deterministicChip: "deterministic",
        // —— missing-UI W3: Eval/Terminal evidence drill-downs, provenance & run navigation ——
        // ruling D/id67: this read "(persisted, deep-linkable)" — "persisted" describes THE RUN,
        // but users read it as "this page is safe to leave". The ablation table above lives only in
        // this page's memory and is gone the moment the link is followed. Pin the subject to the run
        // and say outright that this page's report is not kept.
        armRunHint: "Open this arm's run in Terminal (the RUN is persisted and deep-linkable; the "
          + "ablation report above is not — it is lost when you leave this page, so export it first)",
        rowEvidenceHint: "Click to reveal this entry's equity curve and fill count",
        noEquityCurve: "this entry carries no equity curve — nothing to plot (no empty chart stands in for evidence)",
        fillsUnit: "fills",
        curveSampled: "sampled view: troughs and spikes between sampled points are not on this chart",
        curvePointsUnit: "points",
        recordingsTitle: "Recording store", recordingsUnit: "calls",
        recordingsHint: "Everything the zero-quota offline replay claims rests on this store — what is in it is what is shown here",
        recordingsEmpty: "no recording store found — offline replay has no calls to replay",
        recordingsFailed: "Failed to load the recording-store summary",
        replayLabel: "replay", replayCachedWord: "cached", replayLiveWord: "live",
        replayBadgeHint: "How many of this run's LLM calls hit the recording cache vs. went live (backend summary.replay)",
        provenance: "Provenance",
        provenanceHint: "sha256 of the node assets on disk at compile time — the provenance the report carries",
        evidenceChipHint: "Jump to the block that produces this evidence",
        exportJson: "Export JSON",
        exportScorecardHint: "Export this scorecard exactly as the backend returned it",
        exportAblationHint: "Export this ablation report exactly as the backend returned it",
        stressSlippage: "stress slippage",
        stressSlippageHint: "The stress slippage L3 adds (bps, independent of the run's own slippage — do not double-count it to 'align')",
        refreshRunsTerminalHint: "Refetch the run list and re-read the selected run's detail and candles",
        filterRuns: "Filter runs (id / blueprint / label)", filterNoMatch: "no run matches",
        runLabelWord: "label",
        exportCsv: "Export CSV",
        exportLessonsHint: "Export the lessons currently fetched (subject to the one-shot fetch cap)",
        copyLesson: "Copy the lesson text", copyLessonEmpty: "this row has no lesson text to copy",
        // ── audit B (evidence scoping / metric naming) ──
        ladderDd: "dd@fills",
        ladderDdHint: "The ladder's equity curve is sampled at FILL POINTS only (one point per fill), while "
          + "the run report's and the leaderboard's max drawdown are marked per bar — different bases, "
          + "systematically not comparable (L1 reproduces the broker's net PnL and round-trip ledger, "
          + "not its sampling frequency)",
        ladderNoRoundTrips: "0 round trips replayed — the ladder has no optimism to measure",
        ablationScope: "Evidence scope",
        ablationScopeDemo: "Offline demo preset — recorded replay at fixed coordinates, unrelated to the selected run",
        ablationScopeFullHistory: "full history (no window)",
        ablationScopeMismatch: "This ablation covers a different blueprint/window than the run being scored — "
          + "it is blueprint-level evidence, not this run's own",
        ablationScopeMatch: "same blueprint and window as the selected run",
        ablationInSlot: "Ablation that will travel into the scorecard",
        ablationNone: "none (the scorecard will honestly lack this evidence dimension)",
        boardWindowLabel: "Comparison window",
        boardWholeDataset: "The selected run carries no window — these baselines cover the WHOLE stored dataset "
          + "for this instrument, not the run's own span",
        boardRankingWindow: "ranking window",
        staleInputs: "the inputs this was built from have changed — rebuild",
        evolveNeedsWindow: "Evolution needs a run launched with an explicit start/end window: the 70/30 "
          + "train/valid split is derived from it. The selected run carries none (live sessions do not carry "
          + "a window), so the backend would reject this request — the offline demo is unaffected (it uses "
          + "fixed coordinates).",
        evolveWindowPreview: "train/valid windows",
        burnOutcomeOk: "The authorized run finished (its result belongs to the run it was quoted for)",
        burnOutcomeErr: "The authorized run failed",
        burnOutcomeFor: "quoted for run",
        dismiss: "Dismiss",
        recordingsAsOf: "as of",
        recordingsRefresh: "Re-read the recording-store summary",
        trainTrades: "Train trades",
        provenanceScopeNote: "It proves WHICH VERSION WAS ON DISK AT COMPILE TIME, not which bytes the "
          + "decision actually read: a file edited after this process first loaded it still serves the old "
          + "bytes (the node side caches for the process lifetime), and when a node sets "
          + "persona/stage1/stage2_prompt the fingerprinted file contributed nothing to this run",
        deterministicRatioHint: "Share of deterministic NODE INSTANCES (an unweighted node count, not "
          + "decision-weighted) — 8 deterministic support nodes + 1 LLM decision node = 88.9%, even when "
          + "every trading decision is LLM-generated",
        deterministicLlmNote: "LLM calls sit on the decision path: this run reproduces only via recorded replay",
        zeroBarsNotice: "This run processed 0 bars — the all-zero metrics below are not a result. The report "
          + "does not say why it was 0 (an empty stored window, a stop before the first bar, or a live "
          + "session that never saw a close all land here)",
        // The ruling-C3 / ruling-F5 live-desk copy deliberately does NOT live here — see the
        // note at the matching place in the zh dict. LiveDesk owns those strings locally.
        // —— ruling E/id19: a param that was never written into the .loom (value from the node registry) ——
        paramInherited: "inherited",
        paramInheritedHint: "This value comes from the node registry default and is NOT written into the "
          + ".loom; editing it once makes it an authored value. If the registry default changes, this field "
          + "changes with it.",
        // —— ruling E/id53: the determinism claim must be conditioned on the experience store ——
        deterministicGivenStore: "deterministic given the experience store",
        deterministicExternalStateNote: "This run reads and writes a process-external shared experience store "
          + "(SQLite): once the same blueprint has run over another window or cash size, the lessons it "
          + "retrieves change, the prompt bytes change with them, and this run no longer reproduces. These "
          + "nodes depend on that external state:",
        // —— ruling E/id42: the selected run's own stored report as a board row ——
        boardStoredRow: "from stored run",
        boardStoredRowHint: "This row was not computed by this request — it is the selected run's own stored "
          + "report. If the engine, data or fill model changed after it ran, this row and its competitors "
          + "were measured by different code.",
        boardStoredRankedOn: "ranked on valid slot",
        boardStoredTrainSlot: "train slot",
        boardStoredRowSplitHint: "This row was not computed by this request, and TWO stored runs back it: the "
          + "return, drawdown, win rate, trade count and equity curve on screen all come from the VALID "
          + "slot's report (that is the one the backend ranked on), while the generalization gap also reads "
          + "the TRAIN slot's. If the engine, data or fill model changed after they ran, this row and its "
          + "competitors were measured by different code.",
        boardStoredRejected: "The stored run did not join the board (nothing was run)",
        boardMismatchField: "field", boardMismatchSlot: "slot",
        boardMismatchStored: "the run's value", boardMismatchRequested: "this board asked for",
        boardResetToRun: "Reset the coordinates to the run's own and re-run",
        boardRetryWithoutStored: "Re-run without this row",
        // —— ruling D/id67: leaving this page loses the report ——
        ablationExportPrompt: "This ablation came from an authorized live burn and exists only in this page's "
          + "memory — leaving (including opening an arm run below) costs another burn to get it back. Export "
          + "the JSON first.",
        // —— halt liquidation (the backend flattens the open position at the halt bar, tag=halt_close) ——
        fillHaltClose: "halt close",
        fillHaltCloseHint: "Not a strategy order: after the kill switch tripped, the system flattened the "
          + "open position at market on the halt bar" },
} as const;
export type LangKey = keyof typeof dict.zh;

// 审计（crosscut）：这两处是模块**求值期**就跑的 storage 访问，此前裸调。站点数据被
// 禁 / 沙箱 iframe 里 localStorage 会直接抛 SecurityError——抛在 import 阶段，早于任何
// 渲染，全站白屏且无一字解释。useLiveSession.ts:19-36 与 studioHandoff.ts 早就为同一
// 件事写下了"存不上就静默降级"的姿态；语言偏好是本站最不该为此死掉的东西。
// try 只裹 storage 调用本身，不裹 || "zh"——存了脏值仍照旧回落 zh，行为逐字不变。
function readLang(): "zh" | "en" {
  try {
    return (localStorage.getItem("alphaloom.lang") as "zh" | "en") || "zh";
  } catch {
    return "zh";   // localStorage 不可用（隐私模式 / 站点数据被禁）——尽力而为
  }
}
let lang: "zh" | "en" = readLang();
const subs = new Set<() => void>();
export function setLang(l: "zh" | "en") {
  lang = l;
  // 写失败只丢"下次还记得"，不丢这次切换：catch 必须在 subs.forEach 之前收口，
  // 否则抛出去会跳过通知——lang 变了却没有一个组件重渲染（切换看着像没反应）。
  try { localStorage.setItem("alphaloom.lang", l); } catch { /* 存不下就只活这一次会话 */ }
  subs.forEach((f) => f());
}
export function useLang() {
  const l = useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => lang);
  return { lang: l, t: (k: LangKey) => dict[l][k], setLang };
}
