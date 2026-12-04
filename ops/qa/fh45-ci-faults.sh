#!/usr/bin/env bash
# Real failures only in this GitHub-hosted CI job; never on a production host.
set -Eeuo pipefail
umask 077
[[ "${GITHUB_ACTIONS:-}" == true &&
   "${RUNNER_ENVIRONMENT:-}" == github-hosted &&
   "${GITHUB_REPOSITORY:-}" == MikeMoore1337/financial-horizon &&
   "${FH_FINANCE_CI_ALLOW_BOOTSTRAP:-}" == yes &&
   "${FH45_CI_PG_CONTAINER:-}" =~ ^[0-9a-f]{64}$ &&
   -d "${RUNNER_TEMP:-/nonexistent}" ]] || {
    echo 'FH45_CI_FAULTS_REFUSED'; exit 1;
}
root="$(mktemp -d "$RUNNER_TEMP/fh45-faults-XXXXXXXX")"
mounted=no
cleanup() {
    local rc=$?
    trap - EXIT
    if [[ "$mounted" == yes ]]; then
        sudo umount "$root" || exit 1
    fi
    rmdir "$root" || rc=1
    exit "$rc"
}
trap cleanup EXIT
sudo mount -t tmpfs -o "size=4m,mode=0700,uid=$(id -u),gid=$(id -g),nodev,nosuid,noexec" \
    fh45-disposable "$root"
mounted=yes
export FH45_CI_FAULT_TMPFS="$root"
python -m pytest -q -s ops/qa/test_fh45_runtime_faults.py
echo 'FH45_CI_REAL_FAULTS=PASS'
