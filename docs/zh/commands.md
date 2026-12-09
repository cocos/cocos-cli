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

启动预览服务，在浏览器里运行项目。服务启动后打印 `Preview URL`，然后一直运行，直到被停止；它不会替你打开浏览器。

```bash
cocos start-preview-server --project <project-path> [options]
```

- `-j, --project <path>` - 必需。Cocos 项目路径
- `-p, --port <number>` - 监听的端口，默认 `7456`。这个端口被占用时用下一个空闲的端口，以打印出来的地址为准

```bash
cocos start-preview-server --project /path/to/project
cocos start-preview-server --project /path/to/project --port 8080
```

使用时要知道的：

- **改动怎么生效**：改完脚本、图片或场景后刷新页面。服务在每次打开页面时把 `assets/` 里的改动导入，有脚本改动时等脚本编译完再返回页面。服务不监听文件，页面不会自己刷新。
- **预览哪个场景**：默认是项目设置里的启动场景，没有设置时是项目里的第一个场景。在地址后面加 `?scene=<uuid 或 db:// 地址>` 可以指定。
- **怎么停止**：在运行它的终端里按 Ctrl+C，或者在另一个终端执行 `cocos stop-preview-server`。向进程发 SIGTERM、SIGHUP 也会正常停止。停止超过 20 秒没有完成时强制退出；再按一次 Ctrl+C 立即退出。
- **和构建出来的差别**：预览不显示引擎的启动画面。预览用的是包含全部引擎模块、没有压缩的引擎，不按项目的模块配置裁剪；要在浏览器里调试引擎源码，先执行 `cocos engine install browser-engine-maps` 下载它的 source map。
- **一个项目一个预览服务**：同一个项目已经有预览服务在运行时，再次启动会失败，并打印正在运行的那个服务的地址和进程号。预览服务和 MCP 服务可以同时对同一个项目运行。
- **运行记录**：服务的地址和进程号记在 `<项目>/temp/.cocos-cli-backend/preview-server.json`，停止时删除。进程被强制杀掉后留下的记录，下次启动时会被忽略。

### `cocos stop-preview-server`

停止 `start-preview-server` 为一个项目启动的预览服务。没有预览服务在运行时，命令照常成功退出。

```bash
cocos stop-preview-server --project <project-path>
```

- `-j, --project <path>` - 必需。Cocos 项目路径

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

**合作平台**（目前是 `openpaas`）：按组件下载的 CLI 在构建、生成、运行、上传、发布这类平台之前，会带着 `cocos login` 的登录身份向服务器查询这个账号能不能构建它，通过后才下载平台包。

- 查询带的合作方标识取自环境变量 `COCOS_PARTNER`，由合作方提供给用户。没设置时传空，服务器会拒绝，构建失败并提示设置这个变量。
- 没登录或登录过期时提示运行 `cocos login`。
- 账号没有开通这个平台时构建失败，并删掉本机不在开通名单里的合作平台包。网络或服务异常时构建失败，但不删包。

```bash
export COCOS_PARTNER=<合作方标识>
cocos login
cocos build --project /path/to/project --platform openpaas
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

MCP 服务没有预览功能，预览用 `start-preview-server`。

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

- `-j, --project <path>` - 使用这个项目选中的引擎
- `--json` - （`list`）输出一份 JSON
- `-p, --platform <platform...>` - （`install`）安装构建这些平台要用的分包
- `--all` - （`install`）安装下载源为本机提供的全部分包

```bash
cocos engine list
cocos engine install -p android web-mobile
cocos engine install browser-engine-maps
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

安装一个组件时，它依赖的组件会一起装上。下载源通过环境变量 `COCOS_CLI_REGISTRY` 配置，组件装在 `~/.cocos/cli` 下，可以用 `COCOS_CLI_STORE` 改到别处。组件的划分和打包见 [SDK 打包说明](../dev/sdk-packaging.md)。

## 全局选项

所有命令都支持以下全局选项：

- `--config <path>` - 指定配置文件路径
- `--engine-path <path>` - 指定 Engine SDK，优先于项目配置和本机默认值
- `--debug` - 启用调试模式
- `--no-interactive` - 禁用交互模式（用于 CI，默认启用交互模式）
- `-V, --version` - 输出版本号
