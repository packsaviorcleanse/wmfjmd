// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/components/RunProvenance.tsx —— 一发运行的出处证据（missing-UI W3）。
//
// 两件此前只躺在落库 JSON 里、屏幕上一个字都没有的事实，做成两个可复用的小件：
//   ReplayBadge     summary.replay —— 这一发的 LLM 调用有多少命中录制、多少是真调
//   AssetManifestRow report.asset_manifest —— 编译期磁盘上那批节点资产的 sha256
//
// 两者共享同一条纪律：**缺席就什么都不渲染**。后端在没有计数器时整键省略录制账、
// 在图内无资产声明时给空表——把这两种缺席画成"0 命中 0 实调"或一个空指纹框，等于
// 凭空发明一条证据。honest empty 在这里的正确形态是"没有这一行"。
import { useState } from "react";
import { assetManifestEntries, replayCountsOf, shortSha } from "../lib/eval";
import { useLang } from "../lib/i18n";

/**
 * 录制账徽章。`summary` 直接收 report.summary（形状由 replayCountsOf 把关）。
 * 文案："回放 N 命中 / M 实调" · "replay N cached / M live"。
 */
export function ReplayBadge({ summary }: { summary: unknown }) {
  const { t } = useLang();
  const counts = replayCountsOf(summary);
  if (!counts) return null;                 // 没有账 ≠ 空账——不渲染
  return (
    <span data-testid="replay-badge" title={t("replayBadgeHint")}
          className="rounded border border-loom-violet/35 bg-loom-violet/10 px-1.5 py-0.5
                     font-mono text-xs text-loom-violet">
      {t("replayLabel")} {counts.cache_hits} {t("replayCachedWord")}
      {" / "}
      {counts.cache_misses} {t("replayLiveWord")}
    </span>
  );
}

/**
 * 资产指纹行（默认折叠）。`manifest` 收 report.asset_manifest。
 *
 * 短码只给 8 位——够人眼比对两份报告是不是同一批字节，全串挂在 title 上供核对。
 * 指纹表为空/缺席 → 整行不渲染（见文件头注释）。
 */
export function AssetManifestRow({ manifest }: { manifest: unknown }) {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  const entries = assetManifestEntries(manifest);
  if (!entries.length) return null;
  return (
    <div className="panel p-2 space-y-1" data-testid="asset-manifest">
      <div className="flex flex-wrap items-center gap-2">
        <div className="hud-label text-eyebrow text-loom-violet">{t("provenance")}</div>
        <span className="font-mono text-xs text-slate-500">{entries.length}</span>
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
                data-testid="asset-manifest-toggle"
                className="ml-auto rounded border border-edge bg-bg/40 px-2 py-0.5
                           text-xs font-semibold text-slate-300 hover:text-slate-100">
          {open ? t("collapse") : t("expand")}
        </button>
      </div>
      {/* 审计 B（backend 半边已落地，compiler.py 的 CompileResult.asset_manifest 注释）：
          这份指纹取的是**编译那一刻磁盘上**声明文件的字节，不是这次 run 真正读到的字节。
          两处逃逸口都在代码里：(a) 本服务进程首次加载之后才被改动的 prompt/知识文件——
          节点侧是进程级 lru_cache，会继续吐旧字节，而清单已经记下新指纹；(b) 节点填了
          persona/stage1/stage2_prompt 参数时，被指纹的那个文件对这次 run 一个字节都没
          贡献。既有那句 provenanceHint 只说了"编译时磁盘上"，没说"≠ 决策读到的"——出处
          证据自己的作用域必须写在它旁边，否则它就在替一个它证明不了的结论背书。 */}
      {!open && <div className="text-xs leading-snug text-slate-500">{t("provenanceHint")}</div>}
      <div className="text-xs leading-snug text-loom-amber" data-testid="asset-manifest-scope"
           title={t("provenanceScopeNote")}>
        {t("provenanceScopeNote")}
      </div>
      {open && (
        <div className="space-y-0.5">
          {entries.map((e) => (
            <div key={e.path} data-testid="asset-manifest-entry"
                 className="flex items-center gap-2 font-mono text-xs">
              <span className="truncate text-slate-400" title={e.path}>{e.path}</span>
              <span className="ml-auto shrink-0 text-loom-violet" title={e.sha}>
                {shortSha(e.sha)}
              </span>
            </div>))}
        </div>)}
    </div>
  );
}
