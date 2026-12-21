# 交付前运行预览和试玩

实现或修改玩家能观察到的行为后，在完成回复前实际启动当前工程的运行预览，操作本次涉及的输入并读回状态。玩家行为以当前工程的预览为准。编辑器场景视图、预览 URL、编译成功、通过类型检查和单独运行游戏逻辑各自只能证明相应环节。

1. **建立验收步骤。** 写清启动场景和进入游戏的方式、要做的玩家动作、动作前后的观察值。例如 3D 横版射击需查看角色与场景实际出画面，按 D 后横坐标增加，按空格后起跳并落地，按 J 后弹药、发射计数、击中计数或得分发生对应变化。若需求包含胜败和重开，在同一关卡执行相应路径，也可用项目自己的可重复试玩测试验收。
2. **构建前检查脚本和入口。** 在游戏根运行 `cocos tools check-script "$COCOS_CLI" assets/scripts/Game.ts`。`COCOS_CLI` 指含 `dist/cli.js` 的实际 SDK 目录，最后传入本轮修改的 `.ts`。工具调用该 SDK 的 Cocos TypeScript 解析器，先修 `TS_SYNTAX` 的文件和行列。遇到 `SDK_UNAVAILABLE` 时，从实际脚本导入或构建日志取得诊断。若新增了场景组件，保存、重开并回读启动场景中的实例。若复用现有入口，确认该入口的生命周期会启动本轮新增的玩法。
3. **打开真正的运行预览。** 检查当前 PinK 实际暴露的工具。能控制原生预览时可直接运行和试玩。只有构建和 URL 查询时，用 PinK 构建工具或实际 Cocos CLI 生成本次的 Web 调试包，启动该产物的回环预览，用浏览器实际打开。用该次构建的输出路径、当前项目场景 URL/UUID 和日志核对来源。保留本次构建和浏览器地址的对应关系。再次修改游戏后重建再验收。有多个同名工程或预览时，每个工程用独立的输出目录和回环端口。构建示例见 [CLI](cli.md)。
4. **执行输入并观察。** 等待实际运行场景和控件就绪，再聚焦画布、按需执行开始键并依次输入。只读调试函数若在脚本加载时提前注册，还要确认当前场景已运行。保留截图、按键、运行值、错误或警告。跳跃需看到位置先上升再落回地面。射击需确认发生本次发射或命中，观察飞行轨迹或可靠计数。预览失败时先读第一处引擎错误或未通过的玩家步骤。复用同版本的失败回执，改动相关源码或确认已修复环境故障后再重跑。
5. **以结果决定交付状态。** 回复写实际跑过的预览、步骤、结果和证据路径。构建和类型检查以实际命令的退出码与诊断为准。用管道截取日志时，保留构建进程自身的退出码。工具、设备或权限确实无法完成时，写明哪个动作待验及原因，交付状态保留待验。对用户同时提出的多个玩法，逐项给状态。

PinK 项目已接入 Web 试玩时，由 Agent 根据本轮原需求和已实现行为编写或补齐 `settings/game-agent-playtest.json`。使用本轮开工上下文中的请求编号，通过 `cocos tools playtest bind` 关联匹配需求原文的步骤，再运行 `cocos tools playtest`。格式见[Web 试玩方案](web-playtest.md)。

模型请求或工具续传中断时，优先保留 PinK 显示的实际错误，已有试玩记录仍对应各自版本，本轮尚未执行的行为标记待验。会话恢复后从实际完成的步骤继续。PinK 接收匹配本次请求、当前构建输入和已登记客户端的真实浏览器 PASS 后，直接根据工具回执回复。工程或试玩方案随后变化时，只复验受影响的当前版本。

## 自动验收 3D 横版射击

以下流程适用于桌面可用键盘操作的 Web 预览。项目可复用已有的可重复运行测试。使用配套脚本时，需要本机 Node.js、可加载的 Playwright 和 Chromium 或 Google Chrome。配置中的 `browser.channel` 选择已安装的 Chrome；使用 Playwright 随附的 Chromium 时省略 `browser`。已有依赖可通过环境变量 `PLAYWRIGHT_MODULE` 指向其模块路径，`CHROME_BIN` 指向本机浏览器。

只有使用独立键鼠射击门禁时，才需要在 CLI 的 Web 构建命令上加 `--playtest-proof`。使用 `--build-config` 时，CLI 会记录配置的绝对路径和解析前原始字节的 SHA-256，即使文件在项目外。如 `engineInfo.typescript.path` 指向另一套引擎，建议使用绝对路径。CLI 分别核对导入与编译所用的引擎、内置扩展和依赖。构建结束时复核输入并记录产物摘要。记录仅保存在本机 `.cocos-agent/playtests/`。浏览器加载的资源必须与这份构建记录一致。旧版记录、构建配置变更或丢失、源码或依赖变化、服务仍提供旧包时，需要重新构建。自定义 Web 模板的共享片段应使用项目内的相对路径字面量，动态路径无法核实时保持待验。每次带此参数重建后都要重新试玩。独立门禁指定 `--engine-path` 时还会核对这次构建的实际引擎。普通 `cocos tools playtest` 会自动构建，无需这一步。

