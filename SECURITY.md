# Security

## Reporting

Report a vulnerability with the
[*Report a vulnerability*](https://github.com/outprinted/outprinted/security/advisories/new)
form, which only the maintainers read, or write to main@outprinted.com. Please
do not open a public issue for it. The newest release is the one that is fixed:
installed apps update themselves.

## What an instance is

outprinted runs on your machine and answers on loopback (`127.0.0.1`) alone,
with no sign-in or key. It refuses foreign pages by `Host` (DNS rebinding),
`Sec-Fetch-Site`, `Sec-Fetch-Dest` and `Origin`, and blocks framing
(`X-Frame-Options: DENY`, `frame-ancestors 'none'`). External agents reach
`/api/mcp` only while **My own coding agents over MCP** is on in Settings; the
built-in chat uses a per-session secret and accepts tool calls only during an
active turn. **Open on my phone** serves plaintext HTTP on the home LAN for
that measuring sheet alone, via a one-time link, until done
(`packages/desktop/phone.ts`).

Do not expose the port to an untrusted network: put SSH, a VPN or a proxy with
sign-in before it, and list it in `APP_HOSTS` (`~/.outprinted/.env` for the
desktop app).

A part is a Python program that runs as you: it has limits of time and output,
and no sandbox. Read one you were sent before you build it. The engine's jobs
(slices, imports, PDFs) run in processes of their own, with limits of time,
output and, on Linux and Windows, memory.
