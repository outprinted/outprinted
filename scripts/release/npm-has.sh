#!/usr/bin/env bash
# Waits until npm has a version, which can take it minutes after the publish
# has succeeded:
#
#   bash scripts/release/npm-has.sh <package>@<version>
set -euo pipefail

package=${1:?usage: scripts/release/npm-has.sh <package>@<version>}
until [ "$(npm view "$package" version 2> /dev/null)" = "${package##*@}" ]; do
  if [ "$SECONDS" -ge "${NPM_WAIT:-900}" ]; then
    echo "::error::npm has no $package yet: see the run of publish.yml for v${package##*@}, and run this job again once npm has it"
    exit 1
  fi
  sleep "${NPM_AGAIN:-10}"
done
