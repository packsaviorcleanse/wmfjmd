// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import { useMemo, useState } from "react";
import { statusChipClass } from "../lib/backtestHistory";
import { useLang } from "../lib/i18n";

export type RunPickerItem = {
  run_id: string;
  blueprint_id?: string;
  status?: string;
  // —— missing-UI W3（T2）：列表行本来就带这两个键（runs_store.list 的 SELECT：
  // run_id / blueprint_id / params_json / status / error / created_ms / label），
  // 但选择器此前只用了三个。107+ 行的库里，"哪一发是我刚才那一发"全靠这两样。
  /** 用户/系统给这条 run 的备注（消融臂落库时写 "ablation:<arm>"）。 */
  label?: string | null;
  /** 落库时间（毫秒）。缺席（旧行）→ 如实留白，不编一个时间。 */
  created_ms?: number | null;
};

type Props = {
  runs: RunPickerItem[];
  selectedId: string | null;
  label: string;
  onSelect: (runId: string) => void;
};

function shortRunId(runId: string): string {
  return `...${runId.slice(-6)}`;
}

/** 落库时间 → `YYYY-MM-DD HH:MM`（UTC，与教训行/库存行同口径）。非有限数 → null。 */
function runTime(ms: unknown): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

/**
 * 一行能被筛到的全部文本：id / 蓝图 / 备注。**状态不进筛选串**——"completed" 这种
 * 高频词会让任何一个含 c-o-m 的输入把半个库捞回来；状态该由眼睛在行上读，不该
 * 混进模糊匹配。
 */
function runFilterHaystack(run: RunPickerItem): string {
  return [run.run_id, run.blueprint_id ?? "", run.label ?? ""].join(" ").toLowerCase();
}

/** 大小写不敏感的子串筛选；空串（含全空白）= 不筛，原样返回。 */
function filterRunItems<T extends RunPickerItem>(runs: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...runs];
  return runs.filter((run) => runFilterHaystack(run).includes(q));
}

function optionLabel(run: RunPickerItem, unknownWord: string): string {
  const parts = [shortRunId(run.run_id), run.blueprint_id ?? unknownWord,
                 run.status ?? unknownWord];
  // 备注与日期是**增列**：既有三段逐字不变（回归锁），有才追加。
  if (run.label) parts.push(run.label);
  const time = runTime(run.created_ms);
  if (time) parts.push(time);
  return parts.join(" · ");
}

export default function RunPicker({ runs, selectedId, label, onSelect }: Props) {
  const { t } = useLang();
  const [query, setQuery] = useState("");
  const selected = runs.find((run) => run.run_id === selectedId) ?? runs[0];
  const status = selected?.status ?? "unknown";
  // 状态词表唯一来源：backtestHistory.ts 的 STATUS_CLASS（含 stopped/paused/
  // interrupted）——历史轨与单选器视觉一致，操作员主动 stop 不落 unknown 灰。
  const statusClass = statusChipClass(selected?.status);

  // 选中项**永远在选项里**（哪怕它被当前筛选条件筛掉了）：<select> 的 value 找不到
  // 对应 option 时浏览器会显示空白 —— 那是选择器在谎报"什么都没选中"。筛掉的选中项
  // 补回列表首位，用户仍看得见自己正在看哪一发。
  const options = useMemo(() => {
    const filtered = filterRunItems(runs, query);
    if (selected && !filtered.some((r) => r.run_id === selected.run_id)) {
      return [selected, ...filtered];
    }
    return filtered;
  }, [runs, query, selected]);
  const filtering = query.trim().length > 0;
  const matched = filterRunItems(runs, query).length;

  return (
    <section className="panel px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-[92px]">
          <div className="hud-label">{label}</div>
          <div className="font-mono text-xs text-slate-500">
            {/* 未筛选时逐字保持既往（"N 个运行"）；筛选中如实给"命中/总数"。 */}
            {filtering ? `${matched}/${runs.length}` : runs.length} {t("runsUnit")}
          </div>
        </div>
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("filterRuns")}
          aria-label={t("filterRuns")}
          data-testid="run-filter"
          className="min-w-[180px] rounded border border-edge bg-bg px-2 py-1 font-mono text-xs text-slate-100"
        />
        <select
          aria-label={label}
          className="min-w-[260px] flex-1 rounded border border-edge bg-bg px-2 py-1.5 font-mono text-xs text-slate-100"
          value={selected?.run_id ?? ""}
          onChange={(event) => onSelect(event.target.value)}
        >
          {options.map((run) => (
            <option key={run.run_id} value={run.run_id}>
              {optionLabel(run, t("unknown"))}
            </option>
          ))}
        </select>
        {selected && (
          <div className="min-w-0 rounded border border-edge/70 bg-bg/35 px-2 py-1">
            <div className="max-w-[320px] truncate text-xs font-semibold text-slate-100">
              {selected.blueprint_id ?? t("unknownBlueprint")}
            </div>
            <div className="mt-1 flex items-center gap-2 flex-wrap">
              <span className={`rounded border px-1.5 py-0.5 font-mono text-xs ${statusClass}`}>
                {status}
              </span>
              <span className="font-mono text-xs text-slate-500">{shortRunId(selected.run_id)}</span>
              {runTime(selected.created_ms) && (
                <span data-testid="run-picker-time" className="font-mono text-xs text-slate-500">
                  {runTime(selected.created_ms)}
                </span>)}
              {selected.label && (
                <span data-testid="run-picker-label"
                      className="truncate font-mono text-xs text-loom-violet">
                  {t("runLabelWord")} {selected.label}
                </span>)}
            </div>
          </div>
        )}
      </div>
      {/* 筛到零行：如实说"无匹配"，而不是让人对着一个只剩选中项的下拉发愣。 */}
      {filtering && matched === 0 && (
        <div data-testid="run-filter-empty" className="mt-1 text-xs text-loom-amber">
          {t("filterNoMatch")}
        </div>)}
    </section>
  );
}
