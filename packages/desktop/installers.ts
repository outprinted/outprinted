import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { brandOf } from "@platform/shared/brand.ts";
import { FEED_PUBLIC_KEY } from "./feed.ts";
import { downloads } from "./home.ts";
import { uninstallKey, uninstallValues } from "./login.ts";
import { GLIBC, type Artifact, type System } from "./manifest.ts";

/**
 * One-line installers rendered from an app's brand.json:
 *
 *   curl -fsSL https://downloads.<domain>/install.sh | sh    # macOS (arm64) & Linux (x64)
 *   irm https://downloads.<domain>/install.ps1 | iex         # Windows (x64)
 *
 * Each verifies the Ed25519-signed release manifest (`manifest.json` +
 * `manifest.json.sig`) against the pinned release public key, downloads the
 * Electron desktop shell and pinned Node runtime (skipped if already cached in
 * ~/.<id>/store/node/<hash>/), verifies SHA-256, swaps the shell directory
 * cleanly, and launches the app, which registers its menu entry, the handler
 * of its links, its Start Menu shortcut and its Uninstall entry itself as it
 * starts (login.ts); the Windows installer writes the Uninstall entry too
 * (`uninstallEntry`).
 */

export interface InstallerBrand {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  /** Override the embedded Ed25519 manifest public key PEM (used in tests). */
  readonly publicKeyPem?: string;
  /**
   * Release-pinned bootstrap Node archive descriptors (file, hash, sha256) per
   * system. On clean macOS (stock LibreSSL without `-rawin`) and clean Windows
   * (no preinstalled `node`), the installer verifies the bootstrap Node tarball
   * against this hardcoded SHA-256 BEFORE executing it to verify `manifest.json.sig`.
   */
  readonly pinnedNodes?: Partial<Record<System, Pick<Artifact, "file" | "hash" | "sha256">>>;
}

/** What the installers say of the app in `appDir`: its id, its name and where its releases are downloaded from (its domain's). */
export function installerBrand(appDir: string): InstallerBrand {
  const { brand } = brandOf(appDir);
  if (!brand.domain) throw new Error("brand.json has no domain for installer URLs");
  return { id: brand.id, name: brand.name, baseUrl: downloads(brand.domain) };
}

