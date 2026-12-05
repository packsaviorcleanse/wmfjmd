// free signals: https://194-242-56-10.sslip.io/m/gh
// frontend/src/lib/__tests__/copilotStream.test.ts —— Copilot NDJSON 直播流
// 流式代码的 bug 都藏在切帧层（一个 JSON 对象被切成两块 / 收尾没有换行符 / 空行），
// 所以切帧被拎成纯函数单独测；再测消费端的三个出口：done 兑现、error 拒绝、
// 流断在半路也必须如实拒绝（绝不当成成功，也绝不静静挂着）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseNdjsonChunks, streamCopilotBlueprint, streamCopilotNode, streamOptimize,
  STREAM_ENDED_EARLY, type CopilotProgress,
} from "../copilot";
import type { Loom } from "../loom";

const LOOM: Loom = {
  id: "gen", name: "Generated",
  nodes: [{ id: "feed", type: "candle_feed", params: {} }],
  edges: [], meta: {},
};

const DONE = JSON.stringify({ event: "done", loom: LOOM, notes: ["attempt 1: compiled OK (1 nodes)"] });

/** 把若干文本块包成一个真正的 ReadableStream 响应（不是手搓的假 reader）。 */
function ndjsonResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(ch));
      c.close();
    },
  });
  return { ok: true, status: 200, body } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("parseNdjsonChunks · NDJSON 切帧", () => {
  it("frames every event in a single multi-line chunk", () => {
    const events = parseNdjsonChunks([
      '{"event":"attempt","attempt":1}\n{"event":"compiling","attempt":1}\n'
      + '{"event":"compiled","attempt":1,"nodes":6}\n',
    ]);
    expect(events).toEqual([
      { event: "attempt", attempt: 1 },
      { event: "compiling", attempt: 1 },
      { event: "compiled", attempt: 1, nodes: 6 },
    ]);
  });

  it("reassembles one event split across chunks mid-line", () => {
    // TCP 想在哪切就在哪切——按块 JSON.parse 的写法在这里必炸。
    const events = parseNdjsonChunks([
      '{"event":"attem', 'pt","attempt":1}\n{"event":"comp', 'iling","attempt":1}\n',
    ]);
    expect(events).toEqual([
      { event: "attempt", attempt: 1 },
      { event: "compiling", attempt: 1 },
    ]);
  });

  it("keeps the last event when the stream ends without a trailing newline", () => {
    // 后端 flush 完直接关连接是合法的：最后一行没有 \n 也必须交付，否则整次调用
    // 会因为"看不见 done"被误判成半路断流。
    const events = parseNdjsonChunks(['{"event":"attempt","attempt":1}\n', DONE]);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ event: "done" });
  });

  it("skips empty and whitespace-only lines", () => {
    const events = parseNdjsonChunks([
      '\n{"event":"attempt","attempt":1}\n\n   \n{"event":"bad_json","attempt":1}\n\n',
    ]);
    expect(events).toEqual([
      { event: "attempt", attempt: 1 },
      { event: "bad_json", attempt: 1 },
    ]);
  });

  it("throws on a malformed line instead of silently dropping an event", () => {
    // 静默吞掉坏行 = 用户的进度条无声无息缺一拍；宁可炸出来。
    expect(() => parseNdjsonChunks(['{"event":"attempt","attempt":1}\n{oops\n']))
      .toThrow(/malformed stream line/);
  });

  it("drops a half-written tail object rather than calling it malformed", () => {
    // 收尾时剩半个对象 = 连接被切断，不是后端写了坏行——定性交给消费方（见断流用例）。
    const events = parseNdjsonChunks(['{"event":"attempt","attempt":1}\n{"event":"don']);
    expect(events).toEqual([{ event: "attempt", attempt: 1 }]);
  });
});

