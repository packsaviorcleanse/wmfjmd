// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteBlueprint, deleteCustomNode, deleteMarketDataset, deleteRun, errorCodeOf,
         fetchLiveCandles, fetchMarketData, getCandles, getMarketCatalog, getRecordingsSummary,
         importMarketData, isNetworkError, labelRun, listMarketDatasets, pruneRuns,
         stopLive } from "../api";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("market API client", () => {
  it("fetches the market catalog used by the backtest selectors", async () => {
    const fetchMock = vi.fn(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);

    await getMarketCatalog();

    expect(fetchMock).toHaveBeenCalledWith("/api/market/catalog");
  });

  it("requests candles only for the selected backtest window", async () => {
    const fetchMock = vi.fn(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);

    await getCandles("SOL-USDT-SWAP", "1m", { start: 1000, end: 4000, limit: 2000 });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/market/candles?inst=SOL-USDT-SWAP&bar=1m&limit=2000&start=1000&end=4000",
    );
  });

  it("requests live session stop through the REST control plane", async () => {
    const fetchMock = vi.fn(async () => json({ session_id: "live-1", status: "stopping" }));
    vi.stubGlobal("fetch", fetchMock);

    await stopLive("live-1");

    expect(fetchMock).toHaveBeenCalledWith("/api/live/live-1/stop", { method: "POST" });
  });

  it("requests live candle previews from the live OKX control plane", async () => {
    const fetchMock = vi.fn(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);

    await fetchLiveCandles("SOL-USDT-SWAP", "5m", 120);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/live/preview-candles?inst=SOL-USDT-SWAP&bar=5m&limit=120",
    );
  });

  it("posts a rename through the run label endpoint (D-Task 4)", async () => {
    const fetchMock = vi.fn(async () => json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await labelRun("run-1", "my best run");

    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run-1/label", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ label: "my best run" }),
    });
  });

  it("posts an OKX backfill request through the market fetch endpoint (F-Task 2)", async () => {
    const fetchMock = vi.fn(async () => json({ inserted: 120, start_ms: 0, end_ms: 7_140_000 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchMarketData({ inst: "BTC-USDT", bar: "1m", max_candles: 120 });

    expect(fetchMock).toHaveBeenCalledWith("/api/market/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inst: "BTC-USDT", bar: "1m", max_candles: 120 }),
    });
    expect(result).toEqual({ inserted: 120, start_ms: 0, end_ms: 7_140_000 });
  });

  it("posts parsed CSV candles through the market import endpoint (F-Task 2)", async () => {
    const fetchMock = vi.fn(async () => json({ inserted: 2 }));
    vi.stubGlobal("fetch", fetchMock);
    const candles = [
      { ts: 0, open: 1, high: 2, low: 0.5, close: 1.5, vol: 10 },
      { ts: 60_000, open: 1.5, high: 2.5, low: 1, close: 2 },
    ];

    const result = await importMarketData({ inst: "ETH-USDT", bar: "5m", candles });

    expect(fetchMock).toHaveBeenCalledWith("/api/market/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inst: "ETH-USDT", bar: "5m", candles }),
    });
    expect(result).toEqual({ inserted: 2 });
  });

  it("lists exact stored datasets for the inventory panel (W3)", async () => {
    const fetchMock = vi.fn(async () => json({ datasets: [
      { inst: "SOL-USDT-SWAP", bar: "1m", count: 120, start_ms: 0, end_ms: 7_140_000 },
    ] }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await listMarketDatasets();

    expect(fetchMock).toHaveBeenCalledWith("/api/market/datasets");
    expect(result.datasets).toHaveLength(1);
    expect(result.datasets[0]).toEqual(
      { inst: "SOL-USDT-SWAP", bar: "1m", count: 120, start_ms: 0, end_ms: 7_140_000 });
  });

  it("posts a dataset delete with exact inst/bar (W3)", async () => {
    const fetchMock = vi.fn(async () => json({ deleted: 120 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteMarketDataset("SOL-USDT-SWAP", "1m");

    expect(fetchMock).toHaveBeenCalledWith("/api/market/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inst: "SOL-USDT-SWAP", bar: "1m" }),
    });
    expect(result).toEqual({ deleted: 120 });
  });

  it("surfaces the 404 detail string when deleting a missing dataset (W3)", async () => {
    const fetchMock = vi.fn(async () => json({ detail: "no such dataset: NOPE-SWAP 1m" }, 404));
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteMarketDataset("NOPE-SWAP", "1m"))
      .rejects.toThrow("no such dataset: NOPE-SWAP 1m");
  });

  it("surfaces JSON error details from failed API calls", async () => {
    const fetchMock = vi.fn(async () => json({ detail: "OKX preview fetch failed: network" }, 502));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchLiveCandles("SOL-USDT-SWAP", "5m", 2))
      .rejects.toThrow("OKX preview fetch failed: network");
  });

  it("joins array-shaped pydantic validation detail into a readable message (review fix)", async () => {
    // FastAPI/pydantic field_validator errors (bad inst, max_candles out of
    // 1..10000, etc.) return `detail` as a LIST of {loc, msg, type, ...}, not
    // a string — this must not leak through as a raw JSON blob.
    const fetchMock = vi.fn(async () => json({
      detail: [
        { loc: ["body", "inst"], msg: "inst must match [A-Z0-9-]+ after uppercasing", type: "value_error" },
        { loc: ["body", "max_candles"], msg: "Input should be less than or equal to 10000", type: "less_than_equal" },
      ],
    }, 422));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchMarketData({ inst: "BTC/USDT", bar: "1m", max_candles: 999_999 }))
      .rejects.toThrow(
        "inst must match [A-Z0-9-]+ after uppercasing; Input should be less than or equal to 10000",
      );
  });

  it("falls back to JSON.stringify for array detail entries without a msg field", async () => {
    const fetchMock = vi.fn(async () => json({ detail: [{ loc: ["body", "bar"] }] }, 422));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchMarketData({ inst: "BTC-USDT", bar: "7x" }))
      .rejects.toThrow(JSON.stringify({ loc: ["body", "bar"] }));
  });
});

