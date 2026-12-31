# Installing outprinted

One command connects the coding agents on your computer and gets the app ready:

```bash
npx outprinted install
```

Then start your agent again and ask it for a part.

- [What it needs](#what-it-needs)
- [What the command does](#what-the-command-does)
- [As a plugin](#as-a-plugin): Claude Code, Codex, Antigravity, Gemini CLI
- [The desktop app](#the-desktop-app)
- [Any other MCP client](#any-other-mcp-client)
- [Updating](#updating)
- [Removing](#removing)
- [On WSL](#on-wsl)
- [What it sends](#what-it-sends)

## What it needs

- [Node.js](https://nodejs.org) 22.18 or newer, for the command and the plugins. The desktop app needs none.
- Windows 10 or 11 (x64), macOS 12+ (Apple silicon), or Linux (x64, glibc 2.38+: Ubuntu 24.04, Debian 13, Fedora 39+; minimal installs also need OrcaSlicer's system libraries — `libgl1`, `libegl1`, `libgtk-3-0t64`, `libsm6`, `libice6`, `libwayland-client0`, `libwayland-egl1`, `libwayland-cursor0`, `libunwind8`, `libdw1t64`, `libbsd0` — and GTK3 for the window).
- A download of 250 to 450 MB, once, and about 1.5 GB of disk.

## What the command does

1. Downloads the app into `~/.outprinted` and starts it (or uses the desktop app if installed).
2. Adds outprinted to each detected agent's MCP config without touching other entries (an existing `outprinted` entry is left alone).
3. Notes that it [counts tool usage](#what-it-sends) and how to turn it off.
4. Asks once for a GitHub star via `gh` or your browser (Enter skips).

| Agent | Name | File |
| --- | --- | --- |
| Claude Code | `claude` | `~/.claude.json` |
| Codex | `codex` | `~/.codex/config.toml` |
| Cursor | `cursor` | `~/.cursor/mcp.json` |
| Antigravity | `agy` | `~/.gemini/config/mcp_config.json` |
| opencode | `opencode` | `~/.config/opencode/opencode.json` |

To connect some of them alone, name them: `npx outprinted install claude cursor`.

Your agent starts the app headless on first tool call; it rests after 30 minutes idle and wakes on the next call. Use `npx outprinted open`, `status`, or `stop`.

## As a plugin

A plugin brings the same tools, and a skill that tells your agent when to use them. Where you have both, the plugin's tools step aside, so none is there twice.

### Claude Code

```bash
claude plugin install outprinted --marketplace outprinted/outprinted
```

Or inside Claude Code: `/plugin marketplace add outprinted/outprinted`, then `/plugin install outprinted@outprinted`.

### Codex

```bash
codex plugin marketplace add outprinted/outprinted
codex plugin add outprinted@outprinted
```

### Antigravity

```bash
agy plugin install https://github.com/outprinted/outprinted/tree/main/plugin
```

### Gemini CLI

```bash
gemini extensions install https://github.com/outprinted/outprinted
```

## The desktop app

Windowed app with chat for Claude Code, Codex, opencode, Antigravity or Hermes (Cursor over MCP). Download at [outprinted.com/#download](https://outprinted.com/#download) or install from a terminal:

```bash
# macOS and Linux
curl -fsSL https://outprinted.com/install.sh | sh

# macOS (Homebrew)
brew install --cask outprinted/tap/outprinted
```

```powershell
# Windows, in PowerShell
irm https://outprinted.com/install.ps1 | iex
```

Settings, MCP connects Claude Code, Codex, opencode and Antigravity with a click. For remote access over a VPN or reverse proxy, put `APP_HOSTS` and `APP_LINKS` in `~/.outprinted/.env`.

## Any other MCP client

Over stdio, which starts the app when a tool is called:

```json
{
  "mcpServers": {
    "outprinted": { "command": "npx", "args": ["-y", "outprinted", "mcp"] }
  }
}
```

On Windows, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "outprinted", "mcp"]`.

Or over HTTP, while the app runs: `http://127.0.0.1:47123/api/mcp`, with no key. The app answers there once *My own coding agents over MCP* is on, in Settings, General.

A build or a slice of a large plate can take minutes. Where your client has a limit for a call, set it to 15 minutes.

## Updating

The app updates itself, when nothing runs in it. Settings, About has the switch.

The command in your agent's configuration only hands calls to the app, so an older one works with a newer app. `npx outprinted@latest install` puts the newest there. A plugin is updated by your agent:

```bash
# Claude Code
claude plugin marketplace update outprinted
claude plugin update outprinted@outprinted

# Codex
codex plugin marketplace upgrade outprinted
codex plugin add outprinted@outprinted

# Antigravity
agy plugin install https://github.com/outprinted/outprinted/tree/main/plugin

# Gemini CLI
gemini extensions update outprinted
```

## Removing

```bash
npx outprinted uninstall
```

It takes outprinted out of your agents, all or those you name, and stops a headless server (a windowed desktop app stays open until you quit it). What you made stays in `~/.outprinted`, with the app's files: delete that folder to remove both.

- **A plugin:** `claude plugin uninstall outprinted@outprinted`, `codex plugin remove outprinted@outprinted`, `agy plugin uninstall outprinted` or `gemini extensions uninstall outprinted`.
- **The desktop app:** on Windows, Settings, Apps. On macOS, run `/Applications/outprinted.app/Contents/MacOS/outprinted --uninstall` (or `~/Applications/outprinted.app/...`) to remove the app and login item, or move it to Trash. On Linux, `outprinted --uninstall`.

## On WSL

Windows and WSL each have their own home folder, and so their own outprinted. To see in the Windows app what your agents in WSL make, set the app to run in WSL (Settings, General, *Where it runs*): they then use that one.

## What it sends

- **Usage counts (on by default):** daily tool, agent, page, build, slice, export and print counts, build times, version and OS under a random ID — never your parts, files, paths or prompts ([privacy policy](https://outprinted.com/privacy)). Turn off and delete counts with `npx outprinted telemetry off` or Settings, General; set `OUTPRINTED_TELEMETRY=0`, `DO_NOT_TRACK=1` or `CI=1` to disable.
- **Updates:** checks `downloads.outprinted.com` for signed releases even with auto-update off.
- **Crash/issue reports:** off by default; sent privately on opt-in or Send report (optional public GitHub follow-up).
- **On-demand:** desktop Claude Code chat fetches its pinned adapter from `registry.npmjs.org`; voice dictation fetches its pinned engine/model from `registry.npmjs.org` and `huggingface.co`; Kits, Account and Publish contact `outprinted.com`.
