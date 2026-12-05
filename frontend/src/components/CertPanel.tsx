// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/CertPanel.tsx
import { useLang } from "../lib/i18n";
import { formatCount } from "../lib/formatLocale";
export default function CertPanel({ cert }: { cert: Record<string, unknown> | null }) {
  const { t, lang } = useLang();
  if (!cert) return null;
  const item = (k: string, v: unknown, accent = "") => (
    <div className="flex justify-between text-xs py-0.5">
      <span className="text-slate-500">{k}</span>
      <span className={`font-mono ${accent}`}>{String(v)}</span>
    </div>
  );
  const det = Number(cert.deterministic_ratio ?? 1);
  // 审计 A（成本证书诚实）：`daily_token_ceiling` 是 Σ(次/bar × max_tokens) ×
  // bars_per_day —— **只有输出** token（backend graph/cost.py）。同一份载荷里还带着
  // 含输入的 `daily_token_ceiling_total`，前端一个界面都没读过它。所以：
  //  · 输出那一行的标签写明"输出"，值带 ≤（它确实是构造性上界，API 层强制）；
  //  · 输入另起一行，用 total − out 从载荷本身算出，前缀 "~" 并标注"估"——它不是
  //    上界，绝不许挂 ≤（沿用本文件下方 ⑥ 那条终审裁定）；
  //  · 覆盖不完整（input_estimate_complete === false）时不渲染输入行，交给既有的
  //    "部分覆盖"标记如实留白；
  //  · 与 ProofHeader 一样，上界与估计**分开显示**，绝不加总成一个"ceiling"。
  const dailyOut = Number(cert.daily_token_ceiling);
  const dailyTotal = cert.daily_token_ceiling_total;
  const dailyIn = cert.input_estimate_complete !== false && typeof dailyTotal === "number"
    && Number.isFinite(dailyOut) && dailyTotal > dailyOut
    ? dailyTotal - dailyOut
    : null;
  // 裁定 E·id53：证书自陈的"依赖进程外共享可变状态"的节点 id。
  //
  // 后端契约（已落地，graph/cost.py + eval/leaderboard.py 的基线证书）：
  //  · `external_state_nodes: string[]` —— **恒存在**，无此类节点时是 `[]`
  //    （合成的基线证书也带 `[]`）；元素是节点 id，按编译序。
  //  · 只列**读**外部状态的节点。写侧（experience_write / `xp_write`）刻意不列：
  //    它落库不改变本次运行读到的东西，把它算进去会夸大这条声明的范围。
  //  · `deterministic_ratio` **一字未改**——所以这里绝不重算、也不渲染另一个百分比，
  //    只是给同一个数字补上它的前提。scorecard 侧另有一条同义的 note（ScorecardPanel
  //    的 notes 列表已经在渲染它）。
  //
  // 空表 ≠ "有外部状态但没说是哪些"，它就是"没有"——所以非空才条件化措辞。
  // 防御性回落保留（缺席 / null / 脏元素 → 走今天的裸百分比）：理由不再是"契约没落地"，
  // 而是**旧后端**与手写/合成证书（如测试与基线以外的调用方）仍可能不带这个键，此时
  // 沉默比替后端宣称一个它没说过的结论正确。
  const externalStateNodes = Array.isArray(cert.external_state_nodes)
    ? (cert.external_state_nodes as unknown[]).filter(
        (n): n is string => typeof n === "string" && n.trim() !== "")
    : [];
  return (
    <div className="panel hud-frame p-3">
      <div className="hud-label text-loom-gold mb-1">{t("cost")}</div>
      {item(t("llmCallsPerBar"), cert.llm_calls_per_bar)}
      {item(t("outputTokenCeilingPerDay"), `≤${formatCount(dailyOut, lang)}`)}
      {dailyIn !== null && (
        <div className="flex justify-between text-xs py-0.5" data-testid="cert-input-per-day">
          <span className="text-slate-500">{t("inputTokensPerDay")}</span>
          <span className="font-mono">~{formatCount(dailyIn, lang)}</span>
        </div>
      )}
      {item(t("worstLatency"), cert.worst_latency_class,
            cert.worst_latency_class === "llm" ? "text-loom-amber" : "text-loom-green")}
      {/* 审计 B（backend 半边已落地：scorecard.py 在 llm_calls_per_bar > 0 时附一条同义
          的 note）：`deterministic_ratio` 是**节点实例**的无权重计数（graph/cost.py），
          不是 run 级可复现性——8 个确定性支撑节点 + 1 个 pa_agent = 88.9%，哪怕每一次
          交易决策都由 LLM 生成。裸一个 "确定性 88.9%" 会被读成"这一发八成能复现"。
          口径写进 hover，并在决策路径上真有 LLM 调用时补一行说明真实的复现路径。 */}
      {/* 裁定 E·id53（option C）：证书若点名了依赖**进程外共享状态**的节点
          （experience_retrieve / calibration_retrieve / experience_write —— 它们都申报
          deterministic=True，于是 graph/cost.py 把它们算成干净的 1.0），那么一个裸的
          "确定性 100%" 是假话：经验库是一个跨 run 累积的 SQLite，同一张蓝图换个窗口/
          资金跑过之后，retrieve 的 `ORDER BY rowid DESC LIMIT top_k` 会先吐出后一发的
          教训，提示词字节随之改变，这一发就不再复现。
          所以：点名了外部状态节点 → 值改成"以经验库为条件"的措辞（且**不**染绿，绿色
          是"随便谁都能零成本重算"的颜色），并另起一行列出到底是哪些节点。
          字段缺席时整条分支不走，逐字回到裸百分比——绝不由前端凭节点类型去猜一个后端
          没说过的结论。契约状态见本文件上方那段说明（**已落地**；这里此前留着一句
          "尚未落地"的旧话，与 30 行之上的那段自相矛盾，是本轮修掉的残留）。 */}
      {externalStateNodes.length > 0 ? (
        <>
          <div className="flex justify-between text-xs py-0.5" data-testid="cert-determinism"
               title={t("deterministicRatioHint")}>
            <span className="text-slate-500">{t("deterministicRatio")}</span>
            <span className="font-mono text-loom-amber" data-testid="cert-determinism-conditioned">
              {(det * 100).toFixed(1)}% · {t("deterministicGivenStore")}
            </span>
          </div>
          <div data-testid="cert-external-state-note"
               className="text-xs leading-snug text-loom-amber">
            {t("deterministicExternalStateNote")}{" "}
            <span className="font-mono">{externalStateNodes.join(", ")}</span>
          </div>
        </>
      ) : (
        <div className="flex justify-between text-xs py-0.5" data-testid="cert-determinism"
             title={t("deterministicRatioHint")}>
          <span className="text-slate-500">{t("deterministicRatio")}</span>
          <span className={`font-mono ${det === 1 ? "text-loom-green" : "text-loom-amber"}`}>
            {(det * 100).toFixed(1)}%
          </span>
        </div>
      )}
      {Number(cert.llm_calls_per_bar ?? 0) > 0 && (
        <div data-testid="cert-determinism-note"
             className="text-xs leading-snug text-loom-amber">
          {t("deterministicLlmNote")}
        </div>
      )}
      {/* ③ 预热期：措辞分级——只说"输出未达决策级"，不承诺"无 LLM/交易"
          （那只对带硬闸门的节点成立）。旧证书/基线缺键 → 整行不渲染。 */}
      {typeof cert.warmup_bars === "number" && cert.warmup_bars > 0 &&
        item(t("warmupBars"), `${cert.warmup_bars}`, "text-loom-blue")}
      {/* ⑥ 输入 token 视图：complete 时才有值（部分覆盖 → 诚实显示 partial）。
          字符是主字段，token 是实测比率(0.62)的标注换算——悬停 title 带出处。 */}
      {typeof cert.est_input_tokens_per_bar_ceiling === "number" && (
        <div className="flex justify-between text-xs py-0.5"
             title={typeof cert.token_ratio_basis === "string" ? cert.token_ratio_basis : undefined}>
          <span className="text-slate-500">{t("inputTokensPerBar")}</span>
          {/* "~" 非 "≤"：字符 ceiling 是工程预算、0.62 是单供应商实测比率——
              标注视图不许长出"保证上界"的符号（终审 minor） */}
          <span className="font-mono">~{formatCount(cert.est_input_tokens_per_bar_ceiling, lang)}</span>
        </div>
      )}
      {cert.input_estimate_complete === false && (
        <div className="flex justify-between text-xs py-0.5">
          <span className="text-slate-500">{t("inputTokensPerBar")}</span>
          <span className="font-mono text-loom-amber">{t("inputEstimatePartial")}</span>
        </div>
      )}
    </div>
  );
}
