import { useCallback, useEffect, useState } from "react";
import { getStatus, listBlueprints, listMarketDatasets, listRuns, type RuntimeStatus } from "../lib/api";
import { useLang } from "../lib/i18n";
import { formatCount } from "../lib/formatLocale";

type SetupSnapshot = {
  status: RuntimeStatus;
  blueprints: number;
  runs: number;
  datasets: number;
  candles: number;
};

function statusCopy(status: RuntimeStatus, lang: "zh" | "en") {
  if (status.llm_mode === "live") {
    const reachability = status.llm_reachability?.state ?? "unchecked";
    if (reachability === "reachable") return {
      label: lang === "zh" ? "实时 LLM 可达" : "Live LLM is reachable",
      detail: lang === "zh" ? "最近一次真实调用成功" : "The last real provider call succeeded",
      tone: "text-loom-green",
    };
    if (reachability === "degraded") return {
      label: lang === "zh" ? "实时 LLM 当前不可达" : "Live LLM is currently unreachable",
      detail: status.llm_reachability?.error_type
        ? `${lang === "zh" ? "最近错误" : "Last error"}: ${status.llm_reachability.error_type}`
        : (lang === "zh" ? "最近一次真实调用失败" : "The last real provider call failed"),
      tone: "text-loom-red",
    };
    if (reachability === "checking") return {
      label: lang === "zh" ? "正在验证实时 LLM" : "Checking the live LLM",
      detail: lang === "zh" ? "正在等待真实端点响应" : "Waiting for a real endpoint response",
      tone: "text-loom-blue",
    };
    return {
      label: lang === "zh" ? "实时 LLM 已配置" : "Live LLM is configured",
      detail: lang === "zh"
        ? "尚未通过真实调用验证可达性；启动 Agent 或 Copilot 后更新"
        : "Reachability is not yet verified; it updates after an Agent or Copilot call",
      tone: "text-loom-amber",
    };
  }
  if (status.llm_mode === "offline") return {
    label: lang === "zh" ? "离线录制回放已就绪" : "Recorded replay is ready",
    detail: lang === "zh" ? "不调用外部模型，不消耗实时额度" : "No external model calls or live quota",
    tone: "text-loom-green",
  };
  return {
    label: lang === "zh" ? "LLM 尚未连接" : "LLM is not connected",
    detail: lang === "zh" ? "仍可使用确定性节点和已有证据" : "Deterministic nodes and existing evidence remain available",
    tone: "text-slate-500",
  };
}

