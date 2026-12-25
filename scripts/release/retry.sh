#!/usr/bin/env bash
# Runs a command that asks the network, again where it fails: five tries in
# all, 5, 10, 20 and 40 s apart, then its own exit status:
#
#   bash scripts/release/retry.sh <command> [args...]
#
# A release builds for minutes across runners and publishes last, so one
# transient network failure would lose all of it. For a command that may run
# twice: what it does again must be what it did.
set -uo pipefail

pause=${RETRY_PAUSE:-5}
for try in 1 2 3 4 5; do
  "$@" && exit 0
  status=$?
  [ "$try" = 5 ] && break
  echo "retry: $1 failed ($status), try $((try + 1)) of 5 in $pause s" >&2
  sleep "$pause"
  pause=$((pause * 2))
done
exit "$status"
