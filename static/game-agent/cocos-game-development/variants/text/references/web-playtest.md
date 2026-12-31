# 编写当前游戏的浏览器验收

在游戏根创建 `settings/game-agent-playtest.json`。先根据用户原文确认启动场景、输入、成功和失败路径、重开条件。对每项玩家可见结果写一个或多个步骤。用户要求的第二关或结算必须实际走到。已有方案应与当前原需求逐项核对，保留已有约束。修复游戏时保持原断言。不要给游戏加入替代输入或伪造验收结果的接口。以下结构只示范 JSON 语义，需换成本工程已有节点、字段和玩法。

```json
{
  "intent": "按空格切换电源，再按一次关闭",
  "scene": "assets/scenes/Main.tscene",
  "viewport": [960, 640],
  "steps": [
    {
      "requirement": "按空格切换电源",
      "inputs": [{"key": "Space", "holdMs": 80}],
      "observe": {"node": "Canvas/Switch", "component": "Switch", "field": "powered"},
      "before": false,
      "after": true
    },
    {
      "requirement": "再按一次关闭",
      "inputs": [{"key": "Space"}],
      "observe": {"node": "Canvas/Switch", "component": "Switch", "field": "powered"},
      "before": true,
      "after": false
    }
  ]
}
```

`intent` 保留用户的游戏需求，`requirement` 引用其中的原文。每步先等待 `before`，实际输入后再读 `after`。状态变化可以从场景根向下按精确节点路径读取公开属性，例如省略 `component` 后用 `field: "position.x"` 观察节点位置。数值差用 `before: 0, delta: 2` 表示至少增加 2，也可使用负阈值。需要看颜色时用 `observe: {"pixel": [0.5, 0.4], "tolerance": 12}` 和两个不同的 RGB 数组。取样来自游戏画布的浏览器截图。坐标是从画布左上角开始的 0 至 1 比例，右边界和下边界不含 1。点击用 `{"click":[0.5,0.4]}`。每步可依序执行多个输入，等待变化用 `timeoutMs`（200–15000）。

要验收“胜利后再点一次不加分”或“冷却时不能再次释放”，用 `unchanged: true` 和明确的 `before`，省略 `after` 和 `delta`。先用相同的操作、按键时长或点击位置和同一观察目标完成一次正向变化。下面两步接在第二次得分之后，两个步骤名都要出现在 `intent` 中。

```json
[
  { "requirement": "第三击获胜", "inputs": [{"click":[0.5,0.4]}],
    "observe": {"node":"Game","component":"TapRound","field":"scoreLabel.string"}, "before":"2/3", "after":"3/3 胜利" },
  { "requirement": "胜利后再点一次不加分", "inputs": [{"click":[0.5,0.4]}],
    "observe": {"node":"Game","component":"TapRound","field":"scoreLabel.string"}, "before":"3/3 胜利", "unchanged":true, "timeoutMs":800 }
]
```

在输入前开始采样，持续到最后一次松键或点击后的 `timeoutMs`。采到玩家状态短暂改变也会失败。对照页自行变化时保留待验。回执记录采样次数和观察时长，间隔内未采到的瞬变无法保证检出。按需求继续验证重开。

在工程根运行 `cocos tools playtest`。回执含启动阶段、源码和方案摘要、首个错误及证据路径。失败时按回执的知识路径读对应章节，核对实际 SDK，修改游戏后重试。交付真实操作、观测值与截图，明确当前方案未覆盖的行为。方案缺失、空白、未观察到预期变化、浏览器异常或所需输入未通过时保留待验。

以 `status` 判断是否通过。`execution: COMPLETED` 只说明已收到有效的浏览器报告。首次构建允许编译器生成缓存。回放期间缓存变化，或试玩期间源码、方案、SDK 输入或项目依赖发生变化，验收返回 `UNVERIFIED`，需用最新版本重跑。读 `stage`、`build_exit_code`、`browser_exit_code` 和 `build_evidence` 定位问题。拆分 CLI 写出的实际 CLI 和 Engine 身份见 `sdk_initialization`，旧 SDK 或初始化前失败时该字段为空。

拆分 SDK 按本次 `--engine-path`、已登记的显式引擎、`COCOS_ENGINE_ROOT`、项目或 CLI 默认配置依次选择引擎。用 `cocos --engine-path <引擎目录> tools playtest` 可临时指定。普通请求和 Stop 不继承宿主单独指定的引擎。宿主与请求的选择来源或实际 SDK 不一致时转前台，原绑定保持不变。若只有宿主能监听端口，按请求的相同参数和环境重启 `tools playtest --serve`。升级前安装的托管客户端需执行 `cocos agent install --upgrade`，开发者自建入口请维护者核对。

