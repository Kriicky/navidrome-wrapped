# Third-party notices

Navidrome Wrapped is licensed under GPL-3.0-or-later (see [LICENSE](LICENSE)). Everything below is compatible with that license.

## Plugin (Go, compiled into `plugin.wasm`)

| Module | License | Notes |
|---|---|---|
| `github.com/navidrome/navidrome/plugins/pdk/go` | GPL-3.0 | Navidrome plugin SDK. The shipped `plugin.wasm` incorporates it, so the plugin binary is distributed under GPL-3 terms. The module carries the plain GPL-3.0 text without an "or later" grant, so the combined binary is effectively GPL-3.0; the project's own sources remain GPL-3.0-or-later. |
| `github.com/extism/go-pdk` | BSD-3-Clause | Copyright 2022 Dylibso, Inc. Compiled in (via the Navidrome SDK). Redistribution of the binary requires reproducing the copyright notice, conditions and disclaimer (BSD-3-Clause text: https://opensource.org/license/bsd-3-clause). |

Test-only modules (not shipped in the plugin): `github.com/stretchr/testify` (MIT), `github.com/stretchr/objx` (MIT), `github.com/davecgh/go-spew` (ISC), `github.com/pmezard/go-difflib` (BSD-3-Clause), `gopkg.in/yaml.v3` (MIT and Apache-2.0).

## Companion service (Node.js)

- **No runtime dependencies.** `web/server.mjs` and the browser code use only Node built-ins and hand-written code.
- Dev dependency only: `playwright` and `playwright-core` 1.65.x, Apache-2.0 (Microsoft Corporation), used by the browser tests and screenshot scripts. Not bundled or distributed.

## Bundled assets

- **No fonts, icons or images are bundled.** The UI uses system font stacks (`--font-sans`, `--font-serif` in `web/public/theme.css`); icons and artwork placeholders are inline SVG or CSS; cover "letter tiles" are generated.
- `web/public/silence.wav` (0.5 s of digital silence, used to keep the media session alive on iOS) and the audio under `web/test/fixtures/` (sine tones) are created using ffmpeg, see `web/test/fixtures/README.md`. They are covered by this project's license.
- `docs/screenshots/` show generated demo data only.
- `docs/navidrome-plugin-research.md` summarises public Navidrome documentation and mentions third-party projects by name for reference only; no code from them is included.

## Dev tooling (not distributed)

`scripts/dev-navidrome.sh` downloads a Navidrome release binary (GPL-3.0) into the git-ignored `testdata/nd/` for local testing.
