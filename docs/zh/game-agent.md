# 用 Cocos Agent 开发并验收游戏

Cocos Agent 给现有的 AI 编程助手提供项目规则、按任务读取的引擎知识和可执行的 CLI 工具。PinK 负责对话和调度。你也可以在终端单独查 API、检查资源或复验已有玩法。

## 在 PinK 里完成第一个回合

在已有游戏的根目录运行以下命令。需要带有 `agent` 命令的 Cocos CLI 和 Node.js 22.17 或更高版本。

```sh
cocos agent install --with-browser
```

这条命令优先复用已有的 Playwright 和 Chrome，缺少时按需准备 Playwright 和 Chromium。暂不需要准备浏览器时，运行 `cocos agent install` 即可。两种方式都不需要 Python。

如果项目使用拆分 SDK，可用 `cocos tools engine-update sources` 核对 CLI、实际引擎与声明来源。`--sdk` 指向 CLI 安装目录，项目可用 `engineSdk.path` 指定引擎目录，用 `engineSdk.version` 约束引擎版本。

在 PinK 中打开游戏根目录，确认工作区受信任并允许 Chat Hooks，等 SDK 初始化完成。新建对话，直接描述玩家要做的事和预期结果。可以试试下面这条需求。

> 做一个 2D 命中小游戏。画面上有“命中”和“重开”两个按钮。每点一次命中就加一分，第三击获胜，胜利后再点一次不加分。重开后归零并能重新计分。请实际试玩并给我看结果。

首次检查引擎时，可以选择学习当前版本或暂缓学习继续开发。正常接入后，Agent 会按需求编写或复用 `settings/game-agent-playtest.json`，关联本轮请求并执行试玩。开发者无需手动运行 `bind`。

| 你想确认的事 | 在哪里看 |
| --- | --- |
| 本轮是否用了项目规则 | 查看 PinK 的开工 Hook 输出或首次改动前的 `cocos tools engine-update check` 记录。仅看到安装文件还不能确认会话已执行规则。 |
| 验收是否覆盖需求 | 查看方案和回执，确认第三击获胜、第四击分数不变、重开归零和再次计分分别有观测结果。 |
| 结果是否可信 | 核对当前游戏和 SDK、玩家输入、观测值与截图。若第四击或重开没有被覆盖，请让 Agent 补验这一项。 |

没有开工记录时，先核对项目根目录、`AGENTS.md`、`.github/hooks/` 和 `chat.useHooks`。安装器会保留已有自定义入口和显式关闭的设置。新工程的指南位于 `docs/game-agent/cocos-game-development/GUIDE.md`，可执行工具位于 `tools/cocos-game-development/`。

## 可以交给 Agent 哪些任务

Agent 按任务选择专题。遇到版本相关问题，先查项目实际使用的 SDK，再查具体 API 或实现。

| 任务示例 | Agent 可用的知识与验证方法 |
| --- | --- |
| 增加关卡，绑定按钮和计分组件 | 使用项目支持的 CLI 或 MCP 工具编辑场景、节点、组件和 Prefab，保存后重开并回读。 |
| 让 Spine 攻击动画在命中帧计分 | 核对动画事件和中断处理，试玩时检查提前计分、重复触发和重开。 |
| 两个敌人共用材质，只有受击者闪白 | 检查材质实例和 Effect 入口，编译 `.effect`，再对照两个对象的画面。 |
| 生成动态 Mesh，调整后处理或定位掉帧 | 查询网格、渲染管线、GFX/RHI、Worker 与 Profiler 专题，按实际设备能力选择实现并采集证据。 |
| 接入小游戏平台 | 查平台接口、构建配置和兼容性，在对应开发者工具和真机复核。 |

常规任务由当前会话完成。规则冲突、重复故障或关键证据缺失时，指南会建议策划、技术专家或独立 QA 介入，实际协作取决于宿主能力。

## 从终端复验

在同一个游戏根目录按需执行。前三条可独立使用，最后一条需要已安装的试玩客户端和与游戏匹配的方案。

```sh
cocos tools engine-update sources
cocos tools capabilities Node.addComponent --project . --kind api --exact
cocos tools check-assets
cocos tools playtest
```

`check-assets` 读取 Git 暂存区。托管 Web 试玩会构建隔离副本，在浏览器发送输入并与对照页比较。独立 CLI 使用者可以按工程里的 `.cocos-agent/web-playtest.md` 编写方案。`cocos tools playtest --serve` 只启动常驻宿主，单次试玩无需先运行它。

- `status: PASS` 表示方案覆盖的检查通过。`reused: true` 表示本次复用了仍有效的报告和截图。
- `FAIL` 表示验收失败。根据 `stage`、首个错误和证据路径定位问题，修复后复验同一条件。
- `UNVERIFIED` 表示证据不足。检查方案、运行环境和构建输入。`execution: COMPLETED` 只说明已取得执行报告。

浏览器验收只覆盖本次 Web 环境。PinK 原生预览、小游戏真机和原生设备需分别验证。

## 引擎和工具如何更新

- 开工时，Agent 会检查项目实际使用的引擎和 CLI，判断是否需要更新**引擎知识**。发现变化时，开发者可选择按本地版本学习、先同步指定 Git 上游再学习或暂缓。Agent 只复核受影响的专题，可将已验证的用法记入项目学习库。
- **项目工具包**随本机 CLI 分发。`cocos agent update` 只检查本机内容，不下载新版 CLI。开发者确认具体版本后，Agent 按提示执行增量更新，保留本地修改和删除。关键运行时存在冲突时，更新会在写入前停下。

另见[命令参考](commands.md#cocos-agent)、[试玩方案与断言](../../static/game-agent/cocos-game-development/references/web-playtest.md)和[实现与逐文件说明](cocos-game-tools.md)。
