/*
THESIS: AlphaLoom is a clearinghouse proof desk, not a neon trading dashboard.
OWN-WORLD: Dark logo rail, ledger-white work plane, ruled evidence sheets, confirmation blue, rare risk stamps.
STORY: Choose a work area, understand the current Agent state, then open the exact proof behind it.
FIRST VIEWPORT: Fixed brand rail; compact run/mode header; one dominant route workspace; Paper-live boundary always visible.
FORM: Shared application shell for the five user-approved route concepts; route briefs remain the implementation authority.
*/
import { lazy, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { getStatus, setRuntimeMode, type RuntimeMode, type RuntimeStatus } from "./lib/api";
import { useLang } from "./lib/i18n";
import { RuntimeModeContext } from "./lib/runtimeModeContext";
import GraphPassport from "./components/GraphPassport";
import GraphSpine from "./components/GraphSpine";

const Studio = lazy(() => import("./pages/Studio"));
const LiveDesk = lazy(() => import("./pages/LiveDesk"));
const Backtest = lazy(() => import("./pages/Backtest"));
const Terminal = lazy(() => import("./pages/Terminal"));
const Eval = lazy(() => import("./pages/Eval"));
const Setup = lazy(() => import("./pages/Setup"));

const DEFAULT_ROUTE = "#/live";

const MODE_STYLE = {
  offline: { color: "#147A68", dot: "#147A68" },  // verified recorded replay
  live: { color: "#8A6200", dot: "#8A6200" },     // real quota in flight
  none: { color: "#5E6B82", dot: "#5E6B82" },     // nothing wired up
} as const;

const MODE_LABEL = {
  offline: { zh: "离线", en: "Offline" },
  live: { zh: "实时", en: "Live" },
  none: { zh: "无LLM", en: "No LLM" },
} as const;

const MODE_STATUS_LABEL = {
  offline: { zh: "离线回放", en: "Offline Replay" },
  live: { zh: "LLM 在线", en: "LLM Online" },
  none: { zh: "LLM 未连接", en: "LLM Missing" },
} as const;

const MODE_STATUS_SUBLABEL = {
  // 审计 W2 复审：zh 侧此前照抄英文 "Ready"——就绪副标同样要本地化；en 逐字不变。
  offline: { zh: "就绪", en: "Ready" },
  live: { zh: "就绪", en: "Ready" },
  none: { zh: "需要配置", en: "Setup needed" },
} as const;

const LIVE_REACHABILITY_COPY = {
  unchecked: {
    zh: { label: "LLM 已配置", detail: "尚未验证可达性" },
    en: { label: "LLM Configured", detail: "Reachability not yet verified" },
  },
  checking: {
    zh: { label: "LLM 正在检查", detail: "正在等待真实端点响应" },
    en: { label: "Checking LLM", detail: "Waiting for a real endpoint response" },
  },
  reachable: {
    zh: { label: "LLM 可达", detail: "最近一次真实调用成功" },
    en: { label: "LLM Reachable", detail: "Last real call succeeded" },
  },
  degraded: {
    zh: { label: "LLM 不可达", detail: "最近一次真实调用失败" },
    en: { label: "LLM Unreachable", detail: "Last real call failed" },
  },
} as const;

const RUNTIME_MODES: RuntimeMode[] = ["offline", "live", "none"];
const DEFAULT_RUNTIME_MODE: RuntimeMode = "live";
const RUNTIME_MODE_PREFERENCE_KEY = "alphaloom.runtime-mode";

function preferredRuntimeMode(): RuntimeMode {
  try {
    const stored = localStorage.getItem(RUNTIME_MODE_PREFERENCE_KEY);
    return RUNTIME_MODES.includes(stored as RuntimeMode)
      ? stored as RuntimeMode
      : DEFAULT_RUNTIME_MODE;
  } catch {
    return DEFAULT_RUNTIME_MODE;
  }
}

function rememberRuntimeMode(mode: RuntimeMode): void {
  try { localStorage.setItem(RUNTIME_MODE_PREFERENCE_KEY, mode); }
  catch { /* Storage may be unavailable; the active backend mode still remains truthful. */ }
}

type NavKind = "live" | "studio" | "backtest" | "terminal" | "eval" | "setup";
type RouteKind = NavKind | "not-found";

function routeKindOf(hash: string): RouteKind {
  const path = hash.split("?", 1)[0].replace(/\/+$/, "") || DEFAULT_ROUTE;
  switch (path) {
    case "#/live": return "live";
    case "#/studio": return "studio";
    case "#/backtest": return "backtest";
    case "#/terminal": return "terminal";
    case "#/eval": return "eval";
    case "#/setup": return "setup";
    default: return "not-found";
  }
}

function runContextOf(hash: string): string | null {
  const value = new URLSearchParams(hash.split("?")[1] ?? "").get("run");
  return value?.trim() || null;
}

function NavIcon({ kind }: { kind: NavKind }) {
  const paths: Record<NavKind, ReactNode> = {
    live: <><path d="M5 18V8l7-4 7 4v10"/><path d="M8 14h2l1.5-3 2 5 1.5-2H18"/></>,
    studio: <><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="9" y="14" width="6" height="6" rx="1"/><path d="M7 10v2h10v-2M12 12v2"/></>,
    backtest: <><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M7 15l3-3 2 2 4-5 2 2"/></>,
    terminal: <><path d="M5 4h14v16H5z"/><path d="M8 9l2 2-2 2M12 15h4"/></>,
    eval: <><path d="M6 3h12v18H6z"/><path d="M9 8h6M9 12h3M9 16h6"/><path d="M14 12l1 1 2-3"/></>,
    setup: <><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-4V21a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 3 14H2.8v-4H3a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6v-.2h4V3a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v4H21a1.7 1.7 0 0 0-1.6 1Z"/></>,
  };
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
         strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {paths[kind]}
    </svg>
  );
}

