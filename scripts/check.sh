#!/usr/bin/env bash
# The whole check, and which trees it has passed on.
#
#   pnpm check                          typecheck, knip, and the unit tests at once, then the browser tests;
#                                       on a tree that already passed, one line saying so, and nothing run;
#                                       where only documents changed since a pass, their tests alone
#   pnpm check again                    the four, whatever passed before: how a flake is chased
#   scripts/check.sh passed <commit>    when that commit's tree passed, or exit 1
#
# A pass is remembered by the commit's tree, so a branch squashed onto a main
# that has not moved is not checked twice, and a main that moved is. Only a
# pass of committed files counts. The record is one for the repository, in the
# main checkout's .cache/checked-trees; two checks that end at once can lose
# one line, and that tree is then checked again. It does not cover what is in
# node_modules and .cache, which `pnpm install` readies from the tree's own
# lockfile and pins. One check runs at a time on the machine (`flock`, where
# there is one): two at once fill its memory and restart the WSL VM. The lock
# is the script's alone, each command it starts closing it (`9>&-`).
set -euo pipefail
cd "$(dirname "$0")/.."

KEEP=100

# The first worktree git lists is the main checkout (scripts/from-main-checkout.sh).
record() { echo "$(git worktree list --porcelain | sed -n '1s/^worktree //p')/.cache/checked-trees"; }

# A commit's code: its tree without the Markdown documents, which only `pnpm test:docs`' tests read (agpl/'s is the engine's own source).
code() { git ls-tree -r "$1" | awk -F'\t' '$2 !~ /\.md"?$/ || $2 ~ /^"?(agpl|engine)\//' | git hash-object --stdin; }

# Says when a tree passed; fails, and says nothing, for one that did not.
passed() {
  local line when commit
  line=$(grep "^$1 " "$(record)" 2>/dev/null) || return 1
  read -r _ when commit _ <<<"$line"
  echo "tree ${1:0:12} passed pnpm check on $when, as commit $commit"
}

# What this checkout changes since the commit it shares with main, committed or not; fails with no main.
changes() {
  local base
  base=$(git merge-base HEAD main 2>/dev/null) || return 1
  { git diff --name-only "$base"; git ls-files --others --exclude-standard; } | sort -u
}

# Whether the engine and build123d are prepared for win-64 (`windows`): where what this
# checkout changes (`changes`; with no main, all) touches engine/, agpl/, build123d/ setup/pins,
# or scripts/from-main-checkout.sh. Asked on Linux x86_64 alone.
windows() {
  local changed
  [ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || return 1
  # Only cross-check win-64 locally when a Windows cross-toolchain is already set up on this machine.
  [ -d .cache/win-64/engine ] || [ -d "$(dirname "$(record)")/win-64/engine" ] || return 1
  changed=$(changes) || return 0
  changed=$(grep -v -E '\.test\.ts$' <<<"$changed") || return 1
  grep -q -E '^(engine/|agpl/|build123d/(setup\.sh|python\.pin|requirements\.lock|fonts\.pin|docs\.py|sizes\.py|links\.py)$|scripts/from-main-checkout\.sh$|scripts/setup-helpers\.sh$)' <<<"$changed"
}

# Nothing uncommitted, nothing untracked that git does not ignore.
committed() {
  local changes
  changes=$(git status --porcelain) && [ -z "$changes" ]
}

again=
for arg in "$@"; do
  case $arg in
    again) again=1 ;;
    passed)
      tree=$(git rev-parse --verify --quiet "${2:-}^{tree}") || { echo "usage: $0 passed <commit>" >&2; exit 2; }
      passed "$tree"
      exit
      ;;
    *) sed -n '4,8p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
  esac
done

tree=
if committed; then tree=$(git rev-parse 'HEAD^{tree}'); fi
if [ -z "$again" ] && [ -n "$tree" ] && was=$(passed "$tree"); then
  echo "$was: not run again (pnpm check again runs it)"
  exit 0
fi

if command -v flock >/dev/null; then
  lock="$(dirname "$(record)")/check.lock"
  mkdir -p "$(dirname "$lock")"
  exec 9>"$lock"
  if ! flock -n 9; then
    echo "another pnpm check is running on this machine: waiting for it to end"
    flock 9
    if [ -z "$again" ] && [ -n "$tree" ] && was=$(passed "$tree"); then
      echo "$was, while this one waited: not run again (pnpm check again runs it)"
      exit 0
    fi
  fi
fi

# Two stages, each of which keeps the machine's processor busy by itself:
# typecheck, knip, and the unit tests all at once; then, once they have ended,
# the browser tests alone. A script that fails ends the check there: pnpm ends
# the scripts beside it, and the next stage does not begin.
if [ -z "$again" ] && [ -n "$tree" ] && grep -q " $(code HEAD)\$" "$(record)" 2>/dev/null; then
  echo "only documents changed since a pass: their tests alone"
  pnpm run test:docs 9>&-
else
  if windows; then
    echo "the engine and build123d prepared for win-64 first, as what this changes goes into them"
    APP_SYSTEM=win-64 pnpm -s setup:engine engine 9>&-
    APP_SYSTEM=win-64 pnpm -s setup:build123d 9>&-
  fi
  pnpm run "/^(typecheck|knip|test)$/" 9>&-
  pnpm run test:browser 9>&-
fi

if [ -z "$tree" ] || ! committed; then
  echo "passed, and not remembered: the checkout has changes that are not committed"
elif [ "$(git rev-parse 'HEAD^{tree}')" != "$tree" ]; then
  echo "passed, and not remembered: what is committed changed while it ran"
else
  file=$(record)
  mkdir -p "$(dirname "$file")"
  { grep -v "^$tree " "$file" 2>/dev/null || true; echo "$tree $(date -u '+%Y-%m-%dT%H:%MZ') $(git rev-parse --short=12 HEAD) $(code HEAD)"; } | tail -n "$KEEP" >"$file.$$"
  mv "$file.$$" "$file"
  echo "passed, and remembered: tree ${tree:0:12} ($file)"
fi
