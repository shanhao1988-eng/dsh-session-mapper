# Contributing to Session Mapper

**English** | [简体中文](CONTRIBUTING.zh-CN.md)

Thanks for helping improve Session Mapper, a community plugin for DeepSeek Harness (DSH). Code,
documentation, translations, tests, and well-written bug reports are all welcome. Issues and pull
requests may be written in English or Chinese.

By participating you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Report security
problems privately as described in [SECURITY.md](SECURITY.md), never in a public issue. For usage
questions, start with [SUPPORT.md](SUPPORT.md).

## Before you start

- Search existing issues and pull requests before opening a new one.
- Open an issue to discuss significant behavior changes, new features, or large refactors **before**
  writing the code. Small fixes and documentation corrections can go straight to a pull request.
- Contributions are accepted under the project's [MIT License](LICENSE). There is no CLA. A DCO
  sign-off is optional and not required.

## Development environment

- Use **Node.js 24** (see `.nvmrc`; CI uses Node 24). Node is needed only to run tests, checks, and
  packaging.
- The project has **zero third-party runtime or dev dependencies**, no build step, and no bundler.
  There is no `npm install` step. Clone and run:

```sh
git clone https://github.com/shanhao1988-eng/dsh-session-mapper.git
cd dsh-session-mapper
node --version    # v24.x
npm test
npm run check
```

- `npm test` runs the Node built-in test runner over `test/*.test.mjs`. The suite has
  336 tests and takes roughly 9 seconds on a local Windows machine. It does not start DSH, open a
  browser, call a model, or require network access.
- `npm run check` runs `scripts/manifest-integrity.mjs`. It checks for UTF-8 BOMs, strict JSON
  parsing, version consistency (`package.json`, `client.js`, `lib/util.js`), the lower-bound-only
  `engines.dsh`, the bundle patch, declared exports, and JavaScript syntax.
- `npm pack --dry-run --json` lists the package contents without creating a tarball. Its `prepack`
  hook runs the check again.
- Optional real-DSH smoke: `npm run smoke:dsh -- --cli "<path-to-dsh>"` (or set `DSH_CLI`). It
  creates a throwaway `DSH_HOME` and profile, installs this checkout or a `--package` tarball,
  boots DSH Web on loopback, and verifies the Host `ping` envelope plus the Client boot entry. It
  uses no browser, model credentials, or real profile. See [docs/testing.md](docs/testing.md).
- A real DSH instance is only needed for manual UI or integration checks. Use a **disposable DSH
  profile and a separate `DSH_HOME`** for those checks; never use your everyday profile, sessions,
  or credentials. Browser-level verification is performed by maintainers in an isolated environment.
  Tests committed to this repository must stay hermetic.
- **Validated configuration:** DSH Desktop `0.4.0-rc.1` on Windows 11. CI runs unit tests, checks,
  and a pack dry-run on Ubuntu and Windows with Node 24; it does not run DSH or an end-to-end suite.
  The declared `engines.dsh` range is not a claim that every DSH version or operating system has
  been tested.

## Repository map

| Path | Contents |
|---|---|
| `index.js` | Host entry: endpoint table, peer gate, error mapping |
| `client.js` | Browser half: one ModuleLoader file with React UI, styles, i18n dictionaries, and model helpers |
| `lib/` | Host modules: RPC transport, runtime, paths, sidecar, knowledge, indexing, summaries, titles |
| `test/` | Node built-in test suites (`*.test.mjs`) |
| `locale/` | Plugin metadata strings (`en.json`, `zh.json`) |
| `scripts/` | Repository checks such as `manifest-integrity.mjs` |
| `docs/` | User and developer documentation; start at [docs/README.md](docs/README.md) |

## Client changes (`client.js`)

- `client.js` is loaded as a **single browser ModuleLoader file** through
  `window.__ModuleLoader__.load({...})`. It is not bundled or transpiled. Do not add JSX,
  TypeScript, a bundler, npm imports, or other build tooling.
- React comes from DSH's host module table via `require('react')`. Use that React instance and
  `React.createElement`; do not vendor React or add other bare `require()` calls.
