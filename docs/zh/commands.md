# Cocos CLI 命令

`cocos --help` 列出全部命令，`cocos <命令> --help` 列出一个命令的参数。下面的内容以这两者为准。

| 命令 | 用途 |
| --- | --- |
| [`create`](#cocos-create) | 创建项目 |
| [`start-preview-server`](#cocos-start-preview-server) / [`stop-preview-server`](#cocos-stop-preview-server) | 启动、停止预览服务，在浏览器里运行项目 |
| [`build`](#cocos-build) | 构建项目 |
| [`make`](#cocos-make) / [`run`](#cocos-run) | 编译、运行构建出来的工程 |
| [`upload`](#cocos-upload) / [`publish`](#cocos-publish) | 上传、发布构建出来的包 |
| [`start-mcp-server`](#cocos-start-mcp-server) | 启动 MCP 服务 |
| [`doctor`](#cocos-doctor) | 检查 CLI 和引擎是否齐全 |
| [`engine`](#cocos-engine) | 查看或提前下载引擎分包 |
| [`component`](#cocos-component) | 查看或提前下载 CLI 组件 |

## 可用命令

### `cocos create`

创建一个新的 Cocos 项目。

```bash
cocos create --project <target-path> [options]
```

- `-j, --project <path>` - 必需。目标项目目录，项目创建在这个路径
- `-t, --type <type>` - 项目类型，`2d` 或 `3d`，默认 `3d`

```bash
cocos create --project /path/to/MyGame --type 3d
cocos create --project ./My2dGame --type 2d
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

构建 Cocos 项目。

```bash
cocos build --project <project-path> --platform <platform> [options]
```

- `-j, --project <path>` - 必需。Cocos 项目路径
- `-p, --platform <platform>` - 必需。目标平台，如 `web-desktop`、`web-mobile`、`android`、`ios`
- `-c, --build-config <path>` - 构建配置文件路径
- `--ndkPath <path>` - Android NDK 路径（Android 平台）
- `--sdkPath <path>` - Android SDK 路径（Android 平台）

```bash
cocos build --project /path/to/project --platform web-mobile
cocos build --project /path/to/project --platform android --build-config ./build-config.json
```

### `cocos make`

编译构建出来的原生工程。

```bash
cocos make --platform <platform> --dest <path>
```

- `-p, --platform <platform>` - 必需。目标平台，如 `windows`、`android`、`ios`
- `-d, --dest <path>` - 必需。构建出来的工程所在的路径

### `cocos run`

运行构建出来的工程。

```bash
cocos run --platform <platform> --dest <path>
```

- `-p, --platform <platform>` - 必需。目标平台
- `-d, --dest <path>` - 必需。构建出来的工程所在的路径

### `cocos upload`

上传构建出来的包。

```bash
cocos upload --platform <platform> --dest <path> [options]
```

- `-p, --platform <platform>` - 必需。目标平台
- `-d, --dest <path>` - 必需。构建出来的工程所在的路径
- `--access-token <token>` - 目标平台上传接口使用的访问令牌

### `cocos publish`

发布之前上传的包。

```bash
cocos publish --platform <platform> --dest <path>
```

- `-p, --platform <platform>` - 必需。目标平台
- `-d, --dest <path>` - 必需。构建出来的工程所在的路径

### `cocos start-mcp-server`

启动 MCP (Model Context Protocol) 服务，服务地址是 `http://localhost:<端口>/mcp`。

```bash
cocos start-mcp-server --project <project-path> [options]
```

- `-j, --project <path>` - 必需。Cocos 项目路径
- `-p, --port <number>` - MCP 服务的端口，默认 `9527`
- `--scene-session-file <path>` - 把共享场景会话的连接信息写到这个文件，给单独的编辑器进程使用
- `--scene-session-origin <origin>` - 允许这个来源的编辑器 WebView 连接共享场景会话

```bash
cocos start-mcp-server --project /path/to/project --port 9527
```

### `cocos doctor`

检查 CLI 和引擎的版本、必需的文件是否齐全，不加载引擎。

```bash
cocos doctor [options]
```

- `-j, --project <path>` - 读取这个项目的引擎配置和上一次初始化的记录
- `--json` - 输出一份 JSON，给脚本使用

### `cocos engine`

查看或提前下载引擎分包。平时不需要执行：打开工程、构建某个平台时，缺的分包会自动下载。给使用时不能联网的机器提前装好用。只对由分包装出来的引擎目录有效；源码目录和整份 Engine SDK 不会被下载内容。

```bash
cocos engine list [options]
cocos engine install [parts...] [options]
```

**可选参数:**

- `-j, --project <path>` - 使用这个项目选中的引擎。只读取工程里的引擎设置，不会打开、迁移或锁定工程
- `--json` - （`list`）输出一份 JSON
- `-p, --platform <platform...>` - （`install`）安装构建这些平台要用的分包
- `--all` - （`install`）安装下载源为本机提供的全部分包

```bash
cocos engine list
cocos engine install -p android web-mobile
cocos engine install browser-engine
```

下载源通过环境变量 `COCOS_ENGINE_REGISTRY` 或 `config.local.json` 的 `engineRegistry` 配置。

### `cocos component`

查看或提前下载 CLI 组件。只在用 npm 安装命令入口的方式下有用：这种方式下 npm 只装命令清单，其余代码分成组件，第一次执行某个命令时自动下载它需要的组件。平时不需要执行这个命令，给使用时不能联网的机器提前装好用。从源码目录或整包 CLI SDK 运行时，CLI 本来就是完整的，这个命令只会提示不需要下载。

```bash
cocos component list [options]
cocos component install [components...] [options]
```

- `--json` - （`list`）输出一份 JSON
- `-p, --platform <platform...>` - （`install`）安装构建这些平台要用的组件
- `--all` - （`install`）安装下载源为本机提供的全部组件

```bash
cocos component list
cocos component install preview
cocos component install -p web-mobile android
```

安装一个组件时，它依赖的组件会一起装上。下载源通过环境变量 `COCOS_CLI_REGISTRY` 配置，没有设置时用入口包自带的地址，或上次安装时记下的地址。组件装在 `~/.cocos/cli` 下，可以用 `COCOS_CLI_STORE` 改到别处。`-p` 里有下载源不提供的平台时命令报错退出，不安装任何组件。另一个进程正在往同一个目录安装时会等它装完，最多等 60 分钟，可以用 `COCOS_CLI_LOCK_TIMEOUT_MS`（毫秒）调整。组件的划分和打包见 [SDK 打包说明](../dev/sdk-packaging.md)。

## 全局选项

所有命令都支持以下全局选项：

- `--config <path>` - 指定配置文件路径
- `--engine-path <path>` - 指定 Engine SDK，优先于项目配置和本机默认值
- `--debug` - 启用调试模式
- `--no-interactive` - 禁用交互模式（用于 CI，默认启用交互模式）
- `-V, --version` - 输出版本号
