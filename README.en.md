# Session Mapper for DSH

**English** | [简体中文](README.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/shanhao1988-eng/dsh-session-mapper/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shanhao1988-eng/dsh-session-mapper/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.3-6f42c1.svg)](docs/installation.md#compatibility)
[![Version](https://img.shields.io/badge/version-0.10.10-0b7285.svg)](CHANGELOG.md)
[![Tests](https://img.shields.io/badge/tests-336%20passing-brightgreen.svg)](test)

Session Mapper for DSH gives your sessions a place: a three-level sidebar tree, an interactive map of how conversations relate, and Markdown knowledge docs that live in your workspace.

It is a community plugin for DeepSeek Harness (DSH). Chat, sessions, `@` mentions, previews, and prompts stay native. Session Mapper adds the structure around them so you can find the right thread, fork the next branch, and keep what you learned.

![Session Mapper map: a main session, two forked branches, and two knowledge cards](docs/assets/screenshots/usage-map.png)

## Why I built this

I built Session Mapper for two situations I kept running into while working with AI.

**When one reply sparks several ideas.** A single AI answer often gives me more than one promising thread to follow. In a normal chat I had to chase them one after another inside the same context, which made it hard to stay open-minded and follow every lead. I wanted to fork a child session from that point and explore different directions without derailing the original conversation.

**When one test run uncovers several problems.** While building small projects, a test or review often turns up several bugs and improvement ideas at once. Starting from the same clean development conversation, I want to fork separate sessions for each fix or direction, instead of stacking every change into one long, mixed-up thread.

**When the session list is just a column of titles.** In other AI tools, I found flat conversation lists almost useless. Come back later and every title looks unfamiliar; I cannot remember from a title alone what we talked about or where the thinking went. Session Mapper gives that history a shape. Following the links between forks, references, and knowledge lets me visually “rewind” to the moment—seeing where a question started, where it branched, and what it left behind, instead of guessing from titles.

At its core, Session Mapper is about one thing: **giving you control over your context.** You decide when to branch, which earlier session to continue from, and which conclusions to keep. As the work grows, the map becomes a picture of how a topic was explored or how a project evolved—a visual memory you can come back to when you maintain or extend it later.

That is also what I get from it: a clean starting point for every direction, a way to remember how the work developed, and a home for the conclusions worth carrying into the next conversation.

Session Mapper helps you:

| You want to… | Session Mapper gives you… |
|---|---|
| Find your way back | A three-level sidebar tree and a full-screen map of workspaces, sessions, and knowledge |
| Continue from an earlier effort | Native fork, recorded lineage, `@session` references, and a reference chain on the map |
| Keep conclusions | Workspace Markdown docs generated from conversations, readable and editable in the native preview |
| Bring knowledge back into chat | A **Knowledge** section in the native `@` menu and native `@file` references |
| See what needs attention | Native-style running, waiting, and unread states, with unread badges and map filters |
| Stay in control of your data | No session-log writes, no telemetry, visible Markdown files, and a one-click return to the native session list |

## Quick start

### Requirements

- DSH Desktop with the plugin manager (or the bundled `dsh` CLI).
- **Validated:** DSH Desktop `0.4.0-rc.1` on Windows 11.
- **Declared compatibility:** `engines.dsh >= 0.2.1-rc.3` (no upper bound). Other DSH releases and operating systems have not been validated in this release; see [Compatibility](docs/installation.md#compatibility).
- Development needs Node.js 24. The plugin itself has no build step and no npm runtime dependencies.

This is the first public release. It is distributed through GitHub Releases, **not npm**.

### Install

**Option A · From a clone (recommended for contributors and DSH Desktop):**

```sh
git clone https://github.com/shanhao1988-eng/dsh-session-mapper.git
```

Then, in DSH Desktop: **Plugins → Add plugin → Install third-party plugin**, and enter the **absolute path** to the cloned folder. Enable Session Mapper if DSH asks.

**Option B · From a release tarball:**

Download `dsh-session-mapper-0.10.10.tgz` from [GitHub Releases](https://github.com/shanhao1988-eng/dsh-session-mapper/releases). Install that file through the plugin manager, or from a terminal:

```sh
dsh plugin --profile <profile> add "<absolute-path-to>/dsh-session-mapper-0.10.10.tgz"
```

> The Desktop profile is managed by the desktop application. Close DSH Desktop completely before using the CLI to install into that profile, and open it again afterwards. The plugin page's graphical installer is the usual route on Desktop.

After enabling the plugin, the sidebar shows **Session Map** (会话地图 in the Chinese UI) between Plugins and Automation. Open it to see the map, or press `Alt+M` on Desktop (`Ctrl+Alt+M` in the browser build) to toggle the map.

## How the key features work

The screenshots below use a synthetic demo workspace called `personal-site`. No real conversations are shown.

### 1. Branch a conversation

![Right-click a session card in the map to fork or summarize it](docs/assets/screenshots/usage-fork-menu.png)

Open **Session Map** from the sidebar (or press `Alt+M` on Desktop), then right-click a session card or a tree row and choose **Fork session**. The child inherits the parent's context up to the last completed turn and opens as a normal DSH session; the parent stays as the clean baseline. Use `+` on a card or the tree menu to grow another branch. Give each branch a clear name so the map stays easy to read later.

### 2. Keep the conclusion as knowledge

![The Summarize to knowledge dialog with title and notes](docs/assets/screenshots/usage-summarize-dialog.png)

Right-click a session or knowledge card and choose **Summarize to knowledge**. Give the document a title and, if you like, edit the note (the default asks for a concise, reusable knowledge entry). After you confirm, a placeholder card appears; when generation finishes it becomes a green knowledge card and a Markdown file in `<workspace>/session-map-knowledge/`. Double-click the card to read it in DSH's native preview, edit it from there, or write `[[Title]]` links between docs.

### 3. Bring knowledge back into the conversation

![The @ menu with a Knowledge section for the workspace docs](docs/assets/screenshots/usage-mention-knowledge.png)

In any session, type `@` in the composer. The **Knowledge** section at the top lists this workspace's docs; keep typing to search (the demo searches for `清单`), pick a doc, and send. It is a native `@file` reference, so the model can read the file when needed. The map draws an orange dashed line from the conversation to the knowledge card, so you can see where it was reused.

## What you get

### Sidebar: three useful layers

<img src="docs/assets/screenshots/sidebar-tree.png" width="277" alt="Session Mapper sidebar tree showing a workspace root, current session, and two child sessions" />

- **Parent → current level → children.** The current level includes sibling sessions that share the same parent. Children of the current session are indented one level further with tree lines.
- **Sorted by recent human input.** Sessions are ordered by the latest user prompt, not just background activity.
- **Native-like states.** Spinner for running, green dot for unread, amber dot for waiting for your answer or approval. Idle sessions keep a subtle neutral dot in the tree.
- **Unread tracking.** Unread counts appear on the sidebar entry; open a session to mark it read, or right-click to mark a session read/unread by hand. Map cards for unread sessions get a green wash.
- **A way back.** A persistent footer switch toggles the native session list and the tree in either direction. The map also opens from the sidebar entry and from the configurable shortcut.

### Map: see the relationships

The map is one workspace per view, with a visible **workspace root** card on the left and an optional workspace switcher in the toolbar. It is not a free-form whiteboard: edges represent facts or your explicit layout decisions.

| Edge | Meaning |
|---|---|
| Solid gray, arrow | **Fork** — a child session derived from its parent |
| Solid green, arrow | **Knowledge** — a knowledge doc produced from a session or another doc |
| Dashed orange | **Reference** — an `@session` mention, `@file` reference, or `[[wiki link]]` between knowledge docs |
| Dashed gray | **Workspace root / manual parent** — top-level placement, or a parent you assigned by dragging a card |

Highlights:

- Drag top-level cards onto another card to assign a manual parent; drag back to the root card to clear it. This changes the visual structure, never native lineage.
- Double-click any session card to return to that session. `+` derives a child; `⋯` opens actions such as summarize, rename, archive, and copy reference.
- Search titles, tags, paths, and knowledge bodies; filter by type, unread, or other states; mark all read.
- Zoom out to the overview to turn cards into dots while keeping labels readable and non-overlapping. Graphs above 80 nodes get a minimap.
- Fit, auto-layout, refresh, settings, and a return-to-chat button live in the toolbar.

### Knowledge: Markdown you own

- **Summarize to knowledge** generates a draft with your configured DSH model, saves it into `<workspace>/session-map-knowledge/`, and adds a green card to the map. The default note asks for a concise, reusable knowledge entry.
- A generated doc starts with frontmatter (title, timestamps, source, tags) and readable Markdown. The files are ordinary workspace files: back them up, diff them, or edit them outside DSH.
- Knowledge docs open in **DSH's native Markdown preview** (right sidebar). The preview header gets an **Edit** action for plugin-managed docs, opening the plugin editor; saving updates the preview.
- Link docs with Obsidian-style `[[Title]]`, `[[Title|alias]]`, `[[Title#heading]]`, or `![[Title]]`. The map draws those links as orange dashed references; `[[…]]` text itself remains literal in DSH's preview.
- The **Knowledge** section at the top of the composer's `@` menu lists workspace docs (most recently modified first). Picking one inserts a native `@file` path.
- Right-click a `.md` link in a conversation to **Adopt as knowledge for this session**. Right-click empty canvas to **Add existing knowledge**; the plugin's file picker copies a Markdown file into the knowledge directory and leaves the original untouched.

### Fork lineage and titles

- Forking from the map or tree uses native `sessions.fork` at the latest completed turn and opens the child.
- The default child title is `<parent>的子会话 YYYY-MM-DD HH:mm:ss` (the template is configurable; same-second collisions get a suffix). After the child's first message, a short generated title replaces it unless you renamed it manually.
- DSH `0.2.2+` intentionally stopped recording `parentSession` on ordinary forks. Session Mapper records lineage **for forks it performs** in its sidecar, so the map and tree still show a parent-child connection. A fork created from DSH's own UI can be attached to a parent by dragging it on the map.

## Data, privacy, and trust

| Data | Where | Notes |
|---|---|---|
| Sessions and messages | DSH session logs | Session Mapper does not write session events or add event types |
| Knowledge docs | `<workspace>/session-map-knowledge/*.md` | Visible workspace files; `.trash/` keeps deletions; `.gitignore` inside discourages accidental commits |
| Map layout, references, unread state, titles pending write-back | `$DSH_HOME/session-map/<workspaceKey>/map.json` and sibling files | Derived and rebuildable, except user layout/read-state preferences |
| Settings | `$DSH_HOME/session-map/settings.json` and browser `localStorage` | UI preferences are per browser profile |

Persistent identifiers kept from earlier builds: `localStorage` keys still use the `dsh-session-map.*` prefix, the Host RPC channel is `/session-map`, and the knowledge directory is `session-map-knowledge/`. Renaming the package to `dsh-session-mapper` deliberately did not move or rename user data.

- **No telemetry and no external requests.** The Client talks only to the local DSH Host over the same-origin `/session-map` channel. Summaries and generated titles use the DSH model you configured, through `ctx.llm`; that content leaves your machine on the same path as normal chat.
- **Local trust model.** The Host RPC is served only to peers already admitted by DSH's connection layer. Do not expose a DSH web server to an untrusted network.
- **File browsing is real local access.** The canvas picker can list directory metadata outside the workspace (folders and `.md` files only), and adopting an external Markdown file copies it into the workspace (≤ 2 MiB). Originals are never moved or modified.
- **Sidecar loss is recoverable.** If `map.json` is lost, the graph rebuilds from session logs and knowledge files. Manual positions and locally stored read state may be lost.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities and the full trust boundary.

## Compatibility and known limitations

- **Validated:** DSH Desktop `0.4.0-rc.1`, Windows 11. `engines.dsh` declares `>= 0.2.1-rc.3`; the code keeps compatibility branches for older DSH releases, but they are not re-validated in every public release. macOS and Linux have not been validated with DSH Desktop.
- **Tree mode trades native list features for structure.** While the tree replaces `sidebar.workspaces`, native search/grouping/pinning/drag-ordering and workspace management are unavailable in the sidebar. Use the persistent switch to return to the native list; the tree still offers open, fork, summarize, rename, archive, copy ID, and copy-as-context actions.
- **References are eventually consistent.** New mentions update immediately; historical references are backfilled in the background. Large workspaces take longer to reach a complete index.
- **One workspace per map view.** Switch workspaces from the toolbar; edges never cross workspaces.
- **Fork boundary is the latest completed turn.** Message-level fork selection is not exposed in this release.
- **Generated content depends on your model.** Knowledge drafts and automatic titles can be wrong or low quality; review knowledge before relying on it. The generating model must be configured in DSH.
- **Read/unread state is local** to this DSH home and browser; it does not sync between machines.
- **Placeholders are temporary.** While a knowledge entry is generating, its placeholder card lives in the client; refreshing the page loses the placeholder, though the Host draft remains briefly available.
- **No npm package yet.** Installing from GitHub or a release tarball is supported; do not install the unrelated npm package with the old working name.

## Development

```sh
node --version      # Node.js 24
npm test            # 336 unit tests (~9 s); no DSH or npm install needed
npm run check       # manifest, BOM, version consistency, syntax
npm run smoke:dsh -- --cli "<path-to-dsh>"   # optional; uses a throwaway DSH_HOME
```

`smoke:dsh` requires a local DSH launcher (or `DSH_CLI`) and is not part of CI.
It initializes a disposable profile, installs this checkout or a release
tarball, boots DSH Web on loopback, and verifies the Host `ping` RPC plus the
Client boot entry. It does not use your real DSH home, credentials, model, or
browser. See [Testing](docs/testing.md).

There is no build step and no third-party dependency. `client.js` is a single browser ModuleLoader file that receives React from DSH; Host code is plain ESM under `lib/`. Browser-level verification that needs a real DSH instance is run by maintainers with an isolated DSH home; the contributed test suite must stay hermetic.

- [Contributing guide](CONTRIBUTING.md) · [中文贡献指南](CONTRIBUTING.zh-CN.md)
- [Architecture](docs/architecture.md) and [Reference](docs/reference.md) for the module map, RPC surface, data formats, and extension points
- [Documentation index](docs/README.md)
- [Support](SUPPORT.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
- [Changelog](CHANGELOG.md)

Issues and pull requests are welcome in English or Chinese. This project is not affiliated with or endorsed by DeepSeek. DeepSeek Harness and its marks belong to their respective owners.

## License

[MIT](LICENSE) © 2026 shanhao
