// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
/**
 * The proof strip: seal verdict, causal invariant, and the certified bill.
 *
 * 2026-07-11 用户裁定：撤掉 `⊢ order : risk_stamped_signal` 判断式题眼——类型论
 * 口号不属于操作台（"这个话没有必要在我实盘的 Desk 里说"）。盖章状态顶上成为
 * 行首：功能态取代口号，gold 本就只属于盖章。成本口径语境化：回测按所选窗口、
 * live 按日，输出上界（max_tokens 构造）与输入估计（⑥ 区间×0.62 标注视图）并列。
 */
import { formatCount } from "../../lib/formatLocale";

export interface CostCertificate {
  llm_calls_per_bar?: number;
  daily_token_ceiling?: number;
  worst_latency_class?: string;
  deterministic_ratio?: number;
  // ③ 预热期（棒数）。旧 report/基线可能缺键——渲染必须 ?? 守卫。
  warmup_bars?: number;
  // ⑥ 输入 token 视图（complete 时非 null）——同样 ?? 守卫。
  est_input_tokens_per_bar_ceiling?: number | null;
  /**
   * 裁定 E·id53：证书自陈的"依赖进程外共享可变状态"的节点 id（graph/cost.py 的
   * `CostCertificate.external_state_nodes`，asdict 序列化 → **恒存在**，无此类节点时是 `[]`；
   * eval/leaderboard.py 的合成基线证书也带 `[]`）。
   *
   * 此前这个接口根本没声明这个键，于是 PROOF 带在 Backtest 与 LiveDesk 上继续印一个
   * 裸的 `det N`——而 Studio 的 CertPanel 对**同一份载荷**已经改成"以经验库为条件"的
   * 琥珀措辞并点名节点。三个界面对同一份证书说两种话，其中两个说的是裁定已判定为
   * 假的那一句。数据一直在（Backtest.tsx 存的是整份 /api/compile 证书），只是没人读。
   *
   * 防御性可选：旧后端/手写证书可能不带这个键 → 缺席时逐字回到裸百分比，绝不由前端
   * 凭节点类型去猜一个后端没说过的结论。
   */
  external_state_nodes?: string[];
}

export type SealState = "sealed" | "blocked" | "pending" | "idle";

const T = {
  zh: {
    invariant: "因果不变式", noFuture: "无未来读取",
    cost: "成本证书", compiled: "已编译", blocked: "类型不匹配",
    sealed: "已盖章", awaiting: "等待盖章", noOrder: "不下单",
    perBar: "次/bar", worst: "最差延迟", det: "确定性",
    order: "推导序", uncertified: "尚未编译", warmup: "预热",
    outWindow: "本窗口输出", outDay: "输出", inEst: "输入", perDay: "/日",
    est: "(估)", inPartial: "输入估计:部分覆盖",
    outTitle: "输出上界 = 次/bar × max_tokens（构造性上界，API 层强制）",
    inTitle: "输入估计 = ⑥ 区间上沿 × 0.62 实测比率（标注视图，非保证上界）",
    // 裁定 E·id53：证书点名了外部可变状态节点时，裸的确定性比例是假话（与
    // CertPanel 同一套措辞，同一个数字，只补上它的前提）。
    detGivenStore: "以经验库为条件",
    detExternalState: "外部状态节点",
    detStoreTitle: "确定性比例一字未改，但它的前提不是「随便谁都能零成本重算」：这一发读写一个"
      + "进程外的共享经验库（SQLite），同一张蓝图在别的窗口/资金上跑过之后，检索回来的教训会变，"
      + "提示词字节随之变，这一发就不再复现。",
  },
  en: {
    invariant: "Causal invariant", noFuture: "no future read",
    cost: "Cost certificate", compiled: "compiled", blocked: "TYPE_MISMATCH",
    sealed: "SEALED", awaiting: "awaiting seal", noOrder: "no order",
    perBar: "llm/bar", worst: "worst", det: "det",
    order: "derivation", uncertified: "not compiled", warmup: "warmup",
    outWindow: "window out", outDay: "out", inEst: "in", perDay: "/day",
    est: "(est)", inPartial: "input est: partial",
    outTitle: "output ceiling = calls/bar × max_tokens (constructive bound, API-enforced)",
    inTitle: "input estimate = interval ceiling × 0.62 measured ratio (labeled view, not a bound)",
    detGivenStore: "given the experience store",
    detExternalState: "external-state nodes",
    detStoreTitle: "The ratio itself is unchanged, but its premise is not 'anyone can recompute this for "
      + "free': this run reads and writes a process-external shared experience store (SQLite). Once the "
      + "same blueprint has run over another window or cash size, the lessons it retrieves change, the "
      + "prompt bytes change with them, and this run no longer reproduces.",
  },
} as const;

