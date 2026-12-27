# Architecture

**English** | [简体中文](zh-CN/architecture.md)

Session Mapper is one DSH bundle with two halves:

- **Host** — an ESM Cordis plugin (`index.js` + `lib/*.js`) running inside the
  DSH Host process. It owns sidecar writes, knowledge files, LLM calls, and the
  local RPC endpoint.
- **Client** — a single browser `ModuleLoader` file (`client.js`) loaded by
  DSH. It registers views into DSH slots, reads native session/workspace
  snapshots, and calls the Host over `/session-map`.

There is no build step, no npm runtime dependency, and no JSX. The Client
receives React from DSH's module table. The Host uses only Node built-ins and
local modules (optional official helpers are resolved with fallbacks).

## Runtime shape

```mermaid
flowchart LR
  subgraph DSH["DSH native services"]
    LOG[(session logs)]
    EV[session/event]
    SQ[sessionQuery]
    ST[sessionTitle]
    LLM[ctx.llm / default model]
    REG[workspaceRegistry]
    CLIENT["sessions / workspaces / layout / uiSession / uiWorkspace / sidebarRight"]
    SLOTS["slot runtime"]
  end

  subgraph H["Session Mapper Host"]
    RPC["lib/rpc.js<br/>/session-map prefix route"]
    RT["lib/runtime.js<br/>workspace lifecycle"]
    IDX["lib/indexer.js"]
    TIT["lib/titler.js"]
    SUM["lib/summarizer.js"]
    KS["lib/knowledge.js"]
    SC["lib/sidecar.js"]
    MAP["lib/map.js"]
    UNR["lib/unread.js"]
  end

  subgraph C["Session Mapper Client (client.js)"]
    VIEW["SidebarTree / MapPage / overlays"]
    STORE["stores: prefs, map data, unread, dialogs"]
    MODEL["pure model: graph, layout, mentions, LOD"]
  end

  EV -. read-only .-> IDX
  EV -. read-only .-> TIT
  SQ -->|list/read sessions| IDX
  SQ --> SUM
  REG --> RT
  ST -->|rename| TIT
  LLM --> SUM
  LLM --> TIT
  RPC <-->|JSON envelopes| STORE
  RT --> IDX & TIT & SUM & KG[Knowledge store]
  IDX --> SC
  UNR --> SC
  RT --> SC
  SC --> MAP
  KG --> KS
  KS -->|atomic writes| FILES[(workspace Markdown)]
  STORE <--> MODEL
  STORE --> VIEW
  CLIENT -->|snapshots and actions| VIEW
  SLOTS -->|registrations| VIEW
```

The main data flow for a map open is:

1. The Client renders cached data from `localStorage` if present and calls
   `map.load`.
2. The Host resolves the workspace through the allowlist, opens/reuses the
   workspace sidecar, and returns layout, knowledge metadata, references,
   unread state, settings, and index status.
3. The Client merges that with the native sessions/workspaces snapshots,
   filters to the displayed workspace, builds the graph, computes positions for
   nodes without manual coordinates, and renders.
4. While the map panel is visible, the Client polls `map.delta`; the Host
   invalidates and rebuilds derived indexes after session events or knowledge
   changes.

Reference extraction is eventually consistent:

```mermaid
sequenceDiagram
  participant U as User
  participant D as DSH session
  participant H as Host listener/backfill
  participant S as sidecar
  participant C as Client map
  U->>D: send message with @session / @file
  D->>D: persist user/message (native)
  D-->>H: session/event
  H->>H: extract reference safely (try/catch)
  H->>S: debounced map.json update
  C->>H: map.delta every 3s while visible
  H-->>C: changed references/revision
```

Historical sessions are scanned through `sessionQuery.listSessions` /
`readSession` in bounded batches. The live listener covers recent messages;
the backfill repairs history. The index cache has its own version so an
extractor improvement can invalidate derived data without touching user files.

## Host modules