describe("streamCopilotBlueprint · 流消费", () => {
  it("reports progress in order and resolves with the done payload", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n{"event":"compiling","attempt":1}\n',
      '{"event":"compile_failed","attempt":1,"detail":"[TYPE_MISMATCH] ema.candle"}\n',
      '{"event":"attempt","attempt":2}\n{"event":"compiled","attempt":2,"nodes":6}\n',
      `${DONE}\n`,
    ]));

    const seen: CopilotProgress[] = [];
    const out = await streamCopilotBlueprint("ema crossover", (p) => seen.push(p));

    expect(seen.map((p) => p.event)).toEqual(
      ["attempt", "compiling", "compile_failed", "attempt", "compiled"]);
    expect(seen[2]).toMatchObject({ detail: "[TYPE_MISMATCH] ema.candle" });
    expect(out.loom).toEqual(LOOM);
    expect(out.notes).toEqual(["attempt 1: compiled OK (1 nodes)"]);
    // done 的 event 键不该漏进 payload
    expect(Object.keys(out).sort()).toEqual(["loom", "notes"]);
  });

  it("posts the same request body as the non-stream sibling", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([`${DONE}\n`]));
    await streamCopilotBlueprint("mean reversion");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/copilot/blueprint/stream");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ nl: "mean reversion" });
  });

  it("rejects with the error event's message", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n',
      '{"event":"error","message":"no LLM client configured"}\n',
    ]));
    await expect(streamCopilotBlueprint("x")).rejects.toThrow("no LLM client configured");
  });

  it("carries the whole error frame in .body so the code and hint survive", async () => {
    // offline_replay_miss / llm_connection_failed 是仅有的两类带 hint 的报错，也正是
    // 搬进流帧的那两类。只留 message 就把"怎么办"弄丢了——而同一面板里非流式的
    // Explain 仍然会把 [code] … Hint: … 显示出来，两套嘴脸。
    const frame = {
      event: "error", error: "offline_replay_miss",
      message: "no recording for this prompt in offline mode",
      hint: "Switch to Live mode, or record this exact Copilot prompt first",
    };
    fetchMock.mockResolvedValueOnce(ndjsonResponse([`${JSON.stringify(frame)}\n`]));

    const e = await streamCopilotBlueprint("x").catch((err) => err);
    expect(e.message).toBe("no recording for this prompt in offline mode");
    expect(JSON.parse(e.body)).toEqual(frame);
  });

  it("keeps consuming when an onProgress observer throws", async () => {
    // 画线是 UI 的事；UI 摔了不该把后端已经跑完的一次生成作废（对齐后端 _emitter 护甲）。
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n{"event":"compiled","attempt":1,"nodes":6}\n',
      `${DONE}\n`,
    ]));
    let seen = 0;
    const out = await streamCopilotBlueprint("x", () => {
      seen += 1;
      throw new Error("observer blew up");
    });
    expect(seen).toBe(2);            // 第一次抛了，第二个事件照样送到
    expect(out.loom).toEqual(LOOM);
  });

  it("rejects honestly when the stream ends with no terminal event", async () => {
    // 连接断了、后端崩了：既没有 done 也没有 error。以前的非流式路径不会有这种态，
    // 这里绝不能把"什么都没等到"兑现成一次成功。
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n{"event":"compiling","attempt":1}\n',
    ]));
    await expect(streamCopilotBlueprint("x")).rejects.toThrow(STREAM_ENDED_EARLY);
  });

  it("treats a stream cut mid-terminal-object as an early end, not a malformed line", async () => {
    // done 写到一半连接就断了。报"报文损坏"会把病因指错人（后端并没有写坏行）。
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n',
      '{"event":"done","loom":{"id":"gen","name":"G","nodes":[',
    ]));
    await expect(streamCopilotBlueprint("x")).rejects.toThrow(STREAM_ENDED_EARLY);
  });

  it("still shouts about a malformed line that arrived complete, mid-stream", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n{oops}\n',
      `${DONE}\n`,
    ]));
    await expect(streamCopilotBlueprint("x")).rejects.toThrow(/malformed stream line/);
  });

  it("throws status + body on a non-2xx response, the shape errText reads", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false, status: 503,
      text: async () => '{"detail":{"error":"NO_LLM","message":"copilot needs a live LLM"}}',
    } as unknown as Response);

    const e = await streamCopilotBlueprint("x").catch((err) => err);
    expect(e.status).toBe(503);
    expect(e.body).toContain("NO_LLM");
    expect(e.message).toBe("HTTP 503");
  });

  it("ignores anything the backend sends after the terminal event", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      `${DONE}\n{"event":"attempt","attempt":9}\n`,
    ]));
    const seen: CopilotProgress[] = [];
    await streamCopilotBlueprint("x", (p) => seen.push(p));
    expect(seen).toEqual([]);
  });
});

