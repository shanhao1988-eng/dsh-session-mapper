# 参考

[English](../reference.md) | **简体中文**

本页汇总贡献者和集成方依赖的接口。实现是最终的事实来源；章节引用指出了行为定义所在。

## Host RPC

- **通道：**`/session-map`（前缀路由 `POST /session-map/<endpoint>`）。
- **认证：**请求只有在 `connection.admit(req)` 成功后才会被接受。该准入检查由 DSH 进行，内容为 Host/Origin 加浏览器会话 Cookie 或操作员凭据。插件不要求特定的主体标签；它依赖 DSH 准入，而不是自己的角色模型。
- **请求信封：**`{ type: 'client-request', rpcId, method, payload }`。
- **响应信封：**`{ type: 'server-response', rpcId, result }`，其中 `result` 为 `{ ok: true, value }` 或 `{ ok: false, error: { code, message, details } }`。`details` 始终是对象（可能为 `{}`）。处理器抛出的错误会变成 `E_INTERNAL` 结果信封，普通业务失败不会返回 HTTP 500。
- Client 通常调用 `ctx.connection.rpc.call('/session-map', endpoint, payload, signal)`。某些 DSH 构建会拒绝该传输方式；此时 Client 回退到同源的 `fetch('/session-map/<endpoint>', { credentials: 'include' })`。

### 端点

`workspaceRoot` 必须解析为一个允许的工作区：`workspaceRegistry` 中的根、某个会话的 cwd，或 `Config.extraWorkspaces`。布局负载中的坐标必须是有限值，且在 ±1e6 范围内。大多数以会话或知识为范围的负载只接受长度有界的字符串。

| 端点 | 负载 | `value` |
|---|---|---|
| `ping` | `{}` | `{ version, capabilities: { host, llm, sessionQuery, workspaceRegistry }, peerKind? }` |
| `map.load` | `{ workspaceRoot }` | `{ revision, workspaceKey, workspace, layout, knowledge, knowledgeLinks, references, activity, reads, manualUnread, unreadBaselineAt, settings, indexStatus }` |
| `map.delta` | `{ workspaceRoot, sinceRevision }` | `{ revision, references?, knowledge?, knowledgeLinks?, indexStatus?, titleUpdates? }` |
| `map.saveLayout` | `{ workspaceRoot, nodes:[{key,x,y,collapsed?}], parents?, viewport? }` | `{ revision }`；写入失败时返回带有 `{path, reason}` 的 `E_INTERNAL` |
| `map.resetLayout` | `{ workspaceRoot }` | `{ revision }`；清除位置/视口，但保留手工父级和记录的派生血缘 |
| `map.recordForkParent` | `{ workspaceRoot, childSessionId, parentSessionId }` | `{ revision, childSessionId, parentSessionId }` |
| `map.forgetForkParent` | `{ workspaceRoot, childSessionId }` | `{ revision, removed }` |
| `map.markRead` | `{ workspaceRoot, sessionId? , sessionIds?, at?, clearManual? }` | `{ revision }` |
| `map.markUnread` | `{ workspaceRoot, sessionId }` | `{ revision, manualUnreadAt }` |
| `map.markAllRead` | `{ workspaceRoot }` | `{ revision }` |
| `map.unreadStates` | `{ workspaces: string[] }`（最多 64 个根） | `{ states: { [root]: snapshot }, at }` |
| `index.refresh` | `{ workspaceRoot, currentSessionId? }` | `{ accepted, total, indexed }` |
| `index.status` | `{ workspaceRoot }` | `{ running, scanned, total, lastError? }` |
| `knowledge.generate` | `{ workspaceRoot, sourceKind:'session'\|'knowledge', sourceId, topic?, instructions?, draftId? }` | `{ draft:{ title, markdown }, usage:{ provider, model, calls, chars } }` |
| `knowledge.save` | `{ workspaceRoot, draftId, source:{kind,id,title}, title, markdown, tags? }` | `{ id, path, title, createdAt }` |
| `knowledge.read` | `{ workspaceRoot, id }` | `{ id, path, title, markdown, tags, source, createdAt, updatedAt }` |
| `knowledge.update` | `{ workspaceRoot, id, title?, markdown?, tags? }` | `{ id, path, previousPath?, title, updatedAt }` |
| `knowledge.delete` | `{ workspaceRoot, id }` | `{ trashedPath }` |
| `knowledge.search` | `{ workspaceRoot, query }` | `{ hits:[{ id, title, snippet }] }` |
| `knowledge.list` | `{ workspaceRoot }` | `{ items:[{ id, title, path, tags, source, createdAt, updatedAt }], count }`；最近修改的排在最前 |
| `knowledge.adopt` | `{ workspaceRoot, path, sessionId?, allowExternal? }` | `{ id, title, path, copied, adoptedFrom }` |
| `fs.browse` | `{ path?, workspaceRoot? }` | 根列表模式：`{ mode:'roots', path:'', parent:null, roots, shortcuts, entries:[], truncated:false, scanned:0 }`；目录模式：`{ mode:'dir', path, parent, roots:[], shortcuts, entries:[{kind,name,path,size?,mtimeMs?}], truncated, scanned }` |
| `settings.get` | `{}` | `{ settings }` |
| `settings.set` | `{ patch }` | `{ settings }` |
| `fork.childCreated` | `{ workspaceRoot, childId, parentId, parentTitle, forkedAt?, knownTitles? }` | `{ defaultTitle, template }`；登记待处理的自动标题任务 |
| `title.pending` | `{ workspaceRoot? }` | `{ items:[{ childId, parentId, defaultTitle, createdAt, readyTitle? }] }`（调试/验收） |

