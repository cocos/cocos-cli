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

- `-p, --port <number>` - MCP 服务器端口号 (默认: 9527)

**示例:**

```bash
cocos start-mcp-server --project /path/to/project --port 9527
```

### `cocos engine`

查看或提前下载引擎分包。平时不需要执行：打开工程、构建某个平台时，缺的分包会自动下载。给使用时不能联网的机器提前装好用。只对由分包装出来的引擎目录有效；源码目录和整份 Engine SDK 不会被下载内容。

**用法:**

```bash
cocos engine list [options]
cocos engine install [parts...] [options]
```

**可选参数:**

- `-j, --project <path>` - 使用这个项目选中的引擎。只读取工程里的引擎设置，不会打开、迁移或锁定工程
- `--json` - （`list`）输出一份 JSON
- `-p, --platform <platform...>` - （`install`）安装构建这些平台要用的分包
- `--all` - （`install`）安装下载源为本机提供的全部分包

**示例:**

```bash
cocos engine list
cocos engine install -p android web-mobile
cocos engine install browser-engine
```

下载源通过环境变量 `COCOS_ENGINE_REGISTRY` 或 `config.local.json` 的 `engineRegistry` 配置。

## 全局选项

所有命令都支持以下全局选项：

- `--config <path>` - 指定配置文件路径
- `--debug` - 启用调试模式
- `--no-interactive` - 禁用交互模式（用于 CI，默认启用交互模式）
