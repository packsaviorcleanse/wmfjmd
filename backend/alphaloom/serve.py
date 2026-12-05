# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""单进程入口：uvicorn alphaloom.serve:app --port 8000（demo.bat 用）。"""
from __future__ import annotations
import sys
from pathlib import Path
from alphaloom.api.app import create_app

REPO = Path(__file__).resolve().parents[2]

def create_default_app():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    data = REPO / "data"
    runs_dir = REPO / "runs"
    data.mkdir(parents=True, exist_ok=True)
    runs_dir.mkdir(parents=True, exist_ok=True)
    return create_app(db_path=data / "demo.sqlite", runs_db=data / "runs.sqlite",
                      record_dir=runs_dir, blueprints_dir=REPO / "blueprints",
                      user_blueprints_dir=REPO / "blueprints" / "user",
                      frontend_dist=REPO / "frontend" / "dist",
                      # No explicit llm_db: offline replay uses the compact,
                      # immutable demo seed; live mode records separately.
                      llm_db=None,
                      # 经验库发现的收容根（蓝图钉的相对 db_path 按它解析）。
                      # 显式传，不靠 app.py 里数 parents 的兜底。
                      repo_root=REPO)

app = create_default_app()