- **Do not change persistent identifiers.** The `/session-map` RPC channel, `localStorage` keys
  beginning with `dsh-session-map.`, the `session-map-knowledge/` directory, and
  `$DSH_HOME/session-map` paths are contracts with existing user data. They intentionally kept their
  earlier names after the package was renamed to `dsh-session-mapper`; renaming or "cleaning up"
  them is a breaking change, not a refactor.
- User-visible text belongs in the in-file i18n dictionaries with **both English and Chinese
  entries**. If you change the plugin title or description, update both `locale/en.json` and
  `locale/zh.json`. Do not ship a new string in only one language.
- `window.__dsm_model` and `window.__dsm_test` are functional acceptance hooks that exist in the
  **production** bundle. They are documented for maintainers and automated checks, not as a stable
  public extension API, and may change between releases. Keep changes additive where practical,
  avoid exposing raw `ctx`, connection objects, or credentials, and call out behavior changes in
  the pull request.
- Layout, styling, and native-integration changes need a manual check in a disposable DSH instance.
  Unit tests stub React and the DOM and cannot prove that a UI change renders or behaves correctly
  in DSH. Report the exact DSH version, operating system, and steps in the pull request.

## Host changes (`index.js`, `lib/`)

- Do not write DSH session logs or introduce new session event types. Read sessions through
  `sessionQuery`; use existing DSH services for DSH-owned actions such as a native fork or rename.
  Plugin-owned data belongs in the sidecar under `$DSH_HOME/session-map/` or in workspace knowledge
  Markdown.
- Register RPC endpoints through the existing handler table in `index.js` and
  `registerSessionMapRpc` in `lib/rpc.js`. Do not start a separate HTTP listener or register a
  low-level server route on your own. `/session-map` is the one channel, and DSH's connection layer
  admits its peers.
- Preserve the RPC envelopes: success is `{ ok: true, value }`; failure is
  `{ ok: false, error: { code, message, details } }`, where `details` is always an object.
  Validate payloads and throw an `AppError` with a stable error code and useful `details` for
  expected failures.
- Wrap fallible I/O and other awaited work in `try`/`catch` and map expected failures to the
  envelope. `lib/rpc.js` catches anything that escapes and returns `E_INTERNAL`, but that is a last
  resort, not a substitute for validation. Never leak credentials, tokens, or raw request bodies
  into errors or logs.
- Do not weaken, duplicate, or bypass the admitted-peer gate. The plugin does not provide its own
  authentication; it relies on DSH's admission.
- Keep file handling narrow. Validate paths, use the existing path and atomic-write helpers, do not
  follow symlinks or junctions in the file browser, and preserve documented limits and behaviors
  (metadata-only directory listings; external Markdown adoption only with explicit `allowExternal`,
  `.md` files only, size limit enforced).
- For new endpoints, add Host tests using a fake Cordis context and fake `sessionQuery`/`llm`
  services, as `test/host-rpc.test.mjs` does. No real DSH is required.

## Tests

- Use Node's built-in test runner (`node:test`) and `node:assert/strict`. Add or extend
  `test/*.test.mjs`; do not add a test framework or dependency.
- Every plugin test must be hermetic. Create temporary directories with
  `mkdtemp(path.join(os.tmpdir(), 'dsm-...'))`, point the plugin or fake services at them, and clean
  up with `t.after` or best-effort removal. Never read or write a real `DSH_HOME`, real profile,
  real session log, or real credential file. If a test must set `process.env.DSH_HOME` or another
  variable, save and restore the previous value.
- Stub everything external: models via a fake `llm` service, filesystem roots via temp dirs, and
  browser globals via stubs. No network calls, no real credentials, no real session data.
- Client tests execute `client.js` with stubbed `window`, `document`, `localStorage`, and React,
  then assert on the pure model helpers. Put new pure logic where it can be tested this way.
- Fixing a bug should add a regression test that fails before the fix. For a new RPC endpoint, cover
  the success envelope, validation failures, and the relevant boundary or error case. For path
  handling, use portable expectations that work on both Windows and Ubuntu; avoid hardcoded
  separators or drive letters where `path.join` will do.
- Run `npm test` and `npm run check` before opening a pull request. Neither command runs DSH, a
  browser, or an end-to-end test. When you have DSH installed, the optional
  `npm run smoke:dsh` checks install/load/RPC wiring; UI and workflow changes still need a
  synthetic browser/manual check as described in [docs/testing.md](docs/testing.md).

## Style and compatibility

