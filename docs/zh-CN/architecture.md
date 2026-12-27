# 架构

[English](../architecture.md) | **简体中文**

Session Mapper 是一个 DSH bundle，分为两部分：

- **Host**——一个 ESM Cordis 插件（`index.js` + `lib/*.js`），运行在 DSH Host 进程内。它负责 sidecar 写入、知识文件、LLM 调用和本地 RPC 端点。
- **Client**——一个由 DSH 加载的浏览器 `ModuleLoader` 单文件（`client.js`）。它把视图注册到 DSH 槽位，读取原生会话/工作区快照，并通过 `/session-map` 调用 Host。

它没有构建步骤、没有 npm 运行时依赖，也不使用 JSX。Client 从 DSH 的模块表获得 React。Host 只使用 Node 内置模块和本地模块（可选的官方辅助模块通过回退方式解析）。

## 运行时形态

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

打开地图时的主要数据流如下：

1. Client 在有缓存时先从 `localStorage` 渲染缓存数据，并调用 `map.load`。
2. Host 通过允许列表解析工作区，打开或复用该工作区的 sidecar，并返回布局、知识元数据、引用、未读状态、设置和索引状态。
3. Client 将这些数据与原生会话/工作区快照合并，筛选到当前显示的工作区，构建图，为没有手工坐标的节点计算位置，然后渲染。
4. 地图面板可见期间，Client 轮询 `map.delta`；Host 在会话事件或知识变更后使派生索引失效并重建。

引用提取是最终一致的：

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

历史会话通过 `sessionQuery.listSessions` / `readSession` 以有界批次扫描。实时监听器覆盖近期消息，后台回填修补历史。索引缓存有自己的版本号，因此改进提取器时可以使派生数据失效，而不会触碰用户文件。

## Host 模块

| 模块 | 职责 |
|---|---|
| `index.js` | `apply(ctx, config)` 入口；RPC 分发表与错误信封映射；启动/销毁运行时 |
| `lib/rpc.js` | 在 `webServer` 上注册 `/session-map` 前缀路由；调用 `connection.admit(req)`；解析 JSON 信封；执行请求大小限制；返回 `{type:'server-response', rpcId, result}` |
| `lib/runtime.js` | 按工作区管理生命周期与缓存；解析工作区根；协调地图、知识、未读、标题和索引操作；负责配置规范化与销毁 |
| `lib/paths.js` | `$DSH_HOME` 解析、规范工作区键、允许列表（工作区注册表 + 会话 cwd + 配置的额外项）、路径包含关系检查与知识目录校验 |
| `lib/sidecar.js` | 以原子替换、备份、损坏文件隔离、防抖写入和带版本的派生缓存迁移，读取/规范化/写入工作区的 `map.json` |
| `lib/settings.js` | 共享的 `settings.json` 加载/合并/校验 |
| `lib/knowledge.js` | 可见的知识目录；Markdown/frontmatter（YAML 子集）解析与组装；列出/读取/更新/删除（移到回收站）/搜索/引申；wiki 链接解析；名称冲突与路径安全 |
| `lib/indexer.js` | 只读的 `session/event` 监听器和有界历史回填；提取会话/文件引用与未读活动；清理过期条目 |
| `lib/summarizer.js` | 读取会话/知识来源、分块、LLM 流式输出、空响应重试、取消、草稿幂等、忙碌保护以及最终文档结构 |
| `lib/titler.js` | 子会话标题模板校验/渲染与首条消息标题生成；通过宿主服务调度原生重命名 |
| `lib/unread.js` | 未读/已读/手动未读状态及活动辅助逻辑 |
| `lib/map.js` | sidecar 到地图的快照/增量投影与布局校验（坐标有界、父子映射结构检查） |
| `lib/atomic.js`、`lib/util.js`、`lib/errors.js` | 原子写入兼容层、小型共享辅助函数、`AppError` 与错误码常量 |

## Client 结构

