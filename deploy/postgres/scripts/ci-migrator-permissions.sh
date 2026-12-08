#!/usr/bin/env bash
# Build the real migrator from tracked sources with root-private checkout modes.
# No production configuration, credentials, bind mounts or database are used.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
umask 077
context="$(mktemp -d)"
image="fh-finance-migrator:ci-permissions-$(basename "$context")"
cleanup() {
  docker image rm "$image" >/dev/null 2>&1 || true
  rm -rf "$context"
}
trap cleanup EXIT

# git archive excludes untracked files, credentials and build outputs.
git archive HEAD backend/finance_db backend/requirements-finance.txt | tar -xf - -C "$context"
find "$context" -type d -exec chmod 0700 {} +
find "$context" -type f -exec chmod 0600 {} +
test -z "$(find "$context" -type d ! -perm 0700 -print -quit)"
test -z "$(find "$context" -type f ! -perm 0600 -print -quit)"
expected_head="$(python -c 'from alembic.config import Config; from alembic.script import ScriptDirectory; print(ScriptDirectory.from_config(Config("backend/finance_db/alembic.ini")).get_current_head())')"
test -n "$expected_head"
test "$expected_head" != None

docker build --no-cache -t "$image" -f "$context/backend/finance_db/Dockerfile" "$context"
test "$(docker image inspect "$image" --format '{{.Config.User}}')" = '999:999'
docker run --rm -i --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --entrypoint python "$image" - "$expected_head" <<'PY'
import os
import stat
import sys
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

assert (os.getuid(), os.getgid()) == (999, 999)
root = Path("backend/finance_db")
assert (root.stat().st_uid, root.stat().st_gid) == (0, 0)
assert not any(key in os.environ for key in (
    "FH_FINANCE_MIGRATION_URL", "FH_FINANCE_DATABASE_URL",
    "FH_FINANCE_PASSWORD_FILE", "PGPASSWORD", "PGPASSFILE",
))
config_path = root / "alembic.ini"
# Explicit read prevents an unreadable config from being treated as an empty one.
config_path.read_bytes()
head = ScriptDirectory.from_config(Config(str(config_path))).get_current_head()
assert head == sys.argv[1], (head, sys.argv[1])

def raise_walk_error(error):
    raise error

for directory, dirs, files in os.walk(root, onerror=raise_walk_error):
    path = Path(directory)
    mode = path.stat()
    assert (mode.st_uid, mode.st_gid) == (0, 0), path
    assert stat.S_IMODE(mode.st_mode) == 0o755, path
    for name in files:
        path = Path(directory) / name
        mode = path.stat()
        assert (mode.st_uid, mode.st_gid) == (0, 0), path
        assert mode.st_mode & 0o022 == 0, path
        assert os.access(path, os.R_OK), path
        path.read_bytes()
print(f"CI_MIGRATOR_PRIVATE_CHECKOUT_PASS uid=999 gid=999 alembic_head={head}")
PY
