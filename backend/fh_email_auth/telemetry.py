"""Fixed-code, bounded operational events. Never log request data or exceptions."""
import logging
from threading import Lock
import time

CODES = frozenset({"HTTP_5XX", "HTTP_TIMEOUT", "FINANCE_CONFLICT", "RATE_LIMIT",
                   "SMTP_FAILURE", "SMTP_QUOTA"})
LOG = logging.getLogger("fh.ops45")


class Events:
    def __init__(self):
        self._lock = Lock()
        self._minute = -1
        self._counts = {}

    def record(self, code):
        if code not in CODES:
            raise ValueError("Invalid operational event code")
        minute = int(time.monotonic() // 60)
        with self._lock:
            if minute != self._minute:
                self._minute = minute
                self._counts.clear()
            count = self._counts.get(code, 0)
            if count > 10:
                return
            self._counts[code] = count + 1
            event = code if count < 10 else "EVENT_OVERFLOW"
        LOG.warning("FH45_EVENT %s", event)

    def http(self, path, status):
        if not path.startswith("/api/"):
            return
        if status >= 500:
            self.record("HTTP_5XX")
            if status == 504:
                self.record("HTTP_TIMEOUT")
        elif status == 429:
            self.record("RATE_LIMIT")
        elif status in (409, 412) and path.startswith("/api/finance/"):
            self.record("FINANCE_CONFLICT")
