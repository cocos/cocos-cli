# 登记运行中的工具与设备能力

同一套本地游戏和引擎可以连接不同版本的编辑器服务，也可能运行在支持能力不同的 GPU、驱动或小游戏宿主上。开发 Agent 在**首次连接目标、切换宿主或后端、收到工具表更新通知、重新验证目标能力**时，使用现有连接或目标测试取得完整快照，主动运行 `probe`。以后的 `check` 会把已经观测到的变化连同源码变化一起提示。设备离线或采集失败时保留上次快照，等待下一次连接。

以下命令在游戏根执行。`TARGET` 使用项目长期沿用的稳定名字，例如 `pink-editor`、`qa-android-webgl2`。同一设备组、同一后端的升级继续用原目标名。并行维护不同宿主、设备类别或测试套件时给它们独立名字。

```sh
AGENT=.agents/skills/cocos-game-development/scripts/engine_update.py
python3 "$AGENT" probe --area mcp --target pink-editor --input "$TOOLS_JSON"
python3 "$AGENT" probe --area gfx --target qa-android-webgl2 --input "$DEVICE_JSON"
python3 "$AGENT" check
python3 "$AGENT" sources
```

`probe` 登记观测并返回与 `check` 一致的状态。已登记目标出现差异时，从 `plan --area mcp` 或 `plan --area gfx` 取具体增删改，再沿[增量学习流程](updates.md)核对受影响的用法。`sources` 里每条 probe 的 `observed_at` 是本地登记时间，`local_source` 是当时的本地来源指纹，`matches_local_source` 表示它是否匹配当前来源。复用设备测试结果时同时看这三项，以及目标自己的宿主、系统或驱动版本。

## 从已连接 MCP 采集

在当前编辑器服务完成握手后，请求 `tools/list`。若响应的 `nextCursor` 是字符串，原样用它请求下一页，包括空字符串形式的游标。到游标缺失或为 null 时合并所有页面的 `tools`。使用支持自动走完分页的客户端时可以直接采用它返回的完整集合。收到 `notifications/tools/list_changed` 后重新采集。没有实时连接时，转用源码能力查询定位候选，并保留上次实际观测的时间。[MCP 工具协议](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) · [MCP 分页协议](https://modelcontextprotocol.io/specification/2025-11-25/server/utilities/pagination)

将完整的结果对象 `{"tools":[...]}` 或成功的 JSON-RPC 2.0 响应写入临时 JSON 文件，用上面的命令登记。SDK 客户端按页读取时可用以下方式生成文件。这里的 `client` 是已经连接到目标的 MCP 客户端，`writeFile` 从 `node:fs/promises` 导入。

```js
const tools = [];
const seenCursors = new Set();
let cursor;
do {
  const page = await client.listTools(cursor === undefined ? {} : { cursor });
  tools.push(...page.tools);
  cursor = page.nextCursor ?? undefined;
  if (cursor !== undefined && seenCursors.has(cursor)) {
    throw new Error("tools/list repeated a page cursor");
  }
  seenCursors.add(cursor);
} while (cursor !== undefined);
await writeFile(outputPath, JSON.stringify({ tools }), "utf8");
```

每个工具独立记录。名称大小写、输入／输出 schema、说明、annotations、执行方式及工具级扩展字段均可影响比对。工具顺序、JSON 对象键顺序、请求 ID、分页包装和展示图标不参与比对。输入／输出 schema 的 `required` 和类型并集会排序，`prefixItems`、默认数组等顺序有语义的内容保留原序。带后续游标的单页、重复名和缺失输入 schema 的快照会被拒绝。单个末页本身不携带前几页内容，采集端须从第一页开始。

服务升级可能只改变执行行为。需要追踪服务版本时，从同一次 `initialize` 的 `serverInfo` 和 `protocolVersion` 取实际值，以同一目标名另行提交 `--area platform` 的完整宿主观测，例如键 `server.name`、`server.version`、`mcp.protocolVersion`。对本次要使用的编辑工具再调用一次，并读回真实结果。工具表能证实当时服务公布的调用契约。

## 从运行用例采集 GFX、平台或其他主题

其他主题的输入是完整的「能力名 → 实测值」JSON 对象。由已有游戏测试、设备桥接或开发工具取值。每个 `area + target` 独立维护一个完整集合；本次对象中缺少以往的键会计为删除。测试套件不能覆盖完整目标时，给此套件独立的稳定目标名。确实取到空集合时才登记 `{}`。

例如在渲染设备初始化后读取当前 `gfx.Device` 的 `gfxAPI`、`capabilities.maxTextureSize`、`getFormatFeatures(format)`。下面是 `DEVICE_JSON` 的结构示例，数值以目标返回为准。若在验证某种格式的绘制结果，可另加稳定键记录创建、绘制、回读用例的通过状态，保留目标名称、版本与测试日志引用。

```json
{
  "backend": "WEBGL2",
  "maxTextureSize": 8192,
  "formatFeatures.RGBA8": 3
}
```

同一目标的宿主／驱动更新可通过 `host.version`、`driver.version` 等键记录。将时间戳、会话 token、端口、每帧变动的耗时留在日志中。能力快照适合存储可复现的标志、限值、版本或固定用例结论。当前工具从提交的文件观察变化；设备在两次采集之间的状态须待下一次实测才能确认。

单份输入最多 8 MiB、8192 个命名条目、64 层嵌套。能力名支持大小写英文、数字、点、下划线、连字符以及 `@ : $ +`，上限 128 字符。保留键 `@target`、路径分隔符和盘符路径不可用。
