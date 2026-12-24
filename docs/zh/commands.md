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
- `--scene-worker <auto|eager|lazy>` - 场景 Worker 进程的启动方式 (默认: `auto`；环境变量: `COCOS_SCENE_WORKER`)
  - `auto` - 文本格式项目 (`sceneFormat: "text"`) 且未与编辑器共享场景时按需启动，其余情况随服务器启动
  - `eager` - 始终随服务器启动并保持运行
  - `lazy` - 始终在第一次需要场景的调用时启动，空闲后停止
- `--scene-idle-ms <ms>` - 按需启动的场景 Worker 空闲多久后停止；`0` 表示不停止 (默认: 180000；最大: 2147483647；环境变量: `COCOS_SCENE_IDLE_MS`)

按需启动的 Worker 只在不会丢失任何内容时停止：没有未保存修改、没有撤销历史、编辑器内没有正在进行的操作，也没有已连接的编辑器客户端。停止前打开的场景会在下一次需要它的调用时重新打开。设置 `COCOS_SCENE_WORKER_EVENT_LOG=<文件>` 可记录每次 Worker 启动与退出。

**示例:**

```bash
cocos start-mcp-server --project /path/to/project --port 3000
cocos start-mcp-server --project /path/to/project --scene-worker eager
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