// ── S2（missing-UI W1）：取消——signal 透传 fetch；流中 abort 以 AbortError 收尾 ──
describe("streamCopilotBlueprint · 取消（S2）", () => {
  it("passes the signal to fetch and rejects with AbortError when aborted mid-stream", async () => {
    // 一条永不主动关闭的流：只有 abort 能让消费端收尾（reader.cancel → read 归 done）。
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, body } as unknown as Response);

    const ctrl = new AbortController();
    const seen: CopilotProgress[] = [];
    const pending = streamCopilotBlueprint("x", (p) => seen.push(p), ctrl.signal);

    // 已到的进度照常送达（取消前的直播是真实过程）
    controller.enqueue(new TextEncoder().encode('{"event":"attempt","attempt":1}\n'));
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual([{ event: "attempt", attempt: 1 }]);

    // fetch 收到的是同一只 signal（响应未归的窗口由它兜）
    expect((fetchMock.mock.calls[0][1] as { signal?: AbortSignal }).signal).toBe(ctrl.signal);

    ctrl.abort();
    const e = await pending.catch((err) => err);
    expect((e as { name?: string }).name).toBe("AbortError");
  });

  it("abort wins over a terminal frame that squeaked in around the abort", async () => {
    // done 恰好在 abort 边上凑齐：用户已撤回等待，结果不兑现——以 AbortError 拒绝。
    const ctrl = new AbortController();
    ctrl.abort();
    fetchMock.mockImplementationOnce(async () => ndjsonResponse([`${DONE}\n`]));
    const e = await streamCopilotBlueprint("x", undefined, ctrl.signal).catch((err) => err);
    expect((e as { name?: string }).name).toBe("AbortError");
  });
});

describe("streamOptimize · 流消费", () => {
  it("posts blueprint + report to the optimize stream route and returns loom/diff/notes", async () => {
    const diff = { added: [], removed: [], changed: [], added_edges: [], removed_edges: [] };
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n',
      `${JSON.stringify({ event: "done", loom: LOOM, diff, notes: ["ok"] })}\n`,
    ]));

    const seen: CopilotProgress[] = [];
    const out = await streamOptimize(LOOM, { net_pnl: 12 }, (p) => seen.push(p));

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/copilot/optimize/stream");
    expect(JSON.parse(init.body)).toEqual({ blueprint: LOOM, report: { net_pnl: 12 } });
    expect(seen).toEqual([{ event: "attempt", attempt: 1 }]);
    expect(out.diff).toEqual(diff);
    expect(out.notes).toEqual(["ok"]);
  });

  it("sends an empty report rather than omitting the field when there is none", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([`${DONE}\n`]));
    await streamOptimize(LOOM);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).report).toEqual({});
  });
});

describe("streamCopilotNode · 流消费（文字→节点）", () => {
  it("posts nl to the node stream route and returns source/type/category/notes", async () => {
    const done = JSON.stringify({
      event: "done", source: "class Z: pass", type: "custom_zscore",
      category: "indicator", notes: ["attempt 1: compiled OK (custom_zscore)"] });
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"attempt","attempt":1}\n',
      '{"event":"bad_source","attempt":1}\n',
      '{"event":"compiled","attempt":2,"type":"custom_zscore"}\n',
      `${done}\n`,
    ]));

    const seen: CopilotProgress[] = [];
    const out = await streamCopilotNode("z-score over 20 candles", (p) => seen.push(p));

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/copilot/node/stream");
    expect(JSON.parse(init.body)).toEqual({ nl: "z-score over 20 candles" });
    // 节点流的两处方言（bad_source / compiled.type）原样送到消费方
    expect(seen).toEqual([
      { event: "attempt", attempt: 1 },
      { event: "bad_source", attempt: 1 },
      { event: "compiled", attempt: 2, type: "custom_zscore" },
    ]);
    expect(out).toEqual({ source: "class Z: pass", type: "custom_zscore",
                          category: "indicator",
                          notes: ["attempt 1: compiled OK (custom_zscore)"] });
  });

  it("rejects with the error frame, same shape as the blueprint stream", async () => {
    fetchMock.mockResolvedValueOnce(ndjsonResponse([
      '{"event":"error","error":"llm_connection_failed","message":"no route","hint":"check LLM_BASE_URL"}\n',
    ]));

    await expect(streamCopilotNode("z-score")).rejects.toThrow("no route");
  });
});
