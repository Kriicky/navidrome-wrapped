# Contributing

Thanks for your interest. Contributions are welcome under the project license (GPL-3.0-or-later); by submitting a change you agree it may be distributed under those terms.

## Getting set up

- Go 1.25+ (`GOTOOLCHAIN=auto` fetches it) and Node 22+.
- `cd plugin && go test ./...` and `cd web && npm ci && npm test` must pass. Playwright browser tests need Chromium (`npx playwright install chromium`) and skip without it.
- `scripts/build.sh` builds the plugin and packages `dist/navidrome-wrapped.ndp`; `scripts/dev-navidrome.sh` starts a throwaway Navidrome with generated music and fake users.

## Guidelines

- Keep the service free of runtime npm dependencies.
- Add tests for behaviour changes; use fake data (the fixtures are generated, never copy real listening data or real accounts into tests or screenshots).
- Keep the README configuration tables in sync with the code (`web/server.mjs` env vars, `plugin/manifest.json` config).
- New source files start with the SPDX header used elsewhere (`SPDX-License-Identifier: GPL-3.0-or-later`).
- Security problems: do not open a public issue, see [SECURITY.md](SECURITY.md).

## Pull requests

Describe the problem and the change, mention any config or manifest changes (a manifest change needs the user to re-install the plugin), and note how you tested it.

Issues and pull requests go on the GitHub repository: <https://github.com/Kriicky/navidrome-wrapped>.
