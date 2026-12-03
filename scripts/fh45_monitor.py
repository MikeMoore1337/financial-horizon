#!/usr/bin/env python3
"""Personal FH CloudOps monitor: aggregate-only, bounded probes and TLS alerts."""
from __future__ import annotations

import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from email.message import EmailMessage
import fcntl
import json
import os
from pathlib import Path
import re
import smtplib
import sqlite3
import ssl
import stat
import subprocess
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

GIB = 1024 ** 3
HOST = "fin-horizon.mikemoore.top"
STATE_DIR = Path("/var/lib/fh45-monitor")
SERVICES = ("caddy.service", "fh-email-auth.service", "fh-finance-personal.service",
            "fh-finance-personal-backup.timer", "fh-auth-encrypted-backup.timer")
BACKUPS = (
    (Path("/var/backups/financial-horizon-finance"),
     re.compile(r"fh-finance-[0-9TZ]+\.pgdump\.gpg\Z"), "fh-finance-personal-backup.service"),
    (Path("/var/backups/financial-horizon-auth-encrypted"),
     re.compile(r"fh-auth-[0-9TZ]+-[0-9a-f]{8}\.sqlite3\.gpg\Z"), "fh-auth-encrypted-backup.service"),
)
EVENTS = ("HTTP_5XX", "HTTP_TIMEOUT", "FINANCE_CONFLICT", "RATE_LIMIT",
          "SMTP_FAILURE", "SMTP_QUOTA", "EVENT_OVERFLOW")
PG_SQL = """BEGIN READ ONLY; SET LOCAL statement_timeout = '2s';
SELECT pg_database_size(current_database()),
       (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend'),
       (SELECT count(*) FROM pg_stat_activity WHERE wait_event_type='Lock'),
       current_setting('max_connections')::integer; ROLLBACK;"""


class MonitorError(Exception):
    pass


def command(args, timeout=5):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    if result.returncode:
        raise MonitorError("PROBE_COMMAND_FAILED")
    return result.stdout.decode("utf-8", errors="strict").strip()


def cpu_ticks():
    fields = Path("/proc/stat").read_text().splitlines()[0].split()
    if fields[0] != "cpu" or len(fields) < 9:
        raise MonitorError("CPU_UNAVAILABLE")
    values = list(map(int, fields[1:9]))  # guest is already included in user/nice.
    return sum(values), values[3] + values[4]


def resources():
    total0, idle0 = cpu_ticks()
    time.sleep(1)
    total1, idle1 = cpu_ticks()
    if total1 <= total0 or not 0 <= idle1-idle0 <= total1-total0:
        raise MonitorError("CPU_SAMPLE_INVALID")
    mem = {}
    for line in Path("/proc/meminfo").read_text().splitlines():
        key, _, value = line.partition(":")
        if key in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
            mem[key] = int(value.split()[0]) * 1024
    disks = {}
    for key, path in (("root", "/"), ("postgres", "/srv/financial-horizon-finance/pgdata"),
                      ("auth_backups", str(BACKUPS[1][0] if BACKUPS[1][0].exists() else BACKUPS[1][0].parent))):
        st = os.statvfs(path)
        if not st.f_blocks:
            raise MonitorError("DISK_SAMPLE_INVALID")
        disks[key] = {"free_bytes": st.f_bavail*st.f_frsize,
                      "used_percent": round(100*(1-st.f_bavail/st.f_blocks), 2),
                      "free_inode_percent": round(100*st.f_favail/st.f_files, 2) if st.f_files else None}
    return {"cpu_percent": round(100*(1-(idle1-idle0)/(total1-total0)), 2),
            "ram_available_percent": round(100*mem["MemAvailable"]/mem["MemTotal"], 2),
            "swap_used_percent": round(100*(1-mem["SwapFree"]/mem["SwapTotal"]), 2)
            if mem["SwapTotal"] else 0, "disks": disks}


