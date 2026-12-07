# 用 cocos-cli 和 MCP 编辑可运行的游戏

面向有项目目录、CLI 安装或源码检出的开发 Agent。文中的源码路径相对于 **cocos-cli** 仓库。游戏工程记为 `PROJECT`，CLI 源码根记为 `CLI_ROOT`。引擎检出、CLI 源码和游戏工程是三个独立位置。

## 连接正在编辑的项目

1. 核对游戏工程的 `package.json`、`assets/` 和 `settings/`，记录游戏要求的引擎版本。如果是空白项目，选一个新的项目目录，执行 `cocos create --project "$PROJECT" --type 2d`（3D 用 `3d`）。不要对现有项目重复执行 create。
2. 源码版入口是 `node "$CLI_ROOT/dist/cli.js"`。按 `$CLI_ROOT/.nvmrc` 选 Node，再查 `--version`、`--help` 和目标子命令的 `--help`。本手册核对的 CLI 为 main 的 `f82abe5f`，版本 `0.2.0-beta.2`，Node 22.17.0。本地 dist 的帮助还列出 preview 和 simulator，而该提交的 `src/cli.ts` 没有注册它们。版本号相同也要检查实际工具。
3. 已有 PinK 编辑会话使用宿主发布的项目 MCP endpoint。独立 CLI/Worker 宿主如有项目后端 SDK，可调 `discoverProjectBackend(project)` 校验活后端，并取就绪描述符的 `mcpUrl`。控制端点 `url` 与场景命令端点 `sceneSession.url` 用途不同，遗留的 owner.json 不能证明服务在线；勿输出描述符中的 token。旧版本以宿主给出的 /mcp 地址为准。对没有现存写者的工程，独立启动用 `cocos start-mcp-server --project "$PROJECT" --port 9527`。客户端用 **Streamable HTTP** 连接启动输出中的完整地址（含 `/mcp`），执行 MCP 握手、`tools/list`，需要资源列表时用 `resources/templates/list`。不要对同一工程并发启动第二个写者。端口冲突先核实占用者的项目。连接可执行文件时确认监听地址是回环地址；旧 dist 可能绑定所有网卡。只有客户端成功握手并取得工具列表才算连通。
4. 将 `tools/list` 中本次任务的名称、`inputSchema` 与当前服务配对使用。对应源码在 `src/api/` 下，只有实际注册的 `@tool` 方法才是 MCP 工具。执行结果读取 `structuredContent.result`（或解析 `content` 中的 JSON 文本）。此分支业务成功为 `code === 200`，4xx 也可能带 `isError: false`。对返回对象、布尔值或空数据再按该工具语义判断，失败读取 `reason`，不重放已经落地的写操作。

后端入口在 `src/mcp/start-server.ts`、`src/mcp/mcp.middleware.ts`、`src/api/decorator/decorator.ts` 和 `src/core/project-backend/runtime.ts`。资产模板 `cocos://assets/cc.SceneAsset`、`cocos://assets/cc.Prefab` 和 `cocos://assets/cc.Material` 可供支持 resources/read 的 MCP 客户端按类型列出项目资产。

宿主只有文件和终端工具时，可调用同包的 `scripts/cocos-mcp.cjs`，用实际 Cocos SDK 随附的 MCP 客户端连接回环地址。`SDK` 指向实际 CLI 的安装根，`SKILL` 指向本 Skill。先从启动输出取得 `MCP_URL`，再依次调用工具：

```sh
node "$SKILL/scripts/cocos-mcp.cjs" --sdk-root "$SDK" --url "$MCP_URL" list
node "$SKILL/scripts/cocos-mcp.cjs" --sdk-root "$SDK" --url "$MCP_URL" schema scene-query-current
node "$SKILL/scripts/cocos-mcp.cjs" --sdk-root "$SDK" --url "$MCP_URL" call scene-query-current
```

带参数的工具使用 `call 工具名 --args '<JSON 对象>'` 或 `--args-file 配置文件`。支持项目后端发现的发行版可用 `--project "$PROJECT" --sdk-root "$SDK"` 定位已经就绪的 MCP。该脚本连接现有服务，业务或协议失败返回非零退出码。宿主占用工程且没有暴露 MCP 时，参考[空白 3D 工作流](first-playable-3d.md)选择单独工程副本。

独立启动前核对所选端口的 IPv4 和 IPv6 监听进程。若 `tools/list` 可用，场景的 `.meta` 与导入文件存在，但场景进程报自身 UUID 资源缺失，检查启动日志中的场景进程 `--serverURL`。实测 CLI 0.2.0-beta.2 可监听 `127.0.0.1`，同时把 `localhost` 传给场景进程。同端口的 `::1` 上有另一服务时，场景进程可能访问到它。换到两个地址都空闲的端口，等 MCP 就绪，再重开同一场景并核对响应。

## 一次可以回读的场景编辑

下面是一组 MCP **工具名和 arguments**，适用于新场景中的计分标签。逐次调用；尖括号处从上一步结果取值。已有游戏直接打开目标场景并查找现有节点，避免重复创建。先看当前场景信息，切换前处理待保存编辑。

