# 文本工程的 CLI 和 MCP

## 连接正在编辑的项目

`PROJECT` 为游戏根，`SDK` 为实际运行的 CLI 安装根。已有工程先核对 `package.json`、`assets/` 和 `settings/`。只有新建工程才运行以下命令，2D 项目把 `3d` 换为 `2d`。

```sh
cocos create --scene-format text --project "$PROJECT" --type 3d
```

新工程包含 `assets/Main.tscene`。先查 `settings/cocos.config.json`，再查 `settings/v2/packages/project.json`，取首个有效的 `sceneFormat` 或 `project.sceneFormat`。本指引适用于 `text`。

复用宿主发布的项目 MCP 地址。确认没有运行中的项目后端时，才单独执行 `cocos start-mcp-server --project "$PROJECT" --port 9527`。用 Streamable HTTP 连接启动输出中的回环地址 `MCP_URL`（含 `/mcp`）。握手后从 `tools/list` 核对工具名和 `inputSchema`。避免并发启动第二个写者，保留会话凭据在本机。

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

## 资产和导入

| 任务 | MCP 调用与核对项 |
| --- | --- |
| 获取模板 | `assets-query-create-map` 查当前可用模板，按 schema 使用 `assets-create-asset-by-type`。 |
| 外部写入文件 | `assets-refresh` 传 `{"dir":"db://assets"}`，再用 `assets-query-asset-info` 传 `{"urlOrUUIDOrPath":"db://assets/Main.tscene"}` 核对 URL 和 UUID。图片按字段类型选择 `cc.SpriteFrame` 等子资产。 |
| 移动或重命名 | `assets-preflight-move-asset` 检查源、目标与冲突，再按 schema 调用 `assets-move-asset`。保留原有元数据，按新 URL 核对 UUID 与引用。 |

## 按文件计算与烘焙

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
