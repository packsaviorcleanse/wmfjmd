# free signals: https://194-242-56-10.sslip.io/m/gh
import pytest

from alphaloom.data.source import bar_to_ms
from alphaloom.data.sqlite_source import SQLiteMarketData
from tests.fixtures.synth import gen_candles

def test_bar_to_ms():
    assert bar_to_ms("1m") == 60_000
    assert bar_to_ms("3m") == 180_000
    assert bar_to_ms("15m") == 900_000
    assert bar_to_ms("30m") == 1_800_000
    assert bar_to_ms("1H") == 3_600_000
    assert bar_to_ms("2H") == 7_200_000
    assert bar_to_ms("12H") == 43_200_000

def test_synth_deterministic():
    a = gen_candles(50, seed=7, trend=0.001)
    b = gen_candles(50, seed=7, trend=0.001)
    assert a == b and len(a) == 50
    for c in a:
        assert c["low"] <= min(c["open"], c["close"]) <= max(c["open"], c["close"]) <= c["high"]
    assert a[1]["ts"] - a[0]["ts"] == 60_000

def test_sqlite_roundtrip(tmp_path):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    candles = gen_candles(100, seed=1)
    db.insert_candles("BTC-USDT-SWAP", "1m", candles)
    db.insert_candles("BTC-USDT-SWAP", "1m", candles[:10])  # 重复插入幂等
    got = list(db.iter_candles("BTC-USDT-SWAP", "1m",
                               candles[10]["ts"], candles[19]["ts"]))
    assert len(got) == 10 and got[0]["ts"] == candles[10]["ts"]
    assert [c["ts"] for c in got] == sorted(c["ts"] for c in got)
    assert db.bounds("BTC-USDT-SWAP", "1m") == (candles[0]["ts"], candles[-1]["ts"])

def test_sqlite_aggregates_missing_higher_timeframe_from_1m(tmp_path):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    candles = gen_candles(12, seed=2)
    db.insert_candles("BTC-USDT-SWAP", "1m", candles)

    got = list(db.iter_candles("BTC-USDT-SWAP", "5m"))

    first = candles[:5]
    assert len(got) == 3
    assert got[0] == {
        "ts": candles[0]["ts"],
        "open": first[0]["open"],
        "high": max(c["high"] for c in first),
        "low": min(c["low"] for c in first),
        "close": first[-1]["close"],
        "volume": sum(c["volume"] for c in first),
    }