`reused: true` 表示复用已有报告和截图。复用前核对实际构建环境、SDK、项目和上层工作区的 node_modules、Node、Playwright 和浏览器。发现跨域或非 GET 请求、WebSocket、EventSource、Service Worker 或弹窗时，托管试玩保留本次实测结果，`local_resources_only` 为 false，下次重新试玩。外部工作区依赖或浏览器身份不明时也会重跑。无法核实构建输入时保留 `UNVERIFIED`。动态拼接的模块路径应改用字面量或显式分支。切换 SDK 绑定后需核对回执中的实际版本。

每个输入只写一种操作。先按空格再点击时用 `"inputs":[{"key":"Space"},{"click":[0.5,0.5]}]`。回执按执行顺序记录成功发出的输入。默认检查操作截图和响应窗口结束后去掉 Profiler 的最终画面，开场截图不能代替最终画面。只有纯色或只有 Profiler 面板时保留 `UNVERIFIED`，先检查相机可见层、裁剪和场景入口。需要验收颜色、局部变化或文字时仍要指定像素、HUD 目标或核对玩家截图。

项目扩展启用的 `asset-db.mount` 目录会按原相对路径进入构建副本，内容变化会使旧回执失效。挂载越出工程或无法隔离复制时保留待验。关卡会加载其他场景时，在顶层 `extraScenes` 列出相应路径，例如 `["assets/scenes/Level2.tscene"]`。启动场景和附加场景均使用相对工程根的 `.tscene` 路径。扩展名与项目格式不符时，客户端在构建前返回 `UNVERIFIED`，阶段为 `plan`。

每批回放在输入前核对玩家页、对照页和参考页的启动场景。`browser.json` 的 `launchScenes` 记录各页实测的场景名和 UUID。若同名场景的 UUID 与 `scene` 对应的 `.meta` 不一致，检查构建入口和启动脚本。缺少 UUID 时保留待验。开始操作后可以正常切关。

## 可选的项目目标和验收

涉及多轮修复、独立 QA 或明确的性能、视觉门槛时，才使用 Game Goal。验收方把本轮需求落实到现有方案，开发者确认后运行 `cocos agent goal set`，一次锁定一个计划。已有目标用 `status` 查询。宿主负责继续执行，Cocos 不启动模型。助手按开工回执执行本轮原文绑定后，只运行 `cocos agent goal verify`。命令行单独验证不需要聊天绑定。通过即交付，失败先看首错，修实现后重测。禁止为通过测试而改动验收条件。需求确实改变时，经开发者同意才用 `cocos agent goal clear <id>` 重设。暂停或恢复用 `pause`、`resume`。

`set` 和 `resume` 会先计算分批重放、输入等待和性能采样的时间。总请求时限为 450 秒，预留 30 秒复核证据。预计耗时达到 420 秒时不会锁定或恢复目标。构建后还会核对实际剩余时间。若需拆分，先与开发者确认，保留全部验收要求。

按需给已有方案增加以下顶层属性，两项可单独使用。阈值须从实际需求确定。

```json
{
  "quality": {
    "performance": { "samples": 60, "maxP95Ms": 50 },
    "visual": [{ "region": [0.5, 0.78, 0.4, 0.2], "color": [20, 225, 249], "tolerance": 42, "minRatio": 0.002 }]
  }
}
```

- 最后一步完成后，只采集页面可见且 Cocos 帧计数前进的帧间隔。样本量 20 到 180，默认 60。P95 超限为 FAIL，缺少帧数据为 UNVERIFIED。显式性能验收重新测量。这个数值无法单独证明 GPU 时间或目标设备性能。
- 最多八个区域。在隐藏统计面板的最终截图中，以左上角为原点按归一化的 x、y、宽、高指定范围，统计每个 RGB 通道在容差内的像素占比。区域覆盖到的部分像素也计入，恰好落在右边界和下边界之外的像素不计。例如 100×100 截图的 `[0.1, 0, 0.2, 1]` 只统计第 10 到 29 列（从 0 开始）。用 `meshEffect` 验证实际渲染资源，遮挡用 `profilerHud`。锁定方案之外的美术评价仍需人工看图。
- 只查看简要结果和首个诊断。怀疑误判时再查 evidence 对应的 browser.json、逐帧数据和截图。`verify --full` 可查看完整 SDK 和源码身份。

## 将验收步骤关联到 PinK 本轮需求

Agent 在有可运行内容后，按原需求生成或复用方案。用开工上下文里的当前请求编号设置 `REQUEST_ID`。例如用户要求“点击第一个开关关闭，再点击打开”，Agent 核对方案后自行从游戏根执行以下命令，并在末尾列出本轮需要验收的步骤。

```sh
cocos tools playtest bind "$REQUEST_ID" "点击第一个开关关闭" "再点击打开"
```

PinK 终端找不到 `cocos` 时，Agent 从游戏根使用开工回执里的 Node 备用命令。命令使用 Hook 当前的 Node 路径和工程内的 `web-request.cjs`，关联的仍是同一个请求编号。