def postgres():
    raw = command(["docker", "exec", "-u", "postgres", "fh-finance-postgres", "psql",
                   "-X", "-w", "-U", "postgres", "-d", "fh_finance", "-qAt",
                   "-v", "ON_ERROR_STOP=1", "-c", PG_SQL], timeout=8)
    if not re.fullmatch(r"\d+\|\d+\|\d+\|\d+", raw):
        raise MonitorError("POSTGRES_SAMPLE_INVALID")
    size, clients, waits, maximum = map(int, raw.split("|"))
    if not maximum:
        raise MonitorError("POSTGRES_LIMIT_INVALID")
    return {"database_bytes": size, "client_connections_including_probe": clients,
            "max_connections": maximum, "connection_percent": round(100*clients/maximum, 2),
            "lock_waiters": waits}


def active_service(name):
    return command(["systemctl", "show", "-p", "ActiveState", "--value", name]) == "active"


def shared_gc_status():
    """Require a completed, recent GC execution, not systemd's default success.

    Monotonic timestamps survive wall clock correction and are scoped to this
    boot. A never-executed or stale unit is not evidence of working cleanup.
    """
    fields = ("Result", "ExecMainCode", "ExecMainStatus",
              "ExecMainStartTimestampMonotonic", "ExecMainExitTimestampMonotonic",
              "ActiveState")
    raw = command(["systemctl", "show", "docker-gc.service",
                   *["-p="+name for name in fields]])
    values = {}
    for line in raw.splitlines():
        key, sep, value = line.partition("=")
        if not sep or key not in fields or key in values:
            raise MonitorError("GC_STATUS_INVALID")
        values[key] = value
    if set(values) != set(fields):
        raise MonitorError("GC_STATUS_INVALID")
    if any(not values[key].isdigit() for key in fields[1:5]):
        raise MonitorError("GC_STATUS_INVALID")
    now_us = int(time.monotonic()*1_000_000)
    began = int(values["ExecMainStartTimestampMonotonic"])
    ended = int(values["ExecMainExitTimestampMonotonic"])
    running = values["ActiveState"] == "activating"
    running = running and 0 < began <= now_us and now_us-began <= 20*60*1_000_000
    age = (now_us-ended)/3_600_000_000 if 0 < began <= ended <= now_us else None
    completed = (values["Result"] == "success" and values["ExecMainCode"] == "1"
                 and values["ExecMainStatus"] == "0" and values["ActiveState"] == "inactive"
                 and age is not None and age <= 26)
    return {"timer_active": active_service("docker-gc.timer"),
            "last_result_ok": completed, "in_progress": running,
            "completed_age_hours": round(age, 3) if age is not None else None}


def restart_count(name):
    raw = command(["systemctl", "show", "-p", "NRestarts", "--value", name])
    return int(raw) if raw.isdigit() else None


def archive_metadata(directory, pattern, now):
    info = directory.lstat()
    if (directory.resolve(strict=True) != directory or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700):
        raise MonitorError("BACKUP_DIRECTORY_UNSAFE")
    times = []
    total = 0
    partial = False
    for path in directory.iterdir():
        if pattern.fullmatch(path.name):
            st = path.lstat()
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid()
                    or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size < 32):
                raise MonitorError("BACKUP_ARCHIVE_UNSAFE")
            times.append(st.st_mtime)
            total += st.st_size
        elif path.name.endswith(".partial"):
            st = path.lstat()
            partial |= not stat.S_ISREG(st.st_mode) or now-st.st_mtime > 1800
    age = (now-max(times))/3600 if times else None
    return {"fresh": age is not None and -1/60 <= age <= 26 and not partial,
            "age_hours": round(age, 3) if age is not None else None,
            "archives": len(times), "encrypted_bytes": total,
            "abandoned_partial": partial, "cryptographic_restore_verified": False}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def probe(url, require_no_store):
    opener = build_opener(ProxyHandler({}), NoRedirect())
    start = time.monotonic()
    req = Request(url, headers={"Host": HOST, "Accept": "application/json",
                                "Cache-Control": "no-store"}, method="GET")
    try:
        with opener.open(req, timeout=3) as response:
            status, cache = response.status, response.headers.get("Cache-Control", "")
    except HTTPError as exc:
        status, cache = exc.code, exc.headers.get("Cache-Control", "")
        exc.close()
    except (OSError, URLError):
        status, cache = 0, ""
    return {"ok": status == 200 and (not require_no_store or "no-store" in cache.lower()),
            "status": status, "latency_ms": round((time.monotonic()-start)*1000, 3)}


