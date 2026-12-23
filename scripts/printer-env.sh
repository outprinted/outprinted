#!/usr/bin/env bash
# Where the app finds the printer from this machine, as the two variables
# src/cad/print/bambu/printer.ts reads: printed as `export NAME=value` lines
# for an eval, none for what there is not. `pnpm dev` takes them so the dev
# server can discover the printer on WSL too.
#
#   BAMBU_STUDIO  Bambu Studio's settings file, which holds the
#                 printer it last used and its LAN access code:
#                 ~/.config/BambuStudio on Linux, Windows'
#                 %APPDATA%\BambuStudio from WSL.
#   BAMBU_LAN     The home network, as Windows has it, for a machine
#                 that sees it only through Windows' NAT: WSL, and
#                 Docker Desktop's container. Each network up with
#                 a default gateway, as its address and prefix
#                 (192.168.1.23/24): not WSL's own or a VPN's.
#                 Elsewhere the app searches the networks it sees
#                 itself.
set -u

conf=$HOME/.config/BambuStudio/BambuStudio.conf
if command -v powershell.exe >/dev/null 2>&1 && command -v wslpath >/dev/null 2>&1; then
  # From a Windows folder, so PowerShell does not start in a WSL path it warns about.
  answer=$(cd /mnt/c 2>/dev/null; powershell.exe -NoProfile -NonInteractive -Command '$env:APPDATA; [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.OperationalStatus -eq "Up" } | ForEach-Object { $p = $_.GetIPProperties(); if ($p.GatewayAddresses | Where-Object { $_.Address.AddressFamily -eq "InterNetwork" -and -not $_.Address.Equals([Net.IPAddress]::Any) }) { $p.UnicastAddresses | Where-Object { $_.Address.AddressFamily -eq "InterNetwork" } | ForEach-Object { "$($_.Address)/$($_.PrefixLength)" } } }' 2>/dev/null | tr -d '\r')
  appdata=$(printf '%s\n' "$answer" | sed -n 1p)
  [ -n "$appdata" ] && conf="$(wslpath -u "$appdata")/BambuStudio/BambuStudio.conf"
  lan=$(printf '%s\n' "$answer" | sed -n '2,$p' | grep -E '^[0-9.]+/[0-9]+$' | paste -sd, -)
  [ -n "$lan" ] && printf 'export BAMBU_LAN=%q\n' "$lan"
fi
[ -f "$conf" ] && printf 'export BAMBU_STUDIO=%q\n' "$conf"
exit 0
