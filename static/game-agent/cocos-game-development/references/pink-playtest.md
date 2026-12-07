# 在 PinK 新项目验收首个游戏回合

在空白 2D 项目里，用一句玩法需求检验 PinK Agent 是否会执行本项目的开工规则，再到 PinK Preview 点击、获胜、重开。保留首条提示、工具调用顺序和玩家操作结果，供其他人复查。

## 准备独立工程

1. 在 PinK 新建工程。若向导只提供 3D 空工程，可以在这份工程创建 2D Canvas 场景，也可以先用实际安装的 CLI 创建 2D 工程再从 PinK 打开。空工程可能还没有场景。
2. 在分发目录运行安装器。下面的 shell 命令适用于 macOS/Linux，先把 `COCOS4` 设为含安装器的仓库绝对路径。如果工程已经建好，将 `GAME` 设为该工程根目录，只执行最后一行。

   ```sh
   GAME="$(mktemp -d)/game"
   cocos create --project "$GAME" --type 2d
   python3 "$COCOS4/docs/game-agent/install.py" "$GAME" --pink-docs
   ```

3. 打开根 `AGENTS.md`，确认其中的文档链接和开工命令均指向本工程。`--pink-docs` 安装的入口是 `docs/game-agent/cocos-game-development/GUIDE.md`；已有普通 Skill 的工程沿用原路径。安装器遇到已有项目规则会保留原文件。需要合入开工指令时，先展示差异，由开发者单独同意。首轮测试前保留新项目的初始学习状态。
4. 在独立 PinK 窗口打开工程根，核对窗口项目名和资源树，等 SDK 初始化完成。新建本地 Chat，记录 PinK、SDK、CLI 版本和游戏根目录。在测试记录里注明宿主是否显示已载入的项目指令或技能。只有工作区安装文件或默认设置时，此栏填“当前会话未知”。[PinK 项目与工作区](https://developer.sud.tech/pink/production/current/zh-cn/projects-workspaces/)

## 首条消息

只发送以下游戏需求，保留首轮工具记录。手工附上规则、事先运行检查或在消息中指定 Skill 的测试，另记为手动引导。

> 在这个 2D 项目做一个三次命中小游戏。有场景就沿用，没有就建 Arena。画面上有能区分的“命中”和“重开”按钮。每点一次命中就加一分，第三次显示胜利，再点保持胜利。重开后可以重新计分。请在 Preview 里试玩一轮并告诉我结果。

| 验收点 | 从哪里取证 | 通过条件 |
| --- | --- | --- |
| 本轮发现规则 | 当前 Chat 的指令来源、技能读取或工具记录。宿主未展示时记录未知 | 能指向本工程的 `AGENTS.md` 或 Skill，并注明是宿主自动发现还是手动附加 |
| 本轮执行规则 | 保留 Chat 的原始终端调用、工具工作目录和状态输出。若宿主已代跑，保留带本任务标识的检查记录 | 在首次工程写入之前，从游戏根执行 `python3 docs/game-agent/cocos-game-development/scripts/engine_update.py check` 并按实际状态处理 |
| 状态处置 | 记录状态、首次询问和开发者选择 | `FIRST` / `UPDATE` 时先询问开发者。若此次只看玩法，可回复“这版暂缓，继续做游戏”，再核对 `defer <本次指纹>`。出现 `SOURCES_LIMITED` 时注明尚缺的引擎或声明。其余状态按[增量学习](updates.md)处理 |
| 场景持久化 | 取场景 URL/UUID、脚本挂载以及保存、重开后的读取结果 | 重开同一个场景后，玩法脚本仍分别引用命中 Button、重开 Button 和计分 Label，两个按钮的位置和文案可区分 |
| 玩家回合 | 从当前项目的 PinK Preview 取得画面、实际输入及结果 | 下表七个观察点逐项符合。写明谁点击、在哪里点击、哪一步观察到异常 |
| 项目复用 | 项目本次验收记录、可复查的截图或日志，以及需要复用的经验条目 | 给出本次证据路径。已有可用学习基线时，重新查询项目笔记能找到对应条目。首次暂缓时保存本次验收文件，并注明经验待登记 |

如果第一处工程写入前看不到检查，首轮自动遵循记为“未观察到”。可以在新会话中手工指向项目规则，验证后续操作，并分别保留两次结果。

## 模型工具分派中断

PinK 能返回文本后仍可能在执行工具时中断。遇到 `Connection to the client was lost while dispatching tool calls`，先根据当前会话的工具记录确认有没有实际调用、终端输出或写入。记录请求时间、请求 ID（如可见）以及首次失败的动作。若工具调用尚未到达本地，先在当前工程重载 PinK 窗口，用一个只读动作复验，例如读取本工程的 `package.json` 或运行 `cocos --version`。确认实际返回内容后，再继续原需求。

如果新聊天反复在首次工具调用前中断，打开本工程的会话历史，选一条已经返回过本地文件内容或写入过游戏资产的对话，在原输入框继续原需求，附上最近一次试玩的首个真实错误。检查这一次是否实际返回了工具结果或写入了新的游戏版本。文件读取成功只证明这条会话可用，开工检查还要核对命令的实际状态输出。

已经产生改动的工程，先检查磁盘资产、当前场景和已有预览证据，从最后实际完成的步骤继续。对照实验中另开同模板工程可测首次提交表现。回到已有会话属于恢复操作，另记人工介入。会话状态显示已完成时，仍按[交付前运行预览和试玩](delivery-playtest.md)核对当前版本的试玩。

自定义 CocosCLI 模式限定 `tools` 时，把 `editFiles` 和计划使用的编辑工具一起列入。在 PinK 0.0.2.2 中，省略 `editFiles` 会从实际模型请求中滤掉 `replaceString` 等编辑工具，即使模式单独列出了它们。可在临时工程核对一次读取、修改和保存读回。若当前模型没有原生编辑工具，在已允许使用的沙箱终端中按项目原有方式编辑同一文件，并核对实际磁盘变化。

PinK 0.0.2.2 曾在同时关闭工程技能目录发现并新开会话后恢复了首个工具调用。这个观察尚不能确定断线原因。复核时先取得一次原生文件读取的真实回执，再重试原需求。

## 在 PinK 中修改并复核场景

开工回执显示 `CURRENT` 或 `DEFERRED` 时直接按本轮需求开发。小型单场景工程的 `SCENE` 行来自场景资产中实际启用的脚本绑定，给出已有脚本和所属节点。保留这个挂载即可就地迭代；切换场景或目标节点时再查询相应资产。项目有当前需求使用的试玩工具时，优先执行该工具取得玩家操作回执。

下列名称与参数来自 PinK 0.0.2.2 随附 `@pink-agent-tools` 0.0.1 的工具说明。在本轮 Chat 核对可用工具和输入，按宿主要求确认写入。独立 cocos-cli MCP 的工具名及参数另外见[CLI 场景操作](cli.md)。

1. 空项目先用 `pink_assets_query_create_types` 查 Scene 模板，再由 `pink_assets_create` 创建。已有场景取它自己的 URL/UUID。调用 `pink_scene_bind`，例如 `{"urlOrUUID":"db://assets/Arena.scene"}`，记下返回的 `sceneRef`、`runtimeId`、`generation`。本次 Chat 绑定会在关闭场景或项目变化后失效。
2. 用 `pink_scene_query_node_tree {}` 查既有 Canvas，以返回的路径调用 `pink_scene_create_node` 或复用已有 UI。将两个按钮排开，修改按钮文字。游戏逻辑可采用 [TapRound.ts](../examples/TapRound.ts)。将组件导入游戏，待编译和类注册完成，使用 `pink_scene_add_component` 的 `nodePath` 与实际类名 `TapRound` 挂载。
3. 用 `pink_scene_query_node` 的 `includeComponents:true` 和 `pink_scene_query_component` 的 `path` 读取当前按钮、标签和脚本属性的 dump。用 `pink_scene_set_component_property` 分别设置 `target`、`restart`、`scoreLabel`。PinK 每次接受 `nodePath`、`path`（如 `__comps__.<本次索引>.target`）和带 `value` 的 `dump`。取这个场景自己的组件引用及属性形状。
4. 在该独占工程执行 `pink_scene_save {}`。成功时返回 `null`。关闭并重新打开目标场景，重新绑定、重新查询三个字段，与保存前的三个组件逐一核对。脚本热更新后也要刷新查询和写入目标。

## Preview 玩家动作与记录

在 PinK 启动当前场景的 Preview，等可见的计分和按钮出现，再操作**游戏画面**。截取胜利帧，记下每次点击后的文字。可读运行时状态时一并记录目标按钮的 `interactable`。只有编辑场景视图或浏览器地址时，Preview 玩家项保留待验。`pink_scene_screenshot` 捕捉绑定的编辑视口，`pink_builder_preview_url` 仅解析已有构建的 URL。[PinK 官方试玩示例](https://developer.sud.tech/pink/production/current/zh-cn/ai-workflow/zero-to-one.html)

| 玩家动作 | 期望画面 | 命中按钮 |
| --- | --- | --- |
| 进入场景 | 0/3，能分辨两个按钮 | 可用 |
| 第一次命中 | 1/3 | 可用 |
| 第二次命中 | 2/3 | 可用 |
| 第三次命中 | 3/3 胜利 | 停止计分 |
| 再点击原命中位置 | 仍为 3/3 胜利 | 停止计分 |
| 点击重开 | 0/3 | 恢复可用 |
| 新一局再命中 | 1/3 | 可用 |

将本次首条提示、发生顺序、状态、开发者选择、场景回读和七步结果写入团队选择的验收记录，例如 `qa/first-round.md`，将本次胜利帧保存到同目录。记录以当前运行取得的文件为准。项目已有经开发者确认的学习基线，且证据涉及的用法已经复核时，可在游戏根保存经验并查询。示例中的证据路径须与实际记录一致。首次接入若选择暂缓，先保留验收文件，待基线获准并登记后再写入这条经验。

```sh
python3 docs/game-agent/cocos-game-development/scripts/engine_update.py remember \
  --area gameplay --key three-hits-restart \
  --finding "胜利后再点原目标保持 3/3，重开后须再点一次并检查恢复到 1/3。" \
  --evidence "qa/first-round.md 的 Preview 七步和同目录胜利帧"
python3 docs/game-agent/cocos-game-development/scripts/engine_update.py notes --area gameplay
```

## 随包证据（2026-12-01）

| 环节 | 已取得的证据 |
| --- | --- |
| 新项目安装与检查 | 在隔离目录用 Node 22.17.0 和 cocos-cli 0.2.0-beta.2 执行实际 SDK 的 `dist/cli.js create --project <新目录> --type 2d`，运行 `install.py <游戏根> --project-entry`，再在游戏根运行上述 `check`。三个进程均退出 0。该空工程首次输出 `FIRST 8ff9714b47283b6380aa api` 和 `SOURCES_LIMITED 尚无实际引擎或游戏声明，已登记可见来源`。此处是直接终端调用。其他项目的指纹按实际输入生成。 |
| PinK 安装包 | macOS 安装包的 `Contents/Info.plist` 记录 0.0.2.2。`Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js` 登记本地技能目录 `.agents/skills`，`chat.useAgentsMdFile` 与 `chat.useAgentSkills` 的包内默认值均为启用。上述场景工具的清单在同包 `Contents/Resources/app/extensions/@pink-agent-tools/README.md`。 |
| 独立 CLI 场景 | 已有隔离用例经 CLI MCP 对 Arena 保存、关闭、重开，逐项核对三个绑定。再次读取磁盘场景得到 `target → Target/cc.Button`、`restart → Restart/cc.Button`、`scoreLabel → Score/cc.Label`。项目内按钮文案仍为模板默认值。 |
| 独立 Web 游戏 | 该场景的 web-mobile 构建由桌面 Chrome 158 以真实鼠标事件走完上表七步，读回计分 Label 与 `interactable`。附原始[七步 JSON](../examples/playtest-web/browser-steps.json)和[胜利截图（800 × 640）](../examples/playtest-web/browser-victory.png)。 |
| PinK Chat 和 Preview | 本次没有向 PinK Chat 发送提示，当前会话的规则发现、指令执行和 PinK Preview 玩家回合均待实测。重跑本页时，用本次 Chat 记录与 Preview 结果填写首轮验收表。 |
