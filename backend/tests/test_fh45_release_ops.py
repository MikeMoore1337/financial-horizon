"""Operator contracts in a synthetic filesystem, no real systemd or Docker."""
from pathlib import Path
import os
import sys
from types import SimpleNamespace
import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"scripts"))
import fh45_release_ops as ops


def test_disk_gate_requires_both_space_and_percentage(monkeypatch):
    fs=SimpleNamespace(f_blocks=40*1024**3//4096,f_frsize=4096,
                       f_bavail=6*1024**3//4096)
    monkeypatch.setattr(ops.os,"statvfs",lambda _:fs)
    with pytest.raises(ops.Hold,match="DISK_RELEASE_HEADROOM_REQUIRED"):
        ops.disk_gate([Path("/")])
    fs.f_bavail=9*1024**3//4096
    ops.disk_gate([Path("/")])


def test_exact_units_are_idempotent_and_different_unit_refused(tmp_path,monkeypatch):
    calls=[]
    monkeypatch.setattr(ops,"command",lambda *a,**k:calls.append(a) or b"")
    payload={"fh45-test.service":b"synthetic"}
    assert ops.install_units(payload,tmp_path)==["fh45-test.service"]
    assert ops.install_units(payload,tmp_path)==[]
    original=tmp_path/"fh45-test.service"
    assert original.read_bytes()==b"synthetic" and original.stat().st_mode&0o777==0o644
    with pytest.raises(ops.Hold,match="EXISTING_UNIT_DIFFERS"):
        ops.install_units({"fh45-test.service":b"other"},tmp_path)
    assert original.read_bytes()==b"synthetic"


def test_unit_verification_failure_removes_only_new_files(tmp_path,monkeypatch):
    prior=tmp_path/"old.service"
    prior.write_bytes(b"old");prior.chmod(0o644)
    def command(*a,**k):
        if a[0]=="systemd-analyze":
            raise ops.Hold("synthetic verify failure")
        return b""
    monkeypatch.setattr(ops,"command",command)
    with pytest.raises(ops.Hold,match="synthetic verify failure"):
        ops.install_units({"old.service":b"old","new.service":b"new"},tmp_path)
    assert prior.read_bytes()==b"old" and not (tmp_path/"new.service").exists()


def test_prepare_holds_before_any_write_on_disk_preflight_failure(monkeypatch):
    monkeypatch.setattr(ops,"preflight",lambda *a,**k:(_ for _ in ()).throw(ops.Hold("DISK_RELEASE_HEADROOM_REQUIRED")))
    monkeypatch.setattr(ops,"install_units",lambda *a,**k:pytest.fail("unexpected write"))
    with pytest.raises(ops.Hold,match="DISK_RELEASE_HEADROOM_REQUIRED"):
        ops.prepare("a"*40)


def test_real_operator_refuses_ci_or_wrong_host(monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS","true")
    with pytest.raises(ops.Hold,match="AUTHORIZED_HOST_REQUIRED"):
        ops.preflight("a"*40)


def test_publication_failure_never_leaves_partial_unit(tmp_path,monkeypatch):
    prior=tmp_path/"old.service"
    prior.write_bytes(b"old");prior.chmod(0o644)
    monkeypatch.setattr(ops,"command",lambda *a,**k:b"")
    def fail_link(*args):
        import errno
        raise OSError(errno.ENOSPC,"synthetic disk full")
    monkeypatch.setattr(ops.os,"link",fail_link)
    with pytest.raises(OSError):
        ops.install_units({"old.service":b"old","new.service":b"new"},tmp_path)
    assert {p.name for p in tmp_path.iterdir()}=={"old.service"}
    assert prior.read_bytes()==b"old"


@pytest.mark.parametrize("image_id", [
    "sha256:"+"a"*64,  # classic Docker config ID may differ from registry digest
    ops.PG_IMAGE.partition("@")[2],
])
def test_restore_requires_exact_local_and_live_pg_image(monkeypatch,image_id):
    import json
    digests=["postgres@"+ops.PG_IMAGE.partition("@")[2]]
    replies=iter([json.dumps([image_id,digests]).encode(),
                  json.dumps([image_id,ops.PG_IMAGE]).encode()])
    calls=[]
    def command(*args,**kwargs):
        calls.append(args)
        return next(replies)
    monkeypatch.setattr(ops,"command",command)
    ops.verify_restore_image()
    assert [a[:3] for a in calls]==[("docker","image","inspect"),("docker","container","inspect")]


@pytest.mark.parametrize("digests,live_id,config,reason", [
    (["postgres@sha256:"+"b"*64],"a","pinned","RESTORE_IMAGE_PIN_NOT_PROVEN"),
    (["other@"+ops.PG_IMAGE.partition("@")[2]],"a","pinned","RESTORE_IMAGE_PIN_NOT_PROVEN"),
    (["docker.io/library/postgres@"+ops.PG_IMAGE.partition("@")[2]],"b","pinned","RESTORE_IMAGE_LIVE_MISMATCH"),
    (["postgres@"+ops.PG_IMAGE.partition("@")[2]],"a","postgres:17","RESTORE_IMAGE_LIVE_MISMATCH"),
])
def test_restore_rejects_different_digest_or_live_image(monkeypatch,digests,live_id,config,reason):
    import json
    replies=iter([json.dumps(["sha256:"+"a"*64,digests]).encode(),
                  json.dumps(["sha256:"+live_id*64,ops.PG_IMAGE if config=="pinned" else config]).encode()])
    monkeypatch.setattr(ops,"command",lambda *a,**k:next(replies))
    with pytest.raises(ops.Hold,match=reason):
        ops.verify_restore_image()
