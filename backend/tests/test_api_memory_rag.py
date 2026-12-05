# 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
"""Memory & RAG visibility endpoints (T6 backend).

The reflection loop's cross-run memory (ExperienceStore lessons) and the RAG
corpus were completely invisible: no API, no UI — the only way to "manage"
experience DBs was hand-rotating ``.bak`` files. These five read-only GET
endpoints are the contract the Memory/Knowledge panels are built against:

- GET /api/experience/dbs                          — the ALLOWLIST
- GET /api/experience/lessons?db=&bucket=&limit=   — the lessons browser
- GET /api/experience/stats?db=                    — aggregate() verbatim
- GET /api/knowledge/docs                          — corpus listing
- GET /api/knowledge/docs/{id}                     — full doc text

Two safety properties are locked here, not just shapes:

1. **No client path is ever opened.** ``db`` is an id looked up in a
   server-built allowlist (default experience db + paths pinned by gallery
   blueprints). An absolute path, a traversal string, or any unknown id is a
   flat 404 — never a file open.
2. **Browsing can never corrupt or lock a live store.** Every read goes
   through a short-lived ``mode=ro`` URI connection, so a browse taken while a
   backtest holds a write transaction succeeds, and the db file's bytes are
   unchanged by browsing (a read-write ``ExperienceStore`` connect would run
   DDL — this endpoint must not).

Everything runs against a synthetic repo root under tmp_path; the user's live
``data/*.sqlite`` files are never touched.
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import alphaloom.nodes  # noqa: F401  triggers built-in node registration
from alphaloom.api import app as app_module
from alphaloom.api.app import create_app
from alphaloom.graph.model import NodeSpec
from alphaloom.knowledge.corpus import load_default_corpus
from alphaloom.memory.experience_store import ExperienceStore
from alphaloom.nodes.registry import create_instance
from alphaloom.runtime.context import RunContext, SimClock

_CANDLE = {"ts": 0, "open": 100, "high": 101, "low": 99, "close": 100, "volume": 1}


# --------------------------------------------------------------------------- #
# fixtures — a synthetic repo root: data/ + blueprints/ under tmp_path
# --------------------------------------------------------------------------- #
def _seed_xp(path: Path, rows) -> ExperienceStore:
    """Write rows through the real store (so the on-disk schema is the real one)."""
    store = ExperienceStore(path)
    for row in rows:
        store.write(**row)
    return store


def _row(bucket="trend_up", trade_key="k1", *, outcome="pred_hit", pnl=1.5,
         lesson="lesson text", ts=1_000, pred_dir="bullish",
         config_summary="ema=20"):
    return {"bucket": bucket, "trade_key": trade_key, "config_summary": config_summary,
            "outcome": outcome, "pnl": pnl, "lesson": lesson, "ts": ts,
            "pred_dir": pred_dir}


def _write_loom(bp_dir: Path, name: str, nodes: list[dict]) -> Path:
    f = bp_dir / f"{name}.loom"
    f.write_text(json.dumps({"schema_version": 1, "id": name, "name": name,
                             "nodes": nodes, "edges": []}, ensure_ascii=False),
                 encoding="utf-8")
    return f


@pytest.fixture
def repo(tmp_path) -> Path:
    root = tmp_path / "repo"
    (root / "data").mkdir(parents=True)
    (root / "blueprints").mkdir()
    return root


def _client(repo: Path, tmp_path: Path) -> TestClient:
    app = create_app(db_path=tmp_path / "demo.sqlite",
                     runs_db=tmp_path / "runs.sqlite",
                     record_dir=tmp_path,
                     blueprints_dir=repo / "blueprints",
                     user_blueprints_dir=repo / "blueprints" / "user",
                     frontend_dist=tmp_path / "no_dist",
                     repo_root=repo)
    client = TestClient(app)
    client._alphaloom_app = app     # so teardown can close the runs store
    return client


@pytest.fixture
def client(repo, tmp_path):
    c = _client(repo, tmp_path)
    yield c
    c._alphaloom_app.state.store.close()


# --------------------------------------------------------------------------- #
# GET /api/experience/dbs — the allowlist
# --------------------------------------------------------------------------- #
def test_dbs_lists_default_and_blueprint_pinned_dbs(repo, tmp_path):
    """The allowlist = the default data/experience.sqlite + every distinct
    experience db pinned by a gallery blueprint's params. Default sorts first."""
    _seed_xp(repo / "data" / "experience.sqlite", [_row(trade_key="d1")])
    _seed_xp(repo / "data" / "augur_xp.sqlite",
             [_row(trade_key="a1"), _row(trade_key="a2", bucket="range")])
    _write_loom(repo / "blueprints", "augur_reflective_v1", [
        {"id": "exp", "type": "experience_retrieve",
         "params": {"top_k": 3, "db_path": "data/augur_xp.sqlite"}},
    ])

    c = _client(repo, tmp_path)
    try:
        r = c.get("/api/experience/dbs")
        assert r.status_code == 200, r.text
        assert r.json() == {"dbs": [
            {"id": "experience", "file": "data/experience.sqlite", "lessons": 1},
            {"id": "augur_xp", "file": "data/augur_xp.sqlite", "lessons": 2},
        ]}
    finally:
        c._alphaloom_app.state.store.close()


