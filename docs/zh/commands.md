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

每次上传一个已构建的目录。目标平台需安装提供上传阶段的插件，命令不会自动提审或发布。

```bash
cocos upload --platform wechatgame --dest build/wechatgame --upload-version 1.0.0 --upload-private-key-path /secrets/wx.key --upload-robot 2
cocos upload --platform bytedance-mini-game --dest build/bytedance-mini-game --upload-version 1.0.0 --upload-channel 1 --upload-desc "测试"
cocos upload --platform alipay-mini-game --dest build/alipay-mini-game --upload-app-id "$ALIPAY_APP_ID" --upload-identity-key-path /secrets/alipay.json
cocos upload --platform huawei-quick-game --dest build/huawei-quick-game --upload-app-id "$HUAWEI_APP_ID" --upload-credentials-path /secrets/agc.json --upload-chinese-mainland-flag 0
cocos upload --platform taobao-mini-game --dest build/taobao-mini-game --upload-app-id "$TAOBAO_APP_ID" --upload-version 1.0.0 --upload-access-token "$TAOBAO_ACCESS_TOKEN"
```

- 微信机器人编号为 1–30，插件默认 1。旧参数 `--desc` 和 `--private-key-path` 仍可用，与新参数值冲突时会报错。
- 抖音版本号由三段非负整数组成，通道可选 1–24。可复用登录态，或同时提供 `--upload-email` 和 `--upload-password`。进程列表可能显示命令行凭据，避免在 CI 中回显。
- 支付宝可省略版本号，由工具分配。华为分发标记只能是 0 或 1。
- 淘宝需要 AppID、三段数字版本号和该游戏的 CLI Token。插件为每次上传创建独立的临时配置，结束后清理，不读取或覆盖全局 Token。请在 CI 中关闭命令回显。
- 使用令牌的平台可传 `--upload-access-token`，优先于 `--access-token`。API 仍将令牌作为第三个参数，第四个参数为上传选项。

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
