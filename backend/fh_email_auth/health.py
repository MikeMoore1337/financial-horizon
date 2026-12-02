"""Minimal internal health endpoints; never return dependency or account details."""
from contextlib import closing
from pathlib import Path
import sqlite3

from fastapi import FastAPI
from fastapi.responses import JSONResponse


def mount_health_routes(app: FastAPI, *, auth_required: bool, auth_path, finance_engine) -> None:
    def response(ready: bool):
        return JSONResponse({"status": "ok" if ready else "unavailable"},
                            status_code=200 if ready else 503,
                            headers={"Cache-Control": "no-store"})

    @app.get("/healthz", include_in_schema=False)
    def healthz():
        return response(True)

    @app.get("/readyz", include_in_schema=False)
    def readyz():
        try:
            if auth_required:
                path = Path(auth_path)
                if not path.is_file() or path.is_symlink():
                    return response(False)
                uri = path.absolute().as_uri() + "?mode=ro"
                with closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
                    db.execute("PRAGMA query_only=ON")
                    tables = {r[0] for r in db.execute(
                        "SELECT name FROM sqlite_master WHERE type='table' "
                        "AND name IN ('users','sessions')")}
                    if tables != {"users", "sessions"}:
                        return response(False)
            if finance_engine is not None:
                # Uses the bounded runtime connection pool, no account scope
                # or financial query. The transaction is rolled back on close.
                with finance_engine.connect() as conn:
                    if conn.exec_driver_sql("SELECT 1").scalar_one() != 1:
                        return response(False)
            return response(True)
        except Exception:
            # Driver errors can contain private paths or connection details.
            return response(False)
