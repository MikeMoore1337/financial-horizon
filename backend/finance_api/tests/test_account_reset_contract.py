"""Only synthetic requests; no destructive database actions."""
from __future__ import annotations

import json
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
import pytest

from backend.finance_api.account_reset_contract import parse_account_reset_request
from backend.finance_db.ledger_service import FinanceCommandError, _opaque_etag


@pytest.fixture
def wire():
    app = FastAPI()

    @app.post("/synthetic-reset-contract")
    async def parse(request: Request):
        try:
            result = await parse_account_reset_request(request)
            return {"profile_id": str(result.expected_profile), "revision": result.expected_revision,
                    "request_id": str(result.request_id)}
        except FinanceCommandError as error:
            return JSONResponse({"code": error.code}, status_code=error.status)

    profile, mutation = uuid4(), uuid4()
    body = {"profile_id": str(profile), "revision": 7, "confirmation": "СБРОСИТЬ"}
    headers = {"X-FH-Expected-Profile": str(profile), "If-Match": _opaque_etag(profile, 7),
               "Idempotency-Key": str(mutation)}
    with TestClient(app) as client:
        yield client, body, headers


def test_exact_confirmation_and_all_preconditions(wire):
    client, body, headers = wire
    response = client.post("/synthetic-reset-contract", json=body, headers=headers)
    assert response.status_code == 200
    assert response.json() == {"profile_id": body["profile_id"], "revision": 7,
                               "request_id": headers["Idempotency-Key"]}


@pytest.mark.parametrize("change", [
    {"confirmation": "сбросить"}, {"confirmation": "СБРОСИТЬ "}, {"revision": True},
    {"revision": -1}, {"revision": 9007199254740992}, {"owner_user_id": "a" * 32},
    {"profile_id": "invalid"}, {"profile_id": None},
])
def test_malformed_or_ambiguous_request_is_rejected(wire, change):
    client, body, headers = wire
    response = client.post("/synthetic-reset-contract", json={**body, **change}, headers=headers)
    assert response.status_code == 422


@pytest.mark.parametrize("header", ["X-FH-Expected-Profile", "If-Match", "Idempotency-Key"])
def test_missing_or_duplicate_precondition_rejected(wire, header):
    client, body, headers = wire
    missing = {key: value for key, value in headers.items() if key != header}
    assert client.post("/synthetic-reset-contract", json=body, headers=missing).status_code == 422
    duplicate = [*headers.items(), (header, headers[header])]
    assert client.post("/synthetic-reset-contract", json=body, headers=duplicate).status_code == 422


def test_duplicate_json_keys_and_oversize_payload_fail_closed(wire):
    client, body, headers = wire
    ambiguous = json.dumps(body)[:-1] + ', "revision": 7}'
    typed = {**headers, "Content-Type": "application/json"}
    assert client.post("/synthetic-reset-contract", content=ambiguous, headers=typed).status_code == 422
    assert client.post("/synthetic-reset-contract", content=" " * 1025, headers=typed).status_code == 413
