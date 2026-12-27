# Testing

**English** | [简体中文](zh-CN/testing.md)

Session Mapper has two layers of checks: a hermetic unit suite that every
contributor and PR CI can run, and an optional real-DSH smoke test for
maintainers or contributors with a local DSH installation.

## Unit tests and manifest checks

```sh
node --version    # Node.js 24
npm test          # 336 tests, ~9 seconds; no DSH, browser, or network needed
npm run check     # manifest, BOM, version consistency, syntax checks
```

`npm test` uses Node's built-in test runner over `test/*.test.mjs`. Host tests
run the real modules against fake Cordis contexts and temporary directories;
Client tests execute `client.js` with React/DOM/localStorage stubs and assert on
the pure model and lifecycle behavior. Nothing touches `$DSH_HOME`, a real DSH
profile, real sessions, or credentials.

`npm run check` runs `scripts/manifest-integrity.mjs`. It verifies no UTF-8 BOM
in shipped files, strict JSON parsing, version consistency, the package/module
id, the lower-bound-only `engines.dsh`, the bundle patch, declared exports, and
JavaScript syntax. `npm pack --dry-run --json` shows exactly what the release
tarball would contain.

CI runs `npm test`, `npm run check`, and `npm pack --dry-run --json` on
**Ubuntu** and **Windows** with Node 24. It intentionally installs no npm
dependencies and does not run DSH, a browser, or a model.

## Real-DSH smoke test (optional, manual)

If DSH Desktop is installed locally, run:

```sh
npm run smoke:dsh -- --cli "<path-to-the-dsh-launcher>"
# or set DSH_CLI instead of --cli
npm run smoke:dsh -- --package dsh-session-mapper-0.10.10.tgz
```

`--cli` can also be omitted when `dsh` is on `PATH`. The script:

1. creates a throwaway `DSH_HOME`, a `workspace` directory, and a fresh `web`
   profile from the shipped template;
2. installs the repository (default) or the package/tarball passed to
   `--package` into that profile using the DSH launcher's plugin command;
3. starts DSH Web on an ephemeral loopback port and waits for its tokenized URL;
4. verifies the page is served, the boot payload includes the
   `dsh-session-mapper` Client module, and `POST /session-map/ping` returns a
   valid `server-response` with the installed Host version and expected
   capabilities;
5. kills the DSH process tree and removes the temporary home (use `--keep` to
   inspect it, `--verbose` to stream DSH output).

It uses **no browser, model credentials, real DSH home, or real sessions**, and
should work on any OS where a DSH launcher can run. The validated example is
DSH Desktop `0.4.0-rc.1` on Windows 11. The smoke test is not part of CI: PR
rubrics, hosted runners, and contributors without DSH should not depend on it.

Limitations: this smoke test covers install/load/RPC wiring, not rendered UI or
end-user workflows. It does not verify sidebar tree interactions, map drawing,
file picker dialogs, LLM summaries, or unread state. Those need a browser or
manual test on a disposable DSH profile with synthetic data.

## Manual browser checklist

For UI or end-to-end changes, use an isolated DSH home and synthetic workspace,
then record the DSH version, operating system, and steps in the pull request.
A minimal check:

- [ ] **Plugins** shows the Session Mapper entry enabled; no activation warning.
- [ ] the sidebar has the Session Map entry and the three-layer tree; the
      bottom-left switch returns to the native session list and back;
- [ ] the map opens, shows the workspace root and cards, and a session card
      double-click returns to chat;
- [ ] the changed feature works in both Chinese and English UI where strings
      changed;
- [ ] no uncaught console/page errors; opening DevTools and checking the
      Network panel shows no external network calls.

Never capture real session logs, credentials, API keys, tokens, personal
paths, or real workspace screenshots in a test report. Use synthetic sessions
and redact logs. Report security issues privately through
[SECURITY](../SECURITY.md).

## Rules for committed tests

- Use `node:test` and `node:assert/strict`; do not add a test framework or
  dependency.
- Keep every test hermetic: temp directories via `mkdtemp`, fake Host/Client
  services, no network, no real credentials or sessions, and cleanup in
  `t.after`.
- Add a regression test for a bug fix. For a new RPC endpoint, cover the success
  envelope, validation errors, and the relevant boundary.
- Make path tests platform-portable; Windows 8.3 short names and case-sensitive
  POSIX file systems both matter.
- Run `npm test` and `npm run check` before opening a pull request. Use the
  real-DSH smoke only when it helps the change.
