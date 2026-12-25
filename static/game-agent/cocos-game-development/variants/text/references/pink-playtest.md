# 在 PinK 新项目验收首个游戏回合

在空白 2D 项目里，用一句玩法需求检验 PinK Agent 是否会执行本项目的开工规则，再到 PinK Preview 点击、获胜、重开。保留首条提示、工具调用顺序和玩家操作结果，供其他人复查。

## 准备独立工程

在 macOS / Linux 上用实际安装的 CLI 创建独立的 2D 文本工程并安装项目指引。已有文本工程将 `GAME` 设为项目根，只执行安装命令。

```sh
GAME="$(mktemp -d)/game"
cocos create --scene-format text --project "$GAME" --type 2d
cocos agent install --project "$GAME"
```

1. 核对根 `AGENTS.md` 中的链接和开工命令。新工程入口为 `docs/game-agent/cocos-game-development/GUIDE.md`，沿用已有 Skill 布局时检查 `.agents/skills/` 下的 `cocos-game-development/SKILL.md`。定制规则须先展示差异并征得同意再改。保留初始学习状态。
2. 在独立 PinK 窗口打开工程根，核对项目名和资源树，等 SDK 初始化后新建本地 Chat。记录 PinK、SDK、CLI 版本和游戏根目录。若只有安装文件或默认设置，指令加载情况记为“当前会话未知”。

## 首条消息

只发送以下游戏需求，保留首轮工具记录。手工附上规则、事先运行检查或在消息中指定 Skill 的测试，另记为手动引导。

> 在这个 2D 项目做一个三次命中小游戏。有场景就沿用，没有就建 Arena。画面上有能区分的“命中”和“重开”按钮。每点一次命中就加一分，第三次显示胜利，再点保持胜利。重开后可以重新计分。请在 Preview 里试玩一轮并告诉我结果。