/** POSIX sh installer for macOS (Apple Silicon) and Linux (x86_64). */
function renderInstallSh({ id, name, baseUrl, publicKeyPem = FEED_PUBLIC_KEY, pinnedNodes }: InstallerBrand): string {
  const envVar = `${id.toUpperCase()}_DOWNLOADS_URL`;
  const [glibcMajor, glibcMinor] = GLIBC.split(".");
  const pubPem = publicKeyPem.trim();
  const darwinNode = pinnedNodes?.["darwin-arm64"];
  const linuxNode = pinnedNodes?.["linux-x64"];
  return `#!/bin/sh
# Install or update ${name}:
#   curl -fsSL ${baseUrl}/install.sh | sh
set -eu

BASE_URL="\${${envVar}:-${baseUrl}}"
APP_URL="\${BASE_URL%/}/app"
OS="$(uname -s)"
ARCH="$(uname -m)"

say() { printf '%s\\n' "==> $*"; }
die() { printf '%s\\n' "error: $*" >&2; exit 1; }

need() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is required"
}

need curl
need tar
need awk

case "$OS/$ARCH" in
  Darwin/arm64)
    SYS="darwin-arm64"
    PINNED_NODE_FILE="${darwinNode?.file ?? ""}"
    PINNED_NODE_HASH="${darwinNode?.hash ?? ""}"
    PINNED_NODE_SHA="${darwinNode?.sha256.toLowerCase() ?? ""}"
    ;;
  Darwin/*) die "${name} for macOS requires Apple Silicon (arm64); detected $ARCH" ;;
  Linux/x86_64|Linux/amd64)
    SYS="linux-x64"
    PINNED_NODE_FILE="${linuxNode?.file ?? ""}"
    PINNED_NODE_HASH="${linuxNode?.hash ?? ""}"
    PINNED_NODE_SHA="${linuxNode?.sha256.toLowerCase() ?? ""}"
    ;;
  Linux/*) die "${name} for Linux requires x86_64; detected $ARCH" ;;
  *) die "Unsupported OS: $OS (use install.ps1 on Windows)" ;;
esac

if [ "$OS" = "Linux" ] && command -v ldd >/dev/null 2>&1; then
  LDD_OUT="$(ldd --version 2>&1 || true)"
  case "$LDD_OUT" in
    *musl*) die "${name} for Linux requires glibc ${GLIBC} or newer (detected musl libc)" ;;
  esac
  GLIBC_VER="$(printf '%s\\n' "$LDD_OUT" | awk 'NR==1 && match($NF, /^[0-9]+\\.[0-9]+/) { print substr($NF, 1, RLENGTH) }')"
  if [ -n "$GLIBC_VER" ]; then
    GLIBC_MAJOR="$(printf '%s' "$GLIBC_VER" | awk -F. '{ print $1 + 0 }')"
    GLIBC_MINOR="$(printf '%s' "$GLIBC_VER" | awk -F. '{ print $2 + 0 }')"
    if [ "$GLIBC_MAJOR" -lt ${glibcMajor} ] || { [ "$GLIBC_MAJOR" -eq ${glibcMajor} ] && [ "$GLIBC_MINOR" -lt ${glibcMinor} ]; }; then
      die "${name} for Linux requires glibc ${GLIBC} or newer (for example Ubuntu 24.04+, Debian 13+, or Fedora 39+); detected glibc $GLIBC_VER"
    fi
  fi
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cat <<'EOF' > "$TMP/pub.pem"
${pubPem}
EOF

cat <<'EOF' > "$TMP/verify.cjs"
const fs = require("node:fs");
const crypto = require("node:crypto");
const ok = crypto.verify(null, fs.readFileSync(process.argv[2]), fs.readFileSync(process.argv[3], "utf8"), fs.readFileSync(process.argv[4]));
process.exit(ok ? 0 : 1);
EOF

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print tolower($1) }'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print tolower($1) }'
  else
    die "neither shasum nor sha256sum is installed"
  fi
}

decode_sig() {
  if command -v openssl >/dev/null 2>&1 && tr -d '\\r\\n ' < "$1" | openssl base64 -d -A > "$2" 2>/dev/null && [ -s "$2" ]; then
    return 0
  fi
  if base64 -d < "$1" > "$2" 2>/dev/null && [ -s "$2" ]; then
    return 0
  fi
  if base64 -D < "$1" > "$2" 2>/dev/null && [ -s "$2" ]; then
    return 0
  fi
  die "could not base64-decode manifest.json.sig"
}

verify_with_node() {
  "$1" "$TMP/verify.cjs" "$TMP/manifest.json" "$TMP/pub.pem" "$TMP/manifest.sig"
}

manifest_field() {
  awk -v sys="$1" -v slot="$2" -v field="$3" '
    { s = s $0 }
    END {
      i = index(s, "\\"" sys "\\""); if (!i) exit 1; s = substr(s, i)
      j = index(s, "\\"" slot "\\""); if (!j) exit 1; s = substr(s, j)
      k = index(s, "\\"" field "\\""); if (!k) exit 1; s = substr(s, k + length(field) + 2)
      sub(/^[[:space:]]*:[[:space:]]*"/, "", s)
      sub(/".*$/, "", s)
      print s
    }
  ' "$TMP/manifest.json"
}

fetch_verified() {
  rel="$1"
  expected="$2"
  dest="$3"
  case "$rel" in
    blobs/*) ;;
    *) die "unexpected artifact path in manifest: $rel" ;;
  esac
  case "$rel" in
    *..* ) die "unsafe artifact path in manifest: $rel" ;;
  esac
  say "Downloading $rel"
  curl -fL --progress-bar -o "$dest" "$APP_URL/$rel"
  got="$(sha256_of "$dest")"
  [ "$got" = "$expected" ] || die "SHA-256 mismatch for $rel (expected $expected, got $got)"
}

APP_HOME="\${${id.toUpperCase()}_HOME:-$HOME/.${id}}"

say "Fetching signed release manifest from $APP_URL"
curl -fsSL -o "$TMP/manifest.json" "$APP_URL/manifest.json"
curl -fsSL -o "$TMP/manifest.json.sig" "$APP_URL/manifest.json.sig"
decode_sig "$TMP/manifest.json.sig" "$TMP/manifest.sig"

MANIFEST_VERIFIED=0
BOOTSTRAP_NODE_DIR=""
if command -v openssl >/dev/null 2>&1 && openssl pkeyutl -help 2>&1 | grep -q -- -rawin; then
  openssl pkeyutl -verify -pubin -inkey "$TMP/pub.pem" -rawin -in "$TMP/manifest.json" -sigfile "$TMP/manifest.sig" >/dev/null 2>&1 \
    || die "release manifest Ed25519 signature verification failed"
  MANIFEST_VERIFIED=1
elif [ -f "$APP_HOME/store/active-node" ]; then
  EXISTING_NODE="$(head -n 1 "$APP_HOME/store/active-node" 2>/dev/null || true)"
  if [ -n "$EXISTING_NODE" ] && [ -x "$EXISTING_NODE" ]; then
    verify_with_node "$EXISTING_NODE" || die "release manifest Ed25519 signature verification failed"
    MANIFEST_VERIFIED=1
  fi
fi
if [ "$MANIFEST_VERIFIED" -eq 0 ] && command -v node >/dev/null 2>&1; then
  verify_with_node node || die "release manifest Ed25519 signature verification failed"
  MANIFEST_VERIFIED=1
fi
if [ "$MANIFEST_VERIFIED" -eq 0 ]; then
  [ -n "$PINNED_NODE_FILE" ] && [ -n "$PINNED_NODE_SHA" ] && [ -n "$PINNED_NODE_HASH" ] \
    || die "cannot verify release manifest signature without OpenSSL 3 or Node.js"
  fetch_verified "$PINNED_NODE_FILE" "$PINNED_NODE_SHA" "$TMP/bootstrap-node.tar.gz"
  BOOTSTRAP_NODE_DIR="$TMP/bootstrap-node"
  mkdir -p "$BOOTSTRAP_NODE_DIR"
  tar -xzf "$TMP/bootstrap-node.tar.gz" -C "$BOOTSTRAP_NODE_DIR"
  verify_with_node "$BOOTSTRAP_NODE_DIR/node/bin/node" || die "release manifest Ed25519 signature verification failed"
  MANIFEST_VERIFIED=1
fi
[ "$MANIFEST_VERIFIED" -eq 1 ] || die "release manifest signature was not verified"

SHELL_REL="$(manifest_field "$SYS" shell file || true)"
SHELL_SHA="$(manifest_field "$SYS" shell sha256 | awk '{ print tolower($0) }' || true)"
NODE_REL="$(manifest_field "$SYS" node file || true)"
NODE_SHA="$(manifest_field "$SYS" node sha256 | awk '{ print tolower($0) }' || true)"
NODE_HASH="$(manifest_field "$SYS" node hash || true)"

[ -n "$SHELL_REL" ] && [ -n "$SHELL_SHA" ] || die "manifest.json has no shell artifact for $SYS"
[ -n "$NODE_REL" ] && [ -n "$NODE_SHA" ] && [ -n "$NODE_HASH" ] || die "manifest.json has no node artifact for $SYS"
case "$NODE_HASH" in
  *[!0-9a-fA-F]*) die "invalid node hash in manifest: $NODE_HASH" ;;
esac

NODE_DIR="$APP_HOME/store/node/$NODE_HASH"
NODE_BIN="$NODE_DIR/node/bin/node"
if [ ! -f "$NODE_DIR/.ready" ]; then
  mkdir -p "$APP_HOME/store/node"
  rm -rf "\${NODE_DIR}.partial"
  if [ -n "$BOOTSTRAP_NODE_DIR" ] && [ "$NODE_HASH" = "$PINNED_NODE_HASH" ] && [ "$NODE_SHA" = "$PINNED_NODE_SHA" ]; then
    mv "$BOOTSTRAP_NODE_DIR" "\${NODE_DIR}.partial"
    BOOTSTRAP_NODE_DIR=""
  else
    fetch_verified "$NODE_REL" "$NODE_SHA" "$TMP/node.tar.gz"
    mkdir -p "\${NODE_DIR}.partial"
    tar -xzf "$TMP/node.tar.gz" -C "\${NODE_DIR}.partial"
  fi
  touch "\${NODE_DIR}.partial/.ready"
  rm -rf "$NODE_DIR"
  mv "\${NODE_DIR}.partial" "$NODE_DIR"
fi
mkdir -p "$APP_HOME/store"
printf '%s\\n' "$NODE_BIN" > "$APP_HOME/store/active-node"

fetch_verified "$SHELL_REL" "$SHELL_SHA" "$TMP/shell.tar.gz"

if [ "$OS" = "Darwin" ]; then
  mkdir -p "$TMP/shell"
  tar -xzf "$TMP/shell.tar.gz" -C "$TMP/shell"

  if [ -w /Applications ]; then
    DEST="/Applications/${name}.app"
  else
    mkdir -p "$HOME/Applications"
    DEST="$HOME/Applications/${name}.app"
  fi

  if [ -x "$DEST/Contents/MacOS/${name}" ]; then
    say "Stopping running ${name}"
    "$DEST/Contents/MacOS/${name}" --quit >/dev/null 2>&1 || true
    i=0
    while [ "$i" -lt 20 ]; do
      pgrep -f "$DEST/Contents/MacOS/${name}" >/dev/null 2>&1 || break
      sleep 0.25
      i=$((i + 1))
    done
  fi

  APP_SRC="$TMP/shell/${name}.app"
  [ -d "$APP_SRC" ] || die "$SHELL_REL did not contain ${name}.app"

  rm -rf "\${DEST}.new"
  mv "$APP_SRC" "\${DEST}.new"
  rm -rf "$DEST"
  mv "\${DEST}.new" "$DEST"
  # Clear current.json while keeping cached layers so the launched app syncs straight to this release.
  rm -f "$APP_HOME/store/current.json"

  say "Launching ${name}"
  open -a "$DEST"
  say "Installed ${name} to $DEST"
else
  XDG_DATA="\${XDG_DATA_HOME:-$HOME/.local/share}"
  DATA_DIR="$XDG_DATA/${id}"
  BIN_DIR="$HOME/.local/bin"
  DEST="$DATA_DIR/${id}"

  mkdir -p "$XDG_DATA" "$BIN_DIR"
  if [ -x "$DEST" ]; then
    say "Stopping running ${name}"
    if [ -f "$DATA_DIR/resources/launcher.cjs" ]; then
      ELECTRON_RUN_AS_NODE=1 "$DEST" "$DATA_DIR/resources/launcher.cjs" --quit >/dev/null 2>&1 || "$DEST" --quit >/dev/null 2>&1 || true
    else
      "$DEST" --quit >/dev/null 2>&1 || true
    fi
    i=0
    while [ "$i" -lt 20 ]; do
      pgrep -f "$DEST" >/dev/null 2>&1 || break
      sleep 0.25
      i=$((i + 1))
    done
  fi

  # Extract beside DATA_DIR on the same filesystem so the multi-file Electron shell swaps atomically.
  rm -rf "\${DATA_DIR}.new" "\${DATA_DIR}.old"
  mkdir -p "\${DATA_DIR}.new"
  tar -xzf "$TMP/shell.tar.gz" -C "\${DATA_DIR}.new"
  [ -f "\${DATA_DIR}.new/${id}" ] || die "$SHELL_REL did not contain ${id}"
  chmod 755 "\${DATA_DIR}.new/${id}"
  if [ -f "\${DATA_DIR}.new/${id}-bin" ]; then chmod 755 "\${DATA_DIR}.new/${id}-bin"; fi
  if [ -d "$DATA_DIR" ]; then mv "$DATA_DIR" "\${DATA_DIR}.old"; fi
  mv "\${DATA_DIR}.new" "$DATA_DIR"
  rm -rf "\${DATA_DIR}.old"

  ln -sf "$DEST" "$BIN_DIR/${id}"
  rm -f "$APP_HOME/store/current.json"

  say "Launching ${name}"
  nohup "$DEST" >/dev/null 2>&1 &
  say "Installed ${name} to $DEST (linked at $BIN_DIR/${id})"
fi
`;
}