| 步骤 | 工具 | arguments 与预期 |
|---|---|---|
| 定位 | `scene-query-current` | `{}`。新项目可返回成功且没有 data。 |
| 建场景 | `scene-create` | `{"options":{"dbURL":"db://assets","baseName":"Arena","templateType":"2d"}}`。记录返回的 assetUrl 与 assetUuid。 |
| 打开 | `scene-open` | `{"options":{"dbURLOrUUID":"<assetUrl>","includeChildren":true}}`。确认打开的是 Arena。 |
| 找父节点 | `scene-query-node` | `{"options":{"path":"/","includeChildren":true}}`。复用实际 Canvas 的 path。如果没有 Canvas 且需要新建，用下一行的创建工具在 `/` 下创建 `nodeType:"Canvas"`。 |
| 建标签 | `scene-create-node-by-type` | `{"options":{"path":"<Canvas路径>","name":"Score","workMode":"2d","nodeType":"Label"}}`。记录返回的 path。 |
| 找组件 | `scene-query-node` | `{"options":{"path":"<Score路径>","includeComponents":true}}`。取得该节点上 cc.Label 的完整组件路径。 |
| 查属性 | `scene-query-component` | `{"component":{"componentPath":"<Label组件路径>"}}`。核对可写 string 属性。 |
| 写入 | `scene-set-component-property` | `{"setPropertyOptions":{"componentPath":"<Label组件路径>","properties":{"string":"Score: 0"}}}`。检查返回 data 为 true。 |
| 落盘 | `scene-save` | `{}`。在任务工作区确保没有未保存的并发编辑后，关闭、重新打开同一 assetUrl，再查询 Label 的 string。运行游戏确认首帧可见。 |

节点的 `name` 是显示名，重名兄弟的寻址 `path` 可能不同。所有后续写操作使用返回的 path。组件的路径包含类型尾段；不要拿节点路径代替组件路径。资产 URL、资产 UUID、节点 path、组件 path 各自用于不同 schema。依据在 `src/api/scene/{scene,node,component}.ts`，参数及结果在同目录的 `schema.ts`、`node-schema.ts` 和 `component-schema.ts`。

### 把游戏脚本绑定到真实场景对象

配套示例 [TapRound.ts](../examples/TapRound.ts) 需要两个 Button 和一个 Label。把它放入游戏的 `assets/scripts/TapRound.ts`，导入后查询组件列表。在有 Canvas 的 2D 场景中创建 Target、Restart 两个 Button 节点、Score 标签和 Game 空节点，将两个按钮放到不同的可点击位置。对三个 UI 节点调用 `scene-query-node` 并开启 includeComponents，记录各自 Button 或 Label **组件**的 uuid；如果已有组件，复用返回对象。

以下是一次实际场景中的参数结构。示例中的组件路径与 UUID 应从当前工程查询。先调用 `scene-add-component`：

```json
{"addComponentInfo":{"nodePath":"Canvas/Game","component":"db://assets/scripts/TapRound.ts"}}
```

再调用 `scene-set-component-property`，使用刚返回的脚本组件路径：

```json
{
  "setPropertyOptions": {
    "componentPath": "Canvas/Game/TapRound",
    "properties": {
      "target": {"uuid":"<Target 上 cc.Button 的 uuid>"},
      "restart": {"uuid":"<Restart 上 cc.Button 的 uuid>"},
      "scoreLabel": {"uuid":"<Score 上 cc.Label 的 uuid>"}
    }
  }
}
```

在一次性工程用 Node 22.17 与本机已有 dist 经回环 HTTP MCP 验证了创建 2D 场景、挂载脚本、赋值和保存。关闭并重开场景后，三个 `scene-query-component` 返回字段的 `value.uuid` 与设置的三个组件 UUID 逐项一致。运行验收另需验证初始 0/3、点击三次获胜、按钮停止计分、重置后可重新开始。游戏脚本与资产使用游戏仓库自己的版本控制。

### 增删改、资源引用与 Prefab