构建证明使用合并后的实际任务参数，包含继承的编译引擎和启动图。开启 `mangleProperties` 时，首次构建会在记录输入前准备默认的 `engine-mangle-config.json`，已有文件保持原样。即便经过普通 npm 包转发，链接工作区包实际导入的模块发生变化后也要重新构建并试玩。

两条试玩路径都会对照画布实际贡献的像素。画面待验时先检查画布及父级透明度、覆盖层和相机出图。独立门禁会分别检查就绪、移动、跳跃和射击四张画面。不要靠页面背景、统计面板或放宽断言通过验收。

独立门禁只复核同源静态 GET 资源及其状态码、脚本 MIME、页面 CSP 等执行条件。POST 等非 GET 请求、WebSocket、EventSource、Service Worker 或弹窗会引入无法复核的运行时输入。此时即使各动作通过也保留 `UNVERIFIED`，`status` 不会重发接口请求。可用 `cocos tools serve-web` 验证独立的静态版本，联机行为另验。旧版回执需要重新试玩。

项目自定义启动图和脚本映射表建议用 `project://` 路径。工程内的绝对映射路径会自动在试玩副本中重定位。若提示副本或脚本依赖不一致，检查 `script.importMap` 的映射键、`scopes` 作用域和目标，以及对应脚本的导入或再导出路径。动态 `import()` 和 `require()` 使用字面量路径，运行时选择可通过列举加载函数实现。

```sh
# 如有项目专用构建配置，再加 --build-config <配置文件>
cocos build --project . --platform web-mobile --playtest-proof
# BUILD_DEST 指本次构建实际返回的 Web 目录
cocos tools serve-web --dir "$BUILD_DEST" --port 8765
```

选择项目实际使用的公开运行入口。调试包通过 `window.cc` 或加载出的 `cc` 找到游戏组件。将下方配置中的组件和字段改成项目的实际名字。字段是正常游戏逻辑已有的数值或布尔量。需要自定义只读调试探针时，可填写 `"probe": {"hook": "__gamePlaytest"}`，让调试版从游戏状态返回 `x`、`y`、`ground`、`shot`；`shot` 是累积发射数、现存弹药或其他与这次输入直接相关的计数。探针只读状态，输入仍由浏览器按键触发。选择持续变化的计数，开火动作后重读可观察到变化。

```json
{
  "url": "http://127.0.0.1:8765/",
  "browser": { "channel": "chrome" },
  "viewport": { "width": 1280, "height": 720 },
  "startKeys": [],
  "probe": {
    "component": "RobotGame",
    "fields": {
      "x": "player.x",
      "y": "player.y",
      "ground": "player.onGround",
      "shot": "shotsFired"
    }
  },
  "move": { "key": "KeyD", "holdMs": 600, "minDelta": 0.1 },
  "jump": { "key": "Space", "holdMs": 80, "minRise": 0.1 },
  "fire": { "key": "KeyJ", "holdMs": 350, "direction": "increase", "minDelta": 1 }
}
```

在游戏根执行，`CONFIG` 为本次验收配置文件：

```sh
cocos tools playtest-gate run --config "$CONFIG"
cocos tools playtest-gate status --config "$CONFIG"
```

执行器在一个浏览器内为移动、跳跃、射击各设一个独立对照页。每项操作只在对应对照页省略，其余后续对照页与玩家页同步按下和释放按键。对照页持续观察至松键后的 `settleMs` 结束。对照页自行达标或前态无法对齐时保留 `UNVERIFIED`。查看 `.cocos-agent/playtests/` 中本次的 `report.json`、各动作的 `control` 和截图，确认角色、场景和 HUD 正常。生成包与源码的对应关系以构建日志和预览来源为准。

`status` 只核对最近一次 `run`，传入 `--config` 可指定配置。保持预览服务在线，直到 `status` 和 Stop 完成。入口和构建资源应同源，直接使用最终资源地址。无扩展名的玩法数据优先用 `cocos tools serve-web` 提供，该服务会标记静态文件。遇到重定向、无法确认来源的同源或跨域数据请求、跨域静态资源或采集超时，保留 `UNVERIFIED`。同一网址换包、服务不可用、试玩未通过或旧记录缺少对照和构建摘要时，`status` 返回 `NEEDS_PLAYTEST`。游戏文件、挂载资源、配置或截图变化后需重新验收。服务端行为另验。

PinK 的键鼠射击工程可以按[接入说明](../hooks/pink-shooter-stop.md)启用 Stop Hook。在该项目中，使用上面的 `run` 命令记录当前版本的试玩证据。源码变化后缺少有效证据，Hook 会要求 Agent 继续补测。
