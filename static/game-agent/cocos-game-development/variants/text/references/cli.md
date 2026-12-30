# 文本工程的 CLI 和 MCP

## 连接正在编辑的项目

`PROJECT` 为游戏根，`SDK` 为实际运行的 CLI 安装根。已有工程先核对 `package.json`、`assets/` 和 `settings/`。只有新建工程才运行以下命令，2D 项目把 `3d` 换为 `2d`。

```sh
cocos create --scene-format text --project "$PROJECT" --type 3d
```

新工程包含 `assets/Main.tscene`。先查 `settings/cocos.config.json`，再查 `settings/v2/packages/project.json`，取首个有效的 `sceneFormat` 或 `project.sceneFormat`。本指引适用于 `text`。

1. 核对项目引擎版本。源码版按 CLI 仓库的 `.nvmrc` 选择 Node，用 `node --version` 确认，入口为 `node "$CLI_ROOT/dist/cli.js"`。检查实际入口的 `--version`、`--help` 和目标子命令的 `--help`。
2. 复用 PinK 发布的项目 MCP 地址。有项目后端 SDK 时用 `discoverProjectBackend(project)` 验证存活，取就绪描述符的 `mcpUrl`。控制端点 `url` 和场景命令端点 `sceneSession.url` 各有用途。残留的 `owner.json` 不能证明后端在线，勿输出会话凭据。
3. 确认没有其他写者后才独立执行 `cocos start-mcp-server --project "$PROJECT" --port 9527`。端口冲突先查占用进程及所属项目，确认服务只监听回环地址。用 Streamable HTTP 连接启动输出中的完整 `MCP_URL`（含 `/mcp`），握手并从 `tools/list` 核对工具名和 `inputSchema`。
4. 读取 `structuredContent.result`，或解析 `content` 中的 JSON 文本。带业务码的工具检查 `code === 200` 和 `data`，4xx 也可能带 `isError: false`。失败先读 `reason`，避免重放已落地的写操作。文本校验按下文的 `status` 判断。

支持资源读取的客户端用 `resources/templates/list` 发现模板，再用 `resources/read` 读取 `cocos://assets/cc.SceneAsset`、`cocos://assets/cc.Prefab` 或 `cocos://assets/cc.Material`，按类型列出项目资产。

以下示例适用于 macOS / Linux / Git Bash（POSIX）。Windows 的 cmd.exe / PowerShell 可直接运行无需传入 JSON 参数的 `cocos validate --project "<工程路径>" --fix --json assets/Main.tscene`。

只有终端时，用 SDK 自带的客户端连接。支持项目发现的版本也可把 `--url "$MCP_URL"` 换为 `--project "$PROJECT"`。

```sh
cocos tools mcp --sdk-root "$SDK" --url "$MCP_URL" list
cocos tools mcp --sdk-root "$SDK" --url "$MCP_URL" schema tscene-validate
cocos tools mcp --sdk-root "$SDK" --url "$MCP_URL" call tscene-validate --args '{"files":["assets/Main.tscene"],"fix":true}'
```

## 编辑与校验

直接按[文本场景与预制体](tscene.md)修改 YAML。外部手改后，校验或预览前先调用 `assets-refresh` 并等待导入完成。新引用可写 `db://assets/...`，内置资产保留 `db://internal/...`。上面的 `tscene-validate` 调用会为项目资产分配别名并规范引用。把 `files` 换成实际改动的场景和预制体，省略时检查整个工程。

1. 检查 `status` 和 `diagnostics`。遇到 `invalid` 或 `error` 先处理首错。`incomplete` 表示仍有未解析项，核对脚本导入后加 `"strict":true` 复查。
2. 回读 `writtenFiles` 和 `touchedMetas` 对应的变更。若 `refreshStatus` 为 `skipped`，查看 `refreshReason` 和 `refreshFailures`，恢复导入、刷新资产，再去掉 `fix` 复验。确认 `valid` 后仍需在预览中核对挂载、引用和画面。
3. 独立 CLI 可运行 `cocos validate --project "$PROJECT" --fix --json assets/Main.tscene`。需要完整校验时使用 `--strict --require-complete`。

## 把游戏脚本绑定到真实场景对象

