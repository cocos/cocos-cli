# 🎮 Cocos CLI

[![Node.js](https://img.shields.io/badge/Node.js-22.17.0-green.svg)](https://nodejs.org/)
[![Cocos Engine](https://img.shields.io/badge/Cocos-Engine-orange.svg)](https://github.com/cocos/cocos4)
[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![cli logo](./static/image.png)
> 🚀 专为 Cocos Engine 开发设计的强大命令行界面工具

## ✨ 功能

- 🏗️ **项目管理**：创建、导入、构建 Cocos 项目
- 📦 **资源管理**：导入导出资源，批量处理
- ⚡ **构建系统**：多平台构建支持
- 🖥️ **模拟器预览**：从 CLI 构建并启动 Cocos 模拟器
- 🎨 **交互式界面**：向导式操作流程

## 📋 环境要求

- Node.js 22.17.0
- Git
- Visual Studio with C++ build tools (Windows 系统)
- Xcode (macOS 系统)

原生开发请参考 [原生开发环境搭建指南](https://docs.cocos.com/creator/3.8/manual/en/editor/publish/setup-native-development.html) 获取详细的搭建说明。

## 🛠️ 安装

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

`npm install` / `npm ci` 默认保留旧的自动编译和工具准备行为。上述 SDK 安装示例使用 `COCOS_SKIP_POSTINSTALL_PREPARE=true` 显式跳过自动准备，之后按所选引擎执行 setup。`setup:cli` 使用准备好的引擎构建 CLI、下载开发工具；`setup:dev` 额外编译引擎源码。`npm run init` 保留为 `setup:cli` 的兼容入口。CI 与更新规则见[环境配置说明](docs/dev/environment-setup.md)。

## 🚀 快速开始

查看 [快速开始指南](docs/zh/quick-start.md) 了解详细使用步骤。

运行时可用 `--engine-path "D:/engines/custom engine"` 覆盖引擎；优先级为命令行 > 项目 `settings/cocos.config.json` 的 `engineSdk.path` > 本机 `config.local.json.enginePath` > 默认 `packages/engine`。项目可以用 `engineSdk.version` / `revision` 锁定精确身份，详见[环境配置说明](docs/dev/environment-setup.md)。

## 📚 基本命令

```bash
# 创建项目
cocos create --project ./my-project

# 构建项目
cocos build --project ./my-project --platform web-mobile

# 导入项目
cocos import --project ./my-project

# 显示项目信息
cocos info --project ./my-project

# 启动 MCP 服务器
cocos start-mcp-server --project ./my-project --port 9527

# 交互式向导
cocos wizard

# 显示帮助
cocos --help
```

详细命令说明请查看 [Commands 文档](docs/zh/commands.md)。

## Cocos 游戏开发 Agent

在已有游戏的仓库根目录执行以下命令，开发机需要 Python 3.9 或以上。

```bash
cocos agent install
```

新电脑需要同时准备试玩浏览器时，使用 `cocos agent install --with-browser`。此选项会复用现有工具，缺少时使用 Node.js 20 或以上和 npm 准备 Playwright 1.62.1 与 Chromium。

团队也可以将本分发包的 `static/game-agent/` 目录提交到游戏仓库的 `docs/game-agent/`。克隆游戏后，在游戏根执行 `python3 -B docs/game-agent/setup.py . --with-browser` 即可导入同一套 Agent。

CLI 随包提供项目指令、按需读取的引擎知识、PinK Hook 和 Web 试玩客户端。接入后在 PinK 描述游戏，Agent 会按当前引擎核对能力、实现玩法，并通过浏览器操作验证。可以从其他目录用 `--project <路径>` 指定游戏。

安装器会查找项目已绑定或声明的 CLI，也可用 `--sdk <CLI 安装目录>` 指定。使用分离的 Engine SDK 时，读取项目的 `engineSdk.path` 或 CLI 的 `config.local.json`。使用 `--engine-path <引擎目录>` 显式指定引擎。旧版随 CLI 提供的 `packages/engine` 也可以使用。

安装器会启用项目 Hook，并保留已有的显式设置。要实际试玩，在受信任的 PinK 工作区打开工程，从游戏目录执行 `python3 -I -B bench-preview.py --serve` 启动宿主。宿主需要 Node、Playwright 和 Chromium。`cocos agent install --help` 列出本机工具路径选项，`cocos agent install --upgrade` 用于更新分发内容并保留开发者的本地修改。

维护 CLI 分发包时执行 `python3 workflow/sync-game-agent.py <cocos4 仓库路径>`，追加 `--check` 可检查仓库副本是否一致。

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
