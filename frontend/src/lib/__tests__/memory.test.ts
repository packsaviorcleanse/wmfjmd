// frontend/src/lib/__tests__/memory.test.ts —— T6 记忆与知识的纯函数层。
// 锁的是四件"不许自作主张"：引用里的 doc_id 怎么取、教训怎么排最新在上（缺戳的
// 旧行不许被编一个时间去参与比较）、后端 aggregate() 的形状怎么忠实摊平（前端一
// 个百分比都不换算）、行里多出来的键怎么原样端出（不许悄悄吞）。
import { describe, expect, it } from "vitest";
import {
  citationDocId, formatStatValue, lessonCsvColumns, lessonExtras, lessonsCsv, lessonTime,
  pickDefaultExperienceDb, sortLessonsNewestFirst, statCells,
} from "../memory";

describe("citationDocId", () => {
  it("splits on the locked ': ' separator (rag_nodes citation shape)", () => {
    expect(citationDocId("grid: 网格交易在参考价上下按固定价格间隔布置挂单…")).toBe("grid");
    expect(citationDocId("price_action: higher highs / higher lows")).toBe("price_action");
  });

  it("splits on the FIRST ': ' only — colons inside the snippet stay in the snippet", () => {
    expect(citationDocId("dca: 风险: 单边下跌里越买越亏")).toBe("dca");
  });

  it("does not treat a bare colon as the separator (snippets are full of them)", () => {
    // "ratio:1" / "风险：" 这类裸冒号在语料片段里再正常不过——按裸冒号切会把片段
    // 的一半当成 doc_id 发出去。没有 ": " 就当整串是 id，宁可查无此文档。
    expect(citationDocId("grid:no-space")).toBe("grid:no-space");
    expect(citationDocId("rr 2:1")).toBe("rr 2:1");
  });

  it("treats a bare id (no separator) as the id itself, and trims", () => {
    expect(citationDocId("dca")).toBe("dca");
    expect(citationDocId("  dca  ")).toBe("dca");
  });

  it("returns an empty id for empty/blank citations instead of inventing one", () => {
    expect(citationDocId("")).toBe("");
    expect(citationDocId("   ")).toBe("");
    expect(citationDocId(": 只有片段没有出处")).toBe("");
  });
});

describe("sortLessonsNewestFirst", () => {
  it("orders timestamped rows newest first", () => {
    const rows = [{ ts: 100, lesson: "a" }, { ts: 300, lesson: "c" }, { ts: 200, lesson: "b" }];
    expect(sortLessonsNewestFirst(rows).map((r) => r.lesson)).toEqual(["c", "b", "a"]);
  });

  it("keeps rows without a timestamp in the backend's own order, after the timestamped ones", () => {
    // experience_store 的祖父条款：旧行 ts=NULL——不编时间，也不把它们打乱。
    const rows = [
      { ts: null, lesson: "old-1" }, { ts: 200, lesson: "new" }, { ts: undefined, lesson: "old-2" },
    ];
    expect(sortLessonsNewestFirst(rows).map((r) => r.lesson)).toEqual(["new", "old-1", "old-2"]);
  });

  it("is stable for equal timestamps and does not mutate the input", () => {
    const rows = [{ ts: 5, lesson: "first" }, { ts: 5, lesson: "second" }];
    expect(sortLessonsNewestFirst(rows).map((r) => r.lesson)).toEqual(["first", "second"]);
    expect(rows.map((r) => r.lesson)).toEqual(["first", "second"]);
  });
});

describe("pickDefaultExperienceDb", () => {
  it("takes the first entry — /api/experience/dbs leads with the default store", () => {
    // 后端真发的形状：默认库 id 是 "experience"，没有任何标志位，靠顺序声明。
    expect(pickDefaultExperienceDb([
      { id: "experience" }, { id: "augur_reflective_xp" },
    ])).toBe("experience");
  });

  it("does not re-rank the list by id — order is the backend's declaration", () => {
    expect(pickDefaultExperienceDb([
      { id: "augur_reflective_xp" }, { id: "experience" },
    ])).toBe("augur_reflective_xp");
  });

  it("returns null for an empty list rather than guessing a store", () => {
    expect(pickDefaultExperienceDb([])).toBeNull();
  });
});