`map.load` 的 `knowledge[]` 条目具有[知识 frontmatter](#知识-frontmatter)中记录的结构。`references[]` 具有 `{ fromSessionId, toKind:'session'|'knowledge', toId, firstSeenAt }`。`knowledgeLinks[]` 具有 `{ fromId, toId }`。`map.unreadStates` 返回已知工作区根的未读快照，并省略未知根。

`fs.browse` 只列出文件夹和 `.md` 文件。它不跟随符号链接，跳过隐藏/系统文件夹，并将单个目录的条目数限制为 2000。带 `allowExternal: true` 的 `knowledge.adopt` 接受工作区外大小不超过 2 MiB 的普通 `.md` 文件，并将其复制到知识目录。

### 错误码

`E_WORKSPACE`、`E_INVALID`、`E_NOT_FOUND`、`E_SOURCE`、`E_LLM_UNAVAILABLE`、`E_BUSY`、`E_CANCELLED`、`E_FORBIDDEN`、`E_INTERNAL`。

`E_WORKSPACE` 表示根未通过允许列表检查。`E_INVALID` 用于负载结构错误、不安全的名称/路径、无效坐标，或不支持的知识目录。`E_SOURCE` 表示总结来源无法读取，或位于目标工作区之外。`E_LLM_UNAVAILABLE` 包含模型/凭据问题；`details` 可能包含 finish/reasoning/text 计数器。同一工作区已有另一个生成任务进行中时返回 `E_BUSY`。

### Host 配置

插件接受 Cordis 配置行 `config` 中的可选值（通常在 profile 补丁中设置）。本版本没有单独的 Config schema，因此未知值会被忽略，无效的数值会回退到默认值。

| 键 | 用途 / 默认值 |
|---|---|
| `dshHome` | 显式覆盖 DSH home；否则从 DSH home 路径/环境解析 |
| `extraWorkspaces` | 额外允许的工作区根数组 |
| `workspaceAllowlistTtlMs` | 工作区允许列表的缓存生命周期；默认 5000 ms |
| `knowledge.provider`、`knowledge.model` | 可选的显式模型路由 |
| `knowledge.reasoningEffort` | `off`、`low`、`high`、`max`；默认 `low` |
| `knowledge.maxSourceChars` | 来源预算；默认 120000 |
| `knowledge.chunkChars` | 每块预算；默认 50000 |
| `knowledge.maxChunks` | 分块数量；默认 8 |
| `knowledge.maxTokens` | 可选的输出上限（默认未设置） |

## 设置

`settings.get` / `settings.set` 读取并校验 `$DSH_HOME/session-map/settings.json`。默认值包括 `sidebarMode: 'tree'`、`showArchived: true`、`showSubagent: false`、`knowledgeDir: 'session-map-knowledge'`、`childTitleTemplate: '{parent}的子会话 {time}'` 和 `autoTitleFromFirstMessage: true`。

当前 UI 状态（左栏模式、筛选、显示归档/显示 subagent、提示）也保存在浏览器 `localStorage` 中，沿用旧前缀 `dsh-session-map.*`。早期版本曾通过 `settings.*` 暴露其中少量键；新代码将浏览器偏好视为 UI 显示的权威来源。知识目录必须是单个可见目录名（不含分隔符、不以点开头、长度有界）。

## 数据格式

### 工作区 sidecar

`$DSH_HOME/session-map/<workspaceKey>/map.json` 以原子方式写入，并带备份和损坏文件恢复。其规范化状态包含：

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

`layout.parents` 是手工视觉挂接。`layout.forkParents` 记录插件产生的派生血缘。`index` 和 `references` 是派生缓存，可以重建。遇到更新的 `schemaVersion` 时，sidecar 会以只读方式打开并发出警告；损坏的文件会被隔离并重建。同级文件包括设置、待写回标题状态和草稿状态。

### 知识 frontmatter

知识文档默认位于 `<workspace>/<knowledgeDir>/*.md`。Frontmatter 是一个有意保持很小的 YAML 子集（标量、字符串数组、一层嵌套）：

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

`source` 可以是会话、另一篇知识文档，或缺失。外部/引申的文件可能带有 `origin`（工作区相对路径或绝对的 POSIX 风格路径）。当文件没有元数据时，`id` 由插件分配。名称冲突会追加 `-2`、`-3` 后缀；已删除的文档会移到 `.trash/` 下。正文中的 `[[wiki links]]` 会被解析为知识到知识的链接；正文本身仍是普通 Markdown。

## Client 集成接口

### 槽位与服务

注册位于 `client.js` 第 13 节。稳定的槽位配置：

| 槽位 | 选项 |
|---|---|
| `sidebar.workspaces` | `priority: -100`、locale 命名空间、树组件 |
| `sidebar.footer.action` | id `session-map.sidebar-mode`、order 50、模式开关 |
| `sidebar.panellist` | id `session-map`、order 5、标签 + 图标 + 徽标 |
| `sidebar.right.tab.document.actions` | 插件管理的文档的编辑操作 |
| `main` | key `session-map`、地图页 |
| `shell.overlay` | id `session-map.overlays`、order 60、对话框/toast/菜单 |

必需的 `inject` 服务：`slots`、`sessions`、`workspaces`、`layout`、`locale`、`connection`、`uiWorkspace`、`uiSession`、`sidebarRight`。可选能力（`shortcuts`、输入/资源触发器、会话状态、标题服务）以防御性方式解析。

### DOM 与浏览器存储

稳定的测试/集成选择器包括：

- `data-dsm-panel="map"`、`data-dsm-action="…"`、`data-dsm-dialog="…"`
- `data-dsm-card`、`data-dsm-node-key`、`data-dsm-kind`
- `data-dsm-tree-row`、`data-dsm-tree-role`、`data-dsm-tree-depth`
- `data-dsm-status`、`data-dsm-badge`、`data-dsm-menu`、`data-dsm-minimap`
- 知识交互：`data-dsm-pending`、`data-dsm-state`、`data-dsm-knowledge-unread`、`data-dsm-knowledge-id`、`data-dsm-state-badge`
- 工作区列表框：`data-dsm-workspace-option`、`data-dsm-displayed`、`data-dsm-current`

浏览器存储键是本地的，从不包含凭据：

| 键 | 内容 |
|---|---|
| `dsh-session-map.ui` | UI 偏好（模式、筛选、显示标志、提示状态） |
| `dsh-session-map.cache.<hash>` | 首屏地图缓存，有大小上限 |
| `dsh-session-map.knowledgeUnread.<workspaceKey>` | 知识已读状态 |
| `dsh-session-map.knowledgeBrowse.lastDir` | 文件选择器中最后打开过的目录 |

### 快捷键

通过 DSH 快捷键服务注册，id 为 `session-map.toggle-map`。默认值：桌面端 Windows/macOS 为 `Alt+M`，Web 构建中为 `primary+Alt+M`。地图处于激活状态时，同一快捷键会返回当前会话；宿主模态框和插件对话框会阻止该快捷键。

### 测试钩子（非公开 API）

Client 暴露 `window.__dsm_model`（单元测试使用的纯图/布局/提及/状态模型）和 `window.__dsm_test`（浏览器验收入口：RPC 门面、工作区/会话辅助函数、地图断言、未读和知识操作、快捷键状态、`consoleErrors`）。插件销毁时两者都会被清理。这里有意为维护者和自动化检查记录它们，**并非**稳定的扩展 API；它们可能在不同版本之间变化。生产代码不得依赖它们。
