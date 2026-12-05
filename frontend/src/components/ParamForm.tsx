// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/ParamForm.tsx
import { useMemo, useState } from "react";
import { localize, type NodeDef, type ParamSpecJSON } from "../lib/loom";
import { useLang, type LangKey } from "../lib/i18n";

function coerce(spec: ParamSpecJSON, raw: string): unknown {
  if (spec.type === "int") return raw === "" ? "" : parseInt(raw, 10);
  if (spec.type === "float") return raw === "" ? "" : parseFloat(raw);
  return raw;
}

// 校验消息走词典（审计 W2）：t 从组件传入——min/max 的 "≥ / ≤ 数字" 是符号，语言中立。
function errorFor(
  spec: ParamSpecJSON, v: unknown, t: (k: LangKey) => string,
): string | null {
  if (spec.required && (v === undefined || v === "")) return t("paramRequired");
  if (v === undefined || v === "") return null;
  if ((spec.type === "int" || spec.type === "float") && typeof v === "number") {
    if (Number.isNaN(v)) return t("paramNotANumber");
    if (spec.min != null && v < spec.min) return `≥ ${spec.min}`;
    if (spec.max != null && v > spec.max) return `≤ ${spec.max}`;
  }
  if (spec.choices.length && !spec.choices.some((c) => c.value === v)) return t("paramInvalidChoice");
  return null;
}