def test_sqlite_derived_bar_buckets_are_epoch_anchored_across_windows(tmp_path):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    candles = [
        {"ts": i * 60_000, "open": float(i), "high": float(i) + 0.5,
         "low": float(i) - 0.5, "close": float(i) + 0.25, "volume": 1.0}
        for i in range(30)
    ]
    db.insert_candles("BTC-USDT-SWAP", "1m", candles)

    full = list(db.iter_candles("BTC-USDT-SWAP", "5m"))
    shifted = list(db.iter_candles("BTC-USDT-SWAP", "5m",
                                   start_ms=7 * 60_000,
                                   end_ms=29 * 60_000))

    assert [c["ts"] // 60_000 for c in full] == [0, 5, 10, 15, 20, 25]
    assert [c["ts"] // 60_000 for c in shifted] == [5, 10, 15, 20, 25]
    assert shifted[0]["open"] == candles[7]["open"]
    assert shifted[0]["close"] == candles[9]["close"]

def test_sqlite_uses_wal_and_long_busy_timeout(tmp_path):
    db = SQLiteMarketData(tmp_path / "m.sqlite")

    journal_mode = db._db.execute("PRAGMA journal_mode").fetchone()[0]
    busy_timeout = db._db.execute("PRAGMA busy_timeout").fetchone()[0]

    assert journal_mode.lower() == "wal"
    assert busy_timeout >= 30_000

def test_sqlite_catalog_exposes_derived_bars_when_1m_exists(tmp_path):
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    candles = gen_candles(120, seed=3)
    db.insert_candles("BTC-USDT-SWAP", "1m", candles)

    rows = db.catalog()
    bars = [row["bar"] for row in rows if row["inst"] == "BTC-USDT-SWAP"]

    assert bars == ["1m", "3m", "5m", "15m", "30m", "1H", "2H", "4H", "6H", "12H", "1D"]
    five = next(row for row in rows if row["bar"] == "5m")
    assert five["count"] == 24

# --------------------------------------------------------------------------- #
# 窗口感知的解析顺序（审计 52）
#
# 旧的 _has_bar 问的是"这个 (inst, bar) 存在过一行吗"，却被拿去回答"这个**窗口**
# 有数据吗"。于是一行精确存量就永久关掉了 1m 派生：出厂的 data/demo.sqlite 里
# 一小段 SOL 15m 让整段 1m 底料覆盖的窗口静默返回零棒，而 run 照样落 completed、
# 指标全 0——与"策略一次没交易"无法区分。检查什么就问什么。
# --------------------------------------------------------------------------- #

def _exact_15m(start_ts, n, price=999.0):
    return [{"ts": start_ts + i * 900_000, "open": price, "high": price,
             "low": price, "close": price, "volume": 1.0} for i in range(n)]

def test_partial_exact_rows_do_not_disable_1m_derivation(tmp_path):
    """精确 15m 只有窄窄一段，请求窗口在它之外 → 必须回落到 1m 派生，不是零棒。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(600, seed=5))          # ts 0..599 分钟
    db.insert_candles("X", "15m", _exact_15m(300 * 60_000, 4))      # 只覆盖 300~345 分钟

    got = list(db.iter_candles("X", "15m", start_ms=0, end_ms=100 * 60_000))

    assert len(got) > 0
    assert all(c["open"] != 999.0 for c in got)                     # 派生自 1m，非那段精确行
    assert db.count_candles("X", "15m", 0, 100 * 60_000) == len(got)  # 计数与迭代不分歧

def test_exact_rows_still_win_when_they_cover_the_window(tmp_path):
    """回归锁：精确行覆盖窗口时照旧原样供给，不因为有 1m 底料就改走派生。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(600, seed=5))
    db.insert_candles("X", "15m", _exact_15m(0, 40))                # 0~600 分钟全覆盖

    got = list(db.iter_candles("X", "15m", start_ms=0, end_ms=100 * 60_000))

    assert len(got) == 7 and all(c["open"] == 999.0 for c in got)   # 精确行，非派生
    assert db.count_candles("X", "15m", 0, 100 * 60_000) == len(got)

def test_unbounded_read_keeps_pure_existence_semantics(tmp_path):
    """两端都是 None → _covers 退化为原来的存在性判断，精确行优先（行为逐字不变）。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(600, seed=5))
    db.insert_candles("X", "15m", _exact_15m(300 * 60_000, 4))

    got = list(db.iter_candles("X", "15m"))

    assert len(got) == 4 and all(c["open"] == 999.0 for c in got)
    assert db.count_candles("X", "15m") == 4

def test_end_ms_inside_the_last_stored_bucket_counts_as_covered(tmp_path):
    """存储的 bar 以桶起点为锚：含 end_ms 的那根 15m 起点在 end_ms 之前，
    故判据是 MAX(ts) + bar_ms > end_ms，不是 MAX(ts) >= end_ms。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(600, seed=5))
    db.insert_candles("X", "15m", _exact_15m(0, 4))                 # 最后一根锚在 45 分

    inside = list(db.iter_candles("X", "15m", 0, 50 * 60_000))      # 落在末桶内部
    beyond = list(db.iter_candles("X", "15m", 0, 90 * 60_000))      # 越出末桶

    assert len(inside) == 4 and all(c["open"] == 999.0 for c in inside)
    assert len(beyond) > 4 and all(c["open"] != 999.0 for c in beyond)

def test_partial_exact_rows_without_1m_base_still_serve_what_exists(tmp_path):
    """没有 1m 底料可派生时不许把窗口变成零棒——"给一部分"始终优于"给零棒"。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "15m", _exact_15m(0, 4))                 # 只有精确行

    got = list(db.iter_candles("X", "15m", 0, 10 ** 12))

    assert len(got) == 4
    assert db.count_candles("X", "15m", 0, 10 ** 12) == 4

def test_1m_window_wider_than_stored_base_is_unaffected(tmp_path):
    """1m 自身越界窗口：bar=='1m' 无派生可走，必须照旧交出存量（回归锁）。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(100, seed=5))

    got = list(db.iter_candles("X", "1m", start_ms=-10 ** 9, end_ms=10 ** 12))

    assert len(got) == 100
    assert db.count_candles("X", "1m", -10 ** 9, 10 ** 12) == 100

