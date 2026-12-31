# Cocos CLI 命令

`cocos --help` 列出全部命令，`cocos <命令> --help` 列出一个命令的参数。下面的内容以这两者为准。

| 命令 | 用途 |
| --- | --- |
| [`create`](#cocos-create) | 创建项目 |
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
- `--scene-worker <auto|eager|lazy>` - 场景 Worker 进程的启动方式 (默认: `auto`；环境变量: `COCOS_SCENE_WORKER`)
  - `auto` - 文本格式项目 (`sceneFormat: "text"`) 且未与编辑器共享场景时按需启动，其余情况随服务器启动
  - `eager` - 始终随服务器启动并保持运行
  - `lazy` - 始终在第一次需要场景的调用时启动，空闲后停止
- `--scene-idle-ms <ms>` - 按需启动的场景 Worker 空闲多久后停止；`0` 表示不停止 (默认: 180000；最大: 2147483647；环境变量: `COCOS_SCENE_IDLE_MS`)

按需启动的 Worker 只在不会丢失任何内容时停止：没有未保存修改、没有撤销历史、编辑器内没有正在进行的操作，也没有已连接的编辑器客户端。停止前打开的场景会在下一次需要它的调用时重新打开。设置 `COCOS_SCENE_WORKER_EVENT_LOG=<文件>` 可记录每次 Worker 启动与退出。

```bash
cocos start-mcp-server --project /path/to/project --port 9527
cocos start-mcp-server --project /path/to/project --scene-worker eager
```

### `cocos doctor`

检查 CLI 和引擎的版本、必需的文件是否齐全，不加载引擎。

```bash
cocos doctor [options]
```

- `-j, --project <path>` - 读取这个项目的引擎配置和上一次初始化的记录
- `--json` - 输出一份 JSON，给脚本使用

没有指定引擎目录、默认引擎也还没装时，`doctor` 退出码为 0，并说明引擎会在第一次打开工程时下载。这一步不下载引擎。指定了却不存在的引擎路径仍然失败。

已下载的引擎如果比下载源的默认版本旧，会继续使用已装的版本。`doctor`、`engine list` 和打开工程的命令会提示下载源的默认版本更新。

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

没有人指定引擎目录、默认引擎也还没装时：已经配置了下载源，`engine list` 退出 0，并说明第一次打开工程时会下载引擎。它自己不下载。没有下载源，或者点名的引擎路径不存在时，`engine list` 仍然失败。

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

安装一个组件时，它依赖的组件会一起装上。下载源通过环境变量 `COCOS_CLI_REGISTRY` 配置，没有设置时用入口包自带的地址，或上次安装时记下的地址。组件装在 `~/.cocos/cli` 下，可以用 `COCOS_CLI_STORE` 改到别处。每个 CLI 版本一个目录；升级后只下载内容变了的组件，其余用本机缓存的压缩包，并且只保留正在用的版本和之前最近用过的一个。`-p` 里有下载源不提供的平台时命令报错退出，不安装任何组件。另一个进程正在往同一个目录安装时会等它装完，最多等 60 分钟，可以用 `COCOS_CLI_LOCK_TIMEOUT_MS`（毫秒）调整。组件的划分和打包见 [SDK 打包说明](../dev/sdk-packaging.md)。

## 全局选项

所有命令都支持以下全局选项：

- `--config <path>` - 指定配置文件路径
- `--engine-path <path>` - 指定 Engine SDK，优先于项目配置和本机默认值
- `--debug` - 启用调试模式
- `--no-interactive` - 禁用交互模式（用于 CI，默认启用交互模式）
- `-V, --version` - 输出版本号
