# Reference

**English** | [简体中文](zh-CN/reference.md)

This page summarizes the interfaces that contributors and integrators rely on.
The implementation is the final source of truth; section references point to
where behavior is defined.

## Host RPC

- **Channel:** `/session-map` (prefix route `POST /session-map/<endpoint>`).
- **Authentication:** requests are accepted only after `connection.admit(req)`
  succeeds. That admission is DSH's Host/Origin + browser-session-cookie or
  operator-credential check. The plugin does not require a particular principal
  label; it relies on DSH admission rather than its own role model.
- **Request envelope:** `{ type: 'client-request', rpcId, method, payload }`.
- **Response envelope:** `{ type: 'server-response', rpcId, result }` where
  `result` is `{ ok: true, value }` or
  `{ ok: false, error: { code, message, details } }`. `details` is always an
  object (possibly `{}`). Thrown handler errors become `E_INTERNAL` result
  envelopes, not HTTP 500s for ordinary business failures.
- The Client normally calls `ctx.connection.rpc.call('/session-map', endpoint,
  payload, signal)`. Some DSH builds reject that transport; the Client then
  uses a same-origin `fetch('/session-map/<endpoint>', { credentials: 'include' })`
  fallback.

### Endpoints

`workspaceRoot` must resolve to an allowed workspace: a root from
`workspaceRegistry`, a session cwd, or `Config.extraWorkspaces`. Coordinates in
layout payloads must be finite and within ±1e6. Most session- or
knowledge-scoped payloads accept only bounded strings.

| Endpoint | Payload | `value` |
|---|---|---|
| `ping` | `{}` | `{ version, capabilities: { host, llm, sessionQuery, workspaceRegistry }, peerKind? }` |
| `map.load` | `{ workspaceRoot }` | `{ revision, workspaceKey, workspace, layout, knowledge, knowledgeLinks, references, activity, reads, manualUnread, unreadBaselineAt, settings, indexStatus }` |
| `map.delta` | `{ workspaceRoot, sinceRevision }` | `{ revision, references?, knowledge?, knowledgeLinks?, indexStatus?, titleUpdates? }` |
| `map.saveLayout` | `{ workspaceRoot, nodes:[{key,x,y,collapsed?}], parents?, viewport? }` | `{ revision }`; write failure returns `E_INTERNAL` with `{path, reason}` |
| `map.resetLayout` | `{ workspaceRoot }` | `{ revision }`; clears positions/viewport but keeps manual parents and recorded fork lineage |
| `map.recordForkParent` | `{ workspaceRoot, childSessionId, parentSessionId }` | `{ revision, childSessionId, parentSessionId }` |
| `map.forgetForkParent` | `{ workspaceRoot, childSessionId }` | `{ revision, removed }` |
| `map.markRead` | `{ workspaceRoot, sessionId? , sessionIds?, at?, clearManual? }` | `{ revision }` |
| `map.markUnread` | `{ workspaceRoot, sessionId }` | `{ revision, manualUnreadAt }` |
| `map.markAllRead` | `{ workspaceRoot }` | `{ revision }` |
| `map.unreadStates` | `{ workspaces: string[] }` (max 64 roots) | `{ states: { [root]: snapshot }, at }` |
| `index.refresh` | `{ workspaceRoot, currentSessionId? }` | `{ accepted, total, indexed }` |
| `index.status` | `{ workspaceRoot }` | `{ running, scanned, total, lastError? }` |
| `knowledge.generate` | `{ workspaceRoot, sourceKind:'session'\|'knowledge', sourceId, topic?, instructions?, draftId? }` | `{ draft:{ title, markdown }, usage:{ provider, model, calls, chars } }` |
| `knowledge.save` | `{ workspaceRoot, draftId, source:{kind,id,title}, title, markdown, tags? }` | `{ id, path, title, createdAt }` |
| `knowledge.read` | `{ workspaceRoot, id }` | `{ id, path, title, markdown, tags, source, createdAt, updatedAt }` |
| `knowledge.update` | `{ workspaceRoot, id, title?, markdown?, tags? }` | `{ id, path, previousPath?, title, updatedAt }` |
| `knowledge.delete` | `{ workspaceRoot, id }` | `{ trashedPath }` |
| `knowledge.search` | `{ workspaceRoot, query }` | `{ hits:[{ id, title, snippet }] }` |
| `knowledge.list` | `{ workspaceRoot }` | `{ items:[{ id, title, path, tags, source, createdAt, updatedAt }], count }`; newest modified first |
| `knowledge.adopt` | `{ workspaceRoot, path, sessionId?, allowExternal? }` | `{ id, title, path, copied, adoptedFrom }` |
| `fs.browse` | `{ path?, workspaceRoot? }` | roots mode: `{ mode:'roots', path:'', parent:null, roots, shortcuts, entries:[], truncated:false, scanned:0 }`; directory mode: `{ mode:'dir', path, parent, roots:[], shortcuts, entries:[{kind,name,path,size?,mtimeMs?}], truncated, scanned }` |
| `settings.get` | `{}` | `{ settings }` |
| `settings.set` | `{ patch }` | `{ settings }` |
| `fork.childCreated` | `{ workspaceRoot, childId, parentId, parentTitle, forkedAt?, knownTitles? }` | `{ defaultTitle, template }`; registers pending auto-title work |
| `title.pending` | `{ workspaceRoot? }` | `{ items:[{ childId, parentId, defaultTitle, createdAt, readyTitle? }] }` (debug/acceptance) |