def test_dbs_omits_default_when_it_does_not_exist(client):
    """No default db on disk yet -> it is simply absent (never conjured)."""
    assert client.get("/api/experience/dbs").json() == {"dbs": []}
    assert not (client._alphaloom_app.state.repo_root / "data" / "experience.sqlite").exists()


def test_dbs_excludes_pinned_file_that_does_not_exist_and_never_creates_it(repo, tmp_path):
    """A blueprint may pin a db that was never written (or was rotated away to
    a .bak). It must be excluded — and probing must NOT create it."""
    _write_loom(repo / "blueprints", "ghost", [
        {"id": "exp", "type": "experience_write",
         "params": {"db_path": "data/never_written.sqlite"}},
    ])
    c = _client(repo, tmp_path)
    try:
        assert c.get("/api/experience/dbs").json() == {"dbs": []}
    finally:
        c._alphaloom_app.state.store.close()
    assert not (repo / "data" / "never_written.sqlite").exists()


def test_dbs_excludes_file_without_experience_schema(repo, tmp_path):
    """The file exists but is some other sqlite (or junk): excluded by the
    schema probe, and the probe does not add the schema to it."""
    other = repo / "data" / "not_xp.sqlite"
    conn = sqlite3.connect(str(other))
    conn.execute("CREATE TABLE something_else (a INTEGER)")
    conn.commit()
    conn.close()
    junk = repo / "data" / "junk.sqlite"
    junk.write_bytes(b"this is not a database at all")
    _write_loom(repo / "blueprints", "other", [
        {"id": "a", "type": "experience_retrieve", "params": {"db_path": "data/not_xp.sqlite"}},
        {"id": "b", "type": "experience_retrieve", "params": {"db_path": "data/junk.sqlite"}},
    ])
    c = _client(repo, tmp_path)
    try:
        assert c.get("/api/experience/dbs").json() == {"dbs": []}
    finally:
        c._alphaloom_app.state.store.close()
    tables = sqlite3.connect(str(other)).execute(
        "SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    assert [t[0] for t in tables] == ["something_else"]
    assert junk.read_bytes() == b"this is not a database at all"


def test_dbs_dedupes_the_same_path_pinned_by_many_nodes_and_blueprints(repo, tmp_path):
    """augur_reflective pins the same xp db from retrieve + write nodes, and two
    blueprint variants may share one. One entry, not four."""
    _seed_xp(repo / "data" / "shared_xp.sqlite", [_row()])
    for name in ("v1", "v2"):
        _write_loom(repo / "blueprints", name, [
            {"id": "exp", "type": "experience_retrieve",
             "params": {"db_path": "data/shared_xp.sqlite"}},
            {"id": "wr", "type": "experience_write",
             "params": {"db_path": "./data/shared_xp.sqlite"}},
            {"id": "cal", "type": "calibration_retrieve",
             "params": {"db_path": "data/shared_xp.sqlite"}},
        ])
    c = _client(repo, tmp_path)
    try:
        dbs = c.get("/api/experience/dbs").json()["dbs"]
        assert [d["id"] for d in dbs] == ["shared_xp"]
    finally:
        c._alphaloom_app.state.store.close()


def test_dbs_skips_malformed_loom_files_quietly(repo, tmp_path):
    """A half-written / hand-edited .loom must not 500 the whole listing."""
    (repo / "blueprints" / "broken.loom").write_text("{not json", encoding="utf-8")
    (repo / "blueprints" / "scalar.loom").write_text("42", encoding="utf-8")
    (repo / "blueprints" / "weird_nodes.loom").write_text(
        json.dumps({"id": "w", "nodes": "not-a-list"}), encoding="utf-8")
    (repo / "blueprints" / "weird_params.loom").write_text(
        json.dumps({"id": "w2", "nodes": [{"type": "experience_retrieve",
                                           "params": ["not", "a", "dict"]},
                                          {"type": "experience_retrieve",
                                           "params": {"db_path": 17}}]}),
        encoding="utf-8")
    _seed_xp(repo / "data" / "experience.sqlite", [_row()])
    c = _client(repo, tmp_path)
    try:
        r = c.get("/api/experience/dbs")
        assert r.status_code == 200, r.text
        assert [d["id"] for d in r.json()["dbs"]] == ["experience"]
    finally:
        c._alphaloom_app.state.store.close()


def test_dbs_ignores_db_path_params_of_non_experience_nodes(repo, tmp_path):
    """Only the experience-family node types contribute paths; a random node
    that happens to have a `db_path` param is not an experience db source."""
    _seed_xp(repo / "data" / "somewhere.sqlite", [_row()])
    _write_loom(repo / "blueprints", "unrelated", [
        {"id": "x", "type": "candle_feed",
         "params": {"inst": "SOL-USDT-SWAP", "bar": "5m",
                    "db_path": "data/somewhere.sqlite"}},
    ])
    c = _client(repo, tmp_path)
    try:
        assert c.get("/api/experience/dbs").json() == {"dbs": []}
    finally:
        c._alphaloom_app.state.store.close()


# --------------------------------------------------------------------------- #
# containment: a pinned db_path may not escape the repo root
#
# A .loom in the gallery is not always server-authored — POST /api/blueprints
# writes client-supplied blueprints into the user folder, and those are walked
# for pinned db paths too. `_contained` is the whole guard between that and an
# arbitrary path on the box, so it gets its own tests: the 8-shape probe test
# above attacks the `db` ID parameter (rejected by dict lookup, before any path
# logic runs) and therefore never exercises this code at all.
# --------------------------------------------------------------------------- #
@pytest.mark.parametrize("shape", [
    "../outside.sqlite",            # one level out of the repo root
    "..\\outside.sqlite",           # ...with a Windows separator
    "data/../../outside.sqlite",    # traversal laundered through a real subdir
    "./data/../../outside.sqlite",
])
def test_dbs_skips_pinned_paths_that_escape_the_repo_root(repo, tmp_path, shape):
    """A REAL, schema-valid experience db sitting outside the repo root stays
    invisible no matter how a blueprint spells the way out to it."""
    _seed_xp(tmp_path / "outside.sqlite", [_row(lesson="OUTSIDE")])
    _seed_xp(repo / "data" / "experience.sqlite", [_row(lesson="inside")])
    _write_loom(repo / "blueprints", "escapee", [
        {"id": "exp", "type": "experience_retrieve", "params": {"db_path": shape}},
    ])
    c = _client(repo, tmp_path)
    try:
        dbs = c.get("/api/experience/dbs").json()["dbs"]
        assert [d["id"] for d in dbs] == ["experience"], dbs
        # and no id addresses it, so its lessons are unreachable
        for probe in ("outside", "outside.sqlite"):
            r = c.get("/api/experience/lessons", params={"db": probe})
            assert r.status_code == 404
            assert "OUTSIDE" not in r.text
    finally:
        c._alphaloom_app.state.store.close()


def test_dbs_skips_an_absolute_pinned_path_outside_the_repo_root(repo, tmp_path):
    """Absolute pins are resolved, not trusted: outside the root -> skipped.
    (Inside the root an absolute pin is fine — the next test locks that, so the
    guard is containment and not a blanket ban on absolute paths.)"""
    outside = tmp_path / "outside.sqlite"
    _seed_xp(outside, [_row(lesson="OUTSIDE")])
    _write_loom(repo / "blueprints", "abs_escapee", [
        {"id": "exp", "type": "experience_write",
         "params": {"db_path": str(outside)}},
        {"id": "exp2", "type": "experience_retrieve",
         "params": {"db_path": outside.as_posix()}},
    ])
    c = _client(repo, tmp_path)
    try:
        r = c.get("/api/experience/dbs")
        assert r.status_code == 200, r.text
        assert r.json() == {"dbs": []}
        assert "OUTSIDE" not in r.text
    finally:
        c._alphaloom_app.state.store.close()


def test_dbs_accepts_an_absolute_pinned_path_inside_the_repo_root(repo, tmp_path):
    """The predicate is containment, not path style — an absolute pin that
    lands inside the repo root is a legitimate db and IS listed."""
    inside = repo / "data" / "abs_xp.sqlite"
    _seed_xp(inside, [_row()])
    _write_loom(repo / "blueprints", "abs_inside", [
        {"id": "exp", "type": "experience_retrieve",
         "params": {"db_path": str(inside)}},
    ])
    c = _client(repo, tmp_path)
    try:
        assert [d["id"] for d in c.get("/api/experience/dbs").json()["dbs"]] == ["abs_xp"]
    finally:
        c._alphaloom_app.state.store.close()


def test_dbs_never_exposes_a_non_experience_sqlite_outside_the_corpus_of_lessons(repo, tmp_path):
    """Cross-class containment: the probe is the only reader, and it returns
    None for anything without an `experience` table — so a pinned .env, a
    recording db, or a git object is neither listed nor read, and the response
    gives no oracle distinguishing 'absent' from 'wrong schema'."""
    (repo / "data" / ".env").write_text("LLM_API_KEY=sk-SECRET\n", encoding="utf-8")
    llm = repo / "data" / "llm_calls.sqlite"
    conn = sqlite3.connect(str(llm))
    conn.execute("CREATE TABLE calls (id INTEGER, prompt TEXT)")
    conn.execute("INSERT INTO calls VALUES (1, 'SECRET PROMPT')")
    conn.commit()
    conn.close()
    _write_loom(repo / "blueprints", "sniffer", [
        {"id": "a", "type": "experience_retrieve", "params": {"db_path": "data/.env"}},
        {"id": "b", "type": "experience_retrieve",
         "params": {"db_path": "data/llm_calls.sqlite"}},
        {"id": "c", "type": "experience_retrieve",
         "params": {"db_path": "data/absent.sqlite"}},
    ])
    c = _client(repo, tmp_path)
    try:
        r = c.get("/api/experience/dbs")
        assert r.json() == {"dbs": []}      # absent and wrong-schema look identical
        assert "SECRET" not in r.text
    finally:
        c._alphaloom_app.state.store.close()


# --------------------------------------------------------------------------- #
# GET /api/experience/lessons
# --------------------------------------------------------------------------- #
@pytest.fixture
def seeded(repo, tmp_path):
    """Default db with 4 lessons across two buckets, oldest written first."""
    _seed_xp(repo / "data" / "experience.sqlite", [
        _row(bucket="trend_up", trade_key="t1", lesson="first", ts=1_000,
             pred_dir="bullish", outcome="pred_hit", pnl=1.0),
        _row(bucket="range", trade_key="r1", lesson="second", ts=2_000,
             pred_dir="neutral", outcome="pred_miss", pnl=-0.5),
        _row(bucket="trend_up", trade_key="t2", lesson="third", ts=3_000,
             pred_dir="bearish", outcome="pred_miss", pnl=-2.0),
        _row(bucket="trend_up", trade_key="t3", lesson="fourth", ts=4_000,
             pred_dir="bullish", outcome="pred_hit", pnl=3.25),
    ])
    c = _client(repo, tmp_path)
    yield c
    c._alphaloom_app.state.store.close()


def test_lessons_returns_every_stored_column_newest_first(seeded):
    r = seeded.get("/api/experience/lessons", params={"db": "experience"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["db"] == "experience"
    assert body["bucket"] is None
    assert body["limit"] == 100
    rows = body["lessons"]
    assert [row["lesson"] for row in rows] == ["fourth", "third", "second", "first"]
    assert rows[0] == {"bucket": "trend_up", "trade_key": "t3",
                       "config_summary": "ema=20", "outcome": "pred_hit",
                       "pnl": 3.25, "lesson": "fourth", "ts": 4_000,
                       "pred_dir": "bullish"}


def test_lessons_bucket_filter(seeded):
    body = seeded.get("/api/experience/lessons",
                      params={"db": "experience", "bucket": "trend_up"}).json()
    assert body["bucket"] == "trend_up"
    assert [row["lesson"] for row in body["lessons"]] == ["fourth", "third", "first"]
    assert {row["bucket"] for row in body["lessons"]} == {"trend_up"}


def test_lessons_unknown_bucket_is_empty_list_not_422(seeded):
    """Buckets are an open set in principle (derive_regime_bucket may grow new
    ones, and a rotated db may hold historical names) — an unknown bucket is an
    empty result, never a validation error."""
    r = seeded.get("/api/experience/lessons",
                   params={"db": "experience", "bucket": "chop_2026"})
    assert r.status_code == 200, r.text
    assert r.json()["lessons"] == []


def test_lessons_limit_is_honoured_and_clamped(seeded):
    body = seeded.get("/api/experience/lessons",
                      params={"db": "experience", "limit": 2}).json()
    assert body["limit"] == 2
    assert [row["lesson"] for row in body["lessons"]] == ["fourth", "third"]

    # clamped to the 500 ceiling, and to a floor of 1 — never a raw client number
    assert seeded.get("/api/experience/lessons",
                      params={"db": "experience", "limit": 99_999}).json()["limit"] == 500
    assert seeded.get("/api/experience/lessons",
                      params={"db": "experience", "limit": 0}).json()["limit"] == 1
    assert seeded.get("/api/experience/lessons",
                      params={"db": "experience", "limit": -5}).json()["limit"] == 1


def test_lessons_unknown_db_id_is_404(seeded):
    r = seeded.get("/api/experience/lessons", params={"db": "nope"})
    assert r.status_code == 404, r.text
    assert "nope" in r.json()["detail"]


def test_lessons_never_opens_a_client_supplied_path(seeded, tmp_path, repo):
    """`db` is an id resolved in the server-built allowlist — never a path.

    A real, schema-valid experience db that is NOT in the allowlist stays
    unreadable no matter how it is addressed: by absolute path, by
    repo-relative path, or by traversal.
    """
    outside = tmp_path / "outside.sqlite"
    _seed_xp(outside, [_row(lesson="SECRET")])
    for probe in (str(outside), outside.as_posix(), "data/experience.sqlite",
                  "../../data/experience.sqlite", "..\\..\\data\\experience.sqlite",
                  "data/experience", "./experience", "experience.sqlite"):
        r = seeded.get("/api/experience/lessons", params={"db": probe})
        assert r.status_code == 404, (probe, r.status_code, r.text)
        assert "SECRET" not in r.text
    # ...and the allowlisted id still works, so the 404s are about the key
    # shape, not a broken endpoint.
    assert seeded.get("/api/experience/lessons",
                      params={"db": "experience"}).status_code == 200


# --------------------------------------------------------------------------- #
# GET /api/experience/stats — aggregate() verbatim
# --------------------------------------------------------------------------- #
def test_stats_passes_aggregate_through_verbatim(seeded, repo):
    r = seeded.get("/api/experience/stats", params={"db": "experience"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["db"] == "experience"

    store = ExperienceStore(repo / "data" / "experience.sqlite")
    for bucket, stats in body["buckets"].items():
        assert stats == store.aggregate(bucket=bucket), bucket
    # the two seeded buckets are present, plus the canonical regime buckets
    assert {"trend_up", "trend_down", "range"} <= set(body["buckets"])
    assert body["buckets"]["trend_up"] == {
        "bullish": {"n": 2, "hits": 2, "rate": 1.0},
        "bearish": {"n": 1, "hits": 0, "rate": 0.0},
        "neutral": {"n": 0, "hits": 0, "rate": 0.0},
    }


def test_stats_includes_buckets_that_are_not_canonical(repo, tmp_path):
    _seed_xp(repo / "data" / "experience.sqlite",
             [_row(bucket="squeeze", trade_key="s1", pred_dir="bullish",
                   outcome="pred_hit")])
    c = _client(repo, tmp_path)
    try:
        buckets = c.get("/api/experience/stats",
                        params={"db": "experience"}).json()["buckets"]
        assert buckets["squeeze"]["bullish"] == {"n": 1, "hits": 1, "rate": 1.0}
    finally:
        c._alphaloom_app.state.store.close()


def test_stats_unknown_db_id_is_404(seeded):
    assert seeded.get("/api/experience/stats",
                      params={"db": "nope"}).status_code == 404


# --------------------------------------------------------------------------- #
# read-only safety — browsing a LIVE store
# --------------------------------------------------------------------------- #
def test_browsing_while_a_writer_holds_the_db_does_not_raise_or_lock(seeded, repo):
    """A backtest may be writing lessons while the user browses. The browse
    opens a short-lived mode=ro connection, so it reads the committed image
    without contending for the writer's lock (this is the Windows lock-error
    regression guard)."""
    db = repo / "data" / "experience.sqlite"
    writer = sqlite3.connect(str(db))
    try:
        writer.execute("BEGIN IMMEDIATE")           # RESERVED lock held
        writer.execute(
            """INSERT INTO experience (bucket, trade_key, config_summary,
                                       outcome, pnl, lesson, ts, pred_dir)
               VALUES ('trend_up','uncommitted','c','pred_hit',1.0,'IN FLIGHT',9000,'bullish')""")
        r = seeded.get("/api/experience/lessons", params={"db": "experience"})
        assert r.status_code == 200, r.text
        assert "IN FLIGHT" not in r.text            # uncommitted stays invisible
        assert seeded.get("/api/experience/stats",
                          params={"db": "experience"}).status_code == 200
        assert seeded.get("/api/experience/dbs").status_code == 200
    finally:
        writer.rollback()
        writer.close()


def _rotate_between_discovery_and_read(monkeypatch, db: Path):
    """Simulate the hand-rotation race: the allowlist is built (the file is
    there and probes clean), then the user renames it to .bak before the
    endpoint gets to read it."""
    real = app_module.discover_experience_dbs

    def discover_then_rotate(*args, **kwargs):
        entries = real(*args, **kwargs)
        if db.exists():
            db.rename(db.with_name(db.name + ".bak"))
        return entries

    monkeypatch.setattr(app_module, "discover_experience_dbs", discover_then_rotate)


def test_lessons_404s_when_the_db_is_rotated_away_after_discovery(
        seeded, repo, monkeypatch):
    """Hand-rotating a .bak mid-request is the exact workflow this feature
    exists to replace — it must not surface as a 500 sqlite traceback."""
    db = repo / "data" / "experience.sqlite"
    _rotate_between_discovery_and_read(monkeypatch, db)
    r = seeded.get("/api/experience/lessons", params={"db": "experience"})
    assert r.status_code == 404, r.text
    assert "rotated or removed" in r.json()["detail"]
    assert not db.exists()


def test_stats_404s_when_the_db_is_rotated_away_after_discovery(
        seeded, repo, monkeypatch):
    """Same guard on the stats path, which opens several connections in a row
    (buckets(), then one aggregate() per bucket) — any of them may lose the
    file, so the whole read is inside the guard."""
    db = repo / "data" / "experience.sqlite"
    _rotate_between_discovery_and_read(monkeypatch, db)
    r = seeded.get("/api/experience/stats", params={"db": "experience"})
    assert r.status_code == 404, r.text
    assert "rotated or removed" in r.json()["detail"]


def test_browsing_does_not_modify_the_db_file(seeded, repo):
    """Byte-for-byte proof that browsing never writes: a read-write
    ExperienceStore connect runs CREATE TABLE / ALTER TABLE DDL on every
    connection — the browse path must not go anywhere near that."""
    db = repo / "data" / "experience.sqlite"
    before = hashlib.sha256(db.read_bytes()).hexdigest()
    assert seeded.get("/api/experience/dbs").status_code == 200
    assert seeded.get("/api/experience/lessons", params={"db": "experience"}).status_code == 200
    assert seeded.get("/api/experience/stats", params={"db": "experience"}).status_code == 200
    assert hashlib.sha256(db.read_bytes()).hexdigest() == before
    assert not (db.parent / (db.name + "-journal")).exists()


# --------------------------------------------------------------------------- #
# GET /api/knowledge/docs — the corpus, keyed by the citation key
# --------------------------------------------------------------------------- #
def test_docs_listing_shape(client):
    r = client.get("/api/knowledge/docs")
    assert r.status_code == 200, r.text
    docs = r.json()["docs"]
    assert {d["id"] for d in docs} == {"grid", "dca", "price_action"}
    corpus_docs = load_default_corpus()
    for d in docs:
        assert set(d) == {"id", "title", "chars", "preview"}
        assert d["chars"] > 0
        assert 0 < len(d["preview"]) <= 201            # ~200 chars + ellipsis
        assert d["title"] and not d["title"].startswith("#")
    grid = next(d for d in docs if d["id"] == "grid")
    assert "Grid Trading" in grid["title"]
    assert grid["id"] in corpus_docs.doc_ids()


def test_docs_id_is_exactly_the_key_a_citation_carries(client):
    """CONTRACT LOCK for the citation chips: a citation emitted by the retrieve
    node is ``"<doc_id>: <snippet>"``, so the frontend resolves a chip to a doc
    by splitting on the first ": " — and that prefix is an id in this listing.
    Produced with a REAL citation from the node, not a hand-written string."""
    node = create_instance(NodeSpec("k", "knowledge_retrieve",
                                    {"query": "martingale risk", "top_k": 3}))
    citations = node.on_bar(RunContext(clock=SimClock(), run_id="t"),
                            {"candle": _CANDLE, "query": None})["citations"]
    assert citations, "expected the retrieve node to emit citations"

    ids = {d["id"] for d in client.get("/api/knowledge/docs").json()["docs"]}
    for citation in citations:
        doc_id = citation.split(": ", 1)[0]
        assert doc_id in ids, (citation, ids)
        # ...and that id resolves to a document whose text contains the snippet
        snippet = citation.split(": ", 1)[1].rstrip("…")
        doc = client.get(f"/api/knowledge/docs/{doc_id}").json()
        assert snippet[:60] in " ".join(doc["text"].split())


def test_doc_fetch_returns_full_text(client):
    r = client.get("/api/knowledge/docs/grid")
    assert r.status_code == 200, r.text
    body = r.json()
    assert set(body) == {"id", "title", "text"}
    assert body["id"] == "grid"
    listing = next(d for d in client.get("/api/knowledge/docs").json()["docs"]
                   if d["id"] == "grid")
    assert body["title"] == listing["title"]
    assert len(body["text"]) == listing["chars"]
    assert body["text"].startswith("#")             # full raw markdown, headings kept


def test_doc_fetch_unknown_id_is_404(client):
    r = client.get("/api/knowledge/docs/nosuchdoc")
    assert r.status_code == 404, r.text
    assert "nosuchdoc" in r.json()["detail"]


def test_doc_fetch_is_path_traversal_proof(client):
    """Lookup is a dict hit in the in-process corpus — there is no filesystem
    path built from input, so traversal shapes are just unknown ids."""
    for probe in ("..", "%2e%2e", "grid.md", "..%2F..%2Fetc%2Fpasswd",
                  "%2e%2e%2f%2e%2e%2fserve.py", "data%2Fgrid.md"):
        r = client.get(f"/api/knowledge/docs/{probe}")
        assert r.status_code == 404, (probe, r.status_code, r.text)