export default function Setup() {
  const { lang } = useLang();
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [status, blueprints, runs, market] = await Promise.all([
        getStatus(), listBlueprints(), listRuns(), listMarketDatasets(),
      ]);
      setSnapshot({
        status,
        blueprints: blueprints.length,
        runs: runs.length,
        datasets: market.datasets.length,
        candles: market.datasets.reduce((sum, dataset) => sum + dataset.count, 0),
      });
    } catch (err) {
      setSnapshot(null);
      setError((err as Error).message || (lang === "zh" ? "状态读取失败" : "Status check failed"));
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => { void load(); }, [load]);

  const llm = snapshot ? statusCopy(snapshot.status, lang) : null;
  return (
    <div className="al-page h-full overflow-auto p-3">
      <div className="mx-auto grid max-w-[1500px] gap-3">
        <section className="panel p-5">
          <div className="hud-label text-loom-blue">{lang === "zh" ? "连接与运行设置" : "Connections and runtime"}</div>
          <h2 className="mt-2 font-display text-2xl font-semibold text-slate-100">
            {lang === "zh" ? "先确认环境，再进入 Agent 工作流" : "Verify the environment before entering an Agent workflow"}
          </h2>
          <p className="mt-2 max-w-[72ch] text-sm leading-relaxed text-slate-400">
            {lang === "zh"
              ? "这里仅检查 AlphaLoom、LLM 回放、蓝图与本地行情证据。AlphaLoom 始终为 paper-live，不会连接交易账户或向交易所提交订单。"
              : "This page checks AlphaLoom, LLM replay, blueprints, and locally stored market evidence. AlphaLoom remains paper-live and never connects a trading account or submits exchange orders."}
          </p>
        </section>

        {loading && <div className="panel p-4 text-sm text-slate-500" role="status">
          {lang === "zh" ? "正在检查本地服务与证据索引…" : "Checking the local service and evidence indexes…"}
        </div>}
        {error && <div className="panel border-loom-red/40 p-4" role="alert">
          <div className="font-semibold text-loom-red">{lang === "zh" ? "无法读取运行状态" : "Runtime status could not be read"}</div>
          <p className="mt-1 text-sm text-slate-500">{error}</p>
          <button type="button" className="mt-3 rounded border border-loom-blue/50 bg-loom-blue/10 px-3 py-2 text-sm font-semibold text-loom-blue"
                  onClick={() => void load()}>
            {lang === "zh" ? "重新检查" : "Check again"}
          </button>
        </div>}

        {snapshot && llm && <>
          <section className="grid gap-3 md:grid-cols-2 xl:grid-cols-4" aria-live="polite">
            <div className="panel p-4">
              <div className="hud-label">LLM</div>
              <div className={`mt-2 font-semibold ${llm.tone}`}>{llm.label}</div>
              <div className="mt-1 text-xs leading-relaxed text-slate-500">{llm.detail}</div>
            </div>
            <div className="panel p-4">
              <div className="hud-label">{lang === "zh" ? "蓝图" : "Blueprints"}</div>
              <div className="mt-2 font-mono text-2xl font-semibold text-slate-100">{snapshot.blueprints}</div>
              <a href="#/studio" className="mt-1 inline-flex text-xs font-semibold text-loom-blue">
                {lang === "zh" ? "打开蓝图工坊 →" : "Open Blueprint Studio →"}
              </a>
            </div>
            <div className="panel p-4">
              <div className="hud-label">{lang === "zh" ? "行情数据集" : "Market datasets"}</div>
              <div className="mt-2 font-mono text-2xl font-semibold text-slate-100">{snapshot.datasets}</div>
              <div className="mt-1 text-xs text-slate-500">
                {lang === "zh" ? `${formatCount(snapshot.candles, lang)} 根本地 K 线` : `${formatCount(snapshot.candles, lang)} local candles`}
              </div>
            </div>
            <div className="panel p-4">
              <div className="hud-label">{lang === "zh" ? "运行索引" : "Run index"}</div>
              <div className="mt-2 font-mono text-2xl font-semibold text-slate-100">{snapshot.runs}</div>
              <a href="#/terminal" className="mt-1 inline-flex text-xs font-semibold text-loom-blue">
                {lang === "zh" ? "打开证据回放 →" : "Open evidence replay →"}
              </a>
            </div>
          </section>

          <section className="grid gap-3 xl:grid-cols-[minmax(0,1.15fr)_minmax(360px,.85fr)]">
            <div className="panel p-4">
              <div className="hud-label text-loom-blue">{lang === "zh" ? "可用能力" : "Available capabilities"}</div>
              <div className="mt-3 divide-y divide-edge border-y border-edge">
                {[
                  [lang === "zh" ? "Paper-live 模拟经纪" : "Paper-live paper broker", lang === "zh" ? "已固定启用；不提供真实下单入口" : "Always enabled; no real-order entry point"],
                  [lang === "zh" ? "行情证据" : "Market evidence", snapshot.datasets > 0 ? (lang === "zh" ? "已有本地数据，可回测与回放" : "Local data is available for backtest and replay") : (lang === "zh" ? "尚无本地数据；请先在回测实验室抓取或导入" : "No local data yet; fetch or import it in Backtest Lab")],
                  [lang === "zh" ? "LLM 决策路径" : "LLM decision path", llm.detail],
                  [lang === "zh" ? "证据审计" : "Evidence audit", lang === "zh" ? "运行记录可在 Evidence 与 Eval Lab 中复核" : "Runs can be reviewed in Evidence and Eval Lab"],
                ].map(([name, detail]) => (
                  <div key={name} className="grid gap-1 py-3 sm:grid-cols-[190px_1fr] sm:gap-4">
                    <strong className="text-sm text-slate-200">{name}</strong>
                    <span className="text-sm leading-relaxed text-slate-500">{detail}</span>
                  </div>
                ))}
              </div>
            </div>

            <div className="panel p-4">
              <div className="hud-label text-loom-blue">{lang === "zh" ? "需要连接实时 LLM？" : "Need a live LLM connection?"}</div>
              <ol className="mt-3 space-y-3 text-sm leading-relaxed text-slate-400">
                <li><strong className="mr-2 font-mono text-loom-blue">01</strong>{lang === "zh" ? "在项目的 .env 中填写 LLM 服务地址、密钥和模型名称。" : "Add the LLM service URL, key, and model name to the project .env file."}</li>
                <li><strong className="mr-2 font-mono text-loom-blue">02</strong>{lang === "zh" ? "重启 AlphaLoom，再回到这里重新检查。" : "Restart AlphaLoom, then return here and check again."}</li>
                <li><strong className="mr-2 font-mono text-loom-blue">03</strong>{lang === "zh" ? "在顶部切到“实时”；只有主动启动 Agent 或 Copilot 时才消耗额度。" : "Switch the header to Live; quota is used only when you start an Agent or Copilot action."}</li>
              </ol>
              <p className="mt-4 rounded border border-edge bg-bg/40 p-3 text-xs leading-relaxed text-slate-500">
                {lang === "zh" ? "此页面只显示连接结果和模型名称，不显示或回传密钥。" : "This page shows connection results and model names; it does not display or send back keys."}
              </p>
              <a href="#/backtest" className="mt-4 inline-flex rounded border border-loom-blue/50 bg-loom-blue/10 px-3 py-2 text-sm font-semibold text-loom-blue">
                {lang === "zh" ? "去回测实验室管理数据" : "Manage data in Backtest Lab"}
              </a>
            </div>
          </section>
        </>}
      </div>
    </div>
  );
}
