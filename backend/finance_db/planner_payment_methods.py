"""Non-cash payment metadata, scoped to a revisioned regular expense."""
from __future__ import annotations

import base64
import binascii
import json
import re
from urllib.parse import parse_qsl, urlsplit

from sqlalchemy import text

from .ledger_service import FinanceCommandError, _reject

# Six legacy-sized QR images plus bounded labels fit a single revision.
MAX_CLOUD_PAYMENT_BYTES = 1_600_000
MAX_PROFILE_PAYMENT_BYTES = 6_000_000
MAX_QR_BYTES = 192 * 1024
MAX_QR_TOTAL_CHARS = 2_000_000
_TYPES = {"payment_url", "sbp_link", "requisites", "instructions", "qr_image"}
_SECRET = re.compile(
    r"(?a:\b(?:password|passphrase|cvv|cvc|pin|otp|secret|token|access[_-]?token|api[_-]?key|authorization)\b)"
    r"|парол[ьяеи]|секрет|токен|пин.код", re.IGNORECASE
)
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_URL = re.compile(r"^https://[a-z0-9.-]+(?::[0-9]{1,5})?(?:[/?#]|$)", re.IGNORECASE | re.ASCII)
_QR = re.compile(r"data:image/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})", re.ASCII)


def _invalid():
    raise _reject("Некорректные или слишком большие способы оплаты")


def _length(value):
    try:
        return len(value.encode("utf-16-le")) // 2
    except UnicodeError:
        _invalid()


def _qr(value):
    match = _QR.fullmatch(value)
    if not match or len(match[2]) % 4 or len(match[2]) > ((MAX_QR_BYTES + 2) // 3) * 4:
        _invalid()
    try:
        raw = base64.b64decode(match[2], validate=True)
    except (ValueError, binascii.Error):
        _invalid()
    if len(raw) > MAX_QR_BYTES or not (
        (match[1] == "png" and raw.startswith(b"\x89PNG\r\n\x1a\n"))
        or (match[1] == "jpeg" and raw.startswith(b"\xff\xd8\xff"))
        or (match[1] == "webp" and raw.startswith(b"RIFF") and raw[8:12] == b"WEBP")
    ):
        _invalid()


def _url(value):
    if not _URL.match(value) or "\\" in value or _CONTROL.search(value) or any(char.isspace() for char in value):
        _invalid()
    try:
        parsed = urlsplit(value)
        host = parsed.hostname or ""
        if (parsed.scheme.lower() != "https" or parsed.username or parsed.password
                or not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*\.?", host, re.ASCII)
                or re.match(r"^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)", host)
                or (parsed.port is not None and not 1 <= parsed.port <= 65535)
                or any(_SECRET.search(key) for key, _ in parse_qsl(parsed.query, keep_blank_values=True))):
            _invalid()
    except ValueError:
        _invalid()


def validate_payment_methods(methods):
    if type(methods) is not list or len(methods) > 6:
        _invalid()
    try:
        encoded = json.dumps(methods, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        if len(encoded.encode("utf-8")) > MAX_CLOUD_PAYMENT_BYTES:
            _invalid()
    except (TypeError, ValueError, UnicodeError):
        _invalid()
    seen = set()
    primary = 0
    for method in methods:
        if type(method) is not dict:
            _invalid()
        kind = method.get("type")
        if type(kind) is not str or kind not in _TYPES:
            _invalid()
        field = "imageData" if kind == "qr_image" else "value"
        if set(method) != {"id", "type", "label", "primary", field}:
            _invalid()
        ident, label, value = method["id"], method["label"], method[field]
        if (type(ident) is not str or not ident or _length(ident) > 128
                or _CONTROL.search(ident) or ident in seen
                or type(label) is not str or not label.strip() or _length(label) > 80
                or _CONTROL.search(label) or _SECRET.search(label)
                or type(method["primary"]) is not bool or type(value) is not str):
            _invalid()
        seen.add(ident)
        primary += int(method["primary"])
        if kind == "qr_image":
            _qr(value)
        else:
            limit = {"requisites": 800, "instructions": 1200}.get(kind, 2048)
            if (not value.strip() or _length(value) > limit or "\x00" in value or _SECRET.search(value)):
                _invalid()
            if kind in {"payment_url", "sbp_link"}:
                _url(value)
    if methods and primary != 1:
        _invalid()
    return encoded


def apply_payment_methods(session, profile, ident, old, methods):
    encoded = validate_payment_methods(methods)
    if old["direction"] != "expense" or old["recurrence_unit"] not in ("month", "year"):
        raise FinanceCommandError("semantic_conflict", "Способы оплаты доступны для регулярного расхода", 409)
    # The caller holds the profile and entity locks. Preserve the legacy
    # per-image and aggregate QR limits; also bound total serialized metadata.
    other_bytes = session.execute(text("""
        SELECT COALESCE(sum(octet_length(payment_methods::text)),0)
        FROM obligations WHERE profile_id=:p AND id<>:id
    """), {"p": profile, "id": ident}).scalar_one()
    # JSONB adds spaces; use its actual wire length for the aggregate budget.
    size = session.execute(text("SELECT octet_length(CAST(CAST(:value AS jsonb) AS text))"),
                           {"value": encoded}).scalar_one() if methods else 0
    other_qr = session.execute(text("""
        SELECT COALESCE(sum(length(method->>'imageData')),0)
        FROM obligations AS o
        CROSS JOIN LATERAL jsonb_array_elements(o.payment_methods) AS method
        WHERE o.profile_id=:p AND o.id<>:id AND method->>'type'='qr_image'
    """), {"p": profile, "id": ident}).scalar_one()
    qr_chars = sum(len(method["imageData"]) for method in methods if method["type"] == "qr_image")
    if int(other_bytes) + size > MAX_PROFILE_PAYMENT_BYTES or int(other_qr) + qr_chars > MAX_QR_TOTAL_CHARS:
        raise FinanceCommandError("semantic_conflict", "Превышен лимит способов оплаты аккаунта", 409)
    session.execute(text("""
        UPDATE obligations SET payment_methods=CAST(:methods AS jsonb),
            entity_revision=entity_revision+1,updated_at=now()
        WHERE profile_id=:p AND id=:id
    """), {"p": profile, "id": ident, "methods": encoded if methods else None})
