# 测试

[English](../testing.md) | **简体中文**

Session Mapper 有两层检查：一层是无外部依赖、贡献者和 PR CI 都能运行的单元测试；另一层是可选的、面向维护者或有本机 DSH 的贡献者的真实 DSH smoke 测试。

## 单元测试与清单检查

```sh
node --version    # Node.js 24
npm test          # 336 个测试，约 9 秒；不需要 DSH、浏览器或网络
npm run check     # manifest、BOM、版本一致性、语法检查
```

`npm test` 使用 Node 内置测试运行器执行 `test/*.test.mjs`。Host 测试在假的 Cordis 上下文与临时目录上运行真实模块；Client 测试用 React/DOM/localStorage 桩执行 `client.js`，断言纯模型与生命周期行为。测试不会访问 `$DSH_HOME`、真实 DSH profile、真实会话或凭据。

`npm run check` 运行 `scripts/manifest-integrity.mjs`：检查发布文本没有 UTF-8 BOM、JSON 可严格解析、版本一致、包名与模块 id 一致、`engines.dsh` 只有下界、bundle patch 与声明导出存在、JavaScript 语法正确。`npm pack --dry-run --json` 可以查看发布 tarball 实际包含哪些文件。

CI 在 **Ubuntu** 和 **Windows** 上用 Node 24 运行 `npm test`、`npm run check`、`npm pack --dry-run --json`。它有意不安装 npm 依赖，也不启动 DSH、浏览器或模型。

## 真实 DSH smoke 测试（可选、手动）

如果本机已安装 DSH Desktop，可以运行：

```sh
npm run smoke:dsh -- --cli "<dsh 启动器路径>"
# 也可以用 DSH_CLI 环境变量代替 --cli
npm run smoke:dsh -- --package dsh-session-mapper-0.10.10.tgz
```

如果 `dsh` 在 `PATH` 中，可以省略 `--cli`。脚本会：

1. 创建一次性的 `DSH_HOME`、`workspace` 目录和一个从随附模板初始化的 `web` profile；
2. 通过 DSH 启动器的插件命令，把当前仓库（默认）或 `--package` 指定的目录/tarball 安装进该 profile；
3. 在回环地址的一个临时端口启动 DSH Web，等待带 token 的 URL；
4. 验证页面可访问、启动载荷包含 `dsh-session-mapper` Client 模块，以及 `POST /session-map/ping` 返回合法的 `server-response`，且 Host 版本与预期能力正确；
5. 结束 DSH 进程树并删除临时 home（`--keep` 保留用于排查，`--verbose` 输出 DSH 日志）。

它**不使用浏览器、模型凭据、真实 DSH home 或真实会话**，只要某系统能运行 DSH 启动器就能尝试。已验证的例子是 Windows 11 + DSH Desktop `0.4.0-rc.1`。该脚本不进入 CI：没有 DSH 的贡献者和托管 runner 不应依赖它。

限制：它只覆盖安装、加载与 RPC 接线，不验证渲染后的 UI 或用户流程，也不验证左栏树交互、地图绘制、文件选择框、LLM 总结或未读状态。这些需要在一次性 DSH profile 上用浏览器或手动验证。

## 手动浏览器检查清单

修改 UI 或端到端行为时，请使用隔离的 DSH home 和合成工作区，并在 PR 中记录 DSH 版本、操作系统与步骤。最小检查：

- [ ] **插件**页显示 Session Mapper 已启用，没有激活警告；
- [ ] 左栏有「会话地图」入口和三层树；左下角开关能切到原生清单并切回；
- [ ] 地图可以打开，显示工作区根与卡片，双击会话卡片能回到聊天；
- [ ] 修改文案时，中文和英文界面都检查一遍；
- [ ] 没有未捕获的 console/page error；DevTools 的 Network 面板没有外部网络请求。

不要在测试报告中捕获真实会话日志、凭据、API key、token、个人路径或真实工作区截图。请使用合成会话并脱敏日志。安全问题请按 [SECURITY](../../SECURITY.md) 私下报告。

## 提交测试的规则

- 使用 `node:test` 和 `node:assert/strict`；不要增加测试框架或依赖。
- 测试必须自包含：用 `mkdtemp` 创建临时目录、伪造 Host/Client 服务，不联网、不读真实凭据或会话，并在 `t.after` 中清理。
- 修复 bug 要补回归测试。新增 RPC 端点时覆盖成功信封、校验错误和相关边界。
- 路径测试要保持跨平台：Windows 8.3 短路径和大小写敏感的 POSIX 文件系统都要考虑。
- 提 PR 前运行 `npm test` 和 `npm run check`。如有需要，再运行真实 DSH smoke。
