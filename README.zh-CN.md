# Session Mapper for DSH（DSH 会话地图插件）

[English](README.md) | **简体中文**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/shanhao1988-eng/dsh-session-mapper/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shanhao1988-eng/dsh-session-mapper/actions/workflows/ci.yml)
[![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.1--rc.3-6f42c1.svg)](docs/zh-CN/installation.md#兼容性)
[![Version](https://img.shields.io/badge/version-0.10.10-0b7285.svg)](CHANGELOG.md)
[![Tests](https://img.shields.io/badge/tests-336%20passing-brightgreen.svg)](test)

给 DSH 会话一个位置：左栏三层会话树、可交互的关系地图，以及保存在工作区里、由你掌控的 Markdown 知识文档。

这是一个面向 DeepSeek Harness（DSH）的社区插件。聊天、会话、`@` 提及、原生预览与执行仍由 DSH 自己完成；Session Mapper 只加上它们之间的结构——让你找回上次那条线、从旧节点派生下一步，并留下已经想清楚的结论。

![Session Mapper 地图：会话卡与知识卡](docs/assets/screenshots/hero-map.png)

## 为什么需要它

长期用 AI 做事，会话会从一份清单长成一片森林：为一个新问题派生会话，一周后再回来，已经忘了结论落在哪条对话里。聊天记录本身不会消失，但也不容易被重新使用。

Session Mapper 把这段历史变成可以走回去的结构：

| 你想做的事 | 它提供什么 |
|---|---|
| 找回并接着做 | 左栏三层会话树 + 全屏会话地图，把工作区、会话和知识放在同一张关系图里 |
| 从已有工作继续 | 原生 fork、插件自记的派生血缘、`@session` 引用，以及地图上的引用链 |
| 留下结论 | 工作区 Markdown 知识文档；由对话生成，在原生预览中阅读和编辑 |
| 把知识带回对话 | 输入框 `@` 菜单最前面的「知识」分类，插入原生 `@file` 引用 |
| 知道谁在等我 | 与原生一致的运行中 / 待回答 / 待阅读状态；入口未读徽标与地图筛选 |
| 数据自己掌握 | 不写 session 日志、无遥测、知识是普通可见文件；一键切回原生会话清单 |

## 快速开始

### 环境要求

- 带插件管理器的 DSH Desktop（也可以使用随附的 `dsh` CLI）。
- **已验证：** Windows 11 上的 DSH Desktop `0.4.0-rc.1`。
- **声明兼容范围：** `engines.dsh >= 0.2.1-rc.3`（不设上界）。其他 DSH 版本与操作系统未在本版本中验证，详见[兼容性](docs/zh-CN/installation.md#兼容性)。
- 参与开发需要 Node.js 24。插件本身没有构建步骤，也没有 npm 运行时依赖。

这是首个公开版本，通过 GitHub Releases 分发，**暂不发布到 npm**。

### 安装

**方式 A：克隆仓库（贡献者和 DSH Desktop 推荐）**

```sh
git clone https://github.com/shanhao1988-eng/dsh-session-mapper.git
```

在 DSH Desktop 中打开 **插件 → 添加插件 → 安装第三方插件**，填写克隆目录的**绝对路径**。如果 DSH 询问是否启用，选择启用。

**方式 B：从 Release 安装 `.tgz`**

从 [GitHub Releases](https://github.com/shanhao1988-eng/dsh-session-mapper/releases) 下载 `dsh-session-mapper-0.10.10.tgz`，在插件管理器中选择该文件安装；或在终端执行：

```sh
dsh plugin --profile <profile> add "<absolute-path-to>/dsh-session-mapper-0.10.10.tgz"
```

> Desktop profile 由桌面应用独占管理。用 CLI 安装到该 profile 前，请**完全退出 DSH Desktop**，安装后再启动。桌面端通常直接使用插件页面的图形安装入口。

插件启用后，侧栏「插件」与「自动化任务」之间会出现**会话地图**入口。点击打开地图；在 Desktop 上按 `Alt+M` 可以开关地图，浏览器 Web 端默认是 `Ctrl+Alt+M`，这些快捷键可以在「设置 → 快捷键」中修改。

### 头五分钟

1. 打开一个有若干会话的工作区。
2. 点击侧栏「会话地图」。地图以当前会话为中心打开：拖空白平移、滚轮缩放、双击会话卡回到聊天。
3. 左栏底部有常驻开关，可以在三层会话树与原生会话清单之间来回切换。
4. 在地图卡片或左栏树上右键某个会话，选择「总结知识」；确认默认备注后，占位卡会变成一张绿色的知识卡。
5. 在输入框里输入 `@`，最前面的「知识」分类会列出当前工作区的知识文档；选择后会插入原生 `@file` 引用。

## 你会得到什么

### 左栏：三层有用的会话关系

<img src="docs/assets/screenshots/sidebar-tree.png" width="277" alt="Session Mapper 左栏会话树：工作区根、当前会话和两个子会话" />

- **父 → 当前层 → 子层。** 当前层包含当前会话和与它同父的兄弟会话；当前会话的子会话再缩进一级，并用树线连接。
- **按最近的人类输入排序。** 同层会话按最新用户提问时间倒序，更容易找回刚刚在讨论的那条线。
- **与原生一致的状态语言。** 运行中是原生 spinner，待读是绿点，等待你处理（审批、计划审阅、回答提问）是橘黄点；空闲会话在树里保留中性灰点。
- **未读跟踪。** 侧栏入口显示未读数量；打开会话即清除未读，也可以右键手动「标为未读」或「标为已读」。地图里未读会话卡使用绿色整卡底色。
- **随时能回去。** 左下角常驻开关在「原生清单 / 显示会话树」之间双向切换；地图也可从入口和快捷键打开。

### 地图：看清关系

地图一次展示一个工作区。最左侧是可见的**工作区根卡片**，工具栏可以即时切换要查看的工作区。它不是自由白板：边只来自事实，或者来自你明确的手工整理。

| 边 | 含义 |
|---|---|
| 灰色实线箭头 | **派生 fork**：从父会话派生的子会话 |
| 绿色实线箭头 | **知识产出**：从会话或另一篇知识生成的知识文档 |
| 橙色虚线 | **引用**：`@session`、`@file` 引用，以及知识之间的 `[[wiki 链接]]` |
| 灰色虚线 | **工作区根 / 手工挂靠**：一级节点，或你手动挂到某张卡片下的节点 |

亮点：

- 把一级节点拖到另一张卡片上即可挂为子节点；拖回工作区根卡片可取消。手工挂靠只影响视图，不改变原生血缘。
- 双击任意会话卡回到聊天；卡片 `＋` 派生子会话，`⋯` 打开总结知识、重命名、归档、复制引用等菜单。
- 搜索会话标题、知识标题、标签、路径和知识正文；按类型、未读等状态过滤；支持「全部已读」。
- 缩到总览时卡片变成点，但标题仍可见并自动避让；节点超过 80 时出现小地图。
- 工具栏提供适应、自动布局、刷新、设置和返回会话。打开地图时视口会自动聚焦当前会话附近。

### 知识：属于你的 Markdown

- **总结知识**会通过你配置的 DSH 模型生成一篇草稿，保存到 `<工作区>/session-map-knowledge/`，并在地图里增加绿色知识卡。默认备注要求生成「精简、可复用」的知识条目。
- 知识文档是普通的 Markdown 文件，带 frontmatter（标题、时间、来源、标签）。可以备份、diff，也可以用其他编辑器修改。
- 知识卡双击后在**DSH 原生 Markdown 预览**中打开；原生预览页头会为插件管理的知识文档增加「编辑」入口，保存后预览自动刷新。
- 支持 Obsidian 风格的 `[[标题]]`、`[[标题|别名]]`、`[[标题#锚点]]`、`![[嵌入]]`。它们在地图上显示为知识之间的橙色引用虚线；原生预览仍将 `[[…]]` 当普通文本展示。
- 输入框 `@` 菜单最前面的「知识」分类列出当前工作区知识（按修改时间倒序），选择后插入原生 `@file` 路径。
- 在对话中右键指向 `.md` 的链接，可「引申为本会话的知识条目」；在地图空白处右键「增加已有知识」，可在插件自带的文件浏览器中选一个 Markdown 文件。两种方式都只会**复制**文件到知识目录，不改动原文件。

### 派生血缘与标题

- 从地图或左栏树派生时，插件使用原生 `sessions.fork`（默认最近完成轮次），并自动打开子会话。
- 子会话默认标题是 `<父会话标题>的子会话 YYYY-MM-DD HH:mm:ss`（模板可配置；同一秒重复派生会追加 `#n`）。子会话发出第一句话后，会自动生成一个短标题替换默认标题；如果你手动改过名，插件不会覆盖。
- DSH `0.2.2+` 起普通 fork 不再记录 `parentSession`。因此插件为自己执行的派生在 sidecar 里记录血缘，让地图和左栏树仍然显示父子关系。从 DSH 原生入口创建的 fork 不会自动连回；在地图上把子会话拖到父会话卡片上即可手工挂靠。

## 数据、隐私与信任边界

| 数据 | 位置 | 说明 |
|---|---|---|
| 会话与消息 | DSH 原生 session 日志 | 插件不写 session 事件、不新增事件类型 |
| 知识文档 | `<工作区>/session-map-knowledge/*.md` | 可见的工作区文件；删除进入 `.trash/`；目录内 `.gitignore` 防止误提交 |
| 地图布局、引用、未读状态、待写回标题 | `$DSH_HOME/session-map/<workspaceKey>/map.json` 及同目录文件 | 大多是派生数据，可从会话与知识重建；手工布局与本地已读状态会丢失 |
| 设置 | `$DSH_HOME/session-map/settings.json` 与浏览器 `localStorage` | UI 偏好属于当前浏览器配置 |

为保持旧数据可用，部分持久化标识保留历史名称：`localStorage` 键仍是 `dsh-session-map.*` 前缀，Host RPC 通道仍叫 `/session-map`，知识目录仍叫 `session-map-knowledge/`。开源包名改为 `dsh-session-mapper` 时，没有移动或重命名用户数据。

- **无遥测、无外部请求。** 客户端只通过同源的 `/session-map` 通道与本地 DSH Host 通信。总结与自动标题使用你配置的 DSH 模型（`ctx.llm`），数据外发路径与正常聊天相同。
- **本机信任模型。** Host RPC 只服务 DSH 连接层已经准入的 peer。不要把 DSH Web 端口暴露给不可信网络。
- **文件浏览是真实的本地访问能力。** 地图里的「增加已有知识」可以浏览工作区外的目录元数据（只列文件夹与 `.md` 文件），通过外部路径引申 Markdown 时会把它复制进工作区（单文件 ≤ 2 MiB）。原文件不会被移动或修改。
- **sidecar 可重建。** `map.json` 丢失后，图会从会话日志与知识文件重新建立；只有手工位置与本地已读状态可能丢失。

安全报告方式与完整边界见 [SECURITY.md](SECURITY.md)。

## 兼容性与已知限制

- **已验证：** Windows 11 + DSH Desktop `0.4.0-rc.1`。`engines.dsh` 声明为 `>= 0.2.1-rc.3`；代码保留了针对旧 DSH 的兼容分支，但每个公开版本不会重新验证所有旧版本。macOS / Linux 上尚未用 DSH Desktop 实际验证。
- **树模式会用结构换取一部分原生列表能力。** 树替换 `sidebar.workspaces` 时，侧栏里的原生搜索、分组、置顶、拖拽排序和工作区管理不可用。可随时通过常驻开关切回原生清单；树内仍提供打开、派生、总结知识、重命名、归档、复制 ID 与「作为上下文」。
- **引用关系最终一致。** 新消息里的引用立即更新；历史会话的引用由后台回填。大工作区需要一些时间才能索引完整。
- **地图一次只显示一个工作区。** 工具栏可切换工作区，不会跨工作区连线。
- **派生边界是最近完成轮次。** 当前版本没有开放消息级 fork 选择。
- **生成内容取决于你的模型。** 知识草稿与自动标题可能出错或质量不佳，重要结论请先审阅。生成前需要在 DSH 中配置好模型。
- **未读状态是本地状态。** 存在本机 DSH 数据目录与浏览器中，不跨设备同步。
- **生成占位卡是临时的。** 知识还在生成时，占位卡只存在于当前页面；刷新会丢失占位卡，Host 草稿会短时间保留，可以重新生成。
- **暂未发布 npm 包。** 请从 GitHub 或 Release 的 `.tgz` 安装；不要安装 npm 上同名旧包。

## 开发

```sh
node --version      # Node.js 24
npm test            # 336 个单元测试（约 9 秒）；不需要 DSH，也不需要 npm install
npm run check       # manifest、BOM、版本一致性、语法检查
npm run smoke:dsh -- --cli "<path-to-dsh>"   # 可选；使用临时 DSH_HOME
```

`smoke:dsh` 需要本机安装好的 DSH 启动器（或设置 `DSH_CLI`），不进入 CI。它会初始化临时 profile、安装当前 checkout 或发布 tarball、在回环地址启动 DSH Web，并验证 Host `ping` RPC 与 Client 启动条目；不会使用你的真实 DSH home、凭据、模型或浏览器。详见[测试](docs/zh-CN/testing.md)。

项目没有构建步骤，没有第三方运行时依赖。`client.js` 是一个给 DSH 浏览器 ModuleLoader 使用的单文件 React 模块；Host 代码在 `lib/` 下，是普通 ESM。需要真实 DSH 的浏览器级验证由维护者在隔离的 DSH home 中执行；贡献给仓库的测试必须保持自包含、无外部环境依赖。

- [架构说明](docs/zh-CN/architecture.md) · [参考手册](docs/zh-CN/reference.md)
- [贡献指南](CONTRIBUTING.zh-CN.md) · [English](CONTRIBUTING.md)
- [文档索引](docs/zh-CN/README.md) · [Support](SUPPORT.md) · [Security](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md) · [变更日志](CHANGELOG.md)
- 欢迎用中文或英文提 Issue / PR。本项目与 DeepSeek 官方无关，也未获得官方背书；DSH 及相关商标归其权利人所有。

## 许可证

[MIT](LICENSE) © 2026 shanhao