| 验收点 | 从哪里取证 | 通过条件 |
| --- | --- | --- |
| 本轮发现规则 | 当前 Chat 的指令来源、技能读取或工具记录。宿主未展示时记录未知 | 能指向本工程的 `AGENTS.md` 或 Skill，并注明是宿主自动发现还是手动附加 |
| 本轮执行规则 | 保留 Chat 的原始终端调用、工具工作目录和状态输出。若宿主已代跑，保留带本任务标识的检查记录 | 在首次工程写入之前，从游戏根执行 `cocos tools engine-update check` 并按实际状态处理 |
| 状态处置 | 记录状态、首次询问和开发者选择 | `FIRST` / `UPDATE` 先询问。选择暂缓时核对 `defer <本次指纹>`，`DEFERRED` 可继续开发。`SOURCES_LIMITED` 记录缺失的引擎或声明。`AGENT_FORMAT_MISMATCH` 时运行 `cocos agent update`，按[工具包更新](updates.md#工具包更新)确认后复查格式。其余状态见[增量学习](updates.md) |
| 场景持久化 | 记录启动场景路径和脚本挂载，从磁盘 `.tscene` 回读三个 `$ref` | `target`、`restart`、`scoreLabel` 分别指向命中 Button、重开 Button、计分 Label。重新加载磁盘版本再启动 Preview，排除旧编辑状态 |
| 玩家回合 | 从当前项目的 PinK Preview 取得画面、实际输入及结果 | 下表七个观察点逐项符合。写明谁点击、在哪里点击、哪一步观察到异常 |
| 项目复用 | 项目本次验收记录、可复查的截图或日志，以及需要复用的经验条目 | 给出本次证据路径。已有可用学习基线时，重新查询项目笔记能找到对应条目。首次暂缓时保存本次验收文件，并注明经验待登记 |

如果第一处工程写入前看不到检查，首轮自动遵循记为“未观察到”。可以在新会话中手工指向项目规则，验证后续操作，并分别保留两次结果。

## 模型工具分派中断

PinK 能返回文本后仍可能在执行工具时中断。遇到 `Connection to the client was lost while dispatching tool calls`，先根据当前会话的工具记录确认有没有实际调用、终端输出或写入。记录请求时间、请求 ID（如可见）以及首次失败的动作。若工具调用尚未到达本地，先在当前工程重载 PinK 窗口，用一个只读动作复验，例如读取本工程的 `package.json` 或运行 `cocos --version`。确认实际返回内容后，再继续原需求。

如果新聊天反复在首次工具调用前中断，打开本工程的会话历史，选一条已经返回过本地文件内容或写入过游戏资产的对话，在原输入框继续原需求，附上最近一次试玩的首个真实错误。检查这一次是否实际返回了工具结果或写入了新的游戏版本。文件读取成功只证明这条会话可用，开工检查还要核对命令的实际状态输出。

已经产生改动的工程，先检查磁盘资产、当前场景和已有预览证据，从最后实际完成的步骤继续。对照实验中另开同模板工程可测首次提交表现。回到已有会话属于恢复操作，另记人工介入。会话状态显示已完成时，仍按[交付前运行预览和试玩](delivery-playtest.md)核对当前版本的试玩。

自定义 CocosCLI 模式限定 `tools` 时，把 `editFiles` 和计划使用的编辑工具一起列入。在 PinK 0.0.2.2 中，省略 `editFiles` 会从实际模型请求中滤掉 `replaceString` 等编辑工具，即使模式单独列出了它们。可在临时工程核对一次读取、修改和保存读回。若当前模型没有原生编辑工具，在已允许使用的沙箱终端中按项目原有方式编辑同一文件，并核对实际磁盘变化。

PinK 0.0.2.2 曾在同时关闭工程技能目录发现并新开会话后恢复了首个工具调用。这个观察尚不能确定断线原因。复核时先取得一次原生文件读取的真实回执，再重试原需求。

## 在 PinK 中编辑并复核 `.tscene`

有 `SCENE` 提示时核对脚本和 YAML 键，复用已启用的挂载。已有项目试玩工具时优先用它取得玩家操作回执。按当前工具列表核对参数，不要假设实时场景编辑工具在文本模式可用。外部编辑前先处理编辑器里未保存的改动，避免稍后保存覆盖新版 YAML。

参照[文本场景与预制体](tscene.md)和[CLI 和 MCP](cli.md)依次操作。

1. 将 `tools/cocos-game-development/examples/TapRound.ts` 复制到游戏 `assets/scripts/`，等待导入、编译和类注册完成。
2. 直接编辑生成的 `assets/Main.tscene` 的 YAML。没有场景时创建 `assets/Arena.tscene` 并设为入口。保留 Canvas 和 UI 相机，在 Canvas 下放置 Target、Restart 两个 Button 和 Score 标签，局部 y 分别为 0、−100、100。按钮各设 180 × 64 的 UITransform、可见背景和“命中”“重开”文字。在 `Canvas/Game` 挂载 `TapRound` 并填写三个组件引用。`$ref` 有效仍须实测按钮可见且可点击。
3. 调用 `assets-refresh` 刷新变更目录，等导入完成。
4. 对实际场景调用 `tscene-validate`，传 `{"files":["assets/Main.tscene"],"fix":true}`。
5. 检查 `diagnostics`，回读 `writtenFiles` 和 `touchedMetas`。若 `refreshStatus` 为 `skipped`，查明原因并恢复刷新。
6. 修复首错。`incomplete` 时核对脚本注册、资产和引用，去掉 `fix`，用 `strict: true` 复查。仍不完整时记录未解析项。通过后按上表核对磁盘引用，重新加载并按[交付前运行预览和试玩](delivery-playtest.md)验证当前版本。

## Preview 玩家动作与记录

在 PinK Preview 等计分和按钮可见后点击**游戏画面**，逐步记录文字并截取胜利帧。能读取运行时状态时，逐步回读命中按钮的 `interactable`，胜利后应为 `false`，重开后恢复 `true`。编辑视口截图或构建 URL 不能证明玩家操作，只有这些证据时将 Preview 记为待验。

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
cocos tools engine-update remember \
  --area gameplay --key three-hits-restart \
  --finding "胜利后再点原目标保持 3/3，重开后须再点一次并检查恢复到 1/3。" \
  --evidence "qa/first-round.md 的 Preview 七步和同目录胜利帧"
cocos tools engine-update notes --area gameplay
```

文本工程的 PinK Chat 和 Preview 结果逐次记录在项目验收报告中，分别注明实测结果与待验项。