`client.js` 划分为编号的多个部分。保持单文件是有意为之：DSH 的浏览器 ModuleLoader 只加载单个导出的 `./client` 入口，而且插件宣称“无构建”。贡献代码时应保持各部分的顺序，并为新逻辑使用纯模型的导出；详见[贡献指南](../../CONTRIBUTING.zh-CN.md)。

| 节 | 职责 |
|---|---|
| 0–1 | 常量与 zh/en 字典 |
| 2–3 | 纯工具函数、提及编解码、知识/未读辅助函数 |
| 4–5 | 图构建、整洁布局（tidy layout）、总览 LOD、标签放置 |
| 6–7 | RPC 包装（`connection.rpc.call`，带同源 fetch 回退）与 store（偏好、地图数据、未读、对话框/toast） |
| 8–9 | 一个带命名空间的 `<style>` 块与共享浮层组件 |
| 10 | 地图页：工具栏、工作区切换器、屏幕空间画布连线、DOM 世界坐标卡片、小地图 |
| 11 | 左栏树与常驻模式开关 |
| 12 | 操作：派生、总结知识、重命名、归档、引申、知识打开/编辑、设置 |
| 13 | `apply(ctx)`：槽位注册、快捷键、原生集成、生命周期、测试钩子 |

状态 store 是小型可观察 store，通过 React 的 `useSyncExternalStore` 消费（使用宿主提供的 React 实例）。纯图/布局逻辑通过 `window.__dsm_model` 暴露给单元测试；浏览器级验收使用 `window.__dsm_test`。这两个接口都不是[参考](reference.md)中记录的扩展点的替代品。

## DSH 扩展点

### Client 槽位

所有注册都在 `ctx.slots.inject(slot, () => ctx.slots.register(...))` 内完成。

| 槽位 | 注册 | 用途 |
|---|---|---|
| `sidebar.workspaces`（single） | `priority: -100` | 三级左栏树；树模式激活时替换原生会话清单 |
| `sidebar.footer.action`（list） | id `session-map.sidebar-mode`，order 50 | 独立于树槽位的常驻树/原生清单开关 |
| `sidebar.panellist`（list） | id `session-map`，order 5 | 带未读徽标的侧栏入口，位于插件与自动化之间 |
| `sidebar.right.tab.document.actions` | 知识预览页头操作 | 插件管理的 Markdown 文档的编辑操作 |
| `main`（keyed） | key `session-map` | 全屏地图面板 |
| `shell.overlay`（list） | id `session-map.overlays`，order 60 | 全局对话框、toast 和上下文菜单 |

Client 声明 `inject: ['slots','sessions','workspaces','layout','locale','connection','uiWorkspace','uiSession','sidebarRight']`。可选能力（快捷键服务、输入触发资源、原生会话状态、标题服务）通过 `ctx.get`/可选分支探测，因此即使在精简的 DSH 组合中，核心的树/地图仍会激活。

### Host 服务

- `connection` 和 `webServer`：`/session-map` 的传输与认证。
- `sessionQuery`：只读会话列表、为来源总结和引用历史回填而进行的完整会话重放。
- `workspaceRegistry`：工作区允许列表来源；会话 cwd 和 `config.extraWorkspaces` 是额外允许的根。
- `sessionTitle`：用于派生出的子会话的默认标题，以及自动首条消息标题的原生重命名。
- `llm` + `agentDefaultModel`：知识总结与标题生成。总结器会解析已配置的 provider/model，然后回退到当前默认选择，再回退到 provider/model 目录；缺少相应能力时会禁用相关操作，而不会使地图不可用。
- `session/event`：只读监听器，用于新的用户消息和已完成的轮次。监听器主体包裹在 `try/catch` 中，绝不参与会话提交路径。

Session Mapper 不调用会话追加 API，不新增事件类型，也不写入 DSH 会话日志。知识生成和自动标题写入的是插件文件/知识文件，或调用原生 `sessionTitle.rename`，而不是直接改写原始日志。

## 数据归属

