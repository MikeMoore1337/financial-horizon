"""Exercise the actual exact-SHA waiting algorithm with a virtual clock."""
import sys
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError, URLError

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "deploy"))
import wait_static_ci as gate

SHA = "a" * 40
OTHER = "b" * 40


def run(workflow, status="completed", conclusion="success", **overrides):
    return {"workflow_runs": [{"head_sha": SHA, "head_branch": "main", "event": "push",
                               "path": ".github/workflows/" + workflow,
                               "status": status, "conclusion": conclusion, **overrides}]}


class Clock:
    def __init__(self):
        self.value = 0

    def now(self):
        return self.value

    def sleep(self, seconds):
        self.value += seconds


class GateTests(unittest.TestCase):
    def simulate(self, scenario, deadline=gate.WAIT_SECONDS):
        clock = Clock()
        main_calls = 0

        def read(path, timeout):
            nonlocal main_calls
            self.assertGreater(timeout, 0)
            self.assertLessEqual(timeout, 15)
            if path == "branches/main":
                main_calls += 1
                return scenario("main", clock.value, main_calls)
            workflow = path.split("/")[2]
            self.assertIn(f"head_sha={SHA}&branch=main&event=push", path)
            return scenario(workflow, clock.value, main_calls)

        gate.wait_for_ci(read, SHA, now=clock.now, sleep=clock.sleep, wait_seconds=deadline)
        return clock.value

    @staticmethod
    def success(name, elapsed, calls):
        return {"commit": {"sha": SHA}} if name == "main" else run(name)

    def test_fast_success(self):
        self.assertEqual(self.simulate(self.success), 0)

    def test_success_after_old_deadline_and_different_completion_times(self):
        def scenario(name, elapsed, calls):
            if name != "main" and elapsed < (1020 if name == "tests.yml" else 60):
                return run(name, "in_progress", None)
            return self.success(name, elapsed, calls)
        self.assertEqual(self.simulate(scenario), 1020)

    def test_missing_run_then_success(self):
        def scenario(name, elapsed, calls):
            if name == "tests.yml" and elapsed == 0:
                return {"workflow_runs": []}
            return self.success(name, elapsed, calls)
        self.assertEqual(self.simulate(scenario), gate.POLL_SECONDS)

    def test_terminal_non_success(self):
        for conclusion in ("failure", "cancelled", "timed_out", "action_required", "skipped", "neutral", None):
            with self.subTest(conclusion=conclusion), self.assertRaises(gate.GateError):
                self.simulate(lambda n, t, c: run(n, conclusion=conclusion) if n == "security-vault.yml" else self.success(n, t, c))

    def test_wrong_sha_branch_event_or_workflow(self):
        for overrides in ({"head_sha": OTHER}, {"head_branch": "feature"}, {"event": "pull_request"}, {"path": "wrong.yml"}):
            with self.subTest(overrides=overrides), self.assertRaises(gate.GateError):
                self.simulate(lambda n, t, c: run(n, **overrides) if n == "tests.yml" else self.success(n, t, c))

    def test_latest_pending_does_not_accept_older_success(self):
        def scenario(name, elapsed, calls):
            if name == "tests.yml":
                return {"workflow_runs": run(name, "queued", None)["workflow_runs"] + run(name)["workflow_runs"]}
            return self.success(name, elapsed, calls)
        with self.assertRaisesRegex(gate.GateError, "deadline"):
            self.simulate(scenario, deadline=60)

    def test_main_changes_while_waiting(self):
        def scenario(name, elapsed, calls):
            if name == "main" and elapsed > 0:
                return {"commit": {"sha": OTHER}}
            if name == "tests.yml":
                return run(name, "in_progress", None)
            return self.success(name, elapsed, calls)
        with self.assertRaisesRegex(gate.GateError, "superseded"):
            self.simulate(scenario)

    def test_main_changes_at_final_check(self):
        def scenario(name, elapsed, calls):
            if name == "main" and calls == 2:
                return {"commit": {"sha": OTHER}}
            return self.success(name, elapsed, calls)
        with self.assertRaisesRegex(gate.GateError, "superseded"):
            self.simulate(scenario)

    def test_transient_api_and_rate_limit_recover(self):
        def scenario(name, elapsed, calls):
            if name == "main" and elapsed < 90:
                raise gate.Retryable(90)
            return self.success(name, elapsed, calls)
        self.assertEqual(self.simulate(scenario), 90)

    def test_deadline_for_missing_or_permanently_pending_ci(self):
        for response in ({"workflow_runs": []}, run("tests.yml", "in_progress", None)):
            with self.subTest(response=response), self.assertRaisesRegex(gate.GateError, "deadline"):
                self.simulate(lambda n, t, c: response if n == "tests.yml" else self.success(n, t, c), deadline=65)

    def test_rate_limit_cannot_extend_deadline(self):
        def scenario(name, elapsed, calls):
            raise gate.Retryable(7200)
        with self.assertRaisesRegex(gate.GateError, "deadline"):
            self.simulate(scenario, deadline=60)

    def test_malformed_workflow_data_fails_closed(self):
        with self.assertRaises(gate.GateError):
            gate.workflow_ready({"workflow_runs": None}, "tests.yml", SHA)

    def test_http_errors_are_classified(self):
        cases = [(503, {}, gate.Retryable), (429, {"Retry-After": "90"}, gate.Retryable),
                 (403, {"X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "0"}, gate.Retryable),
                 (403, {}, gate.GateError), (401, {}, gate.GateError), (404, {}, gate.GateError)]
        for code, headers, expected in cases:
            with self.subTest(code=code, headers=headers), mock.patch.object(gate, "build_opener") as opener:
                opener.return_value.open.side_effect = HTTPError("https://api.github.com", code, "error", headers, None)
                with self.assertRaises(expected) as ctx:
                    gate.api_reader("owner/repo", "synthetic-token")("branches/main", 15)
                self.assertIs(type(ctx.exception), expected)
                if code == 429:
                    self.assertGreaterEqual(ctx.exception.delay, 90)

    def test_network_failure_is_retryable(self):
        with mock.patch.object(gate, "build_opener") as opener:
            opener.return_value.open.side_effect = URLError("synthetic failure")
            with self.assertRaises(gate.Retryable):
                gate.api_reader("owner/repo", "synthetic-token")("branches/main", 15)


class WorkflowWiringTests(unittest.TestCase):
    def test_main_only_and_manual_exact_sha_gate(self):
        text = (ROOT / ".github/workflows/production-deploy.yml").read_text(encoding="utf-8")
        build, deploy = text.split("\n  deploy:\n", 1)
        self.assertIn("github.ref == 'refs/heads/main'", build)
        self.assertIn("github.event_name == 'workflow_dispatch'", build)
        self.assertIn('[[ "$TARGET_SHA" == "$SELECTED_SHA" ]]', build)
        self.assertIn('[[ "$(git rev-parse HEAD)" == "$TARGET_SHA" ]]', build)
        self.assertIn('TARGET_SHA="$TARGET_SHA" python3 deploy/wait_static_ci.py', build)
        self.assertIn("timeout-minutes: 75", build)
        self.assertIn("timeout-minutes: 62", build)
        self.assertNotIn("FH_STATIC_AUTO_DEPLOY_ENABLED", build)
        self.assertNotIn("secrets.", build)
        self.assertIn("if: needs.build.result == 'success'", deploy)
        self.assertIn("name: production-static", deploy)
        self.assertIn("Main superseded release", deploy)
        self.assertIn("StrictHostKeyChecking=yes", deploy)
        self.assertIn('grep -Fxq "PRODUCTION_DEPLOYED=$TARGET_SHA"', deploy)


if __name__ == "__main__":
    unittest.main()
