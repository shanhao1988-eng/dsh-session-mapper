# Session Mapper 贡献指南

[English](CONTRIBUTING.md) | **简体中文**

感谢你帮助改进 Session Mapper——一个面向 DeepSeek Harness（DSH）的社区插件。我们欢迎代码、文档、翻译、测试，以及描述清楚的 bug 报告。Issue 和 Pull Request 都可以用英文或中文撰写。

参与本项目即表示你同意遵守[行为准则](CODE_OF_CONDUCT.md)。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要发到公开 issue。使用问题请先看 [SUPPORT.md](SUPPORT.md)。

## 开始之前

- 先搜索现有 issue 和 Pull Request，避免重复。

- 较大的行为变更、新功能或大重构，请**先开 issue 讨论再写代码**；小修复和文档更正可以直接提 PR。

- 贡献按项目的 [MIT 许可证](LICENSE) 接受。本项目没有 CLA；DCO 签名是可选项，不强制。

## 开发环境

- 使用 **Node.js 24**（见 `.nvmrc`；CI 使用 Node 24）。Node 只用于运行测试、检查和打包。

- 项目**没有任何第三方运行时或开发依赖**，没有构建步骤，也没有 bundler。不需要 `npm install`。克隆后直接运行：

```sh
git clone https://github.com/shanhao1988-eng/dsh-session-mapper.git
cd dsh-session-mapper
node --version    # v24.x
npm test
npm run check
```

- `npm test` 用 Node 内置测试运行器执行 `test/*.test.mjs`。当前共 336 个测试，本机 Windows 上约需 9 秒。它不启动 DSH、不打开浏览器、不调用模型，也不需要联网。

- `npm run check` 运行 `scripts/manifest-integrity.mjs`：检查 UTF-8 BOM、严格 JSON 解析、版本一致性（`package.json`、`client.js`、`lib/util.js`）、`engines.dsh` 仅设下界、bundle patch、声明的导出和 JavaScript 语法。

- `npm pack --dry-run --json` 只列出包内容，不生成 `.tgz`；它的 `prepack` 钩子会再跑一次检查。

- 可选的真实 DSH smoke：`npm run smoke:dsh -- --cli "<dsh 启动器路径>"`（也可以设置 `DSH_CLI`）。它会创建一次性 `DSH_HOME` 和 profile，安装当前项目或 `--package` 指定的 tarball，在回环地址启动 DSH Web，并验证 Host `ping` 信封及 Client 启动条目；不使用浏览器、模型凭据或真实 profile。详见[测试](docs/zh-CN/testing.md)。

- 只有手动 UI 或集成检查才需要真实 DSH。请使用**一次性 DSH profile 和独立的 `DSH_HOME`**，绝不要指向你日常使用的 profile、会话或凭据。浏览器级验证由维护者在隔离环境中执行；提交到仓库的测试必须自包含。

- **已验证配置：** Windows 11 上的 DSH Desktop `0.4.0-rc.1`。CI 在 Ubuntu 和 Windows 上用 Node 24 运行单元测试、检查和 pack dry-run；它不启动 DSH，也不跑端到端测试。声明的 `engines.dsh` 范围不代表每个 DSH 版本或操作系统都经过测试。

## 仓库结构

| 路径 | 内容 |
|---|---|
| `index.js` | Host 入口：端点表、peer 准入闸门、错误映射 |
| `client.js` | 浏览器端：单个 ModuleLoader 文件，包含 React UI、样式、i18n 词典和 model helper |
| `lib/` | Host 模块：RPC 传输、runtime、路径、sidecar、知识、索引、总结、标题 |
| `test/` | Node 内置测试套件（`*.test.mjs`） |
| `locale/` | 插件元数据文案（`en.json`、`zh.json`） |
| `scripts/` | 仓库检查脚本，例如 `manifest-integrity.mjs` |
| `docs/` | 用户与开发者文档；从[中文文档索引](docs/zh-CN/README.md)开始 |

## Client 改动（`client.js`）

- `client.js` 通过 `window.__ModuleLoader__.load({...})` 作为**单个浏览器 ModuleLoader 文件**加载，不经过打包或转译。不要加入 JSX、TypeScript、bundler、npm import，也不要把其他构建工具引入项目。

- React 来自 DSH 的宿主模块表，通过 `require('react')` 获取。使用这个 React 实例和 `React.createElement`；不要自带 React，也不要增加其他裸 `require()` 调用。