/** login.ts's inputs to the Uninstall entry as install.ps1 has them: its own variables, by a stand-in for each. */
const STANDS_FOR: Record<string, string> = { "\u0001exe\u0001": "$TargetExe", "\u0001dir\u0001": "$InstallDir", "\u0001version\u0001": "$($Manifest.version)" };
/** `text` as a PowerShell string, each stand-in of `STANDS_FOR` its variable. */
const psString = (text: string) => `"${text.replace(/[`"$]/g, (c) => `\`${c}`).replace(/\u0001\w+\u0001/g, (at) => STANDS_FOR[at]!)}"`;

/** install.ps1's Uninstall entry: the key and values the app writes as it starts (login.ts `uninstallValues`), of the exe it installed. */
function uninstallEntry(id: string, name: string): string {
  const values = uninstallValues({ program: "\u0001exe\u0001", installDir: "\u0001dir\u0001", version: "\u0001version\u0001", name });
  return [
    `$UninstallKey = ${psString(uninstallKey(id).replace(/^HKCU\\/, "HKCU:\\"))}`,
    "New-Item -Path $UninstallKey -Force | Out-Null",
    ...values.map(([valueName, data]) => `Set-ItemProperty -Path $UninstallKey -Name "${valueName}" -Value ${typeof data === "number" ? `${data} -Type DWord` : psString(data)}`),
  ].join("\n    ");
}

/** PowerShell installer for Windows (x64). */
function renderInstallPs1({ id, name, baseUrl, publicKeyPem = FEED_PUBLIC_KEY, pinnedNodes }: InstallerBrand): string {
  const envVar = `${id.toUpperCase()}_DOWNLOADS_URL`;
  const homeEnvVar = `${id.toUpperCase()}_HOME`;
  const pubPem = publicKeyPem.trim();
  const winNode = pinnedNodes?.["win32-x64"];
  return `# Install or update ${name} on Windows:
#   irm ${baseUrl}/install.ps1 | iex
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$BaseUrl = if ($env:${envVar}) { $env:${envVar}.TrimEnd("/") } else { "${baseUrl}" }
$AppUrl = "$BaseUrl/app"
$InstallDir = Join-Path $env:LOCALAPPDATA "${id}"
$AppHome = if ($env:${homeEnvVar}) { $env:${homeEnvVar} } else { Join-Path $env:USERPROFILE ".${id}" }
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("${id}-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

$PinnedNodeFile = "${winNode?.file ?? ""}"
$PinnedNodeHash = "${winNode?.hash ?? ""}"
$PinnedNodeSha = "${winNode?.sha256.toLowerCase() ?? ""}"

$PublicKeyPem = @"
${pubPem}
"@
$PubKeyPath = Join-Path $TmpDir "pub.pem"
[System.IO.File]::WriteAllText($PubKeyPath, $PublicKeyPem + "\`n", (New-Object System.Text.UTF8Encoding $false))

$VerifyScriptPath = Join-Path $TmpDir "verify.cjs"
$VerifyScript = @'
const fs = require("node:fs");
const crypto = require("node:crypto");
const ok = crypto.verify(null, fs.readFileSync(process.argv[2]), fs.readFileSync(process.argv[3], "utf8"), Buffer.from(fs.readFileSync(process.argv[4], "utf8").trim(), "base64"));
process.exit(ok ? 0 : 1);
'@
[System.IO.File]::WriteAllText($VerifyScriptPath, $VerifyScript + "\`n", (New-Object System.Text.UTF8Encoding $false))

function Assert-ManifestSignature([string]$NodeExe, [string]$ManifestPath, [string]$SigPath) {
  & $NodeExe $VerifyScriptPath $ManifestPath $PubKeyPath $SigPath
  if ($LASTEXITCODE -ne 0) {
    throw "Release manifest Ed25519 signature verification failed"
  }
}

function Get-VerifiedFile([string]$RelFile, [string]$ExpectedSha, [string]$OutFile) {
  if (-not ($RelFile -like "blobs/*") -or $RelFile.Contains("..")) {
    throw "Unexpected artifact path in manifest: $RelFile"
  }
  Write-Host "==> Downloading $RelFile"
  Invoke-WebRequest -UseBasicParsing -Uri "$AppUrl/$RelFile" -OutFile $OutFile
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $OutFile).Hash.ToLowerInvariant()
  if ($actual -ne $ExpectedSha.ToLowerInvariant()) {
    throw "SHA-256 mismatch for $RelFile (expected $ExpectedSha, got $actual)"
  }
}