def auth_mail_quota(now):
    from scripts.fh_oauth_backup_drill import running_database, guarded_source
    source = running_database()
    guarded_source(source)
    with closing(sqlite3.connect(source.as_uri()+"?mode=ro", uri=True, timeout=2)) as db:
        db.execute("PRAGMA query_only=ON")
        return int(db.execute("SELECT count(*) FROM mail_reservations WHERE timestamp > ?",
                              (int(now)-86400,)).fetchone()[0])


def event_counts(lines):
    counts = Counter({code: 0 for code in EVENTS})
    for line in lines.splitlines():
        match = re.search(r"(?:^|\s)FH45_EVENT ([A-Z_]+)$", line)
        if match and match[1] in EVENTS:
            counts[match[1]] += 1
    return dict(counts)


def recent_events():
    # Only the fixed event format is returned. No request URLs or bodies.
    if not active_service("systemd-journald.service"):
        raise MonitorError("JOURNAL_UNAVAILABLE")
    result = subprocess.run(
        ["journalctl", "--unit=fh-email-auth.service", "--since=-6min",
         "--no-pager", "--output=cat", "--lines=1000",
         "--grep=FH45_EVENT [A-Z_]+$"],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=8, check=False,
    )
    # grep mode exits 1 on an empty match set. Never treat a real error as zero.
    if result.returncode == 1 and not result.stdout.strip() and not result.stderr.strip():
        return dict.fromkeys(EVENTS, 0)
    if result.returncode:
        raise MonitorError("JOURNAL_QUERY_FAILED")
    return event_counts(result.stdout.decode("utf-8", errors="strict"))


def collect(now):
    def safe(fn):
        try:
            return fn()
        except Exception:
            return None

    backups = []
    for path, pattern, unit in BACKUPS:
        data = safe(lambda: archive_metadata(path, pattern, now))
        if data is not None:
            data["last_result_ok"] = safe(
                lambda: command(["systemctl", "show", "-p", "Result", "--value", unit]) == "success")
        backups.append(data)
    local = "http://127.0.0.1:9138"
    return {"at_utc": datetime.fromtimestamp(now, timezone.utc).isoformat(),
            "resources": safe(resources), "postgres": safe(postgres),
            "services": {name: safe(lambda: active_service(name)) for name in SERVICES},
            "restarts": {name: safe(lambda: restart_count(name)) for name in SERVICES[:2]},
            "backups": backups,
            "health": {"live": safe(lambda: probe(local+"/healthz", True)),
                       "ready": safe(lambda: probe(local+"/readyz", True)),
                       "public": safe(lambda: probe("https://"+HOST+"/", False)),
                       "public_auth": safe(lambda: probe("https://"+HOST+"/api/auth/providers", True))},
            "mail_reservations_24h": safe(lambda: auth_mail_quota(now)),
            "events_6m_lower_bound": safe(recent_events),
            "docker_gc": safe(shared_gc_status)}