- **不要修改持久化标识。** `/session-map` RPC 通道、以 `dsh-session-map.` 开头的 `localStorage` 键、`session-map-knowledge/` 目录，以及 `$DSH_HOME/session-map` 路径，都是与既有用户数据的契约。包改名为 `dsh-session-mapper` 后，这些名字是有意保留的；重命名或“清理”它们属于破坏性变更，不是重构。

- 用户可见文案要写进 `client.js` 内置的 i18n 词典，并同时提供**英文和中文**。如果修改插件标题或描述，同时更新 `locale/en.json` 和 `locale/zh.json`；不要只发一种语言的新文案。

- `window.__dsm_model` 和 `window.__dsm_test` 是存在于**生产 bundle** 中的功能性验收钩子，面向维护者和自动化检查，**不是稳定的公开扩展 API**，可能随版本变化。尽量做增量式修改，避免暴露原始 `ctx`、connection 对象或凭据；行为变化请在 PR 中说明。

- 布局、样式和原生集成改动必须在一个一次性 DSH 实例中手动验证。单元测试使用 stub 的 React 和 DOM，无法证明 UI 在 DSH 中正确渲染或交互。请在 PR 中写明准确的 DSH 版本、操作系统和复现步骤。

## Host 改动（`index.js`、`lib/`）

- 不要写 DSH session 日志，也不要新增 session 事件类型。通过 `sessionQuery` 读取会话；原生 fork、重命名等由 DSH 管理的动作应走现有 DSH 服务。插件自己的数据放在 `$DSH_HOME/session-map/` 的 sidecar 或工作区知识 Markdown 中。

- 新 RPC 端点通过 `index.js` 的现有处理表和 `lib/rpc.js` 的 `registerSessionMapRpc` 注册。不要自行启动 HTTP listener 或直接注册底层服务器路由。`/session-map` 是唯一通道，由 DSH 的连接层负责准入 peer。

- 保持 RPC 信封不变：成功为 `{ ok: true, value }`；失败为 `{ ok: false, error: { code, message, details } }`，其中 `details` 始终是对象。校验 payload；预期失败抛出带稳定错误码和有用 `details` 的 `AppError`。

- 用 `try`/`catch` 包住可能失败的 I/O 和其他 await，并把预期失败映射到错误信封。逃逸的异常由 `lib/rpc.js` 兜底为 `E_INTERNAL`，但那只是最后防线，不能代替输入校验。不要在错误或日志中泄露凭据、token 或原始请求体。

- 不要削弱、重复或绕过已准入 peer 的校验。插件不提供自己的认证，完全依赖 DSH 的准入。

- 文件访问保持最小范围：校验路径，使用现有的路径和原子写入 helper；文件浏览器不跟随符号链接或 junction；保持已记录的边界和行为（目录只返回元数据；外部 Markdown 仅在显式 `allowExternal` 时接收，只限 `.md` 文件，并执行大小上限）。

- 新端点请用假 Cordis context，以及假的 `sessionQuery`/`llm` 服务补充 Host 测试，参考 `test/host-rpc.test.mjs`。不需要真实 DSH。

## 测试

- 使用 Node 内置测试运行器（`node:test`）和 `node:assert/strict`。新增或扩展 `test/*.test.mjs`，不引入测试框架或依赖。

- 所有插件测试必须自包含。用 `mkdtemp(path.join(os.tmpdir(), 'dsm-...'))` 创建临时目录，让插件或假服务指向该目录，并用 `t.after` 或 best-effort 方式清理。不要读写真实 `DSH_HOME`、真实 profile、真实 session 日志或真实凭据文件。测试若需设置 `process.env.DSH_HOME` 等环境变量，必须保存并恢复原值。

- 外部依赖全部 stub：用假 `llm` 服务代替模型，用临时目录代替文件系统根，用 stub 代替浏览器全局对象。不联网，不使用真实凭据，不使用真实 session 数据。

- Client 测试用 stub 的 `window`、`document`、`localStorage` 和 React 执行 `client.js`，再对纯 model helper 做断言。新增的纯逻辑要放在能以这种方式测试的位置。

- 修复 bug 应补一个修前会失败的回归测试。新的 RPC 端点至少覆盖成功信封、校验失败和相关的边界或错误情况。路径处理测试要能在 Windows 和 Ubuntu 上通过；能用 `path.join` 时不要硬编码分隔符或盘符。

- 提 PR 前运行 `npm test` 和 `npm run check`。这两条命令都不启动 DSH、浏览器或端到端测试。如果本机有 DSH，可选运行 `npm run smoke:dsh` 检查安装、加载与 RPC 接线；UI 和工作流改动仍需在合成数据上用浏览器/手动验证，见[测试](docs/zh-CN/testing.md)。

