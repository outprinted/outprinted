# Sourced by the setup scripts (engine/setup.sh, build123d/setup.sh,
# scripts/orcaslicer/setup.sh), from the checkout's root: the platform a tool is
# locked for, a file written anew, and a source fetched by its pin into
# $DIR/.downloads, $DIR the tool's folder each script names.

# macOS names sha256sum shasum.
if ! command -v sha256sum > /dev/null; then sha256sum() { shasum -a 256 "$@"; }; fi

# This machine as the locks name it, for <what> to be locked for: linux-64 or osx-arm64.
host_platform() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) echo linux-64 ;;
    Darwin-arm64) echo osx-arm64 ;;
    *) echo "$1 is locked for linux-64 and osx-arm64, not $(uname -s)-$(uname -m)" >&2; return 1 ;;
  esac
}

# A file written anew, never in place: it may be a hard link to the main checkout's.
put() {
  printf '%s\n' "$2" > "$1.$$"
  mv "$1.$$" "$1"
}

# A source, kept by its SHA-256 in $DIR/.downloads, so one built again downloads nothing: its path.
downloaded() {
  local url=$1 sha256=$2 file=$DIR/.downloads/$3
  mkdir -p "$DIR/.downloads"
  if [ ! -f "$file" ] || [ "$(sha256sum < "$file" | cut -d' ' -f1)" != "$sha256" ]; then
    curl -fsSL "$url" -o "$file.$$"
    [ "$(sha256sum < "$file.$$" | cut -d' ' -f1)" = "$sha256" ] || { rm -f "$file.$$"; echo "$url is not the source pinned: its SHA-256 is not $sha256" >&2; exit 1; }
    mv "$file.$$" "$file"
  fi
  printf '%s\n' "$file"
}