`map.load`'s `knowledge[]` items have the shape documented under
[Knowledge frontmatter](#knowledge-frontmatter). `references[]` have
`{ fromSessionId, toKind:'session'|'knowledge', toId, firstSeenAt }`.
`knowledgeLinks[]` have `{ fromId, toId }`. `map.unreadStates` returns the
unread snapshot for known workspace roots and omits unknown roots.

`fs.browse` lists only folders and `.md` files. It does not follow symbolic
links, skips hidden/system folders, and caps a directory at 2000 entries.
`knowledge.adopt` with `allowExternal: true` accepts a regular external `.md`
file of at most 2 MiB and copies it into the knowledge directory.

### Error codes

`E_WORKSPACE`, `E_INVALID`, `E_NOT_FOUND`, `E_SOURCE`, `E_LLM_UNAVAILABLE`,
`E_BUSY`, `E_CANCELLED`, `E_FORBIDDEN`, `E_INTERNAL`.

`E_WORKSPACE` means the root failed allowlisting. `E_INVALID` is used for bad
payload shapes, unsafe names/paths, invalid coordinates, or an unsupported
knowledge directory. `E_SOURCE` means a summary source cannot be read or is
outside the target workspace. `E_LLM_UNAVAILABLE` includes model/credential
problems; `details` may contain finish/reasoning/text counters. `E_BUSY` is
returned when another generation is active for the same workspace.

### Host configuration

The plugin accepts optional values from the Cordis row `config` (normally set
in a profile patch). There is no separate Config schema in this release, so
unknown values are ignored and invalid numeric values fall back to defaults.

| Key | Purpose / default |
|---|---|
| `dshHome` | Explicit DSH home override; otherwise resolved from DSH home paths/environment |
| `extraWorkspaces` | Array of additional allowed workspace roots |
| `workspaceAllowlistTtlMs` | Cache lifetime for the workspace allowlist; default 5000 ms |
| `knowledge.provider`, `knowledge.model` | Optional explicit model route |
| `knowledge.reasoningEffort` | `off`, `low`, `high`, `max`; default `low` |
| `knowledge.maxSourceChars` | Source budget; default 120000 |
| `knowledge.chunkChars` | Per-chunk budget; default 50000 |
| `knowledge.maxChunks` | Number of chunks; default 8 |
| `knowledge.maxTokens` | Optional output cap (unset by default) |

## Settings

`settings.get` / `settings.set` read and validate
`$DSH_HOME/session-map/settings.json`. Defaults include `sidebarMode: 'tree'`,
`showArchived: true`, `showSubagent: false`,
`knowledgeDir: 'session-map-knowledge'`, `childTitleTemplate:
'{parent}的子会话 {time}'`, and `autoTitleFromFirstMessage: true`.

Current UI state (sidebar mode, filter, show archived/subagent, hint) is also
kept in browser `localStorage` under the legacy prefix `dsh-session-map.*`.
Earlier versions exposed a few of these keys through `settings.*`;
new code treats the browser preferences as authoritative for UI display. The
knowledge directory must be a single visible directory name (no separators,
no leading dot, length bounded).

## Data formats

### Workspace sidecar

`$DSH_HOME/session-map/<workspaceKey>/map.json` is written atomically with a
backup and corrupt-file recovery. Its normalized state contains:

```jsonc
{
  "schemaVersion": 1,
  "workspace": { "key": "…", "root": "…", "title": "…" },
  "updatedAt": 0,
  "revision": 0,
  "layout": {
    "version": 1,
    "nodes": { "session:<id>": { "x": 0, "y": 0, "collapsed": true } },
    "parents": { "session:<child>": "session:<parent>" },
    "forkParents": { "<childSessionId>": "<parentSessionId>" },
    "viewport": { "x": 0, "y": 0, "zoom": 1 }
  },
  "references": {
    "<sessionId>": [{ "targetKind": "session", "targetId": "…", "firstSeenAt": 0, "lastSeq": 0 }]
  },
  "index": { "version": 3, "sessions": {}, "knowledge": {}, "progress": {} },
  "activity": {}, "reads": {}, "manualUnread": {}, "unreadBaselineAt": 0
}
```

`layout.parents` is manual visual attachment. `layout.forkParents` records
fork lineage produced by the plugin. `index` and `references` are derived
caches and can be rebuilt. A newer `schemaVersion` opens the sidecar read-only
and warns; a corrupt file is quarantined and rebuilt. Sibling files include
settings, pending-title state, and draft state.

### Knowledge frontmatter

Knowledge docs live at `<workspace>/<knowledgeDir>/*.md` by default. Frontmatter
is a deliberately small YAML subset (scalars, string arrays, one nested level):

```md
---
schemaVersion: 1
id: kn_…
title: Release checklist
createdAt: 2026-12-27T08:00:00.000Z
updatedAt: 2026-12-27T08:00:00.000Z
source:
  kind: session
  id: session-…
  title: Parent session title
origin: relative/path/to/original.md
tags: [release, checklist]
---
# Release checklist
…
```

`source` may be a session, another knowledge doc, or absent. External/adopted
files may have `origin` (workspace-relative or absolute POSIX-style path).
`id` is assigned by the plugin when a file has no metadata. Name conflicts get
`-2`, `-3` suffixes; deleted docs move under `.trash/`. `[[wiki links]]` in
the body are parsed into knowledge-to-knowledge links; the body itself remains
ordinary Markdown.

## Client integration surface

### Slots and services

Registrations are in `client.js` section 13. Stable slot configurations:

| Slot | Options |
|---|---|
| `sidebar.workspaces` | `priority: -100`, locale namespace, tree component |
| `sidebar.footer.action` | id `session-map.sidebar-mode`, order 50, mode switch |
| `sidebar.panellist` | id `session-map`, order 5, label + icon + badge |
| `sidebar.right.tab.document.actions` | edit action for plugin-managed docs |
| `main` | key `session-map`, map page |
| `shell.overlay` | id `session-map.overlays`, order 60, dialogs/toasts/menus |

Required `inject` services: `slots`, `sessions`, `workspaces`, `layout`,
`locale`, `connection`, `uiWorkspace`, `uiSession`, `sidebarRight`. Optional
capabilities (`shortcuts`, input/resource triggers, session status, title
service) are resolved defensively.

### DOM and browser storage

Stable test/integration selectors include:

- `data-dsm-panel="map"`, `data-dsm-action="…"`, `data-dsm-dialog="…"`
- `data-dsm-card`, `data-dsm-node-key`, `data-dsm-kind`
- `data-dsm-tree-row`, `data-dsm-tree-role`, `data-dsm-tree-depth`
- `data-dsm-status`, `data-dsm-badge`, `data-dsm-menu`, `data-dsm-minimap`
- Knowledge UX: `data-dsm-pending`, `data-dsm-state`,
  `data-dsm-knowledge-unread`, `data-dsm-knowledge-id`, `data-dsm-state-badge`
- workspace listbox: `data-dsm-workspace-option`, `data-dsm-displayed`,
  `data-dsm-current`

Browser storage keys are local and never contain credentials:

| Key | Content |
|---|---|
| `dsh-session-map.ui` | UI preferences (mode, filters, show flags, hint state) |
| `dsh-session-map.cache.<hash>` | First-paint map cache, bounded |
| `dsh-session-map.knowledgeUnread.<workspaceKey>` | Knowledge read state |
| `dsh-session-map.knowledgeBrowse.lastDir` | Last directory opened in the picker |

### Shortcut

Registered through the DSH shortcuts service with id `session-map.toggle-map`.
Default: `Alt+M` on desktop Windows/macOS, `primary+Alt+M` in the Web build.
While the map is active, the same shortcut returns to the current session;
host modals and plugin dialogs block it.

### Test hooks (not public API)

The Client exposes `window.__dsm_model` (pure graph/layout/mention/status
models used by the unit tests) and `window.__dsm_test` (browser acceptance
surface: RPC facade, workspace/session helpers, map assertions, unread and
knowledge actions, shortcut status, `consoleErrors`). Both are cleaned up when
the plugin is disposed. They are intentionally documented here for maintainers
and automated checks, **not** as a stable extension API; they may change
between releases. Production code must not depend on them.