- Follow the surrounding style. Existing JavaScript is plain ESM (Host) or a ModuleLoader function
  (Client), uses 2-space indentation, single quotes, and **no semicolons**. `.editorconfig`
  specifies UTF-8, LF line endings, 2 spaces, a final newline, and no BOM. Do not reformat unrelated
  code.
- There is no ESLint or Prettier configuration. Do not introduce a formatter or reformat-only change
  alongside a functional change; keep diffs reviewable.
- Do not add third-party dependencies. This project is deliberately dependency-free and must work
  from a clone with no `.npmrc` or lockfile setup.
- `engines.dsh` is a **lower bound only**, never an upper bound; the check script enforces this.
  Raise the lower bound only for a demonstrated incompatibility and explain it in the pull request.
  Release docs and the changelog record which versions were actually validated.
- Prefer the newer DSH interface when it exists and keep a capability branch or fallback for older
  builds. Do not remove a fallback merely because the latest DSH works. If a change requires a new
  DSH release, state the minimum version and what happens on older hosts.
- Adapting to a new DSH release needs a **manual smoke test on a real DSH instance** (isolated
  profile and `DSH_HOME`). Record the exact DSH version, operating system, steps, and result. Do not
  claim support for a platform or DSH version that has not been exercised; CI only runs Node unit
  tests.
- Version bumps and release dates are normally handled at release time. Keep accidental version
  edits out of feature and fix pull requests.

## Commits and pull requests

- Branch from `main` and keep each pull request to one logical change. Separate refactoring from
  behavior changes when practical.
- Open an issue first for large changes; small fixes, documentation, and typo corrections can go
  directly to a pull request.
- In the description, explain what changed and why, link the related issue, list the commands you
  ran, and include manual DSH details when UI or RPC behavior changed. The pull request template
  covers the basics.
- [Conventional Commits](https://www.conventionalcommits.org/) style is **suggested, not
  enforced**, for example `fix(client): keep unread badge in sync` or
  `feat(host): add a new read-only endpoint`.
- Add a changelog entry under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for user-visible
  changes. Documentation-only and CI-only changes can say so instead. Follow the existing Keep a
  Changelog style.
- Update the English and Chinese documentation that your change affects. If you cannot update a
  translation, say so in the pull request so it can be coordinated.
- English and Chinese are both welcome in issues, commit messages, and pull requests; maintainers
  may reply in either language.
- CI runs `npm test`, `npm run check`, and `npm pack --dry-run --json` on Ubuntu and Windows with
  Node 24. It does **not** run an end-to-end DSH suite, real-model tests, or an npm publish. A green
  CI run is necessary, not a substitute for manual DSH verification.
- Reviews are best effort. See [SUPPORT.md](SUPPORT.md) for what to expect and
  [SECURITY.md](SECURITY.md) for private vulnerability reports.

## Privacy and test data

- Never commit or paste real session logs, titles, transcripts, session IDs, API keys, tokens,
  credentials, `.credentials.yaml` files, or personal absolute paths. Do not attach screenshots of a
  real workspace or conversation.
- Use synthetic workspaces, sessions, and content in tests, examples, and screenshots. Crop or
  redact anything you share; logs can contain file paths and session identifiers even when the
  message text looks harmless.
- Local working data such as `.internal/`, `.verify/`, `verify/`, `*.tgz`, profiles, and logs is
  ignored by `.gitignore`, but ignore rules are not a guarantee. Review your diff before committing.
- For a security report, follow [SECURITY.md](SECURITY.md) and send details privately. Do not
  include vulnerability details in a public issue or pull request.

## Good first contributions

These are useful places to start; comment on an existing issue or open one to coordinate before a
larger change.

- **Documentation:** clearer setup and troubleshooting steps, examples, and corrections to either
  language.
- **Translations:** keep English and Chinese UI strings, metadata, and docs in sync.
- **Tests:** pure model helpers, RPC envelopes, path edge cases, unread state, and regression tests
  for fixed bugs.
- **Windows/Linux path robustness:** separators, drive and case handling, symlinks and junctions,
  long or unusual paths.
- **Accessibility:** keyboard navigation, focus handling, ARIA labels, color contrast, and
  reduced-motion behavior.
- **Performance:** large workspaces, many cards, repeated renders, startup time, and indexing.
