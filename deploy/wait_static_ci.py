"""Bounded, fail-closed exact-main CI gate for static production CD."""

import json
import os
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

WAIT_SECONDS = 60 * 60
POLL_SECONDS = 30
WORKFLOWS = ("tests.yml", "security-vault.yml")
PENDING = {"queued", "in_progress", "requested", "waiting", "pending"}


class GateError(RuntimeError):
    pass


class Retryable(GateError):
    def __init__(self, delay=0):
        super().__init__("temporary GitHub API failure")
        self.delay = delay


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def api_reader(repository, token):
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository) or not token:
        raise GateError("invalid repository or missing GitHub token")
    opener = build_opener(NoRedirect())
    base = "https://api.github.com/repos/" + repository + "/"

    def read(path, timeout):
        req = Request(base + path, headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "fh-static-ci-gate",
        })
        try:
            with opener.open(req, timeout=timeout) as response:
                payload = response.read(2_000_001)
            if len(payload) > 2_000_000:
                raise GateError("GitHub API response too large")
            result = json.loads(payload)
        except HTTPError as exc:
            headers = exc.headers
            limited = exc.code == 429 or (exc.code == 403 and (
                headers.get("X-RateLimit-Remaining") == "0" or headers.get("Retry-After") is not None
            ))
            if limited or exc.code in (408, 500, 502, 503, 504):
                delay = POLL_SECONDS
                try:
                    delay = max(delay, int(headers.get("Retry-After", "0")))
                except ValueError:
                    delay = max(delay, 60)
                if headers.get("X-RateLimit-Remaining") == "0":
                    try:
                        delay = max(delay, int(headers["X-RateLimit-Reset"]) - time.time() + 1)
                    except (KeyError, ValueError):
                        delay = max(delay, 60)
                raise Retryable(delay) from None
            raise GateError(f"GitHub API rejected request: HTTP {exc.code}") from None
        except (URLError, TimeoutError, ConnectionError):
            raise Retryable() from None
        except (ValueError, UnicodeError):
            raise GateError("malformed GitHub API response") from None
        if not isinstance(result, dict):
            raise GateError("invalid GitHub API response")
        return result

    return read


def workflow_ready(data, workflow, sha):
    runs = data.get("workflow_runs")
    if not isinstance(runs, list):
        raise GateError("missing workflow runs list")
    if not runs:
        return False
    # The filtered endpoint returns the newest runs first. Never accept a
    # success from an older attempt when the latest run is pending or failed.
    run = runs[0]
    if not isinstance(run, dict) or (
        run.get("head_sha") != sha or run.get("head_branch") != "main"
        or run.get("event") != "push" or run.get("path") != ".github/workflows/" + workflow
    ):
        raise GateError(f"{workflow}: unexpected run identity")
    status = run.get("status")
    if status == "completed":
        if run.get("conclusion") == "success":
            return True
        raise GateError(f"{workflow}: completed without success")
    if status not in PENDING or run.get("conclusion") is not None:
        raise GateError(f"{workflow}: unexpected run state")
    return False


def wait_for_ci(read, sha, *, now=time.monotonic, sleep=time.sleep,
                wait_seconds=WAIT_SECONDS, poll_seconds=POLL_SECONDS):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise GateError("invalid target SHA")
    deadline = now() + wait_seconds

    def remaining():
        left = deadline - now()
        if left <= 0:
            raise GateError("exact-SHA CI deadline exceeded")
        return left

    def get(path):
        return read(path, min(15, remaining()))

    def check_main():
        commit = get("branches/main").get("commit")
        if not isinstance(commit, dict) or commit.get("sha") != sha:
            raise GateError("main superseded release or invalid branch response")

    while True:
        delay = poll_seconds
        try:
            check_main()
            ready = []
            for workflow in WORKFLOWS:
                data = get(f"actions/workflows/{workflow}/runs?head_sha={sha}&branch=main&event=push&per_page=10")
                ready.append(workflow_ready(data, workflow, sha))
            if all(ready):
                check_main()
                remaining()
                return
        except Retryable as exc:
            delay = max(delay, exc.delay)
            print("GitHub API temporarily unavailable; retrying within CI deadline", flush=True)
        sleep(min(delay, remaining()))


def main():
    try:
        read = api_reader(os.environ["GITHUB_REPOSITORY"], os.environ["GH_TOKEN"])
        wait_for_ci(read, os.environ["TARGET_SHA"])
    except (GateError, KeyError) as exc:
        print(f"CI_GATE=FAIL: {exc}", file=sys.stderr)
        return 1
    print("EXACT_SHA_CI_GATE=PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
