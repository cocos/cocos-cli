# Cocos CLI 命令

本目录包含 Cocos CLI 的所有命令实现。

## 可用命令

### `cocos create`

创建一个新的 Cocos 项目

**用法:**

```bash
cocos create --path <target-path> [options]
```

**必需参数:**

- `--path <path>` - 目标项目目录（将创建到该路径）

**可选参数:**

- `-t, --type <type>` - 项目类型 (`2d` 或 `3d`，默认: `3d`)

**示例:**

```bash
cocos create --path /path/to/MyGame --type 3d
cocos create --path ./My2dGame --type 2d
```

### `cocos start-preview-server`

启动预览服务，在浏览器里运行项目。准备好后打印 `Preview URL`，之后一直运行到被停止。它不会替你打开浏览器。

**用法:**

```bash
cocos start-preview-server --project <project-path> [options]
```

**必需参数:**

- `-j, --project <path>` - Cocos 项目路径

**可选参数:**

- `-p, --port <number>` - 监听的端口（默认: `7456`）。端口被占用时会改用下一个空闲端口，以打印出来的地址为准

**示例:**

```bash
cocos start-preview-server --project /path/to/project
cocos start-preview-server --project /path/to/project --port 8080
```

**说明:**

- 改完脚本、图片或场景后刷新页面。服务在每次打开页面时把 `assets/` 里的改动导入，有脚本改动时等脚本编译完再返回页面。服务不监听文件，页面不会自己刷新。
- 页面运行项目设置里的启动场景，没有设置时运行项目里的第一个场景。在地址后面加 `?scene=<uuid 或 db:// 地址>` 可以指定。
- 按 Ctrl+C 停止，或者在另一个终端执行 `cocos stop-preview-server`。向进程发 SIGTERM、SIGHUP 也会正常停止。停止超过 20 秒没有完成时强制退出。
- 和构建出来的不同：预览不显示引擎的启动画面，用的是包含全部引擎模块、没有压缩的引擎。
- 一个项目只能有一个预览服务；再启动一个会打印正在运行的那个的地址和进程号。预览服务和 MCP 服务可以同时对同一个项目运行。

### `cocos stop-preview-server`

停止 `start-preview-server` 为一个项目启动的预览服务。没有预览服务在运行时，命令照常成功退出。

**用法:**

```bash
cocos stop-preview-server --project <project-path>
```

**必需参数:**

- `-j, --project <path>` - Cocos 项目路径

### `cocos build`

构建 Cocos 项目

**用法:**

```bash
cocos build --project <project-path> [options]
```

**必需参数:**

- `--project <path>` - Cocos 项目路径

**可选参数:**

- `-p, --platform <platform>` - 目标平台 (web-desktop, web-mobile, android, ios, 等)
- `--config <path>` - 指定配置文件路径
- `--log-dest <path>` - 指定日志文件路径
- `--skip-check` - 跳过选项验证
- `--stage <stage>` - 构建阶段 (compile, bundle, 等)

**示例:**

```bash
cocos build --project /path/to/project --platform web-mobile
```

### `cocos start-mcp-server`

启动 MCP (Model Context Protocol) 服务器

**用法:**

```bash
cocos start-mcp-server --project <project-path> [options]
```

**必需参数:**

- `--project <path>` - Cocos 项目路径

**可选参数:**

- `-p, --port <number>` - MCP 服务器端口号 (默认: 3000)

**示例:**

```bash
cocos start-mcp-server --project /path/to/project --port 3000
```

### `cocos wizard`

启动交互式向导

**用法:**

```bash
cocos wizard
```

**描述:**
启动交互式向导，引导你完成项目设置和操作。提供友好的用户界面来执行各种 CLI 操作。

**功能:**

- 🏗️ 构建项目向导
- 🚀 启动 MCP 服务器向导
- ❓ 帮助信息查看

**示例:**

```bash
cocos wizard
```

### `cocos simulator`

构建并启动模拟器预览（对齐编辑器 simulator preview）

**用法:**

```bash
cocos simulator --project <project-path> [options]
```

**必需参数:**

- `-j, --project <path>` - Cocos 项目路径（也可通过 `config.local.json` 的 `project` 字段提供）

**可选参数:**

- `-p, --port <number>` - preview server 端口号 (默认: 9527)
- `-s, --scene <sceneUrlOrUuid>` - 启动场景（uuid 或 `db://` url，默认使用项目启动场景）
- `-e, --engine-path <path>` - Cocos 引擎路径（默认使用内置引擎）
- `--build` - 启动前先构建 native 可执行程序 + runtime 产物
- `--resolution <WxH>` - 模拟器窗口分辨率，如 `960x640`
- `--landscape` - 以横屏启动
- `--show-console` - 显示模拟器控制台窗口

**示例:**

```bash
cocos simulator --project /path/to/project
cocos simulator --project /path/to/project --build --scene db://assets/main.scene
cocos simulator --project /path/to/project --resolution 1280x720 --landscape
```

## 全局选项

所有命令都支持以下全局选项：

- `--config <path>` - 指定配置文件路径
- `--debug` - 启用调试模式
- `--no-interactive` - 禁用交互模式（用于 CI，默认启用交互模式）
