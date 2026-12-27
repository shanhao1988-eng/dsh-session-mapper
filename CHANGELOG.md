# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
semantic versioning.

## [Unreleased]

### Added

- Optional real-DSH smoke test: `npm run smoke:dsh` / `scripts/smoke-dsh.mjs`.
  It creates a disposable `DSH_HOME` and profile, installs the package under
  test, boots DSH Web on loopback, verifies the Host `ping` envelope and the
  Client boot entry, and cleans up. No browser, model credentials, or real
  DSH profile are used. It is manual-only and not part of PR CI.
- Unit tests for the smoke script's argument and launch-line parsing.
- README introduction explaining why the project exists, the two main usage
  scenarios, and how the key workflows work, illustrated with new synthetic
  screenshots for branching, knowledge generation, knowledge mentions, and the
  resulting map.

### Fixed

- File picker shortcuts now follow the interface language. Custom shortcuts retain their Host labels.

### Changed

- The GitHub default README is now Chinese (`README.md`). The English README
  moved to `README.en.md`, with language links updated across the docs.
- Expanded the "Why I built this" story with the problem of unreadable,
  title-only conversation lists and the map's ability to let you visually
  rewind a line of thinking.
- Replaced the sidebar tree screenshot with the same synthetic `personal-site`
  demo used by the workflow screenshots, so the examples tell one story.

## [0.10.10] - 2026-12-27

First public release.

### Changed

- Renamed the package and plugin module from the working name `dsh-session-map`
  to **`dsh-session-mapper`** to avoid a name collision with unrelated projects.
  Persistent data identifiers intentionally keep their historical names:
  `localStorage` keys (`dsh-session-map.*`), the `/session-map` RPC channel, the
  `$DSH_HOME/session-map` data directory, and `session-map-knowledge/` docs.
- `engines.dsh` is now `>=0.2.1-rc.3` with no upper bound; compatibility is
  maintained through runtime capability branches where possible.
- Added MIT license, repository metadata, English and Chinese documentation,
  contribution/security/conduct guides, issue and pull-request templates, and
  cross-platform CI.

### Added

This release packages the complete feature set developed before publication:

- Three-level sidebar session tree with native-style running, waiting, and
  unread states; persistent switch back to the native session list; configurable
  `Alt+M` map shortcut.
- Full-screen session map with visible workspace root, fork/knowledge/reference/
  manual-parent edges, workspace switcher, search and filters, viewport
  anchoring, overview LOD, minimap, manual re-parenting, and layout persistence.
- Workspace Markdown knowledge docs: summarize-to-knowledge generation,
  automatic saving, native document preview and editing, Obsidian-style wiki
  links rendered on the map, an `@` mention **Knowledge** section, adopting
  Markdown links from chat, and adding existing `.md` files through the canvas
  file browser without moving originals.
- Fork lineage recorded in the plugin sidecar when DSH no longer stores fork
  parents natively; configurable child-title templates and first-message
  automatic titles.
- Unread tracking, manual read/unread actions, and unread badges/filters across
  the sidebar tree, map cards, and map overview.

### Fixed

- Fixed test portability on non-Windows path semantics and a leaked temp-file
  cleanup import in the RPC tests.
- Removed the ineffective `priority: "visible"` backfill branch; indexing is
  always active-session-first.
- Removed dead client helpers left over from earlier iterations.

### Compatibility

- **Validated:** DSH Desktop `0.4.0-rc.1` on Windows 11.
- **Declared:** `engines.dsh >= 0.2.1-rc.3`; older hosts use runtime
  compatibility branches.
- **Tests:** 333 unit tests pass with Node.js 24 (`npm test`).
