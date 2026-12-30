#!/usr/bin/env bash
# Puts a release's copyleft source archives on the GitHub release of its tag in
# this repository, made where there is none (.github/workflows/release.yml):
#
#   bash scripts/release/publish-sources.sh <tag> <folder of archives>
#
# It may run again after a failure part way (retry.sh): a release already made
# has its archives replaced.
set -euo pipefail

TAG=$1 ARCHIVES=$2
APP_REPO=$(node -p 'require("./apps/product/brand.json").repo || ""')
APP_NAME=$(node -p 'require("./apps/product/brand.json").name || ""')
APP_DOMAIN=$(node -p 'require("./apps/product/brand.json").domain || ""')
case "$APP_REPO" in
  https://github.com/*/*) REPO="${APP_REPO#https://github.com/}" ;;
  *) echo "::error::apps/product/brand.json repo must be https://github.com/<owner>/<repo>, got '$APP_REPO'"; exit 1 ;;
esac

ANSWER=$(mktemp)
NOTES_FILE=$(mktemp)
trap 'rm -f "$ANSWER" "$NOTES_FILE"' EXIT
if gh api -i "repos/$REPO/releases/tags/$TAG" >"$ANSWER" 2>&1; then
  gh release upload "$TAG" "$ARCHIVES"/* --repo "$REPO" --clobber
  exit
fi
STATUS=$(tr -d '\r' < "$ANSWER" | awk 'toupper($1) ~ /^HTTP\// { code = $2 } END { print code }')
if [ "$STATUS" != 404 ]; then
  echo "could not ask $REPO for its release $TAG (HTTP ${STATUS:-none}):"
  cat "$ANSWER"
  exit 1
fi
SOURCE_NOTE="Corresponding AGPL-3.0, GPL-2.0, and LGPL-2.1 source archives and SHA256SUMS for release $TAG."
if [ -n "$APP_NAME" ] && [ -n "$APP_DOMAIN" ]; then
  cat >"$NOTES_FILE" <<EOF
## Install

- **All platforms (CLI + MCP + desktop runtime):** \`npx $APP_NAME install\`
- **macOS (Apple silicon):** Download the \`.dmg\` asset below, or \`brew install --cask $APP_NAME/tap/$APP_NAME\`
- **Windows / Linux installers:** https://$APP_DOMAIN/#download

---

$SOURCE_NOTE
EOF
else
  printf '%s\n' "$SOURCE_NOTE" >"$NOTES_FILE"
fi
gh release create "$TAG" "$ARCHIVES"/* \
  --verify-tag \
  --generate-notes \
  --repo "$REPO" \
  --title "$TAG" \
  --notes-file "$NOTES_FILE"