// ── missing-UI W1：生命周期删除三兄弟（后端 aab0eb3 契约：响应回显 id；
//    错误 detail-wrapped {"detail":{"error":"<code>"}}，j() 提成可读 message）──
describe("lifecycle delete wrappers (missing-UI W1)", () => {
  it("DELETEs a run and returns the echoed id + recording flag", async () => {
    const fetchMock = vi.fn(async () => json({ deleted: "run-1", recording_removed: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteRun("run-1");

    expect(fetchMock).toHaveBeenCalledWith("/api/runs/run-1", { method: "DELETE" });
    expect(result).toEqual({ deleted: "run-1", recording_removed: true });
  });

  it("surfaces run_active from a detail-wrapped 409 with the status attached", async () => {
    const fetchMock = vi.fn(async () => json({ detail: { error: "run_active" } }, 409));
    vi.stubGlobal("fetch", fetchMock);

    const e = await deleteRun("run-1").catch((err) => err);
    expect(e.message).toBe("run_active");
    expect(e.status).toBe(409);
  });

  // missing-UI W2：批量清理——白名单只有 failed/interrupted（后端 RunsPruneIn 的
  // Literal），返回被删条数。
  it("POSTs the prune whitelist and returns the backend's deleted_count", async () => {
    const fetchMock = vi.fn(async () => json({ deleted_count: 3 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await pruneRuns(["failed", "interrupted"]);

    expect(fetchMock).toHaveBeenCalledWith("/api/runs/prune", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ statuses: ["failed", "interrupted"] }),
    });
    expect(result).toEqual({ deleted_count: 3 });
  });

  it("surfaces a pydantic array detail from a 422 prune (whitelist violation)", async () => {
    const fetchMock = vi.fn(async () => json({ detail: [
      { loc: ["body", "statuses", 0], msg: "Input should be 'failed' or 'interrupted'",
        type: "literal_error" },
    ] }, 422));
    vi.stubGlobal("fetch", fetchMock);

    const e = await pruneRuns(["failed"]).catch((err) => err);
    expect(e.message).toContain("Input should be 'failed' or 'interrupted'");
    expect(e.status).toBe(422);
  });

  it("DELETEs a blueprint and returns the echoed id", async () => {
    const fetchMock = vi.fn(async () => json({ deleted: "my_bp" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteBlueprint("my_bp");

    expect(fetchMock).toHaveBeenCalledWith("/api/blueprints/my_bp", { method: "DELETE" });
    expect(result).toEqual({ deleted: "my_bp" });
  });

  it("surfaces preset_immutable from a detail-wrapped 422", async () => {
    const fetchMock = vi.fn(async () => json({ detail: { error: "preset_immutable" } }, 422));
    vi.stubGlobal("fetch", fetchMock);

    const e = await deleteBlueprint("demo_bp").catch((err) => err);
    expect(e.message).toBe("preset_immutable");
    expect(e.status).toBe(422);
  });

  it("DELETEs a custom node and returns the echoed type", async () => {
    const fetchMock = vi.fn(async () => json({ deleted: "custom_zscore" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteCustomNode("custom_zscore");

    expect(fetchMock).toHaveBeenCalledWith("/api/nodes/custom/custom_zscore", { method: "DELETE" });
    expect(result).toEqual({ deleted: "custom_zscore" });
  });

  it("surfaces builtin_immutable from a detail-wrapped 422, and a 404 detail string as-is", async () => {
    const fetch422 = vi.fn(async () => json({ detail: { error: "builtin_immutable" } }, 422));
    vi.stubGlobal("fetch", fetch422);
    await expect(deleteCustomNode("ema")).rejects.toThrow("builtin_immutable");

    const fetch404 = vi.fn(async () => json({ detail: "unknown custom node: nope" }, 404));
    vi.stubGlobal("fetch", fetch404);
    await expect(deleteCustomNode("nope")).rejects.toThrow("unknown custom node: nope");
  });
});

// ── review fold 3：UI 分支必须比对**稳定码**。真实的 detail 同时带 error 与
//    message，j() 优先取 message（英文散文）——任何拿 Error.message 去比码的写法
//    都是死代码。errorCodeOf 从原始 body 里取那个码。──
describe("errorCodeOf — stable code extraction (review fold 3)", () => {
  it("pulls the code out of a detail-wrapped error even though message is what j() surfaced", async () => {
    // 后端真实载荷（app.py:542）：error + 一段英文 message
    const fetchMock = vi.fn(async () => json({ detail: {
      error: "preset_immutable",
      message: "blueprint 'demo_bp' is a bundled preset; presets cannot be deleted",
    } }, 422));
    vi.stubGlobal("fetch", fetchMock);

    const err = await deleteBlueprint("demo_bp").catch((e) => e);
    // j() 提的是人读散文……
    expect(err.message).toBe(
      "blueprint 'demo_bp' is a bundled preset; presets cannot be deleted");
    // ……码只能从这里取——UI 就是靠它选本地化文案的
    expect(errorCodeOf(err)).toBe("preset_immutable");
  });

  it("reads the other two lifecycle codes the same way", async () => {
    const of = async (detail: unknown, status: number) => {
      vi.stubGlobal("fetch", vi.fn(async () => json({ detail }, status)));
      return deleteRun("r").catch((e) => e);
    };
    expect(errorCodeOf(await of(
      { error: "run_active", message: "this run is still running; stop it…" }, 409)))
      .toBe("run_active");
    expect(errorCodeOf(await of(
      { error: "builtin_immutable", message: "node type 'ema' is a built-in; …" }, 422)))
      .toBe("builtin_immutable");
  });

  it("returns null for string detail, array detail, and non-HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ detail: "blueprint not found" }, 404)));
    expect(errorCodeOf(await deleteBlueprint("nope").catch((e) => e))).toBeNull();

    vi.stubGlobal("fetch", vi.fn(async () => json({ detail: [{ msg: "bad" }] }, 422)));
    expect(errorCodeOf(await deleteBlueprint("nope").catch((e) => e))).toBeNull();

    expect(errorCodeOf(new Error("network down"))).toBeNull();
    expect(errorCodeOf(null)).toBeNull();
  });
});

// —— 录制库概览（missing-UI W3 · E3）——
// 路径来源封闭在后端：**请求不携带任何路径**（客户端给的路径永远不会被打开）。
describe("recordings summary client", () => {
  it("GETs the read-only summary with no parameters at all", async () => {
    const fetchMock = vi.fn(async () => json({
      total: 2, by_model: { "spark-x1": 2 }, db_path_basename: "llm_calls.sqlite" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await getRecordingsSummary();

    expect(fetchMock).toHaveBeenCalledWith("/api/recordings/summary");
    expect(result).toEqual({
      total: 2, by_model: { "spark-x1": 2 }, db_path_basename: "llm_calls.sqlite" });
  });

  it("passes an absent store through as the honest empty summary (not an error)", async () => {
    const fetchMock = vi.fn(async () => json({
      total: 0, by_model: {}, db_path_basename: "llm_calls.sqlite" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getRecordingsSummary()).resolves.toEqual({
      total: 0, by_model: {}, db_path_basename: "llm_calls.sqlite" });
  });
});

// —— 审计 C：传输层失败与非 JSON 错误体的形状 ——
// ① 后端没起来时 fetch 自己 reject，此前那句**浏览器方言**（Chrome "Failed to fetch"、
//    Firefox "NetworkError when attempting to fetch resource"）原样穿过 j() 被端到界面
//    上：随浏览器变、两种语言下都是英文、且一个字都没说清发生了什么。
// ② 反向代理的 502/504 回一整页 HTML，此前那一整页就是错误文案。
describe("j() — transport failures and non-JSON error bodies (audit C)", () => {
  it("tags a rejected fetch as a network error instead of forwarding the browser's own string", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));

    const thrown = await getMarketCatalog().then(() => null, (e: unknown) => e);

    expect(isNetworkError(thrown)).toBe(true);
    // 回归点：浏览器方言不许成为界面文案（调用方要的是"这一类失败"）。
    expect((thrown as Error).message).not.toContain("Failed to fetch");
    expect((thrown as Error).message).toBe("network_unreachable");
  });

  it("never turns a proxy's HTML error page into the message — the status line does that", async () => {
    const html = "<html><head><title>502 Bad Gateway</title></head><body><h1>502</h1></body></html>";
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, {
      status: 502, statusText: "Bad Gateway", headers: { "Content-Type": "text/html" } })));

    const thrown = await getMarketCatalog().then(() => null, (e: unknown) => e) as Error;

    expect(thrown.message).toBe("HTTP 502 Bad Gateway");
    expect(thrown.message).not.toContain("<html>");
    expect(isNetworkError(thrown)).toBe(false);
    // 原始 body 仍钉在错误上——sandboxRejectionOf / liveAuthRequiredOf 这类再拆器不受影响。
    expect((thrown as { body?: string }).body).toBe(html);
  });

  it("keeps a plain-text error body but caps it (no unbounded blob in an inline error line)", async () => {
    const long = "x".repeat(900);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(long, {
      status: 500, statusText: "Internal Server Error",
      headers: { "Content-Type": "text/plain" } })));

    const thrown = await getMarketCatalog().then(() => null, (e: unknown) => e) as Error;

    expect(thrown.message).toBe("x".repeat(300));
    expect((thrown as { body?: string }).body).toBe(long);
  });

  it("leaves the structured-detail path untouched (the backend's own words still win)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ detail: "dataset SOL-USDT-SWAP 1m not found" }),
      { status: 404, headers: { "Content-Type": "application/json" } })));

    const thrown = await getMarketCatalog().then(() => null, (e: unknown) => e) as Error;

    expect(thrown.message).toBe("dataset SOL-USDT-SWAP 1m not found");
  });

  it("isNetworkError says no for anything that is not the transport marker", () => {
    expect(isNetworkError(new Error("HTTP 500"))).toBe(false);
    expect(isNetworkError(null)).toBe(false);
    expect(isNetworkError(undefined)).toBe(false);
    expect(isNetworkError("network")).toBe(false);
  });
});
