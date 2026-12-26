# 🚀 快速开始指南

本指南将帮助您快速上手 Cocos CLI，从安装到基本使用。

## 🛠️ 安装

### 1. 📋 环境要求

- Node.js 22.17.0 或更高版本

### 2. 用 npm 安装

```bash
npm install -g @cocos/cocos-cli
cocos --version
```

官方包名是 `@cocos/cocos-cli`。`cocos create` 不写场景。从本仓库运行 skill 脚本补上场景：

```bash
node skills/cocos-cli/scripts/new-project.mjs ./my-game --type 2d
cocos build --project ./my-game --platform web-mobile
```

如果只做了全局 npm 安装：先 `create`，再用 `cocos doctor --project ./my-game --json` 读出 `engine.path`，把 `<engine.path>/editor/assets/default_file_content/scene/2d.scene` 复制到 `./my-game/assets/scene.scene`，然后构建。

### 3. 从源码开发

源码检出需要 Git。

```bash
# 克隆仓库
git clone <repository-url>
cd cocos-cli

# 安装依赖
COCOS_SKIP_POSTINSTALL_PREPARE=true npm install

# 将已准备好的 Engine SDK 放入 packages/engine，或在 CLI 根目录
# config.local.json 中配置 enginePath；相对路径以该根目录为基准
npm run setup:cli

# 链接到全局
npm link
```

开发引擎源码时，在缺少源码的情况下显式运行 `npm run fetch:engine`，再运行 `npm run install:engine`，用 `npm run setup:dev` 替代 `setup:cli`。自定义引擎跳过下载。默认安装保留自动编译；SDK 示例通过 COCOS_SKIP_POSTINSTALL_PREPARE=true 显式跳过自动准备，本机默认地址与 CI 配置见[环境配置说明](../dev/environment-setup.md)。

### 4. ✅ 验证安装

```bash
# 检查命令是否可用
cocos --help
cocos --version
```

## 📚 基本使用

### 🏗️ 创建项目

```bash
# 创建新的 Cocos 项目
cocos create --project ./my-game

# 指定项目类型（默认：3d）
cocos create --project ./my-game --type 2d
```

### ⚡ 构建项目

```bash
# 构建到 Web 移动平台
cocos build --project ./my-game --platform web-mobile

# 调试模式构建
cocos build --project ./my-game --platform web-mobile --debug
```

## 🔌 MCP 服务器

启动 MCP 服务器以支持 AI 工具集成：

```bash
# 启动 MCP 服务器
cocos start-mcp-server --project ./my-game --port 9527
```

## ⚙️ 常用选项

### 🚫 非交互模式

在 CI 环境或自动化脚本中使用：

```bash
cocos --no-interactive build --project ./my-game
```

### 🐛 调试模式

获取详细的执行信息：

```bash
cocos --debug build --project ./my-game
```

构建心跳每 10 秒更新面板进度，默认不追加重复的 `Still running: ...` 日志。
排查长时间无新进度的构建时，可在启动进程前设置环境变量 `COCOS_BUILD_HEARTBEAT_LOG=true`，
并启用上述调试模式以查看心跳日志。心跳只表示进程仍能发送更新，不代表实际构建进度。

## 🔧 故障排除

### ❌ 命令找不到

```bash
# 检查全局链接
npm list -g --depth=0

# 重新链接
npm unlink -g cocos-cli
npm link
```

### ❌ Permission Denied (macOS / Linux)

`npm link` 后运行 `cocos` 提示权限不足：

```bash
npm run chmod
```

### ⚠️ 构建错误

```bash
# 清理并重新构建
npm run build:clear
npm run build
```

### 📁 项目路径问题

- 使用绝对路径
- 确保项目目录存在且可访问
- 检查项目是否包含必要的配置文件

## 🎯 下一步

- 查看 [Commands 文档](src/commands/readme.md) 了解所有可用命令
- 阅读 [API 文档](docs/core/ConstantOptions-zh.md) 了解配置选项
- 查看 [工具下载指南](docs/download-tools.md) 了解开发工具

## ❓ 获取帮助

```bash
# 显示帮助信息
cocos --help

# 显示特定命令的帮助
cocos build --help
cocos create --help
```
