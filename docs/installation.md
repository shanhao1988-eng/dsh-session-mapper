# Installation

**English** | [简体中文](zh-CN/installation.md)

Session Mapper is a single DSH bundle: a Host half (`index.js`, `lib/`) and a
browser Client half (`client.js`), installed together. It has no build step and
no npm runtime dependencies.

## Compatibility

| | |
|---|---|
| Validated in this release | DSH Desktop `0.4.0-rc.1` on Windows 11 |
| Declared `engines.dsh` | `>=0.2.1-rc.3` (lower bound only) |
| Development runtime | Node.js 24 |
| DSH profile | Works from the standard plugin manager; the Desktop profile is managed by the Desktop app |

The declared range means DSH will not refuse to load the bundle on newer
releases. It does not promise that every future DSH release works untested.
Older hosts are handled by compatibility branches in the Host and Client; see
[Architecture](architecture.md#compatibility). macOS and Linux have not been
validated with DSH Desktop, although the unit-test suite runs on both in CI.

## Install from a clone

This is the preferred route for trying the latest `main` or contributing.

```sh
git clone https://github.com/shanhao1988-eng/dsh-session-mapper.git
```

In DSH Desktop:

1. Open **Plugins** from the sidebar.
2. Choose **Add plugin** and then **Install third-party plugin** (the exact
   English wording depends on your DSH language).
3. Enter the **absolute path** to the cloned directory, for example
   `C:\src\dsh-session-mapper` or `/Users/you/src/dsh-session-mapper`.
4. If DSH asks whether to enable the newly installed bundle, choose enable.

The sidebar then shows **Session Map** (会话地图 in the Chinese UI). If the
entry does not appear, open the Plugin Manager, confirm the bundle is enabled,
and restart DSH if the manager reports that a restart is required.

## Install from a release tarball

Download the `dsh-session-mapper-0.10.10.tgz` asset from
[GitHub Releases](https://github.com/shanhao1988-eng/dsh-session-mapper/releases).
Install it with the plugin manager, or use the CLI with the bundled DSH launcher:

```sh
dsh plugin --profile <profile> add "<absolute-path>/dsh-session-mapper-0.10.10.tgz"
```

For the Desktop profile, **quit DSH Desktop completely** before running a CLI
install, then open DSH again. The Desktop plugin page is the usual way to
install into the Desktop profile.

The project is **not published to npm**. Do not run
`dsh plugin ... add dsh-session-mapper` without a path, URL, or tarball: the CLI
forwards that argument to pnpm, which would look for an npm package that does
not exist.

## Enable, verify, and update

- Open **Session Map** from the sidebar. The map should center on the current
  session and show cards for the workspace's sessions.
- Open the left sidebar and confirm the three-level tree is visible, then use
  the bottom-left switch to return to the native session list and back.
- When updating, replace the installed bundle using the plugin manager or
  install the new tarball with the CLI. The Host runs in the DSH process; if an
  update says it is not active, restart DSH.
- If you installed from a local clone, pulling new source does not by itself
  restart the Host. Reload or restart DSH (or disable and enable the plugin)
  after pulling Host changes.

## Upgrading from an earlier development build

Earlier development builds used the package name `dsh-session-map`. That name
is now used by unrelated projects, so the public package is
`dsh-session-mapper`.

If a development build is installed:

1. Disable or remove `dsh-session-map` in the plugin manager.
2. Install `dsh-session-mapper` using the steps above.
3. Your data is still where it was. The plugin keeps the historical storage
   identifiers: `$DSH_HOME/session-map/`, the workspace
   `session-map-knowledge/` directory, the `/session-map` RPC channel, and the
   browser localStorage prefix `dsh-session-map.*`. No migration step is needed.

## Uninstall and data

Disable or remove the bundle from the plugin manager. With DSH Desktop closed,
the CLI equivalent is:

```sh
dsh plugin --profile desktop remove dsh-session-mapper
```

Uninstalling the bundle does not delete your data:

- `$DSH_HOME/session-map/` (normally `%USERPROFILE%\.dsh\session-map` on
  Windows, `~/.dsh/session-map` elsewhere) contains plugin settings, layout,
  derived reference indexes, pending title state, and unread/read state.
- `<workspace>/session-map-knowledge/` contains your Markdown knowledge docs.
- DSH owns the session logs; Session Mapper never writes them.

Delete those directories yourself if you want to remove the plugin's data.

## Troubleshooting

| Symptom | What to check |
|---|---|
| No **Session Map** entry | Is the bundle enabled in Plugins? Did DSH report a version or activation error? Restart DSH after an update. |
| The map displays "Host channel unavailable" | The Host side did not activate or the DSH version changed its RPC transport. Check the DSH logs for `[dsh-session-mapper]` messages and verify the installed version. |
| The map is missing recent references | Reference extraction is eventually consistent. Use **Refresh** in the map toolbar and allow background backfill to finish on large workspaces. |
| A knowledge document is missing from `@` | Confirm the file is under `<workspace>/session-map-knowledge/` and ends in `.md`. Hidden directories and excluded paths do not appear in `@file` completion. |
| Tree mode hides DSH's native search or workspace management | Use the bottom-left **Native list** switch. This is the documented trade-off of tree mode; see [Usage](usage.md#sidebar-tree). |
| Knowledge generation fails | Confirm a model/provider is configured in DSH. Check for `[dsh-session-mapper]` diagnostic lines; a provider/auth failure is not hidden as an empty draft. |

For contributing and testing, see [CONTRIBUTING](../CONTRIBUTING.md),
[Testing](testing.md), and [Architecture](architecture.md). For security-sensitive issues, follow
[SECURITY](../SECURITY.md) rather than opening a public issue.
