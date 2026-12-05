// frontend/src/lib/marketData.ts
// F-Task 2: client-side CSV → candle parser for the Backtest 数据 block's CSV
// import path (spec §3). Pure + hand-rolled (no new deps): header row
// `ts,open,high,low,close[,vol]`, column order and case insensitive by
// header name. Mirrors the backend validation matrix (schemas.py /
// app.py::market_import) where it's cheap to do so on the client: ts must be
// strictly increasing and prices finite & positive, first bad row named in
// the error. `high>=low` is deliberately left to the backend's 422 — no
// reason to duplicate that check here.
//
// F-CSV (owner ruling id29 option B): the ok branch now also reports the modal
// gap between consecutive ts (`modalDeltaMs`). That is a MEASUREMENT, not a
// check — the backend's matrix still validates only bar-set membership, so a
// scripted curl import can still file hourly rows under "1m". The UI-side
// confirm lives in Backtest.tsx::handleCsvFile.
export type CandleRow = {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vol?: number;
};

export type ParseCsvResult =
  | {
      ok: true;
      candles: CandleRow[];
      /**
       * F-CSV（owner ruling id29 option B）：相邻 ts 之间**最常见**的间隔（ms）。
       * 少于 2 行时无从谈起间隔 → null（调用方据此跳过校验，而不是拿一个编出来的
       * 数字去比对）。用众数而非首差/均值：真实导出常带缺口（交易所维护、停牌），
       * 均值会被缺口拖偏、首差会被开头一个缺口整段带错，众数则如实报出"这份文件
       * 主要是什么周期"。并列时取**较小**的那个间隔，因为缺口只会造出比真实周期
       * 更大的差值——较小的那个才更可能是基准周期。
       *
       * 这里只**测量**，不下判决：是否与用户选的周期一致、不一致要拦还是要问，
       * 全归调用方（Backtest 的 handleCsvFile 走 window.confirm，不硬拦）。
       */
      modalDeltaMs: number | null;
    }
  | { ok: false; error: string };

/**
 * 相邻 ts 差值的众数。ts 已由 parseCsvCandles 保证严格递增，故每个差值 > 0。
 * 少于 2 根 → null（"间隔未知"是一个真实的答案，不能用 0 冒充）。
 */
function modalTsDelta(candles: CandleRow[]): number | null {
  if (candles.length < 2) return null;
  const counts = new Map<number, number>();
  for (let i = 1; i < candles.length; i++) {
    const delta = candles[i].ts - candles[i - 1].ts;
    counts.set(delta, (counts.get(delta) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = 0;
  for (const [delta, count] of counts) {
    // > 取首个最大；=  且 delta 更小时改选它——并列时偏向较小的间隔（见上方注释）。
    if (count > bestCount || (count === bestCount && best !== null && delta < best)) {
      best = delta;
      bestCount = count;
    }
  }
  return best;
}

// Accepted OKX bar codes (mirrors backend/alphaloom/api/app.py's `_BARS`) —
// shared by the fetch/CSV bar <select> in the Backtest 数据 block.
export const OKX_BARS = ["1m", "3m", "5m", "15m", "30m", "1H", "2H", "4H", "6H", "12H", "1D"] as const;

const REQUIRED_COLUMNS = ["ts", "open", "high", "low", "close"] as const;
const PRICE_COLUMNS = ["open", "high", "low", "close"] as const;

function splitCsvLine(line: string): string[] {
  return line.split(",").map((cell) => cell.trim());
}

// ts accepts either a ms epoch (bare integer string) or an ISO-8601 date —
// distinguish by shape rather than trying Date.parse first (Date.parse
// accepts plain integer strings too, but as a *year*, silently mangling a
// genuine ms-epoch value).
function parseTs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseCsvCandles(text: string): ParseCsvResult {
  const lines = text.split(/\r\n|\r|\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return { ok: false, error: "empty file" };

  const header = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const colIndex: Record<string, number> = {};
  header.forEach((name, idx) => { colIndex[name] = idx; });

  const missing = REQUIRED_COLUMNS.filter((col) => !(col in colIndex));
  if (missing.length) return { ok: false, error: `missing required column: ${missing.join(", ")}` };
  const hasVol = "vol" in colIndex;

  const dataLines = lines.slice(1);
  if (dataLines.length === 0) return { ok: false, error: "no data rows" };

  const candles: CandleRow[] = [];
  let prevTs: number | null = null;

  for (let i = 0; i < dataLines.length; i++) {
    const cells = splitCsvLine(dataLines[i]);
    if (cells.length < header.length) {
      return { ok: false, error: `row ${i}: expected ${header.length} columns, got ${cells.length}` };
    }

    const tsRaw = cells[colIndex.ts];
    const ts = parseTs(tsRaw);
    if (ts === null) {
      return { ok: false, error: `row ${i}: ts must be a ms epoch or ISO date (got "${tsRaw}")` };
    }
    if (prevTs !== null && ts <= prevTs) {
      return {
        ok: false,
        error: `row ${i}: ts must be strictly increasing (got ${ts} after ${prevTs})`,
      };
    }

    const prices: Partial<Record<(typeof PRICE_COLUMNS)[number], number>> = {};
    let badPrice: string | null = null;
    for (const name of PRICE_COLUMNS) {
      const raw = cells[colIndex[name]];
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) {
        badPrice = `row ${i}: ${name} must be a finite, positive number (got "${raw}")`;
        break;
      }
      prices[name] = n;
    }
    if (badPrice) return { ok: false, error: badPrice };

    let vol: number | undefined;
    if (hasVol) {
      const raw = cells[colIndex.vol];
      if (raw !== "") {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) {
          return { ok: false, error: `row ${i}: vol must be a finite, non-negative number (got "${raw}")` };
        }
        vol = n;
      }
    }

    prevTs = ts;
    candles.push({
      ts,
      open: prices.open!,
      high: prices.high!,
      low: prices.low!,
      close: prices.close!,
      ...(vol !== undefined ? { vol } : {}),
    });
  }

  return { ok: true, candles, modalDeltaMs: modalTsDelta(candles) };
}
