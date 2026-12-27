# 安装

[English](../installation.md) | **简体中文**

Session Mapper 是一个单独的 DSH bundle：一个 Host 半部分（`index.js`、`lib/`）和一个浏览器 Client 半部分（`client.js`），两者一起安装。它没有构建步骤，也没有 npm 运行时依赖。

## 兼容性

| | |
|---|---|
| 本版本已验证 | Windows 11 上的 DSH Desktop `0.4.0-rc.1` |
| 声明的 `engines.dsh` | `>=0.2.1-rc.3`（仅为下限） |
| 开发运行时 | Node.js 24 |
| DSH profile | 可通过标准插件管理器使用；Desktop profile 由 Desktop 应用管理 |

声明的范围意味着 DSH 不会在较新版本上拒绝加载本 bundle，但这并不保证每个尚未测试的未来 DSH 版本都能正常工作。较旧的宿主由 Host 和 Client 中的兼容分支处理；详见[架构](architecture.md#兼容性)。macOS 和 Linux 尚未在 DSH Desktop 上验证，不过单元测试套件会在 CI 中于这两个平台上运行。

## 从克隆仓库安装

这是试用最新 `main` 或参与贡献的首选方式。

```sh
git clone https://github.com/shanhao1988-eng/dsh-session-mapper.git
```

在 DSH Desktop 中：

1. 从侧栏打开**插件**。
2. 选择**添加插件**，然后选择**安装第三方插件**（确切的英文措辞取决于你的 DSH 语言）。
3. 输入克隆目录的**绝对路径**，例如 `C:\src\dsh-session-mapper` 或 `/Users/you/src/dsh-session-mapper`。
4. 如果 DSH 询问是否启用新安装的 bundle，选择启用。

随后侧栏会显示 **Session Map**（中文界面为**会话地图**）。如果入口没有出现，请打开插件管理器，确认该 bundle 已启用；如果管理器提示需要重启，请重启 DSH。

## 从发布版 tarball 安装

从 [GitHub Releases](https://github.com/shanhao1988-eng/dsh-session-mapper/releases) 下载 `dsh-session-mapper-0.10.10.tgz` 文件。用插件管理器安装，或使用随附 DSH 启动器的 CLI：

```sh
dsh plugin --profile <profile> add "<absolute-path>/dsh-session-mapper-0.10.10.tgz"
```

对于 Desktop profile，请在执行 CLI 安装前**完全退出 DSH Desktop**，安装完成后再重新打开 DSH。桌面端的插件页面通常是安装到 Desktop profile 的常用方式。

本项目**未发布到 npm**。不要在缺少路径、URL 或 tarball 的情况下运行 `dsh plugin ... add dsh-session-mapper`：CLI 会将该参数转交给 pnpm，而 pnpm 会寻找一个并不存在的 npm 包。

## 启用、验证与更新

- 从侧栏打开**会话地图**。地图应以当前会话为中心，并显示该工作区会话的卡片。
- 打开左侧栏，确认能看到三级树，然后用左下角开关在原生会话清单和树之间来回切换。
- 更新时，使用插件管理器替换已安装的 bundle，或用 CLI 安装新的 tarball。Host 运行在 DSH 进程中；如果更新提示尚未生效，请重启 DSH。
- 如果你从本地克隆安装，拉取新源码本身不会重启 Host。拉取 Host 改动后，请重新加载或重启 DSH（或禁用后再启用该插件）。

## 从早期开发版本升级

早期开发版本使用的包名是 `dsh-session-map`。该名称现已被无关项目占用，因此公开包名为 `dsh-session-mapper`。

如果已安装开发版本：

1. 在插件管理器中禁用或移除 `dsh-session-map`。
2. 按上述步骤安装 `dsh-session-mapper`。
3. 你的数据仍保留在原处。插件沿用历史存储标识：`$DSH_HOME/session-map/`、工作区的 `session-map-knowledge/` 目录、`/session-map` RPC 通道，以及浏览器 localStorage 前缀 `dsh-session-map.*`。不需要迁移步骤。

## 卸载与数据

在插件管理器中禁用或移除该 bundle。关闭 DSH Desktop 后，等效的 CLI 命令为：

```sh
dsh plugin --profile desktop remove dsh-session-mapper
```

卸载 bundle 不会删除你的数据：

- `$DSH_HOME/session-map/`（Windows 上通常为 `%USERPROFILE%\.dsh\session-map`，其他平台上为 `~/.dsh/session-map`）包含插件设置、布局、派生引用索引、待写回的标题状态，以及未读/已读状态。
- `<workspace>/session-map-knowledge/` 存放你的 Markdown 知识文档。
- 会话日志归 DSH 所有；Session Mapper 从不写入它们。

如果你希望删除插件数据，请自行删除这些目录。

## 故障排查

| 现象 | 检查内容 |
|---|---|
| 没有**会话地图**入口 | 插件中的该 bundle 是否已启用？DSH 是否报告了版本或激活错误？更新后请重启 DSH。 |
| 地图中提示 Host 通道不可用 | Host 侧未激活，或 DSH 版本更改了 RPC 传输方式。检查 DSH 日志中的 `[dsh-session-mapper]` 消息，并确认已安装的版本。 |
| 地图缺少近期引用 | 引用提取是最终一致的。使用地图工具栏中的**刷新**，并在大型工作区中等待后台回填完成。 |
| 知识文档没有出现在 `@` 中 | 确认文件位于 `<workspace>/session-map-knowledge/` 下并以 `.md` 结尾。隐藏目录和被排除的路径不会出现在 `@file` 补全中。 |
| 树模式隐藏了 DSH 的原生搜索或工作区管理 | 使用左下角的**原生清单**开关。这是树模式已说明的取舍；详见[使用](usage.md#左栏树)。 |
| 知识生成失败 | 确认已在 DSH 中配置模型/提供方。检查 `[dsh-session-mapper]` 诊断日志；提供方或认证失败不会以空草稿的形式被掩盖。 |

如需参与贡献和测试，请参阅[贡献指南](../../CONTRIBUTING.zh-CN.md)、[测试](testing.md)和[架构](architecture.md)。对于安全敏感问题，请按 [SECURITY](../../SECURITY.md) 处理，而不是公开提交 issue。
