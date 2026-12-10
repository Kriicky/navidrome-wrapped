# Release checklist

Status of the 0.1.0 release preparation, and what the project owner still needs to do.

## Done

- [x] License: GNU GPL v3 text in `LICENSE`; `GPL-3.0-or-later` in `web/package.json` and `plugin/manifest.json`; SPDX header in every source file (Go, JS/MJS, CSS, HTML, shell). `GPL-3.0-or-later` was chosen because nothing forces `-only`; note the Navidrome plugin SDK is plain GPL-3.0, so the compiled `plugin.wasm` is effectively GPL-3.0 (see `THIRD-PARTY-NOTICES.md`).
- [x] Dependencies and assets reviewed (no runtime npm deps; no bundled fonts; Go modules BSD/MIT/ISC/GPL). Test audio and `silence.wav` regenerated synthetically with ffmpeg.
- [x] Scrub: no personal names, addresses, hosts, paths or emails in the tree; internal notes rewritten into `docs/` without personal or session detail; time-zone examples use `America/New_York`/`Europe/Berlin`.
- [x] Plugin networks: `allowedCIDRs` plugin setting (default RFC 1918), manifest `requiredHosts` = loopback + `wrapped.local` + RFC 1918 ranges. Tests updated; the built `.ndp` loads and enables on Navidrome 0.65.0 (throwaway instance).
- [x] Screenshots in `docs/screenshots/` (generated demo data).
- [x] README quick start, `Dockerfile`, `docker-compose.example.yml`, `CONTRIBUTING.md`, `CHANGELOG.md` (0.1.0), `SECURITY.md` (policy), `docs/security-audit.md`.
- [x] Tests green: Go all packages (107 test cases), web 263 tests (261 pass, 2 diagnostic tests skipped by design, 0 fail).

## Filled in

- [x] Copyright holder (`Copyright (C) 2026 Kriicky`) in all SPDX headers and the README License section.
- [x] Security reporting via GitHub private vulnerability reporting (`SECURITY.md`).
- [x] Repository URL (`web/package.json`, `plugin/manifest.json`), authors, `CONTRIBUTING.md` contact (GitHub issues/PRs).
- [x] Plugin rebuilt after the manifest change (`scripts/build.sh`).

## Before publishing

- [ ] Decide whether `PUBLIC_STATS=1` (current default; usernames and per-user totals visible without signing in) is the right shipped default; `0` is safer for strangers.
- [ ] On-device check of the iOS/Android soundtrack (see `docs/development-log.md`).
- [x] Initial local commit made.
- [ ] Create the GitHub repository `Kriicky/navidrome-wrapped`, enable private vulnerability reporting in its settings, add the remote, push, tag `v0.1.0`, attach `dist/navidrome-wrapped.ndp` to the release.
- [ ] Optional: publish a container image for the service; CI for `go test` and `npm test`.
