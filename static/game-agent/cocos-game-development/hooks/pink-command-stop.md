# PinK 在交付时调用项目试玩命令

工程已经有能构建当前游戏、实际输入并判断玩法结果的命令时，可以让 PinK 在 Agent 结束本轮前调用它。通过 CLI 安装的项目试玩入口为 `cocos tools playtest`。

## 用已登记的项目客户端自主试玩

在游戏根放入维护者提供的 `bench-preview.cjs`、`bench-preview.js` 或 `bench-preview.mjs`，确认该命令确实运行当前版本、发送玩家输入并验证需求。从游戏根运行 `cocos agent install --use-project-preview`，在目标 PinK 工作区启用 `chat.useHooks`。安装器登记客户端 SHA256，并生成工程自己的 `UserPromptSubmit` 和 `Stop` 配置。使用随 CLI 提供的 Web 试玩时，运行 `cocos agent install` 即可。

从游戏根运行 `cocos tools playtest`。该入口执行已经登记的项目客户端，保留其阶段、源码摘要和首个诊断，并为游戏失败增加一条 `knowledge`，含已安装参考文件及相关行号。模型先读该节，再定位工程源码、修改、重验。无法匹配具体主题时，改从对应 API 查询和冻结源码位置定位。浏览器通过回执应带 `stage: "browser"`、完整的 `source` SHA256、`status: "PASS"` 和一致的进程退出码。修改实际客户端后，由维护者确认新版本并重新登记。

修复已有游戏时可先试玩原版。开发任务中修改了游戏、或明确要求开发和验收时，Stop 会请求当前版本的真实回执；同一轮最多根据新版本的失败申请三次自动修复。同一失败版本未改变时显示待验诊断。验收器中断、超时或回执协议错误也显示待验。工程 `temp/cocos-project-previews.sqlite3` 的 `previews` 表保留最近 100 次调用的来源（`author` 或 `stop`）、源码、状态、首错与推荐资料。模型是否实际读取了该资料，用原生工具记录核实。

### 从作者终端取得同一知识入口

明确要求试玩当前版本时，即使未改源码也会检查。“请试玩游戏，不需要运行单元测试”仍需试玩。只读解释或明确跳过试玩且没有改动时，Stop 可以直接结束。已修改游戏或已关联试玩方案时仍要验收。已登记的独立验收或自定义试玩会话在交付前丢失 `package.json` 或 `assets/` 时，Stop 会报告 `UNVERIFIED`。

自定义客户端在同一会话发起多次试玩时，按启动顺序只接受最新尝试。该次仍在执行、失败或待验时，更早的成功结果不能放行。

安装器通过 `.github/hooks/cocos-game-preview-feedback.json` 为 `PreToolUse` 和 `PostToolUse` 登记 `tools/cocos-game-development/hooks/pink-preview-feedback.cjs`。已有同名或自定义反馈 Hook 时，由维护者按这两个事件合并。PinK 从模型终端运行已登记的试玩客户端时，可在原工具输出旁收到一条相关引擎资料。模型首次看到的回执即使由缓存复用，也会返回指引。同一会话再次看到同版同首错会复用已给出的路径。

终端回执是 JSON，脚本允许常见的状态回显。后台命令通过同一终端 ID 的后续输出关联。PinK 没有提供文本时，可读取此次已登记项目客户端新落盘的唯一标准回执。输出或归属不明确时保持安静。监听器只读结果，不会运行客户端；终端首次送达的引擎指引记录为 `terminal`。也可沿用带 `knowledge` 的项目入口。

## 使用其他项目命令

1. 在游戏根运行维护者选定的试玩命令，确认它真的验证本次游戏。命令从当前工程读取源码，标准输出写一份最多 64 KiB 的 UTF-8 JSON；普通日志写标准错误或项目报告。回执的 `status` 为 `PASS`、`FAIL` 或 `UNVERIFIED`，`exit_code` 分别为 0、1、2，进程自身返回相同的退出码。两类失败的 `diagnostic` 写首个真实异常、源码位置或未通过的玩家步骤。通过报告、截图和操作记录留在项目试玩工具指定的位置。
2. 在已受信任的游戏工作区开启 `chat.useHooks`。将 `tools/cocos-game-development/hooks/pink-command-hooks.json` 的两条命令合并到 `.github/hooks/` 当前已启用的配置中。两项 `--preview-command` 后面放同一套固定的可执行文件和参数，支持当前系统的程序和带空格的引用参数。维护者审核 Hook 和要执行的程序后再启用。
3. 发送新需求。开工 Hook 记录 `assets/`、`settings/`、`build-templates/`、`package.json`、`tsconfig.json` 的指纹。只读任务可直接结束。修改游戏后，Stop 会运行试玩命令；收到 PASS 即允许结束，无需模型追加一次对话。
4. 玩法失败时，Stop 把第一处错误放进一次自动修复回合。源码变动后重新试玩，通过即交付。同一版本再次停止时沿用该次失败；修复后的版本仍失败时显示最后的诊断并结束自动修复。命令异常、超时、退出码矛盾或验收中途游戏又有修改时显示待验原因。完成环境修复后，开发者可以在新请求中继续。

试玩命令应能在终端无交互运行，主动管理其构建、预览进程和报告。默认命令时限为 480 秒，若需调整，在两个事件的 `--preview-command` **前面**追加相同的 `--preview-timeout <秒数>`，并为 Stop 的宿主 `timeout` 留出两次指纹检查所需的时间。若宿主提前取消 Hook 或开发者显式停止生成，应查看本次实际回执。

跨会话、手工调用或不同玩家验收配置的构建复用由试玩工具按游戏源码和验收配置决定。Hook 的会话指纹、最近状态和限长的失败诊断保存在工程 `temp/cocos-playtest-hooks.sqlite3`。已有键鼠射击工程也可沿用[由 Agent 执行四项玩家验收的门禁](pink-shooter-stop.md)。同一个验收选择一套 Stop 配置。
