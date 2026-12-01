"""Run actual workflow shell steps with isolated fake GitHub/SSH commands."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SHA = "a" * 40
OTHER = "b" * 40
WORKFLOW = ROOT / ".github/workflows/production-deploy.yml"


def shell_step(name):
    source = WORKFLOW.read_text(encoding="utf-8")
    marker = f"      - name: {name}\n"
    if source.count(marker) != 1:
        raise AssertionError("Expected a unique workflow step")
    block = source.split(marker, 1)[1].split("        run: |\n", 1)[1]
    lines = []
    for line in block.splitlines():
        if line.strip() and not line.startswith("          "):
            break
        lines.append(line[10:])
    return "\n".join(lines) + "\n"


class StaticCdShellTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        # Do not expose the runner PATH, real ssh/gh/git or credentials.
        for command in ("cat", "sha256sum", "tee", "timeout", "grep", "rm"):
            (bin_dir / command).symlink_to(shutil.which(command))
        for command, script in {
            "gh": 'printf "%s\\n" "$TEST_LATEST"',
            "git": 'printf "%s\\n" "$TEST_CHECKOUT"',
            "python3": 'printf "%s\\n" "$TARGET_SHA" > "$RUNNER_TEMP/gate-called"; exit "$TEST_GATE_RC"',
            "ssh": 'printf "called\\n" > "$RUNNER_TEMP/ssh-called"; cat >/dev/null; printf "%s\\n" "$TEST_RECEIPT"',
        }.items():
            stub = bin_dir / command
            stub.write_text("#!/bin/bash\nset -euo pipefail\n" + script + "\n", encoding="utf-8")
            stub.chmod(0o700)
        self.env = {
            "PATH": str(bin_dir), "HOME": str(self.root), "RUNNER_TEMP": str(self.root),
            "GITHUB_REPOSITORY": "synthetic/repo", "GITHUB_OUTPUT": str(self.root / "output"),
            "GITHUB_REF": "refs/heads/main", "EVENT_NAME": "workflow_dispatch",
            "MANUAL_SHA": SHA, "SELECTED_SHA": SHA, "TARGET_SHA": SHA,
            "TEST_LATEST": SHA, "TEST_CHECKOUT": SHA, "TEST_GATE_RC": "0",
            "FH_DEPLOY_KEY": "synthetic-not-a-key", "FH_DEPLOY_KNOWN_HOSTS": "synthetic-host",
            "FH_DEPLOY_TARGET": "fh-deploy@invalid.example", "FH_DEPLOY_PORT": "22",
            "TEST_RECEIPT": "PRODUCTION_DEPLOYED=" + SHA,
        }
        release = self.root / "release"
        release.mkdir()
        archive = b"synthetic archive bytes; never sent to real SSH"
        (release / "fh-static.tar.gz").write_bytes(archive)
        self.env["ARCHIVE_SHA256"] = hashlib.sha256(archive).hexdigest()

    def run_step(self, name, **overrides):
        return subprocess.run([shutil.which("bash"), "-c", shell_step(name)],
                              cwd=self.root, env={**self.env, **overrides},
                              capture_output=True, text=True, timeout=10, check=False)

    def gate_step(self, **overrides):
        return self.run_step("Verify SHA and exact-SHA tests/security-vault workflows", **overrides)

    def deploy_step(self, **overrides):
        return self.run_step("Verify archive, current SHA and restricted SSH deploy", **overrides)

    def test_manual_exact_sha_passes_and_exports_only_verified_sha(self):
        result = self.gate_step()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "gate-called").read_text().strip(), SHA)
        self.assertEqual((self.root / "output").read_text(), "sha=" + SHA + "\n")

    def test_push_uses_selected_sha_not_manual_input(self):
        result = self.gate_step(EVENT_NAME="push", MANUAL_SHA=OTHER)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "output").read_text(), "sha=" + SHA + "\n")

    def test_manual_wrong_sha_or_branch_or_checkout_denied(self):
        for overrides in ({"MANUAL_SHA": OTHER}, {"GITHUB_REF": "refs/heads/topic"}, {"TEST_CHECKOUT": OTHER}):
            with self.subTest(overrides=overrides):
                self.assertNotEqual(self.gate_step(**overrides).returncode, 0)
                self.assertFalse((self.root / "gate-called").exists())
                self.assertFalse((self.root / "output").exists())

    def test_failed_ci_cannot_export_sha(self):
        self.assertNotEqual(self.gate_step(TEST_GATE_RC="1").returncode, 0)
        self.assertTrue((self.root / "gate-called").exists())
        self.assertFalse((self.root / "output").exists())

    def test_main_superseded_before_delivery_does_not_call_ssh(self):
        result = self.deploy_step(TEST_LATEST=OTHER)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Main superseded release", result.stderr)
        self.assertFalse((self.root / "ssh-called").exists())

    def test_archive_digest_mismatch_does_not_call_ssh(self):
        result = self.deploy_step(ARCHIVE_SHA256="0" * 64)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.root / "ssh-called").exists())

    def test_wrong_or_missing_receipt_fails_closed(self):
        for receipt in ("PRODUCTION_DEPLOYED=" + OTHER, "ALREADY_DEPLOYED=" + OTHER, "ok"):
            with self.subTest(receipt=receipt):
                result = self.deploy_step(TEST_RECEIPT=receipt)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("Valid production receipt missing", result.stderr)
                self.assertTrue((self.root / "ssh-called").exists())
                self.assertFalse((self.root / "fh-deploy-key").exists())
                self.assertFalse((self.root / "fh-deploy-hosts").exists())

    def test_exact_receipt_accepts_and_cleans_temporary_credentials(self):
        result = self.deploy_step()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.root / "ssh-called").exists())
        self.assertFalse((self.root / "fh-deploy-key").exists())
        self.assertFalse((self.root / "fh-deploy-hosts").exists())


if __name__ == "__main__":
    unittest.main()