def evaluate(samples):
    latest = samples[-1]
    critical, warnings = set(), set()
    res, pg = latest.get("resources"), latest.get("postgres")
    if res is None:
        critical.add("RESOURCE_SAMPLE_MISSING")
    else:
        for disk in res["disks"].values():
            if (disk["free_bytes"] < 2*GIB or disk["used_percent"] >= 90
                    or (disk["free_inode_percent"] is not None and disk["free_inode_percent"] <= 5)):
                critical.add("DISK_CRITICAL")
            elif disk["free_bytes"] < 5*GIB or disk["used_percent"] >= 80:
                warnings.add("DISK_LOW")
        if res["ram_available_percent"] < 5:
            critical.add("MEMORY_CRITICAL")
        if res["swap_used_percent"] >= 80:
            warnings.add("SWAP_HIGH")
    previous = samples[-3:]
    if len(previous) == 3 and all(s.get("resources") is not None for s in previous):
        if all(s["resources"]["cpu_percent"] >= 85 for s in previous):
            warnings.add("CPU_SUSTAINED")
        if all(s["resources"]["ram_available_percent"] < 15 for s in previous):
            warnings.add("MEMORY_SUSTAINED")
    if pg is None:
        critical.add("POSTGRES_UNAVAILABLE")
    else:
        if pg["connection_percent"] >= 90:
            critical.add("POSTGRES_CONNECTIONS_CRITICAL")
        elif pg["connection_percent"] >= 70:
            warnings.add("POSTGRES_CONNECTIONS_HIGH")
        if len(previous) == 3 and all(s.get("postgres") and s["postgres"]["lock_waiters"] > 0
                                     for s in previous):
            warnings.add("POSTGRES_LOCK_WAITERS")
    if any(latest.get("services", {}).get(name) is not True for name in SERVICES):
        critical.add("SERVICE_INACTIVE")
    gc = latest.get("docker_gc")
    if not gc or gc.get("timer_active") is not True:
        critical.add("SHARED_DOCKER_GC_FAILED")
    elif gc.get("in_progress") is True:
        warnings.add("SHARED_DOCKER_GC_RUNNING")
    elif gc.get("last_result_ok") is not True:
        critical.add("SHARED_DOCKER_GC_FAILED")
    if len(samples) >= 2:
        for name, count in latest.get("restarts", {}).items():
            old = samples[-2].get("restarts", {}).get(name)
            if isinstance(count, int) and isinstance(old, int) and count > old:
                warnings.add("SERVICE_RESTARTED")
    for idx, name in enumerate(("POSTGRES_BACKUP", "AUTH_BACKUP")):
        backup = latest["backups"][idx]
        if backup is None or backup["fresh"] is not True or backup["last_result_ok"] is not True:
            critical.add(name+"_FAILED")
    if any(not (latest.get("health", {}).get(name) or {}).get("ok")
           for name in ("live", "ready", "public", "public_auth")):
        critical.add("HEALTH_PROBE_FAILED")
    quota = latest.get("mail_reservations_24h")
    if quota is None:
        warnings.add("SMTP_QUOTA_SAMPLE_MISSING")
    elif quota >= 80:
        critical.add("SMTP_QUOTA_EXHAUSTED")
    elif quota >= 72:
        warnings.add("SMTP_QUOTA_HIGH")
    counts = latest.get("events_6m_lower_bound")
    if counts is None:
        warnings.add("EVENT_SAMPLE_MISSING")
    else:
        if counts["HTTP_5XX"] >= 3 or counts["HTTP_TIMEOUT"] >= 2:
            critical.add("API_ERRORS")
        elif counts["HTTP_5XX"] or counts["HTTP_TIMEOUT"]:
            warnings.add("API_ERRORS")
        if counts["FINANCE_CONFLICT"] >= 10:
            warnings.add("CONFLICT_SURGE")
        if counts["RATE_LIMIT"] >= 10:
            warnings.add("RATE_LIMIT_SURGE")
        if counts["SMTP_FAILURE"] >= 3:
            critical.add("SMTP_FAILURE")
        elif counts["SMTP_FAILURE"]:
            warnings.add("SMTP_FAILURE")
        if counts["SMTP_QUOTA"]:
            critical.add("SMTP_QUOTA_EXHAUSTED")
        if counts["EVENT_OVERFLOW"]:
            warnings.add("EVENT_COUNT_TRUNCATED")
    return sorted(critical), sorted(warnings)


def alert_plan(state, critical, now, test=False):
    if any(t > now for t in state["attempts"]) or state["last_sent_at"] > now:
        return None  # Clock rollback: retain budget and fail closed until time catches up.
    attempts = [t for t in state["attempts"] if now-86400 < t <= now]
    state["attempts"] = attempts
    if len(attempts) >= 3 or (attempts and now-max(attempts) < 1800):
        return None
    if test:
        return "TEST", ["TEST_ALERT"]
    if critical:
        if critical != state["last_sent"] or now-state["last_sent_at"] >= 21600:
            return "INCIDENT", critical
    elif state["last_sent"]:
        return "RECOVERY", state["last_sent"]
    return None