| Module | Responsibility |
|---|---|
| `index.js` | `apply(ctx, config)` entry; RPC dispatch table and error envelope mapping; starts/disposes the runtime |
| `lib/rpc.js` | Registers a `/session-map` prefix route on `webServer`; calls `connection.admit(req)`; parses JSON envelopes; enforces request-size limits; returns `{type:'server-response', rpcId, result}` |
| `lib/runtime.js` | Per-workspace lifecycle and caching; resolves workspace roots; coordinates map, knowledge, unread, title, and index actions; owns config normalization and dispose |
| `lib/paths.js` | `$DSH_HOME` resolution, canonical workspace keys, allowlist (workspace registry plus session cwd plus configured extras), path containment and knowledge-dir validation |
| `lib/sidecar.js` | Read/normalize/write workspace `map.json` with atomic replacement, backup, corrupt-file isolation, debounced writes, and versioned derived-cache migration |
| `lib/settings.js` | Shared `settings.json` load/merge/validate |
| `lib/knowledge.js` | Visible knowledge directory; Markdown/frontmatter (YAML subset) parse and compose; list/read/update/delete (trash)/search/adopt; wiki-link parsing; name collision and path safety |
| `lib/indexer.js` | Read-only `session/event` listener and bounded historical backfill; extracts session/file references and unread activity; purges stale entries |
| `lib/summarizer.js` | Reading a session/knowledge source, chunking, LLM streaming, empty-response retries, cancellation, draft idempotency, busy guard, and final document shape |
| `lib/titler.js` | Child-title template validation/rendering and first-message title generation; schedules native rename through the host service |
| `lib/unread.js` | Unread/read/manual-unread state and activity helpers |
| `lib/map.js` | Sidecar-to-map snapshot/delta projection and layout validation (coordinates bounded, parent maps shape-checked) |
| `lib/atomic.js`, `lib/util.js`, `lib/errors.js` | Atomic write compatibility, small shared helpers, `AppError` and error code constants |

## Client structure

`client.js` is divided into numbered sections. Keeping one file is deliberate:
DSH's browser ModuleLoader loads a single exported `./client` entry, and the
plugin advertises “no build”. Contributions should preserve the section order
and use the pure model exports for new logic; see [CONTRIBUTING](../CONTRIBUTING.md).

| Section | Responsibility |
|---|---|
| 0–1 | Constants and zh/en dictionaries |
| 2–3 | Pure utilities, mention codec, knowledge/unread helpers |
| 4–5 | Graph construction, tidy layout, overview LOD, label placement |
| 6–7 | RPC wrapper (`connection.rpc.call` with same-origin fetch fallback) and stores (prefs, map data, unread, dialogs/toasts) |
| 8–9 | One namespaced `<style>` block and shared overlay components |
| 10 | Map page: toolbar, workspace switcher, screen-space canvas edges, DOM world cards, minimap |
| 11 | Sidebar tree and the persistent mode toggle |
| 12 | Actions: fork, summarize, rename, archive, adopt, knowledge open/edit, settings |
| 13 | `apply(ctx)`: slot registrations, shortcuts, native integration, lifecycle, test hooks |

State stores are small observable stores consumed through React's
`useSyncExternalStore` (through the host React instance). Pure graph/layout
logic is exposed for unit tests through `window.__dsm_model`; browser-level
acceptance uses `window.__dsm_test`. Neither surface is a substitute for the
documented extension points in [Reference](reference.md).

## DSH extension points

### Client slots

All registrations are made inside `ctx.slots.inject(slot, () => ctx.slots.register(...))`.

| Slot | Registration | Purpose |
|---|---|---|
| `sidebar.workspaces` (single) | `priority: -100` | Three-level sidebar tree; replaces the native session list while tree mode is active |
| `sidebar.footer.action` (list) | id `session-map.sidebar-mode`, order 50 | Persistent tree/native switch independent of the tree slot |
| `sidebar.panellist` (list) | id `session-map`, order 5 | Sidebar entry with unread badge, between Plugins and Automation |
| `sidebar.right.tab.document.actions` | Knowledge preview header action | Edit action for plugin-managed Markdown docs |
| `main` (keyed) | key `session-map` | Full-screen map panel |
| `shell.overlay` (list) | id `session-map.overlays`, order 60 | Global dialogs, toasts and context menus |

The Client declares `inject: ['slots','sessions','workspaces','layout','locale','connection','uiWorkspace','uiSession','sidebarRight']`.
Optional capabilities (shortcut service, input-trigger resource, native
session status, title service) are probed with `ctx.get`/optional branches so a
reduced DSH composition still activates the core tree/map.

### Host services

- `connection` and `webServer`: transport and authentication for `/session-map`.
- `sessionQuery`: read-only session listing, full session replay for source
  summaries and historical reference backfill.
- `workspaceRegistry`: workspace allowlist source; session cwd and
  `config.extraWorkspaces` are additional allowed roots.