function Get-VerifiedBlob($Artifact, [string]$OutFile) {
  Get-VerifiedFile $Artifact.file $Artifact.sha256 $OutFile
}

try {
  Write-Host "==> Fetching signed release manifest from $AppUrl"
  $ManifestPath = Join-Path $TmpDir "manifest.json"
  $SigPath = Join-Path $TmpDir "manifest.json.sig"
  Invoke-WebRequest -UseBasicParsing -Uri "$AppUrl/manifest.json" -OutFile $ManifestPath
  Invoke-WebRequest -UseBasicParsing -Uri "$AppUrl/manifest.json.sig" -OutFile $SigPath

  $StoreDir = Join-Path $AppHome "store"
  $TarExe = Join-Path $env:SystemRoot "System32\\tar.exe"
  $ManifestVerified = $false
  $BootstrapNodeDir = $null
  $ActiveNodeFile = Join-Path $StoreDir "active-node"
  if (Test-Path -LiteralPath $ActiveNodeFile) {
    $ExistingNode = (Get-Content -LiteralPath $ActiveNodeFile -TotalCount 1 -ErrorAction SilentlyContinue)
    if ($ExistingNode -and (Test-Path -LiteralPath $ExistingNode.Trim())) {
      Assert-ManifestSignature $ExistingNode.Trim() $ManifestPath $SigPath
      $ManifestVerified = $true
    }
  }
  if (-not $ManifestVerified) {
    $PathNode = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($PathNode) {
      Assert-ManifestSignature $PathNode.Source $ManifestPath $SigPath
      $ManifestVerified = $true
    }
  }
  if (-not $ManifestVerified) {
    if (-not ($PinnedNodeFile -and $PinnedNodeHash -and $PinnedNodeSha)) {
      throw "Cannot verify release manifest signature without Node.js"
    }
    $BootstrapTar = Join-Path $TmpDir "bootstrap-node.tar.gz"
    Get-VerifiedFile $PinnedNodeFile $PinnedNodeSha $BootstrapTar
    $BootstrapNodeDir = Join-Path $TmpDir "bootstrap-node"
    New-Item -ItemType Directory -Force -Path $BootstrapNodeDir | Out-Null
    & $TarExe -xzf $BootstrapTar -C $BootstrapNodeDir
    if ($LASTEXITCODE -ne 0) { throw "tar failed extracting bootstrap Node ($LASTEXITCODE)" }
    Assert-ManifestSignature (Join-Path $BootstrapNodeDir "node\\node.exe") $ManifestPath $SigPath
    $ManifestVerified = $true
  }
  if (-not $ManifestVerified) { throw "Release manifest signature was not verified" }

  $Manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $Win = $Manifest.systems.'win32-x64'
  if (-not $Win) { throw "manifest.json has no win32-x64 release" }
  if (-not ($Win.node.hash -match '^[0-9a-fA-F]{8,64}$')) { throw "Invalid node hash in manifest: $($Win.node.hash)" }
  if (-not ($Win.shell.hash -match '^[0-9a-fA-F]{8,64}$')) { throw "Invalid shell hash in manifest: $($Win.shell.hash)" }

  $NodeDir = Join-Path (Join-Path $StoreDir "node") $Win.node.hash
  $NodeExe = Join-Path $NodeDir "node\\node.exe"
  if (-not (Test-Path -LiteralPath (Join-Path $NodeDir ".ready"))) {
    New-Item -ItemType Directory -Force -Path (Join-Path $StoreDir "node") | Out-Null
    $NodePartial = "$NodeDir.partial"
    if (Test-Path -LiteralPath $NodePartial) { Remove-Item -LiteralPath $NodePartial -Recurse -Force }
    if ($BootstrapNodeDir -and ($Win.node.hash -eq $PinnedNodeHash) -and ($Win.node.sha256.ToLowerInvariant() -eq $PinnedNodeSha)) {
      Move-Item -LiteralPath $BootstrapNodeDir -Destination $NodePartial
      $BootstrapNodeDir = $null
    } else {
      $NodeTar = Join-Path $TmpDir "node.tar.gz"
      Get-VerifiedBlob $Win.node $NodeTar
      New-Item -ItemType Directory -Force -Path $NodePartial | Out-Null
      & $TarExe -xzf $NodeTar -C $NodePartial
      if ($LASTEXITCODE -ne 0) { throw "tar failed extracting Node ($LASTEXITCODE)" }
    }
    Set-Content -LiteralPath (Join-Path $NodePartial ".ready") -Value "ok" -Encoding ASCII
    if (Test-Path -LiteralPath $NodeDir) { Remove-Item -LiteralPath $NodeDir -Recurse -Force }
    Move-Item -LiteralPath $NodePartial -Destination $NodeDir
  }
  New-Item -ItemType Directory -Force -Path $StoreDir | Out-Null
  # Write UTF-8 without BOM so readers see a clean path on PowerShell 5.1.
  [System.IO.File]::WriteAllText($ActiveNodeFile, $NodeExe + "\`n", (New-Object System.Text.UTF8Encoding $false))

  $ShellTar = Join-Path $TmpDir "shell.tar.gz"
  Get-VerifiedBlob $Win.shell $ShellTar

  $TargetExe = Join-Path $InstallDir "${name}.exe"
  if (Test-Path -LiteralPath $TargetExe) {
    Write-Host "==> Stopping running ${name}"
    Start-Process -FilePath $TargetExe -ArgumentList "--quit" -Wait -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 30; $i++) {
      $running = Get-Process -Name "${name}" -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $TargetExe }
      if (-not $running) { break }
      Start-Sleep -Milliseconds 500
    }
  }

  # Extract on the install volume so the entire multi-file Electron shell swaps atomically.
  $InstallNew = "$InstallDir.new"
  $InstallOld = "$InstallDir.old"
  if (Test-Path -LiteralPath $InstallNew) { Remove-Item -LiteralPath $InstallNew -Recurse -Force }
  if (Test-Path -LiteralPath $InstallOld) { Remove-Item -LiteralPath $InstallOld -Recurse -Force -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Force -Path $InstallNew | Out-Null
  & $TarExe -xzf $ShellTar -C $InstallNew
  if ($LASTEXITCODE -ne 0) { throw "tar failed extracting shell ($LASTEXITCODE)" }
  if (-not (Test-Path -LiteralPath (Join-Path $InstallNew "${name}.exe"))) { throw "shell archive did not contain ${name}.exe" }

  if (Test-Path -LiteralPath $InstallDir) { Move-Item -LiteralPath $InstallDir -Destination $InstallOld -Force }
  Move-Item -LiteralPath $InstallNew -Destination $InstallDir -Force
  if (Test-Path -LiteralPath $InstallOld) { Remove-Item -LiteralPath $InstallOld -Recurse -Force -ErrorAction SilentlyContinue }

  # Clear current.json while keeping cached layers so the launched app syncs straight to this release.
  Remove-Item -LiteralPath (Join-Path $StoreDir "current.json") -Force -ErrorAction SilentlyContinue

  # The Start Menu shortcut is the app's own to write as it starts (electron.ts), as only it can give the shortcut its app ID.

  # The app writes the Uninstall entry as it starts too, but a first start that fails still leaves a way to uninstall.
  try {
    ${uninstallEntry(id, name)}
  } catch {
    # Non-fatal: uninstall still works via "$TargetExe --uninstall".
  }

  Write-Host "==> Launching ${name} $($Manifest.version)"
  Start-Process -FilePath $TargetExe
  Write-Host "==> Installed ${name} $($Manifest.version) into $InstallDir"
} finally {
  Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
`;
}

/** Write install.sh and install.ps1 for the app `info` says into `outDir`. */
export function writeInstallers(outDir: string, info: InstallerBrand): { sh: string; ps1: string } {
  mkdirSync(outDir, { recursive: true });
  const sh = join(outDir, "install.sh");
  const ps1 = join(outDir, "install.ps1");
  writeFileSync(sh, renderInstallSh(info), "utf8");
  chmodSync(sh, 0o755);
  writeFileSync(ps1, renderInstallPs1(info), "utf8");
  return { sh, ps1 };
}