type Lang = keyof typeof T;

/**
 * deterministic_ratio drawn as threads under tension — the one loom borrow.
 * 0.875 => 8 threads, 7 taut, 1 slack. The slack thread is the LLM.
 */
function Threads({ ratio }: { ratio: number }) {
  const total = 8;
  const taut = Math.round(Math.max(0, Math.min(1, ratio)) * total);
  return (
    <span aria-hidden className="inline-flex items-center gap-[2px] align-middle">
      {Array.from({ length: total }, (_, i) => (
        <span key={i}
              className={i < taut ? "h-3 w-[2px] bg-verdigris" : "h-3 w-[2px] bg-ochre/50"}
              style={i < taut ? undefined : { clipPath: "polygon(0 0,100% 0,100% 45%,0 55%,0 100%,100% 100%,100% 55%,0 45%)" }} />
      ))}
    </span>
  );
}

export function ProofHeader({
  lang, certificate, order, compileFailed, seal, sealedAt, market,
  mode = "live", windowBars, barMs,
}: {
  lang: Lang;
  certificate: CostCertificate | null;
  order: string[];
  compileFailed: boolean;
  seal: SealState;
  sealedAt?: string;
  market: string;
  // 成本口径语境：live 按日；backtest 传 windowBars+barMs 后按所选窗口折算
  mode?: "live" | "backtest";
  windowBars?: number;
  barMs?: number;
}) {
  const t = T[lang];

  const verdict =
    seal === "sealed" ? { text: `⟦ ${t.sealed} ⟧`, cls: "seal px-2 py-0.5" }
      : seal === "blocked" ? { text: `⟦ ${t.noOrder} ⟧`, cls: "text-cinnabar" }
        : seal === "pending" ? { text: `⟦ ${t.awaiting} ⟧`, cls: "text-muted" }
          : { text: "", cls: "" };

  // 语境化 token 行：确定性蓝图（0 次/bar）不渲染任何 token 数字——
  // 旧版的「≤0 token/日」是噪音。输出=构造性上界；输入=⑥ 标注视图。
  // 裁定 E·id53：证书点名的外部可变状态节点。脏元素（非字符串/空串）过滤掉——判据是
  // "后端点名了至少一个节点"，不是"这个键存在"。空表 ≠ "有外部状态但没说是哪些"，
  // 它就是"没有"，所以只有非空才条件化措辞。
  const externalStateNodes = Array.isArray(certificate?.external_state_nodes)
    ? certificate!.external_state_nodes!.filter(
        (n): n is string => typeof n === "string" && n.trim() !== "")
    : [];
  const detRatio = certificate?.deterministic_ratio ?? 0;

  const fmt = (n: number) => formatCount(Math.round(n), lang);
  let outLabel: string | null = null;
  let inLabel: string | null = null;
  if (certificate && (certificate.llm_calls_per_bar ?? 0) > 0) {
    const daily = certificate.daily_token_ceiling ?? 0;
    const inPerBar = certificate.est_input_tokens_per_bar_ceiling;
    if (mode === "backtest" && typeof windowBars === "number" && barMs && daily > 0) {
      const perBarOut = daily * barMs / 86_400_000;
      outLabel = `${t.outWindow} ≤${fmt(perBarOut * windowBars)} tok`;
      inLabel = typeof inPerBar === "number"
        ? `${t.inEst} ~${fmt(inPerBar * windowBars)} tok ${t.est}`
        : t.inPartial;
    } else {
      outLabel = `${t.outDay} ≤${fmt(daily)} tok${t.perDay}`;
      if (barMs) {
        const barsPerDay = 86_400_000 / barMs;
        inLabel = typeof inPerBar === "number"
          ? `${t.inEst} ~${fmt(inPerBar * barsPerDay)} tok${t.perDay} ${t.est}`
          : t.inPartial;
      }
    }
  }

  return (
    <section className="panel px-4 py-3">
      {/* 行首是盖章状态（功能态），不再是类型论口号——2026-07-11 用户裁定撤掉
          `⊢ order : risk_stamped_signal` 题眼。gold 依旧只属于盖章。 */}
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        {verdict.text && (
          <span className={`font-display text-term font-semibold ${verdict.cls}`}>
            {verdict.text}
            {seal === "sealed" && sealedAt && (
              <span className="ml-2 font-mono text-ascription opacity-80">{sealedAt}</span>
            )}
          </span>
        )}
        <span className="ml-auto font-mono text-ascription text-muted">{market}</span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1.5">
        {/* invariant: holds, or the whole proof is void */}
        <span className="font-mono text-ascription text-verdigris">
          <span className="turnstile" />
          ∀pin. as-of ≤ bar.close
          <span className="ml-1.5 text-muted">· {t.noFuture}</span>
        </span>

        <span className={`font-mono text-ascription ${compileFailed ? "text-cinnabar" : "text-muted"}`}>
          {compileFailed ? t.blocked : t.compiled}
          {!compileFailed && order.length > 0 && (
            <span className="ml-1.5 opacity-70">· {t.order} {order.length}</span>
          )}
        </span>

        {certificate && (
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-ascription text-muted">
            <span className="eyebrow">{t.cost}</span>
            <span className="text-bone">{certificate.llm_calls_per_bar ?? "—"} {t.perBar}</span>
            {outLabel && <span title={t.outTitle}>{outLabel}</span>}
            {inLabel && <span title={t.inTitle}>{inLabel}</span>}
            <span>{t.worst}:{certificate.worst_latency_class ?? "—"}</span>
            {/* 裁定 E·id53：点名了外部状态节点 → 补上前提并**撤掉 Threads 字形**。
                那个字形的在册含义是"7 根绷紧 1 根松，松的那根是 LLM"——即"LLM 调用是
                不确定性的唯一来源"，而这条裁定判定的正是这句话为假。绷紧的线加一句
                条件文字仍然会被当成"这一发能复现"来读，所以这里换成琥珀的条件措辞，
                并另起一格点名到底是哪些节点（与 CertPanel 同源同色）。 */}
            {externalStateNodes.length > 0 ? (
              <>
                <span className="flex items-center gap-1.5 text-ochre" title={t.detStoreTitle}
                      data-testid="proof-det-conditioned">
                  {t.det} {detRatio.toFixed(3)} · {t.detGivenStore}
                </span>
                <span className="text-ochre/90" data-testid="proof-external-state">
                  {t.detExternalState}: {externalStateNodes.join(", ")}
                </span>
              </>
            ) : (
              <span className="flex items-center gap-1.5" data-testid="proof-det">
                {t.det} {detRatio.toFixed(3)}
                <Threads ratio={detRatio} />
              </span>
            )}
            {/* ③ 预热：只陈述期长（"输出未达决策级"级别的中性措辞），不承诺
                "无 LLM/交易"——那只对带硬闸门的节点成立。缺键/0 → 不渲染。 */}
            {(certificate.warmup_bars ?? 0) > 0 && (
              <span>{t.warmup} {certificate.warmup_bars} bars</span>
            )}
          </span>
        )}
        {!certificate && (
          <span className="font-mono text-ascription text-muted">{t.uncertified}</span>
        )}
      </div>
    </section>
  );
}
