# 按名称或主题找 Cocos 能力

先查游戏正在使用的类型，再按任务加入引擎或工具源码。索引从指定目录读取当前文件，能发现未写进手册的新 feature、声明、CLI 子路径和 MCP 工具。它会给出符号名、证据来源、绝对路径、行号和对应的验证动作。

在**游戏根目录**运行下面的 CLI 示例。`--project .` 会复用开工检查绑定的 SDK，优先使用游戏生成的声明，空工程也可查同版 SDK 的声明。加上 `--cli` 时仍按该 CLI 对本工程的引擎选择规则查询。要对比另一套引擎，显式传 `--engine`。引擎路径失效时先核对项目的 SDK 配置。

```sh
cocos tools capabilities Node.addComponent --project . --kind api --exact
cocos tools capabilities Component.onLoad --project . --kind api --exact
cocos tools capabilities cc/env.WECHAT --project . --kind api --exact
cocos tools capabilities 自定义管线 --engine "$ENGINE"
cocos tools capabilities gfx.Device.createBuffer --engine "$ENGINE" --kind api --exact
cocos tools capabilities TiledMap.getLayers --engine "$ENGINE" --kind api --exact
cocos tools capabilities cc/editor/color-utils.linearToSrgb8Bit --engine "$ENGINE" --kind editor
cocos tools capabilities assets-query-asset-info --cli "$CLI" --kind mcp --exact
cocos tools capabilities AssetsApi.queryAssetInfo --cli "$CLI" --kind editor --exact
cocos tools capabilities 微信 --cli "$CLI" --kind platform
```

## 读懂证据

| 范围 `--kind` | 扫描入口 | 如何使用结果 |
| --- | --- | --- |
| `feature` | 引擎 `cc.config.json` 的 `features` | 核对构建单元、依赖和裁剪。打开配置行还能看到 `overrideConstants`、依赖资产等。 |
| `module` | 引擎 `exports/`、`editor/exports/`、`cocos/`、`native/cocos/`，CLI 的 `package.json#exports` 和 `src/api`、`src/core` 子目录 | 沿模块入口找重导出、平台实现和调用者。目录结果的 JSON 行号为 0。CLI 包子路径以本地清单的实际名称显示。 |
| `api` | 游戏 `temp/declarations/*.d.ts` 及其 `reference path`，引擎 `bin/.declarations/cc.d.ts` 等生成声明 | 确认模块、类型、重载与成员。游戏组件先完成类型检查，然后走目标运行入口触发一次行为。 |
| `editor` | 引擎 `cc.editor.d.ts`、CLI `packages/cocos-cli-types/*.d.ts`，以及 `src/api` 的导出类和方法。CLI 缺少源码时也查 `dist/**/*.d.ts` | 区分 `cc/editor/…`、工具类型模块、CLI 服务类和内部产物声明。按当前工具实际包入口和服务对象调用，再读回编辑结果。 |
| `mcp` | CLI `src/api` 的 `@tool('…')` 源码声明；缺少源码时查 `dist/api` 中可识别的编译后装饰器调用 | 在游戏实际连接的服务请求 `tools/list`，核对名称和 `inputSchema`。调用写入类工具后查询受影响的对象或资产。 |
| `command` | CLI `src/commands` 的 Commander 命令声明，发行版查 `dist/commands` | 运行当前 CLI 的 `<命令> --help`，确认该版本的参数与行为。 |
| `platform` | CLI 内建与外置平台包的 `contributes.builder` | 查看实际平台 ID、config、hooks。用开发配置构建，检查产物入口，然后进入宿主验收。 |
| `source` | 引擎的 `cocos`、`exports`、`editor`、`@types`、`native/cocos`，CLI 的 `src`（发行版查 `dist`）、平台包与类型包，游戏的 `assets` | 每个匹配的源码文件显示第一个包含查询字面量的位置，可能是声明、注释或调用者。打开上下文，继续追导出、调用方和真实执行路径。 |

