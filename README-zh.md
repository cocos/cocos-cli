# 🎮 Cocos CLI

[![Node.js](https://img.shields.io/badge/Node.js-22.17.0-green.svg)](https://nodejs.org/)
[![Cocos Engine](https://img.shields.io/badge/Cocos-Engine-orange.svg)](https://github.com/cocos/cocos4)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![cli logo](./static/image.png)
> 🚀 专为 Cocos Engine 开发设计的强大命令行界面工具

Cocos CLI 是 Cocos 引擎的命令行工具，用 npm 安装。开发者和 AI Agent 可以用它创建、构建 2D 和 3D 游戏。需要 Node.js 22，支持 Windows 和 macOS。许可证是 MIT。

```bash
npm install -g @cocos/cocos-cli
cocos --version
cocos create --project ./my-game --type 2d
```

- 官方 npm 包名是 `@cocos/cocos-cli`。不带 `@cocos/` 的 `cocos-cli` 是另一个包。
- `cocos create` 只写出工程骨架，不写场景。没有场景的工程构建会失败。从本仓库可用 `node skills/cocos-cli/scripts/new-project.mjs ./my-game --type 2d` 补场景。只做了全局 npm 安装时，构建前把引擎默认场景复制到 `assets/scene.scene`。路径见[快速开始](docs/zh/quick-start.md)。
- 构建完成不等于上架。原生平台还需要对应平台的 SDK。

## 给 AI Agent

从 [`skills/cocos-cli/SKILL.md`](skills/cocos-cli/SKILL.md) 开始。给 Agent 的目录是 [`llms.txt`](llms.txt)。用代码写 2D 游戏见 [`skills/cocos-2d-game/SKILL.md`](skills/cocos-2d-game/SKILL.md)。

```bash
cocos build --project ./my-game --platform web-mobile
cocos start-mcp-server --project ./my-game --port 9527
```

## ✨ 功能

- 🏗️ **项目管理**：创建、导入、构建 Cocos 项目
- 📦 **资源管理**：导入导出资源，批量处理
- ⚡ **构建系统**：多平台构建支持
- 🖥️ **模拟器预览**：从 CLI 构建并启动 Cocos 模拟器

## 📋 环境要求

- Node.js 22.17.0
- Git
- Visual Studio with C++ build tools (Windows 系统)
- Xcode (macOS 系统)

原生开发请参考 [原生开发环境搭建指南](https://docs.cocos.com/creator/3.8/manual/en/editor/publish/setup-native-development.html) 获取详细的搭建说明。

## 🛠️ 安装

### npm

```bash
npm install -g @cocos/cocos-cli
cocos --help
```

第一次 `create` 或 `build` 会下载它需要的 CLI 组件和引擎分包。

### 从源码开发

1. **克隆仓库**

   ```bash
   git clone <repository-url>
   cd cocos-cli
   ```

2. **安装依赖**

   ```bash
   npm install -g node-gyp
   COCOS_SKIP_POSTINSTALL_PREPARE=true npm install
   ```

3. **配置引擎，准备 CLI 并链接到全局**

   将已准备好的 Engine SDK 放到 `packages/engine`，或在 CLI 根目录被 Git 忽略的 `config.local.json` 中配置本机地址：

   ```json
   {
     "project": "D:/Demo/cocos/NewProject",
     "enginePath": "D:/Cocos/code/cocos-cli/packages/engine"
   }
   ```

   相对路径以 CLI 仓库根目录为基准，与启动命令的工作目录无关。不填 `enginePath` 时使用 `packages/engine`。已有 `project` 按原值保留。

   ```bash
   npm run setup:cli
   npm link
   ```

   开发引擎源码时，显式执行 `npm run fetch:engine`（仅缺少源码时）、`npm run install:engine`，然后用 `npm run setup:dev` 替代 `setup:cli`。自定义引擎自行管理源码，跳过 `fetch:engine`。

`npm install` / `npm ci` 默认保留旧的自动编译和工具准备行为。上述 SDK 安装示例使用 `COCOS_SKIP_POSTINSTALL_PREPARE=true` 显式跳过自动准备，之后按所选引擎执行 setup。`setup:cli` 使用准备好的引擎构建 CLI、下载开发工具；`setup:dev` 额外编译引擎源码。`npm run init` 默认保留开发分支和本地改动。`npm run init:update` 会将子仓库的改动分别保存到 Git stash，然后切换到 `repo.json` 指定的版本并重新构建。改动需手动恢复。CI 与更新规则见[环境配置说明](docs/dev/environment-setup.md)。

## 🚀 快速开始

查看 [快速开始指南](docs/zh/quick-start.md) 了解详细使用步骤。

运行时可用 `--engine-path "D:/engines/custom engine"` 指定引擎。CLI 依次使用命令行路径、项目的 `engineSdk.path`、CLI 根目录 `config.local.json` 的 `enginePath`、默认的 `packages/engine`。项目可用 `engineSdk.version` 校验所选引擎的版本。详见[环境配置说明](docs/dev/environment-setup.md)。

## 📚 基本命令

```bash
# 创建项目
cocos create --project ./my-project

# 构建项目
cocos build --project ./my-project --platform web-mobile

# 启动 MCP 服务器
cocos start-mcp-server --project ./my-project --port 9527

# 检查 CLI 和引擎是否齐全
cocos doctor --project ./my-project

# 显示帮助
cocos --help
```

详细命令说明请查看 [Commands 文档](docs/zh/commands.md)。

## Cocos 游戏开发 Agent

已配置引擎分包源时，`cocos agent install` 会通过所选 CLI 补齐缺少的基础分包，再核对项目引擎。需要提前准备 Web 构建分包时，可运行 `cocos engine install --project . --platform web-mobile`。运行 `cocos engine list --project .` 可查看本地分包状态，不会触发下载。

在已有游戏的仓库根目录执行以下命令，沿用 Cocos CLI 的 Node.js 22.17.0 或以上。Playwright 和 Chromium 只在 Web 自动试玩需要时准备。

```bash
cocos agent install
```

新电脑需要同时准备试玩浏览器时，使用 `cocos agent install --with-browser`。此选项复用现有 Playwright 和 Chrome。缺少组件时，使用现有 Node.js 和 npm 按需准备 Playwright 及 Chromium。

安装器将项目 Skill、规则、Hook 指引和按需读取的引擎知识作为 Markdown 放在 `docs/game-agent/cocos-game-development/`。已有 `.agents/skills/cocos-game-development/` 安装的项目沿用原布局。CLI 在 `static/game-tools/cocos-game-development/` 分发可执行工具，并单独安装到工程的 `tools/cocos-game-development/`。PinK 从 `.github/hooks/` 读取生成的 Hook 配置。

可以从其他目录用 `--project <路径>` 指定游戏。接入后在受信任的 PinK 工作区中描述游戏，也可从游戏根直接调用工具：

```bash
cocos tools engine-update check
cocos tools capabilities Node.addComponent --project . --kind api --exact
cocos tools check-assets
cocos tools playtest --serve
```

安装、SDK 检查和内置试玩使用同一选取顺序。安装命令传入 `--sdk <CLI 安装目录>` 时优先选用并登记该路径。之后优先使用项目显式登记的 CLI，其次使用 `COCOS_AGENT_SDK` 或 `COCOS_CLI_ROOT`，最后自动定位。分离的 Engine SDK 可用 `--engine-path <引擎目录>` 指定，也可由实际 CLI 根据项目的 `engineSdk.path` 或 `config.local.json` 定位。旧版随 CLI 提供的 `packages/engine` 也可以使用。

更换引擎后，主动运行 `cocos tools playtest` 可通过安装时使用的 CLI 分包源准备缺少的基础引擎组件。SDK 检查和回执核对不会安装基础引擎。旧版 Web 客户端可能内嵌 SDK 路径。只有脚本摘要、缺少安装清单时，安装器会在换绑前停止，保留原配置和本地修改，交由维护者核对来源后迁移。

用 `cocos --engine-path <引擎目录> tools playtest` 可以只为本次试玩选择引擎，保留项目原有绑定。普通请求会保留工程的引擎选择。宿主的 SDK、引擎或覆盖参数不匹配时，CLI 会在前台执行。托管试玩会自动构建，只有[独立键鼠射击门禁](static/game-agent/cocos-game-development/references/delivery-playtest.md)需要在 Web 构建时加 `--playtest-proof`，以核对预览文件、源码、SDK 和依赖。如指定 `--build-config`，即使文件在项目外，修改或删除它也会使记录失效。如 `engineInfo.typescript.path` 指向另一套引擎，导入和编译使用的两个引擎都会核对。升级后首次使用独立门禁需要重新构建。

开工时，Agent 会检查本机 CLI 自带的开发工具和 Markdown。没有变化时不增加提示。同一份更新只提醒一次。开发者明确同意后，Agent 执行回执中的 `cocos agent update --confirm <id>`，只写入发生变化的分发文件，保留本地修改和删除。关键运行时有冲突时，整批更新会在写入前停止。

旧版 Node 工程首次接入、暂缓后想重新查看，或切换 CLI 安装目录时，可让 Agent 运行 `cocos agent update`。此检查不下载 CLI，也不改变构建 SDK。手动迁移旧布局仍可用 `cocos agent install --upgrade`。

升级默认保留旧脚本和辅助文件。维护者确认已迁移调用方后，可显式运行 `cocos agent install --upgrade --cleanup-legacy` 清理原样保留的旧版分发文件。发现已知引用或本地修改时会保留相关文件，动态调用需由维护者核对。若旧 Python 试玩入口和新入口共用启动校验文件，安装器会在覆盖前停止并提示迁移。

安装器会启用项目 Hook，并保留已有的显式设置。试玩宿主需要 Node、Playwright 和 Chromium。运行 `cocos tools --help` 查看可用工具，运行 `cocos agent install --help` 查看安装选项。

共享运行时依赖与本地定制冲突时，升级会在写入前停止并列出冲突路径。显式升级可以恢复经原清单核实的换行转换，执行前仍严格校验客户端的原始字节。

开工 Hook 检查游戏实际使用的引擎和 CLI。版本有变化时，Agent 询问按本地版本学习、先同步指定 Git 上游再学习，还是暂缓。学习只复核受影响的主题，经验证的用法继续写入项目原有学习库。见[引擎增量学习流程](static/game-agent/cocos-game-development/references/updates.md)。

各入口、执行文件、Markdown 专题和回归测试见[实现与逐文件说明](docs/zh/cocos-game-tools.md)。

## 🖥️ 模拟器预览

模拟器构建不在 `npm run build` 内 —— `npm run release` 会自动构建，也可以单独构建：

```bash
# 构建模拟器 native 可执行程序 + runtime 产物
npm run build:simulator

# 只构建 native 可执行程序
npm run build:simulator:native

# 只构建 runtime 产物
npm run build:simulator:runtime
```

CLI 仅保留模拟器编译、产物查询与构建事件；预览和会话 API 已抽离到私有编辑器包。对外接口在 `src/lib/simulator/simulator.ts`（类型声明生成在 `packages/cocos-cli-types/simulator.d.ts`）。简介见 [docs/zh/simulator.md](docs/zh/simulator.md)。

## 🛠️ 开发

### 开发模式

```bash
# 构建项目
npm run build

# 链接到全局
npm link

# 测试命令
cocos --help
```

### 故障排除

1. **命令找不到**

   ```bash
   npm list -g --depth=0
   npm unlink -g cocos-cli
   npm link
   ```

2. **编译错误**

   ```bash
   npm run build:clear
   npm run build
   ```

3. **调试模式**

   ```bash
   cocos --debug build --project ./my-project
   ```

## 🔧 开发工具

```bash
# 下载开发工具
npm run download-tools

# 更新仓库依赖
npm run update:repos
```

## 🧪 测试

### 浏览器试玩回归

在 CLI 仓库根运行 `npm run test:playtest`，用真实浏览器串行测试托管试玩和独立门禁。命令优先复用现有工具，缺少 Playwright 或 Chromium 时在用户缓存中按需准备。可用 `PLAYWRIGHT_MODULE` 和 `CHROME_PATH` 指定已有安装。环境准备失败会返回非零退出码。普通 PR 工作流不自动执行这组浏览器测试。

### 单元测试

```bash
# 运行所有单元测试
npm test

# 运行 asset-db workspace 测试
npm run test:asset-db

# 监听模式运行测试
npm run test:watch

# 生成覆盖率报告
npm run test:coverage

# 静默运行测试
npm run test:quiet
```

### E2E 测试

```bash
# 运行 E2E 测试
npm run test:e2e

# 调试模式运行 E2E 测试（保留测试项目）
npm run test:e2e:debug

# 检查 E2E 测试覆盖率
npm run check:e2e-coverage

# 生成 E2E 覆盖率 HTML 报告
npm run check:e2e-coverage:report
```

### 运行所有测试

```bash
# 运行所有测试（单元 + E2E）
npm run test:all
```

查看更多测试详情：

- [单元测试文档](tests/README.md)
- [E2E 测试文档](e2e/README.md)

## 📖 文档

- [快速开始指南](docs/zh/quick-start.md)
- [工具下载指南](docs/zh/download-tools.md)
- [Commands 文档](docs/zh/commands.md)
- [构建平台适配包开发指南](docs/zh/build-platform.md)

## 🤝 贡献代码

我们欢迎贡献！请查看我们的[贡献指南](CONTRIBUTING.md)开始参与。

该指南涵盖：

- 开发工作流和项目构建
- 运行和编写测试
- 代码风格和格式化
- 调试技巧
- 提交 Pull Request

## 📄 许可证

MIT License - 查看 [LICENSE](LICENSE) 文件了解详情。