| 数据 | 归属 / 位置 | 可重建？ |
|---|---|---|
| 会话、消息、原生标题 | DSH 会话日志 | 是，由 DSH 重建 |
| 知识文档与元数据 | `<workspace>/session-map-knowledge/*.md` | 由用户撰写/拥有；删除后不会重建 |
| 布局、手工父级、视口 | `$DSH_HOME/session-map/<workspaceKey>/map.json` | 如果 sidecar 丢失，手工布局会丢失 |
| 引用缓存、未读活动、索引检查点 | 同一个 `map.json` | 从 DSH 日志重建 |
| 插件设置 | `$DSH_HOME/session-map/settings.json` | 缺失时使用默认值 |
| UI 偏好和首屏缓存 | 浏览器 `localStorage`（`dsh-session-map.*`） | 缺失时使用默认值 |
| 待写回标题状态与草稿 | `$DSH_HOME/session-map/` 运行时文件 | 短生命周期；丢失无害 |

工作区 sidecar 不是会话的事实来源。它是派生缓存加上用户的布局选择。知识 Markdown 是知识文档的事实来源。文件尽可能采用原子写入；备份和损坏文件隔离由 sidecar 存储处理。

## 兼容性

`engines.dsh` 为 `>=0.2.1-rc.3`，不设上界。由于 DSH 不断演进，Host 和 Client 为已知的平台差异保留运行时分支：

- **RPC 注册：**DSH 0.2.1 时期的 `connection.rpc.handle` 需要一种在插件 fiber 上不可用的注入组合。Host 在 `webServer` 上注册前缀路由，并自行调用 `connection.admit(req)`，返回 Client 期望的同一种响应信封。
- **Client 传输：**Client 首先使用 `connection.rpc.call`。如果某个 DSH 构建拒绝该传输方式，则回退到同源的 `fetch('/session-map/<endpoint>', { credentials: 'include' })` 请求。
- **派生血缘：**DSH 0.2.2+ 已不再为普通派生记录 `parentSession`。插件在 sidecar 中为自己执行的派生记录血缘，并在较旧宿主提供原生父 ID 时优先使用它们。
- **状态：**`uiSession.sessionStatus` 通过可选别名读取。读取跟踪器与未读模型提供较旧宿主未能可靠暴露的绿色/未读标记。
- **原生知识集成：**当 `sidebarRight` 和右侧文档操作槽位存在时，知识会在 DSH 原生预览中打开；否则仍可使用插件编辑器。

当较新服务存在时，兼容分支必须保持行为兼容。升级会在发布前于固定版本的 DSH 实例上验证；详见[贡献指南](../../CONTRIBUTING.zh-CN.md)。

## 安全边界

- `/session-map` 仅向**被 DSH 连接层准入的 peer** 提供服务（同源浏览器 Cookie 或操作员凭据）。插件不会在准入之上再添加自己的角色系统。请将运行中的 DSH Web 端口视为受信任的本地接口，不要将其暴露给不受信任的网络。
- Client 不发起任何外部网络请求。LLM 提示词通过宿主配置的 `ctx.llm` 通道发送，这与普通聊天使用的通道相同。
- 工作区写入仅限于允许列表内工作区的知识目录。`fs.browse` 会按请求读取任意本地文件夹的元数据；`knowledge.adopt` 可以复制工作区外不超过 2 MiB 的普通 `.md` 文件（界面中的文件选择流程会发起这类复制）。这些都是明确的用户操作；详见 [SECURITY](../../SECURITY.md)。
- 不要把机密放入知识文档、issue 报告或截图中。日志可能包含本地路径；发布前请先脱敏。

## 测试

提交的测试套件是自包含的：336 个 `node:test` 用例使用伪造的 Cordis 上下文覆盖 Host 模块，并使用 React/DOM 桩覆盖 Client 模型。不需要安装 DSH、浏览器、网络或真实凭据。针对已安装 DSH 构建的浏览器端到端检查由维护者单独运行，不属于必需的 PR CI。可选的 `npm run smoke:dsh` 会在本机 DSH 上检查包安装、Host RPC 与 Client 启动接线；详见[测试](testing.md)。