def smtp_send(kind, codes):
    recipient = os.environ.get("FH45_ALERT_TO", "")
    if not re.fullmatch(r"[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+", recipient):
        raise MonitorError("ALERT_RECIPIENT_REQUIRED")
    host = os.environ["FH_SMTP_HOST"]
    port = int(os.environ.get("FH_SMTP_PORT", "465"))
    username = os.environ["FH_SMTP_USERNAME"]
    password = os.environ["FH_SMTP_PASSWORD"]
    sender = os.environ["FH_SMTP_FROM_EMAIL"]
    if port not in (465, 587) or not all((host, username, password, sender)):
        raise MonitorError("SMTP_TLS_CONFIG_REQUIRED")
    message = EmailMessage()
    message["From"] = sender
    message["To"] = recipient
    message["Subject"] = "Financial Horizon CloudOps: "+kind
    message.set_content("FH45 "+kind+"\n"+"\n".join(codes))
    context = ssl.create_default_context()
    if port == 465:
        connection = smtplib.SMTP_SSL(host, port, timeout=8, context=context)
    else:
        connection = smtplib.SMTP(host, port, timeout=8)
    with connection as relay:
        if port == 587:
            relay.ehlo()
            relay.starttls(context=context)
            relay.ehlo()
        relay.login(username, password)
        if relay.send_message(message):
            raise MonitorError("SMTP_RECIPIENT_REFUSED")


def initial_state():
    return {"schema": 1, "attempts": [], "last_sent": [], "last_sent_at": 0, "samples": []}


def state_load(directory):
    path = directory/"state.json"
    try:
        info = path.lstat()
    except FileNotFoundError:
        return initial_state()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
            or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 256*1024):
        raise MonitorError("STATE_UNSAFE")
    state = json.loads(path.read_text(encoding="utf-8"))
    if (state.get("schema") != 1 or not isinstance(state.get("attempts"), list)
            or not isinstance(state.get("last_sent"), list) or not isinstance(state.get("samples"), list)
            or len(state["attempts"]) > 3 or len(state["samples"]) > 3
            or not all(isinstance(t, (int,float)) for t in state["attempts"])
            or not all(isinstance(code,str) and re.fullmatch(r"[A-Z_]+",code) for code in state["last_sent"])
            or not isinstance(state.get("last_sent_at"), (int,float))):
        raise MonitorError("STATE_INVALID")
    return state


def state_save(directory, state):
    fd, filename = tempfile.mkstemp(prefix=".state-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            os.fchmod(file.fileno(), 0o600)
            json.dump(state, file, sort_keys=True, allow_nan=False)
            file.flush()
            os.fsync(file.fileno())
        os.replace(filename, directory/"state.json")
        dirfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dirfd)
        finally:
            os.close(dirfd)
    finally:
        Path(filename).unlink(missing_ok=True)


def run(directory, *, test=False):
    info = directory.lstat()
    if (directory.resolve(strict=True) != directory or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700):
        raise MonitorError("STATE_DIRECTORY_UNSAFE")
    lock = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        now = time.time()
        state = state_load(directory)
        if not test:
            state["samples"] = (state["samples"]+[collect(now)])[-3:]
            critical, warnings = evaluate(state["samples"])
        else:
            critical, warnings = [], []
        plan = alert_plan(state, critical, now, test=test)
        delivery = "NOT_REQUIRED"
        if plan:
            if not os.environ.get("FH45_ALERT_TO"):
                delivery = "NOT_CONFIGURED"
            else:
                kind, codes = plan
                # Persist attempt before network I/O; no retry storm after a crash.
                state["attempts"].append(now)
                state_save(directory, state)
                try:
                    smtp_send(kind, codes)
                    delivery = "SMTP_ACCEPTED"
                    if not test:
                        state["last_sent"] = critical
                        state["last_sent_at"] = now
                except Exception:
                    delivery = "FAILED"
        elif test or critical or state["last_sent"]:
            delivery = "DEFERRED"
        state_save(directory, state)
        result = {"event": "fh45_monitor_test" if test else "fh45_monitor",
                  "critical": critical, "warnings": warnings, "alert_delivery": delivery}
        if not test:
            result["sample"] = state["samples"][-1]
        print(json.dumps(result, sort_keys=True, allow_nan=False))
        return 0 if (delivery == "SMTP_ACCEPTED" if test else
                     not critical and delivery not in ("FAILED", "NOT_CONFIGURED")) else 1
    finally:
        os.close(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--test-alert", action="store_true")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if os.geteuid() != 0:
            raise MonitorError("ROOT_REQUIRED")
        return run(STATE_DIR, test=args.test_alert)
    except Exception:
        print('{"event":"fh45_monitor","gate":"FAIL","reason":"MONITOR_EXECUTION_FAILED"}')
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