function modeErrorMessage(err: unknown): string {
  const body = (err as { body?: string }).body;
  let message = (err as Error).message;
  if (!body) return message;
  try {
    const parsed = JSON.parse(body) as { detail?: string };
    return parsed.detail || message;
  } catch {
    return body;
  }
}

export default function App() {
  const { t, lang, setLang } = useLang();
  const [route, setRoute] = useState(location.hash || DEFAULT_ROUTE);
  const [llmMode, setLlmMode] = useState<RuntimeMode | null>(null);
  // undefined = 还不知道（启动期/后端不可达/旧后端无此字段）；null = 后端说没有模型。
  const [copilotModel, setCopilotModel] = useState<string | null | undefined>(undefined);
  // missing-UI W2：/api/status 一直带着 model（当前实际在服务的模型 id），头部却只
  // 举着一句"就绪"——切到实时模式后，屏幕上没有任何地方说得出跑的是哪个模型。
  // 与 copilotModel 同来源、同寿命：undefined=还不知道，null=后端说没有。
  const [model, setModel] = useState<string | null | undefined>(undefined);
  const [llmReachability, setLlmReachability] = useState<RuntimeStatus["llm_reachability"]>(undefined);
  const [modeBusy, setModeBusy] = useState<RuntimeMode | null>(null);
  const [modeError, setModeError] = useState<string | null>(null);

  // 审计 W2：文档语言属性跟随界面语言（index.html 的 lang="zh" 只是首帧占位）——
  // 读屏的选音与浏览器翻译启发式读的是 document.documentElement.lang，EN 界面
  // 不该顶着中文文档语言。App 是语言状态的宿主，挂载即同步、切换即同步。
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);

  const applyRuntimeStatus = useCallback((s: RuntimeStatus) => {
    setLlmMode(s.llm_mode);
    setCopilotModel(s.copilot_model);
    setModel(s.model);
    setLlmReachability(s.llm_reachability);
  }, []);

  const refreshMode = useCallback(() => {
    getStatus()
      .then(applyRuntimeStatus)
      .catch(() => { setLlmMode(null); setCopilotModel(undefined); setModel(undefined); setLlmReachability(undefined); });
  }, [applyRuntimeStatus]);

  // 首次进入默认实时，但不把“默认”误做成“强制”：用户明确选过离线/无 LLM 后，
  // 刷新会尊重那次选择。只有没有偏好时才以 live 为目标；若实时凭证缺失，则保留
  // 后端实际模式并把原因画在切换器旁，不会把 none/offline 假报成在线。
  const initializeMode = useCallback(() => {
    setModeError(null);
    getStatus()
      .then(async (status) => {
        const preferred = preferredRuntimeMode();
        if (status.llm_mode === preferred) {
          applyRuntimeStatus(status);
          return;
        }
        try {
          applyRuntimeStatus(await setRuntimeMode(preferred));
        } catch (err) {
          applyRuntimeStatus(status);
          setModeError(modeErrorMessage(err));
        }
      })
      .catch(() => { setLlmMode(null); setCopilotModel(undefined); setModel(undefined); setLlmReachability(undefined); });
  }, [applyRuntimeStatus]);

  useEffect(() => {
    const f = () => setRoute(location.hash || DEFAULT_ROUTE);
    addEventListener("hashchange", f);
    initializeMode();
    return () => removeEventListener("hashchange", f);
  }, [initializeMode]);

  // Provider reachability changes after real Agent/Copilot calls, not merely
  // after a mode switch. Poll the cheap local status snapshot so the header
  // moves from Configured -> Reachable/Unreachable without another reload.
  useEffect(() => {
    if (llmMode !== "live") return;
    const timer = window.setInterval(refreshMode, 15_000);
    return () => window.clearInterval(timer);
  }, [llmMode, refreshMode]);

  const switchRuntimeMode = async (mode: RuntimeMode) => {
    setModeError(null);
    if (modeBusy || mode === llmMode) return;
    setModeBusy(mode);
    try {
      const next = await setRuntimeMode(mode);
      // 切换响应本身就带新模式下的 copilot_model——顺手收下，别让消费方再自拉一次
      // /api/status（那一拉就是徽章陈旧窗口的来源）。
      applyRuntimeStatus(next);
      rememberRuntimeMode(next.llm_mode);
    } catch (err) {
      setModeError(modeErrorMessage(err));
      refreshMode();
    } finally {
      setModeBusy(null);
    }
  };

  // 运行模式下发（Round 2 审计 major）：App 是切换器的唯一宿主，切完它手里就是
  // 后端刚生效的模式——通过 context 广播给已挂载页面（LiveDesk 徽章/启动前检查、
  // Copilot 模型出处徽章），而不是让每页 mount 时 getStatus 一次然后永远陈旧。
  const runtimeModeValue = useMemo(
    () => ({ llmMode, copilotModel, refresh: refreshMode }),
    [llmMode, copilotModel, refreshMode]);

  const routeKind = useMemo(() => routeKindOf(route), [route]);
  const runContext = useMemo(() => runContextOf(route), [route]);

  const routeMeta = useMemo(() => {
    if (routeKind === "studio")
      return { title: lang === "zh" ? "蓝图工坊" : "Blueprint Studio", subtitle: lang === "zh" ? "设计可追责的 Agent 协议" : "Design accountable Agent protocols" };
    if (routeKind === "backtest")
      return { title: lang === "zh" ? "回测实验室" : "Backtest Lab", subtitle: lang === "zh" ? "声明、回放与对照实验" : "Declare, replay, and compare experiments" };
    if (routeKind === "terminal")
      return { title: lang === "zh" ? "证据台" : "Evidence", subtitle: lang === "zh" ? "决策回放与证据审计" : "Decision replay and evidence audit" };
    if (routeKind === "eval")
      return { title: lang === "zh" ? "评估实验室" : "Eval Lab", subtitle: lang === "zh" ? "可信结论与可复现性" : "Trust verdicts and reproducibility" };
    if (routeKind === "setup")
      return { title: lang === "zh" ? "连接与设置" : "Connections", subtitle: lang === "zh" ? "运行环境检查" : "Runtime and evidence readiness" };
    if (routeKind === "not-found")
      return { title: "AlphaLoom", subtitle: lang === "zh" ? "工作区不存在" : "Workspace not found" };
    return { title: lang === "zh" ? "Agent 座舱" : "Agent Desk", subtitle: lang === "zh" ? "Paper-live 观察与控制" : "Paper-live observation and control" };
  }, [lang, routeKind]);

  const liveReachabilityState = llmReachability?.state === "checking"
    || llmReachability?.state === "reachable" || llmReachability?.state === "degraded"
    ? llmReachability.state : "unchecked";
  const liveReachabilityCopy = LIVE_REACHABILITY_COPY[liveReachabilityState][lang];
  const runtimeStatusLabel = llmMode === "live"
    ? liveReachabilityCopy.label : llmMode ? MODE_STATUS_LABEL[llmMode][lang] : "";
  const runtimeStatusDetail = llmMode === "live"
    ? liveReachabilityCopy.detail : llmMode ? MODE_STATUS_SUBLABEL[llmMode][lang] : "";
  const runtimeDot = llmMode === "live"
    ? ({ unchecked: "#8A6200", checking: "#145CE6", reachable: "#147A68", degraded: "#C7353D" } as const)[liveReachabilityState]
    : llmMode ? MODE_STYLE[llmMode].dot : "#5E6B82";

  const contextualHref = (h: string) => {
    if (!runContext || (h !== "#/terminal" && h !== "#/eval")) return h;
    return `${h}?run=${encodeURIComponent(runContext)}`;
  };

  const navItem = (h: string, label: string, kind: NavKind) => {
    const active = routeKind === kind;
    return (
      <a href={contextualHref(h)}
         aria-label={label}
         aria-current={active ? "page" : undefined}
         className={`al-nav-item ${active ? "is-active" : ""}`}>
        <span className="al-nav-icon"><NavIcon kind={kind} /></span>
        <span className="al-nav-label">{label}</span>
      </a>
    );
  };

  return (
    <RuntimeModeContext.Provider value={runtimeModeValue}>
    <div className="al-app-shell">
      <aside className="al-brand-rail">
        <a href="#/live" className="al-brand" aria-label="AlphaLoom">
          <img src="/alphaloom-logo-primary.png" alt="" width={320} height={320} />
          <span>Alpha<span>Loom</span></span>
        </a>
        <nav className="al-primary-nav" aria-label={lang === "zh" ? "主要工作区" : "Primary workspaces"}>
          {navItem("#/live", t("liveDesk"), "live")}
          {navItem("#/studio", t("studio"), "studio")}
          {navItem("#/backtest", t("backtestLab"), "backtest")}
          {navItem("#/eval", t("evalLab"), "eval")}
          {navItem("#/terminal", t("evidence"), "terminal")}
        </nav>
        <nav className="al-secondary-nav" aria-label={lang === "zh" ? "连接与设置" : "Connections and settings"}>
          <a href="#/setup"
             aria-label={lang === "zh" ? "连接与设置" : "Connections"}
             aria-current={routeKind === "setup" ? "page" : undefined}
             className={`al-nav-item al-setup-nav ${routeKind === "setup" ? "is-active" : ""}`}>
            <span className="al-nav-icon"><NavIcon kind="setup" /></span>
            <span className="al-nav-label">{lang === "zh" ? "连接与设置" : "Connections"}</span>
          </a>
        </nav>
        <div className="al-rail-boundary">
          <span className="live-dot" />
          <strong>Paper-live</strong>
          <span>{lang === "zh" ? "仅模拟，不向交易所下单" : "Simulation only · no exchange orders"}</span>
        </div>
        <div className="al-rail-disclaimer">
          {lang === "zh" ? "不构成投资建议" : "Not investment advice"}
        </div>
      </aside>

      <div className="al-workspace-shell">
      <header className="al-workspace-header">
        <div className="al-route-title">
          <h1>{routeMeta.title}</h1>
          <span>/</span>
          <span>{routeMeta.subtitle}</span>
        </div>
        <div className="al-boundary-copy">
          {lang === "zh" ? "Paper-live · 不向交易所提交订单" : "Paper-live · no exchange orders"}
        </div>
        <div className="ml-auto flex min-w-0 items-center gap-3">
          {llmMode && (
            <div className="hidden min-w-0 items-center gap-2 md:flex"
                 aria-label={lang === "zh" ? "运行模式" : "Runtime mode"}>
              {/* missing-UI W2：三态诚实原样保留，只把副标从"就绪"扩成"就绪 · <模型>"
                  ——后端说得出模型时才加（none 模式的"需要配置"不动，它本来就没有
                  模型可报）。copilot 用的是另一个模型时挂进 title，不去挤这一行。 */}
              <div className="al-runtime-status"
                   title={[
                     copilotModel && copilotModel !== model ? `${t("copilotModel")}: ${copilotModel}` : null,
                     llmMode === "live" && llmReachability?.error_type
                       ? `${lang === "zh" ? "最近错误" : "Last error"}: ${llmReachability.error_type}` : null,
                   ].filter(Boolean).join(" · ") || undefined}>
                <span className="live-dot" style={{ background: runtimeDot }} />
                <div className="leading-tight">
                  <div className="font-display text-eyebrow font-semibold tracking-wide"
                       style={{ color: runtimeDot }}>
                    {runtimeStatusLabel}
                  </div>
                  <div className="font-mono text-eyebrow text-muted">
                    {llmMode === "none" ? (
                      <a href="#/setup" className="text-loom-blue hover:underline">
                        {runtimeStatusDetail}
                      </a>
                    ) : runtimeStatusDetail}
                    {llmMode !== "none" && model ? ` · ${model}` : ""}
                  </div>
                </div>
              </div>
              <div className="al-segmented-control">
                {RUNTIME_MODES.map((mode) => {
                  const active = llmMode === mode;
                  return (
                    <button key={mode}
                            type="button"
                            aria-pressed={active}
                            disabled={modeBusy !== null}
                            title={mode === "live" ? t("liveModeTip") : undefined}
                            onClick={() => void switchRuntimeMode(mode)}
                            className={`min-w-[58px] rounded-sm px-2 py-1 text-eyebrow font-semibold transition-colors ${
                              active
                                ? "bg-raised text-loom-blue"
                                : "text-muted hover:text-bone disabled:opacity-50"
                            }`}
                            style={active ? { color: MODE_STYLE[mode].color } : undefined}>
                      {MODE_LABEL[mode][lang]}
                    </button>
                  );
                })}
              </div>
              {/* 审计 W3：此前 hidden xl:block——切换按钮 md 起可见（外层容器
                  hidden md:flex），错误行却要 1280px 才画，768–1279px 的失败切换
                  （如 live 缺 LLM_* 凭证的 422）完全无声。md~xl 之间给紧凑截断行
                  （全文进 title），xl 以上保持原来的宽度。头部布局不动。 */}
              {modeError && (
                <span className="block max-w-[160px] truncate text-xs text-loom-red xl:max-w-[520px]"
                      title={modeError}>
                  {modeError}
                </span>
              )}
            </div>
          )}
          <div className="al-segmented-control"
               aria-label={t("language")}>
            {(["zh", "en"] as const).map((l) => (
              <button key={l}
                      type="button"
                      aria-pressed={lang === l}
                      onClick={() => setLang(l)}
                      className={`min-w-9 rounded-sm px-2 py-1 text-eyebrow font-semibold transition-colors ${
                        lang === l
                          ? "bg-raised text-loom-blue"
                          : "text-muted hover:text-bone"
                      }`}>
                {l === "zh" ? "中文" : "EN"}
              </button>
            ))}
          </div>
        </div>
      </header>
      <GraphPassport hidden={routeKind === "setup" || routeKind === "not-found"} />
      <GraphSpine hidden={routeKind === "setup" || routeKind === "not-found"} />
      <main className="al-route-stage">
        <Suspense fallback={
          <div className="p-8 hud-label text-slate-500 animate-pulse">{t("loadingApp")}</div>}>
          {routeKind === "eval" ? <Eval />
            : routeKind === "setup" ? <Setup />
            : routeKind === "backtest" ? <Backtest />
            : routeKind === "live" ? <LiveDesk />
            : routeKind === "terminal" ? <Terminal />
            : routeKind === "studio" ? <Studio />
            : (
              <section className="grid h-full place-items-center p-8 text-center">
                <div className="panel max-w-lg p-8">
                  <div className="hud-label text-loom-amber">404 / {lang === "zh" ? "未知工作区" : "Unknown workspace"}</div>
                  <h2 className="mt-3 text-xl font-semibold text-slate-100">
                    {lang === "zh" ? "这个页面不属于 AlphaLoom 工作台" : "This page is not an AlphaLoom workspace"}
                  </h2>
                  <p className="mt-2 text-sm leading-relaxed text-slate-400">
                    {lang === "zh"
                      ? "链接可能已过期。返回 Agent Desk，不会启动 Agent，也不会提交任何订单。"
                      : "The link may be stale. Return to Agent Desk; this will not start an Agent or submit any order."}
                  </p>
                  <a className="mt-5 inline-flex rounded border border-loom-blue/50 bg-loom-blue/15 px-4 py-2 text-sm font-semibold text-loom-blue"
                     href="#/live">
                    {lang === "zh" ? "返回 Agent Desk" : "Return to Agent Desk"}
                  </a>
                </div>
              </section>
            )}
        </Suspense>
      </main>
      <footer className="al-workspace-footer">
        <span>{lang === "zh" ? "所有结果均为模拟" : "All outcomes are simulated"}</span>
        <span>{lang === "zh" ? "关键结论必须附带可回放证据" : "Consequential conclusions require replayable evidence"}</span>
      </footer>
      </div>
    </div>
    </RuntimeModeContext.Provider>
  );
}
