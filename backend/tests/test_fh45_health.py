"""Real FastAPI and SQLite readiness, without pretending to test PostgreSQL."""
from pathlib import Path
import sqlite3
import sys

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from backend.fh_email_auth.health import mount_health_routes


def test_readiness_distinguishes_sqlite_failure_and_recovery(tmp_path):
    path = tmp_path / "private.sqlite3"
    with sqlite3.connect(path) as db:
        db.executescript("CREATE TABLE users(id INTEGER); CREATE TABLE sessions(id INTEGER);")
    app = FastAPI()
    mount_health_routes(app, auth_required=True, auth_path=path, finance_engine=None)
    with TestClient(app) as client:
        assert client.get("/healthz").json() == {"status": "ok"}
        ready = client.get("/readyz")
        assert ready.status_code == 200 and ready.headers["cache-control"] == "no-store"
        moved = path.with_suffix(".offline")
        path.rename(moved)
        failed = client.get("/readyz")
        assert failed.status_code == 503 and failed.json() == {"status": "unavailable"}
        assert failed.headers["cache-control"] == "no-store"
        assert not path.exists()
        assert client.get("/healthz").status_code == 200
        moved.rename(path)
        assert client.get("/readyz").status_code == 200


def test_disabled_auth_does_not_create_sqlite(tmp_path):
    path = tmp_path / "absent.sqlite3"
    app = FastAPI()
    mount_health_routes(app, auth_required=False, auth_path=path, finance_engine=None)
    with TestClient(app) as client:
        assert client.get("/readyz").status_code == 200
    assert not path.exists()


def test_readiness_never_exposes_driver_exception(tmp_path):
    path = tmp_path / "corrupt.sqlite3"
    path.write_text("private-test-marker", encoding="utf-8")
    app = FastAPI()
    mount_health_routes(app, auth_required=True, auth_path=path, finance_engine=None)
    with TestClient(app) as client:
        response = client.get("/readyz")
        assert response.status_code == 503
        assert response.json() == {"status": "unavailable"}
        assert "private-test-marker" not in response.text