| 目标 | 执行方式 | 验证 |
|---|---|---|
| 改名、显隐、局部变换 | `scene-update-node` 的 `options` 传 `path`、可选 `name` 和 `properties`。例如 `{"path":"<当前路径>","properties":{"position":{"x":10,"y":0,"z":0}}}`。使用返回的新路径。 | `scene-query-node` 读回属性与路径，保存后重开。既有对象换父级先确认宿主是否暴露 setParent/reorder；复制再删除会改变身份与引用。 |
| 新增、移除组件 | `scene-add-component` 传 `{"addComponentInfo":{"nodePath":"<返回路径>","component":"<已注册类型>"}}`。用 `scene-query-all-component` 查看类型。自定义 TypeScript 脚本放在游戏 assets 中，导入/编译成功后可用类名、脚本 URL 或 UUID 挂载。移除用 `scene-delete-component` 的 `component.componentPath`。 | 查询当前节点组件列表，再检查序列化字段和运行时生命周期。对同类型的多个实例使用返回的具体标识。 |
| 绑定图片、材质等 | `assets-query-asset-info` 传 `urlOrUUIDOrPath` 取类型和子资源。组件字段接受的资源类型从组件 dump 读取。Asset 值形如 `{"uuid":"<匹配的 UUID>"}`；SpriteFrame 使用 cc.SpriteFrame 子资源。外部写入文件后用 `assets-refresh` 的 `dir` 刷新对应目录。 | 再查组件字段与资产类型。父 ImageAsset 和子 SpriteFrame 的 UUID 不可混用；多个兼容子资源时明确选择。 |
| 创建、实例化 Prefab | `create-prefab-from-node` 的 `options` 传 nodePath、完整目标 dbURL。放入场景用 `scene-create-node-by-asset` 的 options.path、options.dbURL。实例上做覆盖，只有任务要求同步源资产时才 `apply-prefab-changes`。 | 重新查询实例路径和 `is-prefab-instance`；修改源资产时复查其他实例。revert 会丢弃对应实例更改，unpack 会解除关联。 |
| 同工程跨场景复制一组节点 | 源场景用 `scene-serialize-nodes` 的 options.paths 一次选中互相引用的根节点。打开目标场景，把返回的完整 data 原样传给 `scene-create-nodes-by-serialized-data` 的 options.data，并指定已存在的 parentPath。 | 新建节点会获得新身份；批内引用保留，批外节点/组件引用默认清空。同一源 Runtime 才能尝试 resolve。核对返回路径、外部引用及布局，最后保存。批量创建失败会回滚该批；分开的 MCP 调用不构成同一事务。 |
| 删除节点、场景 | 节点用 `scene-delete-node` 的 options.path。删除场景文件前核对构建 scenes/startScene、跳转代码、Bundle 和持有 UUID 的配置，先迁移引用并关闭目标场景。用 `assets-delete-asset` 的 dbPath 指定唯一的场景资产。 | 节点保存重开后从父节点的 children 检查缺席；场景从资产列表消失，新的入口和切换路径能运行。 |
| 移动资产 | `assets-preflight-move-asset` 以 source、target 得到冲突及 token；`assets-move-asset` 带同一 source、target 和 schema 要求的 options。处理命名冲突后再执行。 | 对返回 URL 查询同一 UUID，检查引用仍可加载。不要手动重建 .meta 或覆盖同名资产。 |

回滚时，从任务开始记录的变更恢复本次独占的文件或字段。未保存的场景修改、多工具写入和资产文件写入各有独立生命周期；若其他开发者也有编辑，不用 reload/还原整个工作区覆盖对方的修改。超时后先查询目标资产、节点 path 和字段，再决定是否重试。

## 构建、运行与排查

- MCP 上先调 `builder-query-default-build-config`（`platform` 如 `web-mobile`），核对目标、构建 scenes、startScene 与资源分包，再用 `builder-build` 指定 platform 和 options。读取业务 code 和返回的构建目录 dest。
- 在 CLI 独立进程中对应 `cocos build --project "$PROJECT" --platform web-mobile`。可通过 `--build-config "$CONFIG"` 合入配置。后续用实际输出目录执行 `cocos run --platform web-mobile --dest "$DEST"`。原生平台按其构建器支持先执行 `cocos make --platform android --dest "$DEST"`，再 run。源码分别在 `src/commands/{build,make,run}.ts`，MCP 在 `src/api/builder/builder.ts`，目标约束见同目录 schema.ts。各小游戏按已注册平台和宿主开发工具验收。
- `system-query-logs` 返回 CLI 日志；浏览器控制台、宿主开发工具和设备日志分别读取。记录首屏是否进入目标场景、点击/输入触发的游戏行为、离开并返回场景后的状态、脚本异常和缺失资源。只有看到运行结果或可复核的运行断言，才能将游戏行为列为已验证。
- MCP 不可用时仍可通过游戏脚本实现 runtime 节点树或完成临时工程构建。明确运行时动态生成与编辑器场景持久化的交付区别。涉及 CLI 自身改动时，从 `e2e/mcp/api/{node,component,scene,prefab}.e2e.test.ts` 找现有调用样例，从 `tests/node-serialized-data-mcp.test.ts`、`tests/bug-497-mcp-error-status.test.ts` 查错误契约。

### 新增一个编辑器/MCP API

先定位实际拥有状态的服务（`src/core/scene/` 或 `src/core/assets/`），再复用 `src/api/scene/node.ts` 或 `src/api/assets/assets.ts` 的实现方式。为参数和返回值声明 Zod schema、注册唯一的 `@tool` 名称并绑定 `@param`、`@result`。检查 API 类是否由 `src/api/index.ts` 的入口加载。scene 子进程功能还要对照 `src/core/scene/session/methods.ts` 及现有 service/RPC 注册。纯游戏玩法使用引擎导出的运行时 API，MCP 服务留在开发机上。

用客户端重新连接后检查 `tools/list` 的真实参数名，并验证成功、非法输入、对象不存在、保存重开四种路径。为跨进程调用覆盖序列化与错误码，给 UI/SDK 和 MCP 共用的底层行为选一个状态拥有者。需要新增命令行子命令时，另在 `src/commands/` 实现并在 `src/cli.ts` 注册，MCP 装饰器本身不会产生 shell 子命令。