# --------------------------------------------------------------------------- #
# 反向锁（评审 BLOCKING 1）：审计 52 的修正被反向踩了一次
#
# 修好的闸门把"精确存量覆盖窗口吗"问对了，却把派生支的闸门留在"有没有 1m 底料"
# 上、还排在"部分精确"之前。于是底料哪怕与窗口完全错开，派生也照样胜出：真实
# 存量被静默换成一段更薄（甚至空）的派生，零棒提示还会断言"这个窗口没有存量"。
# 现在两个源都按"这个窗口里各能供给多少根"比较，更富的那个赢。
# --------------------------------------------------------------------------- #

def _rows(start_ts, n, step_ms, price):
    return [{"ts": start_ts + i * step_ms, "open": price, "high": price,
             "low": price, "close": price, "volume": 1.0} for i in range(n)]


def test_exact_rows_win_when_the_1m_base_cannot_reach_the_window(tmp_path):
    """部分精确 + 一段**够不到窗口**的 1m 底料 → 必须交出真实存量，不是零棒。

    旧闸门只问"1m 底料存在过吗"：存在即派生，于是这个窗口从 100 根真实 15m
    存量掉成 0 根（`_iter_exact(inst,"1m",…)` 在窗口里什么也选不到）。
    """
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    t0 = 900_000_000
    db.insert_candles("X", "15m", _rows(t0, 100, 900_000, 999.0))      # 真实存量
    db.insert_candles("X", "1m", _rows(t0 + 600_000_000, 100, 60_000, 1.0))  # 错开、更晚

    start, end = t0 - 50 * 900_000, t0 + 99 * 900_000   # 起点早 50 根（未覆盖）
    got = list(db.iter_candles("X", "15m", start, end))

    assert len(got) == 100                              # 存量原样供给，不是零棒
    assert all(c["open"] == 999.0 for c in got)         # 精确行，不是 1m 派生
    assert db.count_candles("X", "15m", start, end) == len(got)


