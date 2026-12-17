# PinK 键鼠射击工程的可选试玩门禁

当任务改变游戏内容时，这个模板要求浏览器验收当前画面、移动、跳跃和射击，适合同时具备这四项操作的工程。其他玩法按游戏任务选择可观察的玩家操作。项目安装 Skill 后，维护者可以单独决定是否启用此 Hook。

## 接入工程

1. 在游戏根目录打开 PinK，确认使用本地 Agent，工作区已受信任，设置 `chat.useHooks` 已开启，`chat.hookFilesLocations` 包含 `.github/hooks`。按[独立试玩流程](../references/delivery-playtest.md#自动验收-3d-横版射击)用 `cocos build --playtest-proof` 生成带本地来源记录的 Web 产物，准备预览服务和该游戏的键鼠射击试玩配置，先用 `cocos tools playtest-gate --project <游戏根> run --config <试玩配置>` 跑通四项验收。
2. 将 `tools/cocos-game-development/hooks/pink-shooter-hooks.json` 复制为游戏根下的 `.github/hooks/cocos-playtest.json`。两个事件从项目工具目录启动执行器。macOS 和 Windows 都使用安装时登记的本机 Node。已有同名配置时合并两个事件的命令。
3. 发送一个新请求。`UserPromptSubmit` 记录游戏文件、试玩配置和最近一次试玩。纯讨论且这些信息未变时直接放行。明确要求开发或试玩游戏、本轮改动游戏、切换配置或发起新试玩时，`Stop` 只接受最新一次试玩的有效 PASS。保持预览服务在线，以便核对页面和脚本是否仍对应通过的版本。缺证时 Agent 会收到补测要求，下一次 Stop 仍缺证时 PinK 显示未验收并终止这一轮。发送新请求可继续处理。需撤销时，移除上述两个命令。

可在 PinK 的 **PinK Chat Hooks** 输出通道核对两个事件及实际命令。PinK 0.0.2.2 的会话列表在硬中止后会显示「已完成」。展开对话末尾的「被 Stop 挂钩阻止」查看未验收原因，并用 `cocos tools playtest-gate status` 核对试玩结果。已有请求中途才打开 Hook 时需再发送一次新请求，才能记录修改前基线。仅有构建成功或历史截图时，门禁仍会要求当前代码的试玩证据。明确取消、应用退出、未受信任工作区或其他聊天宿主的结束行为由各自宿主控制。

## 本地协议与状态

PinK 产品版本 0.0.2.2、工作台 1.127.0 中，内置 Copilot 的主 Agent 工具循环调用 `UserPromptSubmit` 和 `Stop`。工作台用所配置工作区作为命令工作目录。Hook 通过标准输入接收 JSON，只读取事件名、会话标识与工作目录。校验器通过固定程序和参数调用。会话提示、对话文件、命令输出不存入 Hook 状态；游戏的 `temp/cocos-playtest-hooks.sqlite3` 仅存会话标识摘要、游戏文件摘要和重试状态。清理工程 temp 后从新的用户请求开始。

该版本工作台把 `hookSpecificOutput.decision="block"` 和非空 `reason` 作为下一轮上下文，并在自动继续时传入 `stop_hook_active=true`。本 Hook 按自身每个会话的重试状态决定何时返回 `continue=false` 和 `stopReason`，可与其他 Stop Hook 共用。后续 PinK 发行版接入时，在隔离工程依次验证纯讨论、源码变动且缺证、补测成功、两次缺证四种情况，并核对运行日志。VS Code 上游的配置参考见[工作台 Hooks 手册](https://code.visualstudio.com/docs/agent-customization/hooks)。
