# Using Session Mapper

**English** | [简体中文](zh-CN/usage.md)

Session Mapper adds three surfaces to DSH: a sidebar tree, a full-screen map,
and workspace Markdown knowledge. Chat, sessions, the composer, `@` completion,
forking, and the Markdown preview remain native DSH features.

## Opening the map

- Click **Session Map** in the sidebar (between Plugins and Automation).
- Or press `Alt+M` on DSH Desktop, `Ctrl+Alt+M` in the Web build. The shortcut is
  registered through DSH, so it can be changed under **Settings → Shortcuts**.
  Pressing it while the map is open returns to the current session. Plugin
  dialogs and host modals block it.

The map centers on the current session when it opens. When viewing a foreign
workspace chosen from the toolbar, the workspace root is placed near the left
edge instead. Panning, zooming, dragging, or selecting a card stops the
automatic anchoring for that visit; the next open or workspace switch anchors
again.

## Sidebar tree

Tree mode replaces the native session list in the DSH sidebar. It shows three
levels:

1. **Parent** — the current session's parent, or a workspace-root anchor when
   the current session has no parent.
2. **Current level** — the current session plus siblings that share the same
   parent.
3. **Children** — sessions whose parent is the current session, indented one
   more level with tree lines.

Rows in the same level are ordered by the latest human prompt time, newest
first. A level shows up to 20 rows and then a "more" row. Archived sessions are
dimmed when shown; the **Show archived sessions** setting can hide them.
Subagent sessions are hidden by default.

The bottom-left sidebar switch is always available in both modes:

- **Native list** leaves tree mode and restores DSH's own session browser
  immediately.
- **Show session tree** returns to the tree.
- Switching back to native shows an Undo toast.

Context menus on tree rows provide Open, Fork, Summarize to knowledge, Rename,
Archive, Copy session ID, and Copy as context. Right-click a row to mark it
read or unread.

### Tree-mode trade-off

While tree mode replaces the native session list, native sidebar search,
grouping, pinning, drag ordering, workspace management, and other plugins'
entries in native row sub-slots are not rendered. Use the native list switch;
the map also has search and filters. This trade-off is deliberate: the plugin
does not reimplement native chat or session management.

## Map

The map is one workspace per view. A visible workspace-root card sits on the
left; session and knowledge cards grow to its right. Blank sessions do not
appear as nodes.

![Demo map: a main session, two forked branches, and two knowledge docs](assets/screenshots/usage-map.png)

*Demo workspace: one session branches into two topics; each branch produced a knowledge card (green edge).*

| Card | Appearance |
|---|---|
| Workspace root | Root card; target when clearing a manual parent |
| Session | Title, activity time, plus button and overflow menu; status marker on the left |
| Knowledge | Green-accented card; title and file/path hint; unread styling while unread |

| Connection | Rendering |
|---|---|
| Fork | Solid gray arrow from parent to child |
| Knowledge production | Solid green arrow from a session or knowledge source to the new doc |
| Reference | Orange dashed line: an `@session` / `@file` reference, or a knowledge `[[wiki link]]` |
| Workspace root | Dashed thin gray line from the root card |
| Manual parent | Dashed thin gray line between a manually adopted parent and child |

Interactions:

- Drag empty canvas to pan; use the wheel to zoom around the pointer.
- Use **Fit** to fit the graph and **Auto layout** to clear manual positions
  and recompute the layout. Auto layout keeps manual parent choices.
- Drag a top-level or manually attached card onto another card to assign a new
  manual parent; drop it on the workspace root to clear it. Native fork and
  knowledge lineage stays fixed; dragging does not rewrite forked sessions.
- Double-click any session card, including the current one, to return to chat.
  `+` forks a child; `⋯` opens session actions.
- Right-click a knowledge card to open its native preview, edit it, re-parent,
  mark it read/unread, or send it to trash.
- Use the search box for titles, tags, paths, and knowledge bodies. The filter
  menu switches between all cards, sessions, knowledge, unread, and other
  states. **Mark all read** clears unread markers in the current workspace.
- At overview zoom cards become dots but labels remain; labels avoid overlap.
  A minimap appears when the visible graph has more than 80 nodes.
- The status bar reports node, edge, and knowledge counts plus reference index
  progress.

## Workspace switcher

The map toolbar has a workspace dropdown. It defaults to following the active
DSH workspace; choosing another workspace loads that workspace's sessions,
knowledge, and layout immediately.

- A light-blue background marks the workspace currently displayed.
- A **current session** label marks the workspace owning the active session.
- Each row shows its unread count.
- Switching the map workspace does **not** change the active DSH workspace,
  the current session, or the sidebar tree. A **Back to current workspace**
  action returns to following mode.
- Double-clicking a session in a pinned workspace still opens it natively,
  which naturally switches the active DSH workspace.

## Status, waiting, and unread

The tree and map use the same status language as DSH:

- **Running** — spinner; AI is generating.
- **Waiting for you** — amber dot for approval, plan review, or a question that
  needs an answer. The map card may show a **To answer** text badge.
- **Unread / done** — green dot when an answer finished while you were not on
  that session; the map card gets a green wash and may show **Unread**.

Only a normally completed turn creates an unread state; interrupts and failures
do not. Opening the session marks it read. You can also right-click a tree row
or map card to **Mark as unread** or **Mark as read**. Manual unread survives
navigation and page refresh until you open the session or clear it. Sidebar
entry badges and workspace dropdown counts respect the current visibility
settings (hidden archived/subagent sessions do not inflate the count).

Unread state is local to this DSH home/browser profile. It is not synchronized
between machines.

## Fork, titles, and lineage

![Right-click a session card to fork it or summarize it](assets/screenshots/usage-fork-menu.png)

