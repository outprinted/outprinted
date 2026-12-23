#!/usr/bin/env bash
# Runs a test command inside the one memory cap that every test run on the
# machine shares, whichever checkout it is from (package.json).
#
#   scripts/capped.sh <command> [args...]
#
# Two suites at once can fill the machine's memory and restart the WSL VM, so
# each run is a scope in one slice, capped at four fifths of the memory and no
# swap: past it the OOM killer ends the run that holds the most, whole, which
# says so as it exits. The scope is bound to the one it was started in, so an
# agent's session that is stopped takes its test run with it. Where there is no
# user systemd with the memory controller (macOS, CI), and inside a run already
# capped, the command runs as it is. What tests make in the temporary folder
# goes in one of the run's own (TMPDIR), removed as it ends.
set -uo pipefail

SLICE=cad-tests.slice

if grep -q "/$SLICE/" /proc/self/cgroup 2>/dev/null; then exec "$@"; fi
scratch=$(mktemp -d "${TMPDIR:-/tmp}/cad-tests-XXXXXX")
export TMPDIR=$scratch
trap 'chmod -R u+w "$scratch" 2>/dev/null || true; rm -rf "$scratch"' EXIT
uid=$(id -u)
total=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null)
cap=$((${total:-0} * 4 / 5))
if ! command -v systemd-run >/dev/null || ! grep -qw memory "/sys/fs/cgroup/user.slice/user-$uid.slice/user@$uid.service/cgroup.controllers" 2>/dev/null \
  || ! systemctl --user set-property --runtime "$SLICE" "MemoryMax=${cap}K" MemorySwapMax=0 2>/dev/null; then
  "$@"
  exit
fi

group=$(cut -d: -f3 /proc/self/cgroup)
owner=()
case $group in */user@$uid.service/*.scope | */user@$uid.service/*.service) owner=(-p "BindsTo=${group##*/}" -p "After=${group##*/}") ;; esac
unit=cad-tests-$$-${EPOCHREALTIME/./}
systemd-run --user --scope --quiet --unit="$unit" --slice="$SLICE" -p OOMPolicy=kill "${owner[@]}" "$@"
status=$?
if [ "$(systemctl --user show -p Result --value "$unit.scope" 2>/dev/null)" = oom-kill ]; then
  echo "ended by the kernel: the test runs on this machine reached their $((cap / 1048576)) GB together (scripts/capped.sh)" >&2
fi
# A scope that failed stays listed until it is let go.
systemctl --user reset-failed "$unit.scope" 2>/dev/null
exit "$status"