## 编码风格与兼容策略

- 跟随周围代码的风格。现有 JavaScript 是普通 ESM（Host）或 ModuleLoader 函数（Client），使用 2 空格缩进、单引号，且**不加分号**。`.editorconfig` 规定 UTF-8、LF 换行、2 空格、文件末尾换行、无 BOM。不要重排无关代码。

- 项目没有 ESLint 或 Prettier 配置。不要引入格式化工具，也不要在功能改动中夹带整文件重排，保持 diff 易于审查。

- 不要增加第三方依赖。项目刻意保持零依赖，必须能在没有 `.npmrc` 或 lockfile 配置的情况下从克隆直接运行。

- `engines.dsh` **只设下界**，绝不设上界；检查脚本会强制这一点。只有确认不兼容时才提高下界，并在 PR 中说明原因。发布文档和 changelog 会记录实际验证过的版本。

- 新 DSH 接口存在时优先使用，同时为旧版本保留能力分支或回退。不要只因最新版 DSH 可用就删除回退路径。若改动要求某个新的 DSH 版本，请写明最低版本以及旧宿主上的行为。

- 适配新 DSH 版本必须在真实 DSH 上**手动冒烟**（一次性 profile 与 `DSH_HOME`），并记录准确的 DSH 版本、操作系统、步骤和结果。不要宣称支持未实际验证的平台或 DSH 版本；CI 只运行 Node 单元测试。

- 版本号和发布日期通常在发布时处理，请不要在功能或修复 PR 中夹带版本号修改。

## 提交与 Pull Request

- 从 `main` 建分支，每个 PR 只做一件逻辑上的事；条件允许时把重构与行为改动拆开。

- 大改动先开 issue；小修复、文档和错别字可以直接提 PR。

- PR 描述说明改了什么、为什么改，链接相关 issue，列出你运行过的命令；如果改了 UI 或 RPC 行为，写清手动验证的 DSH 版本与操作系统。PR 模板覆盖了这些要点。

- [Conventional Commits](https://www.conventionalcommits.org/) 风格是**推荐但不强制**的，例如 `fix(client): keep unread badge in sync` 或 `feat(host): add a new read-only endpoint`。

- 用户可见的改动请在 [CHANGELOG.md](CHANGELOG.md) 的 `## [Unreleased]` 下补一条；仅文档或 CI 改动可以注明无需 changelog。格式沿用现有的 Keep a Changelog 风格。

- 同步更新受影响的英文和中文文档。如果暂时无法更新某个翻译，请在 PR 中说明，便于协调。

- issue、commit message 和 PR 都欢迎英文或中文；维护者可能用其中任一种语言回复。

- CI 在 Ubuntu 和 Windows 上用 Node 24 运行 `npm test`、`npm run check` 和 `npm pack --dry-run --json`。它**不**运行 DSH 端到端测试、真实模型测试，也不发布 npm 包。CI 通过是必要条件，但不能代替手动 DSH 验证。

- 维护者尽力审查，详见 [SUPPORT.md](SUPPORT.md)；漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

## 隐私与测试数据

- 不要在提交或粘贴的内容中包含真实 session 日志、标题、对话记录、session ID、API key、token、凭据、`.credentials.yaml` 文件或个人绝对路径；不要附上真实工作区或对话的截图。

- 测试、示例和截图使用合成的工作区、会话与内容。分享前裁剪或脱敏；即使正文看似无害，日志也可能包含文件路径和 session ID。

- `.internal/`、`.verify/`、`verify/`、`*.tgz`、profile 和日志等本地工作数据已被 `.gitignore` 忽略，但忽略规则不是保证；提交前请检查 diff。

- 安全报告按 [SECURITY.md](SECURITY.md) 私下发送，不要在公开 issue 或 PR 中写漏洞细节。

## 适合首次贡献的方向

以下方向适合作为切入点；较大的改动请先评论已有 issue 或新开 issue 协调。

- **文档：** 更清楚的安装与排障步骤、示例，以及中英文任一侧的修正。

- **翻译：** 保持中英文 UI 文案、元数据与文档同步。

- **测试：** 纯 model helper、RPC 信封、路径边界、未读状态，以及已修复 bug 的回归测试。

- **Windows/Linux 路径健壮性：** 分隔符、盘符与大小写、符号链接与 junction、长路径或特殊路径。

- **可访问性：** 键盘导航、焦点处理、ARIA 标签、颜色对比度，以及减少动态效果（`prefers-reduced-motion`）。

- **性能：** 大工作区、大量卡片、重复渲染、启动时间和索引。
