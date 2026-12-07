"""Offline operator safety and release-control tests. No systemd/GitHub/live writes."""
import json
import os
from pathlib import Path
import tempfile
import subprocess
import sys
import hashlib
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
import fh_commander_operator as op


class MarkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.uid, self.gid = os.getuid(), os.getgid()
        self.marker = self.root / "status.request"

    def test_valid_marker_consumed_once(self):
        self.marker.touch(mode=0o600)
        self.assertTrue(op.claim_marker(self.marker, self.uid, self.root))
        self.assertFalse(op.claim_marker(self.marker, self.uid, self.root))

    def test_contents_not_accepted(self):
        self.marker.write_text("arbitrary command")
        with self.assertRaises(op.Hold):
            op.claim_marker(self.marker, self.uid, self.root)
        self.assertFalse(self.marker.exists())

    def test_symlink_never_followed(self):
        target = self.root / "unrelated"
        target.write_text("retain")
        self.marker.symlink_to(target)
        with self.assertRaises(op.Hold):
            op.claim_marker(self.marker, self.uid, self.root)
        self.assertEqual(target.read_text(), "retain")
        self.assertFalse(self.marker.is_symlink())

    def test_hardlink_rejected(self):
        target = self.root / "unrelated"
        target.touch()
        os.link(target, self.marker)
        with self.assertRaises(op.Hold):
            op.claim_marker(self.marker, self.uid, self.root)
        self.assertTrue(target.exists())

    def test_directory_not_traversed(self):
        self.marker.mkdir()
        (self.marker / "retain").touch()
        with self.assertRaises(op.Hold):
            op.claim_marker(self.marker, self.uid, self.root)
        self.assertFalse(self.marker.exists())
        claimed = list(self.root.glob("claimed-*/marker/retain"))
        self.assertEqual(len(claimed), 1)

    def test_wrong_owner_and_writable_marker_rejected(self):
        self.marker.touch(mode=0o600)
        with self.assertRaises(op.Hold):
            op.claim_marker(self.marker, self.uid + 1, self.root)
        self.marker.touch(mode=0o600)
        self.marker.chmod(0o666)
        with self.assertRaises(op.Hold):
            op.claim_marker(self.marker, self.uid, self.root)

    def test_receipt_fixed_path_and_mode(self):
        result = self.root / "results"
        result.mkdir()
        result.chmod(0o750)
        op.receipt("status", "PASS", {"services": "ACTIVE"}, self.gid, self.root)
        p = result / "status.json"
        self.assertEqual(p.stat().st_mode & 0o777, 0o640)
        self.assertEqual(json.loads(p.read_text())["state"], "PASS")
        with self.assertRaises(op.Hold):
            op.receipt("../invalid", "PASS", {}, self.gid, self.root)

    def test_journal_strict_category(self):
        text = ("Telegram OAuth callback rejected reason=token_invalid_client\n"
                "Telegram OAuth callback rejected reason=arbitrary_secret")
        self.assertEqual(op.diagnostic_reason(text), "token_invalid_client")
        self.assertEqual(op.diagnostic_reason("private"), "NO_FAILURE_RECORDED")

    def test_journal_empty_is_not_an_error(self):
        for stdout in (b"", b"-- No entries --\n"):
            with patch.object(op.subprocess, "run", return_value=SimpleNamespace(
                    returncode=1, stdout=stdout, stderr=b"")):
                self.assertEqual(op.run(["journalctl"], empty_journal_ok=True), "")

    def test_helper_error_code_only(self):
        known = type("NoGo", (Exception,), {"__module__": "fh_finance_auth_source_rollout"})
        self.assertEqual(op.failure_reason(known("RELEASE_MAIN_CI_NOT_SUCCESSFUL")),
                         "RELEASE_MAIN_CI_NOT_SUCCESSFUL")
        self.assertEqual(op.failure_reason(known("SECRET_FROM_PROVIDER")),
                         "HELPER_FAILURE_UNCLASSIFIED")
        self.assertEqual(op.failure_reason(RuntimeError("RELEASE_MAIN_CI_NOT_SUCCESSFUL")),
                         "OPERATION_FAILED")

    def test_os_error_only_errno(self):
        self.assertEqual(op.failure_reason(PermissionError(13, "private data")),
                         "OS_EACCES")
        self.assertEqual(op.failure_reason(OSError(30, "private data")), "OS_EROFS")

    def test_journal_permission_error_not_hidden(self):
        with patch.object(op.subprocess, "run", return_value=SimpleNamespace(
                returncode=1, stdout=b"", stderr=b"access denied")):
            with self.assertRaises(op.Hold):
                op.run(["journalctl"], empty_journal_ok=True)


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.private = Path(self.temp.name)
        self.old = self.private / ("a" * 40)
        self.target = self.private / op.APPROVED_SHA
        self.repo = self.private / "source"
        self.release = Mock()
        self.release.live_state.return_value = self.old
        self.release.release.return_value = self.target
        self.stage = Mock(side_effect=lambda *args: self.target.mkdir())
        patcher = patch.object(op, "stage_from_live", self.stage)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.release.publish.side_effect = lambda _: setattr(self.release.live_state, "return_value", self.target)
        self.release.rollback.side_effect = lambda _: setattr(self.release.live_state, "return_value", self.old)
        self.before = {"fh_auth/app.py": "old1", "fh_auth/exchange.py": "old2", "finance": "same"}
        self.after = {"fh_auth/app.py": "new1", "fh_auth/exchange.py": "new2", "finance": "same"}
        self.source = SimpleNamespace(
            REPO=self.repo,
            source_files=Mock(side_effect=lambda p: self.before if p == self.old / "backend" else self.after),
            safe_process=Mock(return_value=([], {"FH_TEST_SECRET": "hidden", "OTHER": "ignored"})),
            release_ready=Mock(),
        )
        self.oauth = Mock()

    def publish(self):
        return op.publish_approved(self.release, self.source, self.oauth, self.private)

    def test_success_and_attempt_receipt(self):
        result = self.publish()
        self.assertEqual(result["backend_sha"], op.APPROVED_SHA)
        self.assertEqual(result["result"], "DIAGNOSTICS_PUBLISHED")
        self.assertNotIn("hidden", repr(result))
        self.release.publish.assert_called_once_with(op.APPROVED_SHA)
        self.stage.assert_called_once_with(self.release, self.source, op.APPROVED_SHA, self.old)
        self.assertTrue((self.private / "publish-attempted").exists())

    def test_already_published_no_restart(self):
        self.release.live_state.return_value = self.target
        self.assertEqual(self.publish()["result"], "ALREADY_PUBLISHED")
        self.release.publish.assert_not_called()

    def test_unexpected_finance_diff_refused(self):
        self.after["finance"] = "changed"
        with self.assertRaisesRegex(op.Hold, "UNEXPECTED_BACKEND_DIFF"):
            self.publish()
        self.release.publish.assert_not_called()
        self.stage.assert_not_called()

    def test_unverified_preexisting_stage_refused(self):
        self.target.mkdir()
        with self.assertRaisesRegex(op.Hold, "PREEXISTING_STAGE"):
            self.publish()
        self.stage.assert_not_called()
        self.release.publish.assert_not_called()

    def test_previous_attempt_never_repeated(self):
        (self.private / "publish-attempted").touch()
        with self.assertRaisesRegex(op.Hold, "PREVIOUS_PUBLISH"):
            self.publish()
        self.release.publish.assert_not_called()

    def test_runtime_mismatch_rolls_back(self):
        self.source.safe_process.side_effect = [
            ([], {"FH_TEST_SECRET": "hidden"}),
            ([], {"FH_TEST_SECRET": "changed"}),
            ([], {"FH_TEST_SECRET": "hidden"}),
        ]
        with self.assertRaisesRegex(op.Hold, "POSTCHECK_ROLLED_BACK"):
            self.publish()
        self.release.rollback.assert_called_once_with(op.APPROVED_SHA)

    def test_failed_release_never_repeated(self):
        self.release.publish.side_effect = RuntimeError("PRIVATE")
        with self.assertRaisesRegex(op.Hold, "PUBLISH_FAILED_RESTORED"):
            self.publish()
        with self.assertRaisesRegex(op.Hold, "PREVIOUS_PUBLISH"):
            self.publish()
        self.release.publish.assert_called_once()

    def test_status_uses_no_oauth_start_budget(self):
        with patch.object(op, "helpers", return_value=(self.release, self.source, self.oauth)), patch.object(op, "PRIVATE", self.private):
            result = op.perform("status")
        self.assertEqual(result["backend_sha"], self.old.name)
        self.assertEqual(result["link_routes_verified"], "NOT_RUN")
        self.assertFalse(result["previous_publish_attempt"])
        self.assertFalse(result["staged_release_exists"])
        self.oauth.link_routes_baseline.assert_called_once()
        self.oauth.verify_link_routes.assert_not_called()
        self.release.publish.assert_not_called()

    def test_units_do_not_run_writable_source(self):
        service, watcher = op.unit_text()
        self.assertIn("ProtectSystem=strict", service)
        self.assertIn(f"ExecStart=/usr/bin/python3 -I -B {op.PRIVATE}/operator.py --serve", service)
        self.assertEqual(watcher.count("PathExists="), len(op.ACTIONS))
        self.assertNotIn("financial-horizon-commander", service)
        self.assertEqual(op.CLAIMS.parent, op.QUEUE)
        self.assertNotEqual(op.CLAIMS, op.PRIVATE)


class OfflineStageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.site = self.root / "site-packages"
        self.site.mkdir(mode=0o755)
        self.file = self.site / "sample.py"
        self.file.write_text("answer=42\n")
        self.file.chmod(0o644)

    def test_tree_hash_and_copy(self):
        first = op.dependency_manifest(self.site)
        self.assertEqual(first["sample.py"], hashlib.sha256(self.file.read_bytes()).hexdigest())
        self.file.write_text("answer=43\n")
        self.assertNotEqual(first, op.dependency_manifest(self.site))

    def test_tree_rejects_symlink_hardlink_and_writable(self):
        link = self.site / "link"
        link.symlink_to(self.file)
        with self.assertRaisesRegex(op.Hold, "DEPENDENCY_TREE_UNTRUSTED"):
            op.dependency_manifest(self.site)
        link.unlink()
        os.link(self.file, link)
        with self.assertRaisesRegex(op.Hold, "DEPENDENCY_TREE_UNTRUSTED"):
            op.dependency_manifest(self.site)
        link.unlink()
        self.file.chmod(0o666)
        with self.assertRaisesRegex(op.Hold, "DEPENDENCY_TREE_UNTRUSTED"):
            op.dependency_manifest(self.site)

    def test_external_pth_and_editable_refused(self):
        pointer = self.site / "bad.pth"
        pointer.write_text("/outside\n")
        with self.assertRaisesRegex(op.Hold, "DEPENDENCY_OLD_PATH_REFERENCE"):
            op.dependency_manifest(self.site)
        pointer.unlink()
        pointer = self.site / "editable.egg-link"
        pointer.write_text("private\n")
        with self.assertRaisesRegex(op.Hold, "EDITABLE_DEPENDENCY_REFUSED"):
            op.dependency_manifest(self.site)

    def test_stage_real_fresh_venv_no_network(self):
        old = self.root / ("a" * 40)
        target = self.root / op.APPROVED_SHA
        repo = self.root / "repo"
        for root, version in ((old, "old"), (repo, "new")):
            backend = root / "backend"
            (backend / "fh_auth").mkdir(parents=True)
            for name in ("app.py", "exchange.py"):
                (backend / "fh_auth" / name).write_text(version + "\n")
            for name in ("requirements.txt", "requirements-finance.txt"):
                (backend / name).write_text("sample==1.0\n")
        subprocess.run([sys.executable, "-m", "venv", "--without-pip", "--copies",
                        str(old / ".finance-venv")], check=True)
        def checked(args, *, cwd=None, env=None, as_user=False, timeout=30, code=""):
            return subprocess.check_output(args, cwd=cwd, env=env, timeout=timeout)
        def sources(root):
            return {p.relative_to(root).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                    for p in root.rglob("*") if p.is_file()}
        source = SimpleNamespace(
            REPO=repo, checked=checked, source_files=sources,
            verified_staged_python=lambda root: root / ".finance-venv/bin/python",
            python_env=lambda root: {"PATH": op.SAFE_PATH},
            grant_staged_service_read_access=Mock(), check_staged_import=Mock())
        site, _ = op.venv_info(source, old, as_user=True)
        (site / "sample.py").write_text("answer=42\n")
        dist = site / "sample-1.0.dist-info"
        dist.mkdir()
        (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: sample\nVersion: 1.0\n")
        first = op.dependency_manifest(site)
        release = Mock()
        release.preflight.return_value = old
        release.release.return_value = target
        op.stage_from_live(release, source, op.APPROVED_SHA, old)
        new_site, info = op.venv_info(source, target, as_user=True)
        self.assertEqual(info["packages"], [["sample", "1.0"]])
        self.assertEqual(op.dependency_manifest(new_site), first)
        self.assertEqual(op.dependency_manifest(site), first)
        self.assertEqual(subprocess.check_output(
            [str(target / ".finance-venv/bin/python"), "-I", "-B", "-c",
             "import sample; print(sample.answer)"]), b"42\n")
        self.assertEqual(sources(target / "backend"), sources(repo / "backend"))
        source.check_staged_import.assert_called_once()


if __name__ == "__main__":
    unittest.main()
