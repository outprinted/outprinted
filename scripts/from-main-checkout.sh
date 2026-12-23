# Sourced by the setup scripts (engine/setup.sh, build123d/setup.sh,
# scripts/orcaslicer/setup.sh), from the checkout's root. A linked worktree (.git is a file) starts a tool's folder from the main
# checkout's copy, as hard links: nothing downloaded and no disk used. The
# setup scripts replace a file, never rewrite it in place, so a pin
# the worktree moves changes its own copy and never the main checkout's. A
# link to another checkout's folder, how worktrees were once set up by hand,
# is not safe that way and is replaced.
from_main_checkout() {
  local dir=$1 main
  if [ -L "$dir" ]; then rm "$dir"; fi
  if [ ! -e "$dir" ] && [ -f .git ]; then
    main=$(git worktree list --porcelain | sed -n '1s/^worktree //p')
    if [ -d "$main/$dir" ] && mkdir -p "$(dirname "$dir")" && cp -al "$main/$dir" "$dir" 2>/dev/null; then
      # One written through a link would name the main checkout's engine as built
      # from a worktree's sources.
      own_files "$dir"
      echo "$dir from $main, hard-linked"
    else
      rm -rf "$dir"
    fi
  fi
  mkdir -p "$dir"
}

# A hard-linked tool folder's own copies of its stamps and logs, the files a step
# or a person may write in place, so a write never reaches the folder it was
# linked from.
own_files() {
  find "$1" -maxdepth 1 -type f -exec sh -c 'for f; do cp -p "$f" "$f.copy" && mv "$f.copy" "$f"; done' sh {} +
}