每个名称须引用本轮原文，可关联某步的 `requirement` 或 `profilerHud.targets` 中的 `name`。若现有步骤已经验证相同动作，但本轮用户换了说法，可在核实输入与结果后给该步添加 `"alsoCovers": ["本轮的原文表述"]`。保留已有断言，增加本轮新增的步骤。关联写入本机数据库，不会修改游戏方案。方案修改后用本轮编号重新关联，纯游戏源码修复可以直接重试。独立 CLI 可随时复验现有方案。Stop 的 PASS 列出本轮关联的步骤，验收人仍须逐项核对用户原文的覆盖情况。

PinK 的本轮模型请求中断时，保留聊天显示的模型错误及已有试玩回执。后续开发继续使用 Agent 的开工上下文生成并关联当前方案。

回放优先使用 `#GameCanvas`，找不到时选首个可见画布。玩家页与对照页重放相同历史，达到相同前态后只向玩家页发送当前输入。对照页从输入开始观察到最后一次输入后的 `timeoutMs`（默认 2500 毫秒），即使玩家页提前成功也继续观察。对照页自行达标或两页无法对齐时返回 `UNVERIFIED`。每个对照页从开场同步接收之前的操作，只跳过自己负责的步骤，之后退出。每批最多验证三步，后续批次在新页面上重放前序操作。随机或连续运动的玩法选可重复的起点和稳定的观测值。需要确认画面时加像素断言或另行核对截图。超出总时限时按可独立复现的场景拆分方案，保留全部验收要求。

## 检查调试统计是否盖住玩家要读的 HUD

目标配方、操作提示、分数等内容必须看清时，在方案中登记 `profilerHud`。`afterStep: 0` 检查开场，正整数检查相应玩家步骤完成后的画面。`node` 使用当前场景中的活动 `cc.Label` 或 `cc.Sprite` 精确路径。也可用 `rect` 指定从画布左上角起算的 `[x,y,宽,高]` 比例。区域适用于自绘文字和复杂 HUD。

```json
{
  "afterStep": 2,
  "targets": [
    {"name": "目标配方", "node": "Canvas/HUD/Recipe"},
    {"name": "操作提示", "rect": [0.08, 0.74, 0.20, 0.06]}
  ]
}
```

把以上对象放在方案顶层的 `profilerHud` 字段。一份方案可在一个时点检查至多四项。开发者有意让 Profiler 覆盖某个区域时，对该项设置 `"allowOverlap": true`，报告仍记录实测影响。没有登记 HUD 的方案沿用原有试玩步骤。

`hud-player.png` 保留玩家实际看到的画面。独立对照页重放前序玩家输入，然后暂停 Cocos 场景逻辑，截图比较统计面板显示、隐藏、恢复后的像素。节点检查另行临时隐藏该节点的渲染组件，仅计算实际绘制的像素。已确认不允许的重叠会给出 FAIL。对照页不能稳定复现、节点不可测或证据不足时返回 UNVERIFIED。发现重叠后可调整游戏的调试显示或 HUD 布局，按同一方案重新试玩。统计初始关闭时会记录 `stats-hidden`。这里验证的是所选视口、时点和登记内容受到 Profiler 的画面影响，文字是否可读及其他遮挡仍可通过玩家截图核对。

## 检查实际使用的 3D Effect 和材质实例

要求特定自定义 Effect 或分对象更新材质时，在顶层加入可选的 `meshEffect`。普通试玩会从实际工程的 Effect 元数据取得 UUID，从场景根按路径定位启用的 MeshRenderer，并用 `getRenderMaterial` 只读取得当前渲染材质。每个目标的 Effect UUID、非空 Pass 和材质对象身份会写入回执。要求独立改色时将 `independent` 置为 true，同时用玩家真实按键和像素步骤观察选中对象与相邻对象。GPU draw 次数需另用图形采集。例子对应场景下两个塔节点的核心，项目应填写自己的实际路径。

```json
{
  "meshEffect": {
    "asset": "assets/resources/TowerLight.effect",
    "nodes": ["WestTower/Core", "EastTower/Core"],
    "slot": 0,
    "independent": true,
    "afterStep": 1
  }
}
```

`afterStep: 0` 检查初始场景。省略时检查最后一步。在对照页暂停场景，逐个隐藏并恢复 MeshRenderer，记录随渲染组件变化并恢复的像素数 `visiblePixels`。无法确认贡献时保留待验。应选择能稳定看到目标的时点，逐材质槽颜色和动画效果另加像素断言。若缺少对应资产或节点，应先核对资源与节点路径。构建进程成功但指定 Effect 导入失败时，回执会带上匹配文件的 EFX 编译错误以及构建日志。运行时出现缺失资源时，也会尝试把被点名的资源与本次构建的 EFX 诊断对应。