- `sessionTitle`: native rename for derived-child default titles and automatic
  first-message titles.
- `llm` + `agentDefaultModel`: knowledge summarization and title generation.
  The summarizer resolves a configured provider/model, then the current default
  selection, then the provider/model catalog; missing capability disables the
  related action without taking down the map.
- `session/event`: a read-only listener for new user messages and completed
  turns. Listener bodies are wrapped in `try/catch` and never participate in
  session commit paths.

Session Mapper does not call session append APIs, does not add event types, and
does not write DSH session logs. Knowledge generation and auto-titling are
writes to plugin/knowledge files or native `sessionTitle.rename`, not raw log
mutations.

## Data ownership

| Data | Owner / location | Rebuildable? |
|---|---|---|
| Sessions, messages, native titles | DSH session logs | Yes by DSH |
| Knowledge docs and metadata | `<workspace>/session-map-knowledge/*.md` | User-authored/owned; not rebuilt if deleted |
| Layout, manual parents, viewport | `$DSH_HOME/session-map/<workspaceKey>/map.json` | Manual layout lost if sidecar lost |
| Reference cache, unread activity, index checkpoint | same `map.json` | Rebuilt from DSH logs |
| Plugin settings | `$DSH_HOME/session-map/settings.json` | Defaults if missing |
| UI preferences and first-paint cache | browser `localStorage` (`dsh-session-map.*`) | Defaults if missing |
| Pending title state and drafts | `$DSH_HOME/session-map/` runtime files | Short-lived; safe to lose |

The workspace sidecar is not a source of truth for sessions. It is a derived
cache plus user layout choices. Knowledge Markdown is the source of truth for
knowledge docs. Files are written atomically where possible; backups and
corrupt-file isolation are handled by the sidecar store.

## Compatibility

`engines.dsh` is `>=0.2.1-rc.3` with no upper bound. Because DSH evolves, the
Host and Client keep runtime branches for known platform differences:

- **RPC registration:** DSH 0.2.1-era `connection.rpc.handle` required an
  injection combination that was unavailable on a plugin fiber. The Host
  registers a prefix route on `webServer` and calls `connection.admit(req)`
  itself, returning the same response envelope the Client expects.
- **Client transport:** the Client first uses `connection.rpc.call`. If a DSH
  build rejects that transport, it falls back to a same-origin
  `fetch('/session-map/<endpoint>', { credentials: 'include' })` request.
- **Fork lineage:** DSH 0.2.2+ stopped recording `parentSession` on ordinary
  forks. The plugin records lineage for forks it performs in the sidecar and
  prefers native parent IDs when older hosts provide them.
- **Status:** `uiSession.sessionStatus` is read through optional aliases. The
  read tracker and unread model supply the green/unread marker that older
  hosts did not expose reliably.
- **Native knowledge integration:** when `sidebarRight` and the right-pane
  document action slot are present, knowledge opens in DSH's native preview;
  otherwise the plugin editor remains available.

Compatibility branches must stay behavior-compatible when a newer service is
present. Upgrades are validated on a pinned DSH instance before a release; see
[CONTRIBUTING](../CONTRIBUTING.md).

## Security boundary

- `/session-map` is served to peers **admitted by DSH's connection layer**
  (same-origin browser cookies or an operator credential). The plugin does not
  add its own role system on top of admission. Treat a running DSH Web port as
  a trusted local surface and do not expose it to an untrusted network.
- The Client has no external network calls. LLM prompts go through the host's
  configured `ctx.llm` channel, which is the same channel normal chat uses.
- Workspace writes are limited to the knowledge directory of an allowlisted
  workspace. `fs.browse` reads metadata of arbitrary local folders on request;
  `knowledge.adopt` can copy a regular `.md` file of ≤ 2 MiB from outside the
  workspace. Those are explicit user
  actions; see [SECURITY](../SECURITY.md).
- Do not put secrets in knowledge docs, issue reports, or screenshots. Logs may
  contain local paths; redact them before posting.

## Testing

The committed suite is self-contained: 336 `node:test` cases cover Host
modules with fake Cordis contexts and the Client model with React/DOM stubs. No
DSH installation, browser, network, or real credentials are required. Browser
end-to-end checks against an installed DSH build are run separately by
maintainers and are not part of the required PR CI. An optional
`npm run smoke:dsh` checks package installation, Host RPC, and Client boot
wiring against a local DSH install; see [Testing](testing.md).