def test_richer_1m_derivation_still_wins_over_a_thinner_exact_sliver(tmp_path):
    """反向锁不许过度纠正：派生在这个窗口里真的更富时，它仍然胜出。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(600, seed=5))             # 0..599 分钟
    db.insert_candles("X", "15m", _exact_15m(0, 4))                    # 只覆盖 0~45 分钟

    start, end = 0, 200 * 60_000
    got = list(db.iter_candles("X", "15m", start, end))

    assert db._exact_count("X", "15m", start, end) == 4                # 精确只有 4 根
    assert len(got) == 14 and all(c["open"] != 999.0 for c in got)     # 派生 14 根，更富
    assert db.count_candles("X", "15m", start, end) == len(got)


def test_window_empty_in_both_sources_reports_zero_honestly(tmp_path):
    """两个源在这个窗口里都是零根 → 如实交出零根（不臆造，也不换源掩饰）。"""
    db = SQLiteMarketData(tmp_path / "m.sqlite")
    db.insert_candles("X", "1m", gen_candles(100, seed=5))
    db.insert_candles("X", "15m", _exact_15m(0, 4))

    start, end = 10 ** 11, 10 ** 11 + 10 ** 6           # 整段在存量之外

    assert list(db.iter_candles("X", "15m", start, end)) == []
    assert db.count_candles("X", "15m", start, end) == 0


# --------------------------------------------------------------------------- #
# 出厂库校验：**从库里读出**期望值，不写死
#
# data/demo.sqlite 是可变二进制（app 自己的 OKX 回补就会改它），写死窗口与行数
# 的断言会在库被重新生成后变成假绿（评审 NOTE：那时 `len(got) > 0` 照样成立、
# 却什么也没证明）。故窗口一律由 bounds() 推出，期望值一律与同库的真实存量比。
# 缺库（CI 精简检出）与缺所需版式一律 pytest.skip——bare return 会把"什么也没跑"
# 报成 PASS（仓库另两处同类守卫用的就是 skip：test_pa_replay_smoke / test_seed_recordings）。
# --------------------------------------------------------------------------- #

def _demo_db(tmp_path):
    import shutil
    from pathlib import Path

    src = Path(__file__).resolve().parents[2] / "data" / "demo.sqlite"
    if not src.exists():
        pytest.skip("demo market db missing (data/demo.sqlite) — run scripts/ensure_demo_db.py")
    copy = tmp_path / "demo.sqlite"
    shutil.copyfile(src, copy)                 # 只读校验，绝不动仓库里的那份
    return SQLiteMarketData(copy)


def test_shipped_demo_db_window_before_the_exact_sliver_is_not_silently_empty(tmp_path):
    """出厂库回归（审计 52 方向）：一小段精确 15m 曾让 1m 覆盖的窗口返回零棒。"""
    db = _demo_db(tmp_path)
    try:
        base = db.bounds("SOL-USDT-SWAP", "1m")
        sliver = db.bounds("SOL-USDT-SWAP", "15m")
        if base is None or sliver is None or sliver[0] <= base[0]:
            pytest.skip("demo db lacks a 15m sliver starting after its 1m base")
        # 窗口：1m 底料起点 → 精确 15m 起点之前一毫秒（整段落在精确存量之外）
        start, end = base[0], sliver[0] - 1

        got = list(db.iter_candles("SOL-USDT-SWAP", "15m", start, end))

        assert db._exact_count("SOL-USDT-SWAP", "15m", start, end) == 0   # 精确一行没有
        assert len(got) > 0                                              # 却不许是零棒
        assert max(c["ts"] for c in got) < sliver[0]                     # 确系 1m 派生
        assert db.count_candles("SOL-USDT-SWAP", "15m", start, end) == len(got)
    finally:
        db.close()


@pytest.mark.parametrize("bar", ["1H", "15m"])
def test_shipped_demo_db_one_bar_early_start_still_serves_real_stored_rows(tmp_path, bar):
    """出厂库回归（本轮反向锁）：起点只早**一根**就让覆盖判定失手，旧闸门于此
    把真实存量整段换成一段更薄的 1m 派生，而且毫无披露。

    working-tree 的出厂库上两个方向都在：1H 1153 根真实存量 vs 354 根派生，
    15m 318 根 vs 43 根（1m 底料在那一段是稀疏的）。期望值全部从同一个库里读出。
    """
    db = _demo_db(tmp_path)
    try:
        exact = db.bounds("SOL-USDT-SWAP", bar)
        if exact is None:
            pytest.skip(f"demo db has no exact SOL-USDT-SWAP {bar} rows")
        start, end = exact[0] - bar_to_ms(bar), exact[1]     # 起点早一根
        stored = db._exact_count("SOL-USDT-SWAP", bar, start, end)
        derived = db._derived_count("SOL-USDT-SWAP", bar, start, end)
        if derived >= stored:
            pytest.skip(f"demo db's 1m base is not thinner than its {bar} table on this window")

        got = list(db.iter_candles("SOL-USDT-SWAP", bar, start, end))

        assert len(got) == stored and got[0]["ts"] == exact[0]   # 存量原样，不是派生
        assert db.count_candles("SOL-USDT-SWAP", bar, start, end) == stored
    finally:
        db.close()


def test_shipped_demo_db_window_before_the_1m_base_serves_stored_rows(tmp_path):
    """出厂库回归：精确表比 1m 底料往前伸得更远时，整段落在底料之前的窗口的
    派生是**零根**——旧闸门让它赢，于是 581 行真实存量变成 0 根，而零棒提示
    还会断言"这个窗口没有存量"。"""
    db = _demo_db(tmp_path)
    try:
        base = db.bounds("SOL-USDT-SWAP", "1m")
        if base is None:
            pytest.skip("demo db has no SOL-USDT-SWAP 1m base")
        deeper = [(row["bar"], row["start_ms"])
                  for row in db.dataset_summaries()
                  if row["inst"] == "SOL-USDT-SWAP" and row["bar"] != "1m"
                  and row["start_ms"] < base[0]]
        if not deeper:
            pytest.skip("demo db has no exact table reaching further back than its 1m base")
        bar, lo = deeper[0]
        start, end = lo - bar_to_ms(bar), base[0] - 1

        got = list(db.iter_candles("SOL-USDT-SWAP", bar, start, end))
        stored = db._exact_count("SOL-USDT-SWAP", bar, start, end)

        assert db._derived_count("SOL-USDT-SWAP", bar, start, end) == 0
        assert stored > 0 and len(got) == stored      # 真实存量，不是零棒
        assert db.count_candles("SOL-USDT-SWAP", bar, start, end) == stored
    finally:
        db.close()