在文本工程中，用 [YAML 组件引用](tscene.md#场景与脚本引用)完成玩法示例的挂载步骤。以 `TapRound` 为例，在 `Canvas/Game` 下写入 `TapRound` 组件，字段 `target` 写成 `{$ref: {node: Canvas/Target, component: Button}}`。用同样的写法将 `restart` 指向 `Canvas/Restart` 的 `Button`，将 `scoreLabel` 指向 `Canvas/Score` 的 `Label`。按实际节点路径调整，刷新资产并校验后回读三个字段。

## 常用 YAML 操作

先处理编辑器未保存的改动，记录本次要改的文件和字段。节点路径是 YAML 顶层键。每次修改后按[编辑与校验](#编辑与校验)回读，并在预览中检查布局和行为。

| 目标 | 操作与核对项 |
| --- | --- |
| 创建 Canvas、Button、Label | 复用已有 Canvas，缺失时按[相机与画布示例](tscene.md#场景与脚本引用)配置 UI 相机。在 `Canvas/Target` 写 `layer: UI_2D`、`UITransform: {contentSize: [180, 64]}`、`Button: {}` 和可见背景。子节点 `Canvas/Target/Text` 同层，设置 UITransform 和 `Label: {string: "命中"}`。实测可见范围与点击区域。 |
| 改名、换父级、显隐与变换 | 将 `Canvas/Score` 改为 `Canvas/HUD/Score` 前先确认父节点存在。同步更新整棵子树的路径前缀及指向它的 `$ref`，保留已有 `id`。检查 `active` 和新父级下的局部 `position`。 |
| 添加或移除组件 | 脚本导入后以注册类名添加组件键。先迁移引用，再删除自有组件的键或目标项。移除实例继承的组件用 `-Components: [Camera]`，同类型有多个时按实际 ID 指定，如 `-Components: {Camera: ca}`。复查依赖与生命周期。 |
| 提取 Prefab 与覆盖实例 | 将子树写入 `.tprefab`，以 `.` 为根，重写内部路径和引用，处理外部依赖。导入后用 `instance` 替换原子树。按[实例覆盖](tscene.md#预制体与实例覆盖)修改实例，只有需要影响所有实例时才改源文件。 |
| 同工程跨场景复制 | 一起复制互相引用的根及后代，在目标父级下分配无冲突的路径，避免复制后身份冲突。批内 `$ref` 改用新路径，批外引用逐一重绑或清除。核对布局和资产别名。 |

## 资产和导入

| 任务 | MCP 调用与核对项 |
| --- | --- |
| 获取模板 | `assets-query-create-map` 查当前可用模板，按 schema 使用 `assets-create-asset-by-type`。 |
| 外部写入文件 | `assets-refresh` 传 `{"dir":"db://assets"}`，再用 `assets-query-asset-info` 传 `{"urlOrUUIDOrPath":"db://assets/Main.tscene"}` 核对 URL 和 UUID。图片按字段类型选择 `cc.SpriteFrame` 等子资产。 |
| 移动或重命名 | `assets-preflight-move-asset` 检查源、目标与冲突，再按 schema 调用 `assets-move-asset`。保留原有元数据，按新 URL 核对 UUID 与引用。 |
| 删除节点或场景 | 先迁移节点引用再移除子树。删除场景前迁移构建 `scenes`、`startScene`、Bundle、跳转代码和配置中的 UUID 引用。关闭目标场景，用 `assets-delete-asset` 的 `dbPath` 指定唯一资产，复测新入口和跳转。 |

超时先回读资产和字段。多人并发编辑时对照最新内容，只回滚自己的改动，保留其他人的文件和未保存编辑。

## 按文件计算与烘焙

启动前检查 IPv4 和 IPv6 监听。若 MCP 正常、导入文件齐全，烘焙启动的场景进程却报自身 UUID 缺失，核对日志中的 `--serverURL`。当 CLI 监听 `127.0.0.1` 而子进程使用 `localhost` 时，可能连到同端口 `::1` 上的另一服务。换用两边都空闲的端口，等后端就绪再复查。

以下 14 个工具会自行加载 `options.scenePath`。例如 `scene-query-light-probe-settings` 的参数为 `{"options":{"scenePath":"db://assets/Main.tscene"}}`。LOD 与多边形工具还可指定 `.tprefab`，用 `options.path` 指定组件路径。

| 类别 | 工具 |
| --- | --- |
| 多边形与 LOD | `scene-regenerate-polygon-2d-points`、`scene-recalculate-lod-group-bounds`、`scene-insert-lod`、`scene-erase-lod` |
| LightFX 光照探针 | `scene-query-light-probe-settings`、`scene-bake-light-probes`、`scene-clear-light-probes` |
| LightFX 光照贴图 | `scene-query-lightmap-bake-info`、`scene-bake-lightmap`、`scene-clear-lightmap` |
| 反射探针 | `scene-bake-reflection-probe`、`scene-bake-reflection-probes`、`scene-start-reflection-probe-bake`、`scene-clear-reflection-probes` |

异步反射探针烘焙用 `scene-query-reflection-probe-bake` 跟踪至结束，再操作其他场景工具。写入后核对 `sourceChange` 和实际文件。遇到 `SAVE_CONFLICT` 表示本次未写回场景，先读最新文件并确认目标，再重试。

## 构建与运行

先用 `builder-query-default-build-config` 查询目标平台配置，核对 `scenes`、`startScene` 和分包。向 `builder-build` 传 `platform` 和 `options`。资产、烘焙和构建工具检查业务 `code`、`data` 与失败原因，超时先回读再决定是否重试。

独立构建用 `cocos build --project "$PROJECT" --platform web-mobile`，按需添加 `--build-config "$CONFIG"`。确认本次输出的 `dest` 后执行 `cocos run --platform web-mobile --dest "$DEST"`。按[浏览器验收](web-playtest.md)从实际入口操作，记录首帧、玩家输入、反馈和重开结果。

原生平台按构建器要求在构建后编译。例如 Android 构建完成后，先执行 `cocos make --platform android --dest "$DEST"`，再执行 `cocos run --platform android --dest "$DEST"`。用 `system-query-logs` 读取 CLI 日志。分别检查浏览器控制台、宿主开发工具和设备日志，定位脚本首错、缺失资源和场景重进异常。

## 新增一个编辑器/MCP API

先在 CLI 源码 `src/core/scene/` 或 `src/core/assets/` 确认管理状态的服务，供 UI、SDK 与 MCP 共用。参照 `src/api/assets/assets.ts` 声明参数和返回值的 Zod schema，注册唯一的 `@tool`，绑定 `@param`、`@result`，确认 `src/api/index.ts` 加载该类。场景子进程还要核对 `src/core/scene/session/methods.ts` 和 service/RPC 注册。

重新连接并检查 `tools/list` 的参数和格式可见性。测试成功、非法输入、对象不存在、落盘后重新加载四条路径，覆盖跨进程序列化与错误码。新增 CLI 子命令需在 `src/commands/` 实现并在 `src/cli.ts` 注册。MCP 服务留在开发机上，游戏玩法使用引擎运行时 API。