describe("statCells", () => {
  it("flattens the per-bucket / per-direction aggregate faithfully (no recomputation)", () => {
    const cells = statCells({
      trend_up: { bullish: { n: 4, hits: 3, rate: 0.75 }, bearish: { n: 0, hits: 0, rate: 0 } },
    });
    expect(cells.map((c) => c.path.join("."))).toEqual(["trend_up.bullish", "trend_up.bearish"]);
    expect(cells[0].metrics).toEqual([
      { key: "n", value: 4 }, { key: "hits", value: 3 }, { key: "rate", value: 0.75 },
    ]);
  });

  it("handles a flat aggregate() shape (direction keys at the top level)", () => {
    const cells = statCells({ bullish: { n: 2, hits: 1, rate: 0.5 } });
    expect(cells).toEqual([
      { path: ["bullish"], metrics: [{ key: "n", value: 2 }, { key: "hits", value: 1 }, { key: "rate", value: 0.5 }] },
    ]);
  });

  // 审计 W3：真实端点信封是 {db, buckets}（app.py::experience_stats）——剥掉
  // buckets 这一层，格子标签从桶名开始（"trend_up · bullish"），不再每格顶着一个
  // 冗余的 "buckets" 前缀；字符串 db 字段天然被 walkStats 跳过。此前这里锁的是
  // 一个后端从不发的 {stats:…} 信封（死分支）。
  it("unwraps the real {db, buckets} envelope — labels start at the bucket", () => {
    const cells = statCells({
      db: "experience",
      buckets: { trend_up: { bullish: { n: 1, hits: 1, rate: 1 } } },
    });
    expect(cells).toEqual([
      { path: ["trend_up", "bullish"],
        metrics: [{ key: "n", value: 1 }, { key: "hits", value: 1 }, { key: "rate", value: 1 }] },
    ]);
  });

  it("no longer special-cases the fictional {stats:…} envelope — it flattens as-is", () => {
    const cells = statCells({ stats: { trend_up: { n: 2 } } });
    expect(cells).toEqual([
      { path: ["stats", "trend_up"], metrics: [{ key: "n", value: 2 }] },
    ]);
  });

  it("keeps numbers that sit beside nested objects", () => {
    const cells = statCells({ trend_up: { count: 7, bullish: { n: 1 } } });
    expect(cells).toEqual([
      { path: ["trend_up"], metrics: [{ key: "count", value: 7 }] },
      { path: ["trend_up", "bullish"], metrics: [{ key: "n", value: 1 }] },
    ]);
  });

  it("returns nothing for null / non-object payloads instead of throwing", () => {
    expect(statCells(null)).toEqual([]);
    expect(statCells("nope")).toEqual([]);
    expect(statCells([1, 2, 3])).toEqual([]);
  });
});

describe("formatStatValue", () => {
  it("shows integers as-is and clips only float noise", () => {
    expect(formatStatValue(4)).toBe("4");
    expect(formatStatValue(0.75)).toBe("0.75");
    expect(formatStatValue(1 / 3)).toBe("0.3333");
  });
});

describe("lessonExtras", () => {
  it("surfaces keys the table does not render explicitly (prediction fields and friends)", () => {
    expect(lessonExtras({
      bucket: "range", trade_key: "t1", ts: 1, outcome: "pred_hit", pnl: 1, lesson: "x",
      config_summary: "ema=20", pred_dir: "bullish", horizon_bars: 3,
    })).toEqual([{ key: "pred_dir", value: "bullish" }, { key: "horizon_bars", value: "3" }]);
  });

  it("skips null/undefined extras and stringifies nested values rather than dropping them", () => {
    expect(lessonExtras({ pred_dir: null, probabilities: { bullish: 60 } }))
      .toEqual([{ key: "probabilities", value: '{"bullish":60}' }]);
  });
});

describe("lessonTime", () => {
  it("formats a ms timestamp as UTC date + minute", () => {
    expect(lessonTime(1_700_000_000_000)).toBe("2023-11-14 22:13");
  });

  it("returns null (never a fabricated time) for missing or non-numeric stamps", () => {
    expect(lessonTime(null)).toBeNull();
    expect(lessonTime(undefined)).toBeNull();
    expect(lessonTime("2023-11-14")).toBeNull();
    expect(lessonTime(Number.NaN)).toBeNull();
  });
});

// ── 教训导出（missing-UI W3 · T3）：值原样落，多给的键不吞 ────────────────────
describe("lessonsCsv", () => {
  const rows = [
    { bucket: "trend_up", trade_key: "t-2", ts: 1_700_000_060_000, outcome: "pred_hit",
      pnl: 8.25, lesson: "不要在第一根回调棒就止盈。", pred_dir: "bullish" },
    { bucket: "range", trade_key: "t-1", ts: 1_700_000_000_000, outcome: "loss",
      pnl: -3.5, lesson: "含逗号, 与\"引号\"的正文", config_summary: "ema=20" },
  ];

  it("puts the rendered columns first, then any extra backend keys (sorted)", () => {
    expect(lessonCsvColumns(rows)).toEqual([
      "ts", "bucket", "outcome", "pnl", "trade_key", "lesson", "config_summary", "pred_dir"]);
  });

  it("writes raw stored values — no humanized time, no re-rounded pnl", () => {
    const [header, first] = lessonsCsv(rows).split("\n");
    expect(header.startsWith("ts,bucket,outcome,pnl,trade_key,lesson")).toBe(true);
    expect(first.startsWith("1700000060000,trend_up,pred_hit,8.25,t-2,")).toBe(true);
  });

  it("quotes cells carrying commas/quotes (RFC4180) and leaves missing keys blank", () => {
    const second = lessonsCsv(rows).split("\n")[2];
    expect(second).toContain('"含逗号, 与""引号""的正文"');
    // pred_dir 这一行没有 → 空串，不写 "undefined"。
    expect(second.endsWith(",")).toBe(true);
    expect(second).not.toContain("undefined");
  });

  it("survives an empty batch (header only — an honest empty export)", () => {
    expect(lessonsCsv([])).toBe(
      "ts,bucket,outcome,pnl,trade_key,lesson,config_summary");
  });
});
