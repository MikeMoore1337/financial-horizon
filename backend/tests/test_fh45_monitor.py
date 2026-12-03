"""CloudOps policies, real archive metadata and bounded notification state."""
import logging
import os
from pathlib import Path
import sys
import time

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts import fh45_monitor as monitor
from backend.fh_email_auth import telemetry


def healthy():
    return {"resources": {"cpu_percent": 20, "ram_available_percent": 60,
                          "swap_used_percent": 0, "disks": {"root": {
                              "free_bytes": 10*monitor.GIB, "used_percent": 70,
                              "free_inode_percent": 50}}},
            "postgres": {"connection_percent": 10, "lock_waiters": 0},
            "services": dict.fromkeys(monitor.SERVICES, True),
            "restarts": {},
            "backups": [{"fresh": True, "last_result_ok": True} for _ in range(2)],
            "health": dict.fromkeys(("live", "ready", "public", "public_auth"), {"ok": True}),
            "mail_reservations_24h": 0,
            "events_6m_lower_bound": dict.fromkeys(monitor.EVENTS, 0),
            "docker_gc": {"timer_active": True, "last_result_ok": True,
                          "in_progress": False, "completed_age_hours": 1.0}}


def test_production_disk_observation_is_critical():
    sample = healthy()
    sample["resources"]["disks"]["root"].update(free_bytes=778563584, used_percent=98.08)
    assert monitor.evaluate([sample]) == (["DISK_CRITICAL"], [])
    sample["resources"]["disks"]["root"].update(free_bytes=10*monitor.GIB, used_percent=70)
    assert monitor.evaluate([sample]) == ([], [])


def test_missing_and_failed_probes_never_pass():
    sample = healthy()
    sample["postgres"] = None
    sample["backups"][1] = None
    sample["health"]["ready"] = {"ok": False}
    sample["services"][monitor.SERVICES[0]] = None
    critical, _ = monitor.evaluate([sample])
    assert set(critical) == {"POSTGRES_UNAVAILABLE", "AUTH_BACKUP_FAILED",
                             "HEALTH_PROBE_FAILED", "SERVICE_INACTIVE"}


def test_sustained_cpu_and_connection_and_quota():
    sample = healthy()
    sample["resources"]["cpu_percent"] = 91
    sample["resources"]["ram_available_percent"] = 12
    sample["postgres"].update(connection_percent=75, lock_waiters=1)
    sample["mail_reservations_24h"] = 72
    critical, warnings = monitor.evaluate([sample]*3)
    assert not critical
    assert set(warnings) == {"CPU_SUSTAINED", "MEMORY_SUSTAINED",
                             "POSTGRES_CONNECTIONS_HIGH", "POSTGRES_LOCK_WAITERS",
                             "SMTP_QUOTA_HIGH"}


def test_archive_age_permissions_and_abandoned_partial(tmp_path):
    tmp_path.chmod(0o700)
    pattern = monitor.BACKUPS[0][1]
    archive = tmp_path/"fh-finance-20261202T100000Z.pgdump.gpg"
    archive.write_bytes(b"synthetic fixture only"*10)
    archive.chmod(0o600)
    now = time.time()
    assert monitor.archive_metadata(tmp_path, pattern, now)["fresh"]
    assert not monitor.archive_metadata(tmp_path, pattern, now+27*3600)["fresh"]
    partial = tmp_path/"test.partial"
    partial.write_bytes(b"synthetic")
    os.utime(partial,(now-1900,now-1900))
    assert not monitor.archive_metadata(tmp_path, pattern, now)["fresh"]
    archive.chmod(0o644)
    with pytest.raises(monitor.MonitorError):
        monitor.archive_metadata(tmp_path, pattern, now)


def test_rate_limit_and_recovery_plan():
    state = monitor.initial_state()
    now = 100000
    assert monitor.alert_plan(state, ["DISK_CRITICAL"], now) == ("INCIDENT", ["DISK_CRITICAL"])
    state.update(attempts=[now], last_sent=["DISK_CRITICAL"], last_sent_at=now)
    assert monitor.alert_plan(state, [], now+1799) is None
    assert monitor.alert_plan(state, [], now+1800) == ("RECOVERY", ["DISK_CRITICAL"])
    assert monitor.alert_plan(state, ["DISK_CRITICAL"], now+21600) == ("INCIDENT", ["DISK_CRITICAL"])
    state["attempts"] = [now,now+1800,now+3600]
    assert monitor.alert_plan(state, [], now+7200, test=True) is None
    assert monitor.alert_plan(state, [], now+86401, test=True) == ("TEST",["TEST_ALERT"])


def test_state_is_private_and_corruption_fails_closed(tmp_path):
    tmp_path.chmod(0o700)
    state = monitor.initial_state()
    monitor.state_save(tmp_path, state)
    path = tmp_path/"state.json"
    assert path.stat().st_mode & 0o777 == 0o600
    assert monitor.state_load(tmp_path) == state
    path.write_text("{}")
    with pytest.raises(monitor.MonitorError):
        monitor.state_load(tmp_path)