`origin=project` 表示声明来自游戏的生成目录或它明确引用的文件。即使引用位于另一份引擎源码中，也会显示真实目标路径。`origin=engine` 和 `origin=cli` 表示从手动指定的源码树发现。对比 SDK 与独立引擎时可组合三个根参数，名字相同的独立证据会保留；同一个物理声明文件只解析一次。项目引用的实际引擎可能不同于 `--engine`。源码侧没有生成声明时，可在对应引擎 checkout 确认并执行其 `npm run build:declaration`，或直接改查当前游戏引用的声明。

## 列举、搜索与验收

- **不知道从哪里找**。不传查询词可看各类条目总数和入口。用 `--kind feature`、`--kind module`、`--kind platform` 或 `--kind mcp` 无查询词列出相应目录。`--limit` 决定显示条数。例如 `cocos tools capabilities --engine "$ENGINE" --kind module --limit 500`。
- **知道名字**。默认接受大小写无关的全名、末尾限定名、前缀和子串。精确查方法时用 `--exact`，例如查 `Node.addComponent` 可以保留三个重载。查继承成员时先看基类，再以基类查成员。重导出或别名可沿声明展示的原名查找。
- **只有需求**。支持「物理」「碰撞」「地形」「地图」「材质」「着色器」「图形后端」「自定义管线」「性能」「微信」等主题。主题只是查询词入口。用实际 API 名、模块名或源码字面量也能发现其他子系统。
- **源码检索**。普通 `all` 查询没有命中时退到源码字面量。使用 `--kind source` 可主动查实现，例如 `cocos tools capabilities createBuffer --engine "$ENGINE" --kind source`。方法定义往往只写方法名，查源码时从 `createBuffer` 开始，结果可能覆盖多个后端。优先使用可用的 ripgrep，缺少时由 Node 直接扫描。
- **接入 Agent 工具**。`--json` 返回 `roots`、`counts`、`match_count`、`warnings`、`results`、`verify`。其中 `counts` 统计扫描到的条目，含重载、不同来源和不同证据类别。退出码 0 表示列举完成或查到线索，1 表示无命中，2 表示参数或输入读取失败。脚本按需构建内存索引，每次运行都读取当前工作树，无需安装依赖或刷新持久化缓存。

**例如排查地图图层**。查 `TiledMap.getLayers` 看到该版本声明返回 `TiledLayer[]` 后，读取地图资产导入结果，在游戏组件中获取实际 TiledMap 并输出图层名；再从构建产物启动场景，对照预期层名和显示结果。修改 `gfx.Device.createBuffer` 的验证则需要确认目标后端、创建缓冲区并执行消费该缓冲区的绘制。类型声明不能证明这两个操作已经在目标平台发生。

查询 Cocos RHI 时，按 [GFX 与实际后端](gfx-rhi.md) 核对 `gfx` 公开符号、构建 feature 与实际设备。自定义管线的公开入口可查 `rendering.PipelineBuilder` 和 `rendering.setCustomPipeline`。

**继承、混合缩进或复杂声明**。例如当前引擎的 `TiledMap extends Component`。`getComponent` 声明在 `Component` 上，按 `TiledMap.getComponent` 查可能为空。先查询 `TiledMap` 本身，再以 `Component.getComponent --kind api --exact` 查询基类。组件的 `onLoad`、`start`、`update` 等生命周期方法可以在子类实现，由引擎调度。也可在编辑器里跳转到类型定义，或用游戏实际 tsconfig 和已安装的 TypeScript 执行类型检查。

对生成格式不同、重导出或多行复杂类型，直接查询原始声明。若游戏 `temp/declarations/cc.d.ts` 是引用文件，先打开其中的 `reference path`，将 `DECL` 设为它指向的实际文件。否则使用生成文件本身。

```sh
rg -n 'reference path' temp/declarations/cc.d.ts
rg -n 'class TiledMap|class Component|getComponent[<(]' "$DECL"
```

发行版 CLI 根目录只有 `dist` 或 `packages/cocos-cli-types` 时，显式传 `--cli "$CLI"` 即可。查询只返回包中存在的文件。压缩合并后的注册代码可能无法提取静态名字，可以用 `--kind source` 查字面量，再以真实 `tools/list`、`--help`、实际调用补证。索引不会展开所有 TypeScript 推导和运行时注入成员。
