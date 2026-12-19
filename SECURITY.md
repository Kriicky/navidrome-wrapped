# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report privately using GitHub private vulnerability reporting: <https://github.com/Kriicky/navidrome-wrapped/security/advisories/new>.

Include what you found, how to reproduce it, and the version (see `CHANGELOG.md`). Expect an acknowledgement within a few days. There is no bug bounty.

## Supported versions

Only the latest release receives fixes.

## Threat model in short

- The companion service is meant for a trusted network (LAN, VPN, or behind a TLS reverse proxy). Do not expose it directly to the internet.
- Ingest endpoints (`POST /api/event`, `/api/events`, `/api/snapshot`, `/api/users-list`) require the shared `TOKEN`. The service refuses to start without one unless you set `ALLOW_OPEN_INGEST=1` (development only).
- Personal data is gated behind a Navidrome-verified login session. Set `PUBLIC_STATS=0` to hide the all-users overview from signed-out visitors.
- The plugin only pushes to hosts allowed by its manifest and by the `allowedCIDRs` plugin setting. Plays whose push fails are held in a bounded retry outbox (at most 1000 small entries, 4MB KV cap); the plugin no longer requests the `scrobbleRetriever` permission.

See the README "Deploying securely" section and [docs/security-audit.md](docs/security-audit.md) for the audit history and accepted residual risks.
