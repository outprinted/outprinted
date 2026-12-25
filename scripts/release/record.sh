#!/usr/bin/env bash
# Records a release in this repository from the checkout of the commit it is of
# (.github/workflows/release.yml):
#
#   bash scripts/release/record.sh tag <version>
#   bash scripts/release/record.sh merge <version>
#
# `tag` writes the version into the checkout, commits and pushes the annotated
# tag `v<version>`, whose publish.yml puts the app's command on npm and which
# publish-sources.sh attaches the copyleft source archives to. `merge` waits
# until npm has that version and then has `main` take the tagged commit (as it
# is where nothing landed since, else by a merge): the plugin on `main` names
# the command at its version, which an agent that updates the plugin runs at
# once. Both steps may run again after a failure part way.
set -euo pipefail

step=${1:?usage: scripts/release/record.sh tag|merge <version>}
version=${2:?usage: scripts/release/record.sh tag|merge <version>}
tag=v$version
here=$(cd "$(dirname "$0")" && pwd)
retry() { bash "$here/retry.sh" "$@"; }
as_bot() { git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" "$@"; }

case "$step" in
  tag)
    retry git fetch --quiet origin main --tags
    if ! git rev-parse --quiet --verify "refs/tags/$tag" > /dev/null; then
      node "$here/release.ts" set-version "$version" --root "$PWD"
      git add -- apps/product/desktop/package.json plugin
      git diff --cached --quiet || as_bot commit --quiet --message "Release $version"
      as_bot tag --annotate --message "Release $version" "$tag"
      retry git push --quiet origin "refs/tags/$tag"
    fi
    ;;
  merge)
    retry git fetch --quiet origin main --tags
    package=$(node -p 'require("./apps/product/brand.json").id')@$version
    until [ "$(npm view "$package" version 2> /dev/null)" = "$version" ]; do
      if [ "$SECONDS" -ge "${NPM_WAIT:-900}" ]; then
        echo "::error::npm has no $package yet: see the run of publish.yml for $tag, then run this job again"
        exit 1
      fi
      sleep "${NPM_AGAIN:-10}"
    done

    for _ in 1 2 3; do
      retry git fetch --quiet origin main
      git checkout --quiet --force --detach origin/main
      # A version written there by hand since, which is a later one, stays.
      as_bot merge --quiet --strategy-option ours --message "Release $version" "$tag^{commit}"
      if git push --quiet origin HEAD:refs/heads/main; then
        echo "$tag is on main, at $(git rev-parse --short HEAD)"
        exit 0
      fi
      echo "main moved as this was pushed: again"
    done
    echo "::error::$tag is not on main, which moved each time it was pushed: run this job again"
    exit 1
    ;;
  *)
    echo "usage: scripts/release/record.sh tag|merge <version>" >&2
    exit 2
    ;;
esac