export default function ParamForm({ def, params, onChange }: {
  def: NodeDef;
  params: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const { t, lang } = useLang();
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState("");
  // In-flight text for number fields, so a partial entry like "1." or "-" is
  // preserved for display instead of being snapped by numeric coercion.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const entries = useMemo(() => Object.entries(def.params), [def.params]);
  const basic = entries.filter(([, s]) => !s.advanced);
  const advanced = entries.filter(([, s]) => s.advanced);

  const set = (name: string, value: unknown) => onChange({ ...params, [name]: value });
  const clearDraft = (name: string) => setDrafts((d) => {
    if (!(name in d)) return d;
    const next = { ...d };
    delete next[name];
    return next;
  });

  const field = (name: string, spec: ParamSpecJSON) => {
    const value = params[name] ?? spec.default ?? "";
    const err = errorFor(spec, params[name] ?? spec.default, t);
    const id = `pf-${name}`;
    const label = localize(spec.label, lang, name);
    // 裁定 E·id19（option B）：这个字段的值是**作者写的**，还是从节点注册表默认继承的？
    // 判据是键在不在 params 里（`?? spec.default` 的那一半），不是值等不等于默认——
    // 作者显式把 period 设成 20（恰好等于默认）是一次真实的作者行为，必须算作 authored。
    //
    // 为什么这件事必须上屏：addNode 播的是 `params: {}`（Studio），flowToLoom 原样导出
    // （loom.ts），真正的合并发生在后端 registry.create_instance 的实例化那一刻。所以
    // 一个填得满满当当的表单里，那些从没被点过的字段在 .loom 里**一个字都没有**——
    // 注册表默认一改，每一张没碰过该字段的存档蓝图都被静默重新参数化了。此前表单把
    // 继承值和作者值画得一模一样，等于替作者认领了一份他没签过的字。
    //
    // 只改**呈现**：不写文件格式、不materialise默认（那是被否掉的 option A）。第一次
    // 编辑经 set() 把键写进 params，inherited 自然变 false——"首次编辑即晋升"不需要
    // 额外的一行代码，它就是这个判据的推论。
    const inherited = !(name in params);
    // 继承值走静音：值本身照旧可读（它确实是即将生效的那个数），但不许长成一个
    // "已确认"的样子。作者值一字不改（回归锁）。
    const muted = inherited ? " text-slate-500 border-edge/50 italic" : "";
    return (
      <div key={name} className="mb-2">
        <label htmlFor={id} className="hud-label block mb-1">
          {label}{spec.unit ? ` (${spec.unit})` : ""}
          {inherited && (
            <span data-testid={`param-inherited-${name}`} title={t("paramInheritedHint")}
                  className="ml-1.5 rounded bg-edge/50 px-1 py-0.5 text-xs font-normal
                             not-italic text-slate-400">
              {t("paramInherited")}
            </span>)}
        </label>
        {spec.widget === "toggle" ? (
          <input id={id} type="checkbox" checked={!!value}
                 onChange={(e) => set(name, e.target.checked)} />
        ) : spec.widget === "select" ? (
          <select id={id} value={String(value)} onChange={(e) => set(name, e.target.value)}
                  className={`w-full rounded border border-edge bg-bg/30 px-2 py-1 text-xs${muted}`}>
            {spec.choices.map((c) => (
              <option key={c.value} value={c.value}>{localize(c.label, lang, c.value)}</option>
            ))}
          </select>
        ) : spec.widget === "textarea" ? (
          <textarea id={id} value={String(value)} rows={3}
                    onChange={(e) => set(name, e.target.value)}
                    className={`w-full rounded border border-edge bg-bg/30 px-2 py-1 font-mono text-xs${muted}`} />
        ) : spec.widget === "number" ? (
          // Rendered as text (not type=number) so an in-progress value such as
          // "1." or "-" is not sanitized to "" by the number-input value rules.
          <input id={id} type="text" inputMode={spec.type === "int" ? "numeric" : "decimal"}
                 value={name in drafts ? drafts[name] : String(value)}
                 onChange={(e) => {
                   const raw = e.target.value;
                   setDrafts((d) => ({ ...d, [name]: raw }));
                   const next = coerce(spec, raw);
                   if (raw === "" || (typeof next === "number" && Number.isFinite(next))) set(name, next);
                 }}
                 onBlur={() => clearDraft(name)}
                 className={`w-full rounded border border-edge bg-bg/30 px-2 py-1 text-xs${muted}`} />
        ) : (
          <input id={id} type="text"
                 value={String(value)}
                 onChange={(e) => set(name, e.target.value)}
                 className={`w-full rounded border border-edge bg-bg/30 px-2 py-1 text-xs${muted}`} />
        )}
        {spec.help ? <div className="mt-0.5 text-xs text-slate-500">{localize(spec.help, lang, "")}</div> : null}
        {err ? <div className="mt-0.5 text-xs text-loom-red">{err}</div> : null}
      </div>
    );
  };

  if (rawMode) {
    return (
      <div>
        <button type="button" className="mb-2 text-xs underline" onClick={() => setRawMode(false)}>{t("backToForm")}</button>
        <textarea className="w-full h-40 rounded border border-edge bg-bg/30 p-2 font-mono text-xs"
                  value={rawText}
                  onChange={(e) => setRawText(e.target.value)} />
        {/* 审计（studio）：此前唯一的关卡是 JSON.parse 的 try/catch——**语法**没错就放行。
            于是 null 会被写进 node.data.params，回到表单视图第一句 params[name] 就抛
            （全站无错误边界 → 白屏，未保存的画布全丢）；数组/标量不抛，但下一次改任何
            一个字段时 {...params} 会把它摊成 {0:…} 之类的索引垃圾，导出后编译器报一句
            "unknown param '0'"——一个用户从没敲过的参数名。params 只可能是对象，这不是
            产品判断；值级校验仍归后端 validate_params，逃生舱照旧不做 schema 检查。 */}
        <button type="button" className="mt-2 rounded bg-loom-blue/20 px-2 py-1 text-xs"
                onClick={() => {
                  let parsed: unknown;
                  try { parsed = JSON.parse(rawText || "{}"); }
                  catch { alert(t("badJson")); return; }
                  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
                    alert(t("paramsMustBeObject"));
                    return;
                  }
                  onChange(parsed as Record<string, unknown>);
                  setRawMode(false);
                }}>
          {t("applyJson")}
        </button>
      </div>
    );
  }

  return (
    <div>
      {basic.map(([n, s]) => field(n, s))}
      {advanced.length ? (
        <details className="mt-2">
          <summary className="hud-label cursor-pointer">{t("advancedParams")}</summary>
          <div className="mt-2">{advanced.map(([n, s]) => field(n, s))}</div>
        </details>
      ) : null}
      <button type="button" className="mt-3 text-xs text-slate-500 underline"
              onClick={() => { setRawText(JSON.stringify(params, null, 2)); setRawMode(true); }}>{t("rawJson")}</button>
    </div>
  );
}