*Right-click a session card (or tree row) and choose **Fork session**. The parent stays as the clean baseline; the child continues from the latest completed turn.*

- **Fork** uses the native fork at the latest completed turn and opens the new
  session. Forking from an archived source asks first. Empty or migrating
  sources show an explanation rather than silently falling back.
- Default child titles use `<parent>的子会话 YYYY-MM-DD HH:mm:ss` (local time,
  second precision). A same-second duplicate gets ` #2`, ` #3`, etc.
- After the child's first user message, the Host generates a short title and
  applies it through native rename. A manually renamed child is left alone.
  The title template and automatic title toggle are Host settings
  (`childTitleTemplate`, `autoTitleFromFirstMessage`).
- Since DSH 0.2.2 no longer stores a parent for ordinary forks, Session Mapper
  records the parent for forks it performs in its sidecar. Those links are
  shown as dashed recorded-fork lines. Forks created outside the plugin have no
  automatic parent; drag them onto a parent card to attach them visually.

## Knowledge

![Summarize to knowledge dialog with title and notes](assets/screenshots/usage-summarize-dialog.png)

*Summarize a session or knowledge card: give it a title, optionally edit the note, then generate.*

### Create and read

- Right-click a session or knowledge card and choose **Summarize to knowledge**.
  Enter a document title and an optional note (the default asks for a concise,
  reusable knowledge entry). The dialog closes immediately and a placeholder
  knowledge card appears while the model works.
- When generation finishes, the card becomes a real knowledge doc. The file is
  saved as `<workspace>/session-map-knowledge/<title-slug>-<id8>.md` and appears
  in the map as a green card. A failed or empty generation is reported; the
  plugin retries an empty model response with lower reasoning effort / a wider
  output limit before surfacing an error.
- Double-click a knowledge card (or use its context menu) to open the doc in
  DSH's native Markdown preview in the right sidebar. Plugin-managed docs get an
  **Edit** action in the preview header; saving updates the Markdown and
  refreshes the preview.
- Right-click a knowledge card to edit, rename, mark read/unread, or delete.
  Deleted docs go to `<workspace>/session-map-knowledge/.trash/` rather than
  being permanently erased by the plugin.

### Link knowledge

Write Obsidian-style links in a knowledge document:

```md
[[Release checklist]]
[[Release checklist|the checklist]]
[[Release checklist#Rollback]]
![[Release checklist]]
```

The Host resolves targets by knowledge id, filename stem, workspace-relative
path, or frontmatter title. Resolved links are drawn as orange dashed
knowledge-to-knowledge reference lines. Unresolved and self links are ignored.
The native Markdown preview itself does not interpret the wiki-link syntax; it
shows the literal text.

### Bring in existing Markdown

- **From a chat link:** right-click a `.md` link in a conversation and choose
  **Adopt as knowledge for this session**. If the file is already inside the
  knowledge directory, metadata is completed in place. An external workspace
  file is copied into the knowledge directory and its original is left
  untouched.
- **From the map:** right-click empty canvas and choose **Add existing
  knowledge**. A file-browser dialog opens from this computer's drives and lets
  you browse folders and select one `.md` file. The file is copied into the
  knowledge directory and the new card is attached near where you opened the
  menu. For a copied file, the original is never moved or edited.

The picker lists directory metadata and Markdown files only. It does not follow
symbolic links, skips hidden/system folders, and caps each directory listing.
Selecting an external file through `knowledge.adopt` is limited to regular
`.md` files of at most 2 MiB. It stores the original absolute path in the new
doc's `origin` frontmatter field, so review that field before sharing a copied
doc.

### Mention knowledge in chat

Typing `@` in the composer opens DSH's native mention menu. Session Mapper adds
a **Knowledge** section at the top with the current workspace's knowledge docs,
newest modified first. Type more to search by title or path, then pick an entry
to insert a native `@file` reference. The model reads the file through DSH's
normal file tools; the plugin does not inject the full document automatically.

![The @ menu showing a Knowledge section above files and sessions](assets/screenshots/usage-mention-knowledge.png)

*Type `@` and search (for example `清单` in the demo). The Knowledge section appears first; choosing a doc inserts a native `@file` reference.*

## Context and references

- **Copy as context** on a session copies the native
  `@[title](dsh-session:…)` reference. Pasting and sending it creates a
  reference line on the map.
- A user message containing `@session-map-knowledge/<file>.md` is indexed as a
  reference after it is persisted. The parser handles quoted paths, Windows
  separators, and CJK punctuation directly after a path. New references update
  through the live listener; history is backfilled in the background.
- References are drawn from the referring session to the target. The map draws
  a continuation chain when a session's first user message refers to an earlier
  session, while native fork lineage remains the stronger relationship.

## Settings and shortcuts

The in-plugin settings dialog controls local UI preferences such as showing
archived sessions, showing subagent sessions, the sidebar mode, and the last
filter; the data-directory and knowledge-directory fields are informational.
Host-level settings (`childTitleTemplate`, `autoTitleFromFirstMessage`,
knowledge directory, knowledge generation options) live in
`$DSH_HOME/session-map/settings.json` and are validated by `settings.get` /
`settings.set`; they are documented in [Reference](reference.md#settings).

The keyboard shortcut has id `session-map.toggle-map`. Its default is `Alt+M`
on desktop and `Ctrl+Alt+M` (primary+Alt) on web; labels in the settings dialog
reflect the current effective keys. The map and tree also have visible buttons,
so no command is keyboard-only.

## Limits

See [README § Compatibility and known limitations](../README.en.md#compatibility-and-known-limitations)
for the concise list. The most important limits are: one workspace per map
view, no message-level fork, native sidebar features unavailable while tree
mode is active, references eventually consistent, and knowledge generation
depending on your configured DSH model.