def test_failed_alert_is_not_acknowledged_and_attempt_persists(tmp_path, monkeypatch, capsys):
    tmp_path.chmod(0o700)
    sample = healthy()
    sample["resources"]["disks"]["root"]["free_bytes"] = 100
    monkeypatch.setattr(monitor, "collect", lambda _: sample)
    monkeypatch.setenv("FH45_ALERT_TO","synthetic@example.invalid")
    def fail(*_args):
        raise OSError("private-marker")
    monkeypatch.setattr(monitor,"smtp_send",fail)
    assert monitor.run(tmp_path) == 1
    state = monitor.state_load(tmp_path)
    assert len(state["attempts"]) == 1 and not state["last_sent"]
    assert "private-marker" not in capsys.readouterr().out
    assert monitor.run(tmp_path) == 1
    assert len(monitor.state_load(tmp_path)["attempts"]) == 1


def test_recovery_is_sent_once_after_accepted_incident(tmp_path, monkeypatch):
    tmp_path.chmod(0o700)
    state = monitor.initial_state()
    now = time.time()
    state.update(attempts=[now-3600],last_sent=["DISK_CRITICAL"],last_sent_at=now-3600)
    monitor.state_save(tmp_path,state)
    monkeypatch.setattr(monitor,"collect",lambda _: healthy())
    monkeypatch.setenv("FH45_ALERT_TO","synthetic@example.invalid")
    sent = []
    monkeypatch.setattr(monitor,"smtp_send",lambda kind,codes: sent.append((kind,codes)))
    assert monitor.run(tmp_path) == 0
    assert sent == [("RECOVERY",["DISK_CRITICAL"])]
    assert monitor.state_load(tmp_path)["last_sent"] == []
    assert monitor.run(tmp_path) == 0 and len(sent) == 1


def test_telemetry_fixed_codes_and_bounded_volume(caplog):
    with caplog.at_level(logging.WARNING,logger="fh.ops45"):
        events = telemetry.Events()
        for _ in range(25):
            events.http("/api/finance/v1/secret-test-marker",412)
        events.http("/api/auth/email/secret-test-marker",429)
    assert "secret-test-marker" not in caplog.text
    counts = monitor.event_counts("\n".join(r.getMessage() for r in caplog.records))
    assert counts["FINANCE_CONFLICT"] == 10
    assert counts["EVENT_OVERFLOW"] == 1
    assert counts["RATE_LIMIT"] == 1
    assert monitor.event_counts("arbitrary email private@example.invalid") == dict.fromkeys(monitor.EVENTS,0)


def test_clock_rollback_does_not_reset_notification_budget():
    state = monitor.initial_state()
    state["attempts"] = [1000, 3000]
    assert monitor.alert_plan(state, ["DISK_CRITICAL"], 2000) is None
    assert state["attempts"] == [1000, 3000]


def test_empty_journal_match_is_not_an_error(monkeypatch):
    from subprocess import CompletedProcess
    monkeypatch.setattr(monitor, "active_service", lambda _: True)
    monkeypatch.setattr(monitor.subprocess, "run",
                        lambda *a, **k: CompletedProcess([], 1, b"", b""))
    assert monitor.recent_events() == dict.fromkeys(monitor.EVENTS, 0)
    monkeypatch.setattr(monitor.subprocess, "run",
                        lambda *a, **k: CompletedProcess([], 1, b"", b"private-error-marker"))
    with pytest.raises(monitor.MonitorError, match="JOURNAL_QUERY_FAILED"):
        monitor.recent_events()


def test_shared_docker_gc_failure_triggers_alert():
    sample = healthy()
    sample["docker_gc"] = {"timer_active": True, "last_result_ok": False}
    assert monitor.evaluate([sample]) == (["SHARED_DOCKER_GC_FAILED"], [])
    sample["docker_gc"]["last_result_ok"] = True
    assert monitor.evaluate([sample]) == ([], [])
    sample["docker_gc"]["timer_active"] = None
    assert monitor.evaluate([sample]) == (["SHARED_DOCKER_GC_FAILED"], [])


@pytest.mark.parametrize("started,ended,code,status,result,active,expected", [
    (100, 200, 1, 0, "success", "inactive", True),
    (0, 0, 0, 0, "success", "inactive", False),
    (100, 200, 1, 2, "exit-code", "failed", False),
    (100, 200, 2, 0, "success", "inactive", False),
    (100, 200, 1, 0, "success", "activating", False),
    (100, 101000, 1, 0, "success", "inactive", False),
])
def test_gc_receipt_requires_actual_completed_fresh_process(
        monkeypatch, started, ended, code, status, result, active, expected):
    def command(args):
        if "docker-gc.timer" in args:
            return "active"
        return "\n".join(f"{key}={value}" for key,value in {
            "Result":result, "ExecMainCode":code, "ExecMainStatus":status,
            "ExecMainStartTimestampMonotonic":started*1_000_000,
            "ExecMainExitTimestampMonotonic":ended*1_000_000, "ActiveState":active}.items())
    monkeypatch.setattr(monitor,"command",command)
    monkeypatch.setattr(monitor.time,"monotonic",lambda:1000)
    assert monitor.shared_gc_status()["last_result_ok"] is expected
    # The same successful result is stale after another 27h.
    monkeypatch.setattr(monitor.time,"monotonic",lambda:1000+27*3600)
    assert monitor.shared_gc_status()["last_result_ok"] is False


def test_gc_missing_and_in_progress_are_distinguished():
    sample=healthy()
    sample["docker_gc"]=None
    assert monitor.evaluate([sample]) == (["SHARED_DOCKER_GC_FAILED"],[])
    sample["docker_gc"]={"timer_active":True,"last_result_ok":False,"in_progress":True}
    assert monitor.evaluate([sample]) == ([],["SHARED_DOCKER_GC_RUNNING"])
