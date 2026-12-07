# PinK 重复读取保护

这个可选 Hook 检查 PinK 内置 `read_file` 在同一会话、本次提交中已经读过的内容。对相同文件和相同行范围，成功读取两次后，接下来 90 秒内再次读取会收到拒绝原因。对于不同范围，如果此前的读取已经完整包含了本次请求的每一行，可以回查一次。该回查成功后，90 秒内再次请求已覆盖的行会收到提示，可继续读新行、编辑文件或运行预览。连续拒绝不会延长窗口。

## 接入项目

在 PinK 本地 Agent 的受信任工作区启用 `chat.useHooks`，确认 `chat.hookFilesLocations` 包含 `.github/hooks`。安装本技能后，可将下面配置保存为项目的 `.github/hooks/cocos-read-progress.json`。已有同名文件时，把三个命令追加到对应事件数组。例子适用于技能位于 `.agents/skills/cocos-game-development` 的项目。三个事件都需要设置 `cwd` 为项目根。

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "type": "command",
        "command": "python3 .agents/skills/cocos-game-development/hooks/pink_progress_guard.py",
        "windows": "py -3 .agents/skills/cocos-game-development/hooks/pink_progress_guard.py",
        "cwd": ".",
        "timeout": 5
      }
    ],
    "PreToolUse": [
      {
        "type": "command",
        "command": "python3 .agents/skills/cocos-game-development/hooks/pink_progress_guard.py",
        "windows": "py -3 .agents/skills/cocos-game-development/hooks/pink_progress_guard.py",
        "cwd": ".",
        "timeout": 5
      }
    ],
    "PostToolUse": [
      {
        "type": "command",
        "command": "python3 .agents/skills/cocos-game-development/hooks/pink_progress_guard.py",
        "windows": "py -3 .agents/skills/cocos-game-development/hooks/pink_progress_guard.py",
        "cwd": ".",
        "timeout": 5
      }
    ]
  }
}
```

## 范围和恢复条件

- 只处理 `assets` 下的脚本、场景、Prefab、材质、Effect、Chunk 及其元数据，以及项目 `AGENTS.md`、本包入口和 `references`、`examples` 中的 Markdown 或 TypeScript 文件。文件须是 2 MiB 以内的普通文件。跳过隐藏路径、符号链接、硬链接、外部路径及其他工具。Shell 和沙箱终端中的 `cat` 仍由宿主处理。
- 对不同范围，Hook 合并同一磁盘版本最近 10 分钟内成功读取的行区间。例如先读第 1–150 行和第 151–250 行，再读第 130–180 行，可以成功回查一次。紧接着读第 85–130 行会被拦截；若读第 245–260 行，则包含新的行，可以继续。如中间有未读过的一行，整个请求也可以执行。新提交和不同会话独立计数。
- 只有 `startLine/endLine` 显式请求且每次不超过 300 行时，Hook 才用于跨范围判断。记录中的区间裁到磁盘文件实际末行，只计能按 UTF-8 读取、且此次范围内每行不超过 2,000 个 UTF-16 单元的文本。较宽范围和 `offset/limit` 调用沿用相同参数的重复检查。仅成功返回的原生工具调用计入区间或消耗回查机会；多个读取在首次成功回调之前并发发出时，仍可能同时执行。
- 已保存的文件发生变化或窗口到期即可重新读取同一范围。PinK 能从尚未保存的编辑器缓冲区读取内容，Hook 只能校验磁盘文件。该情形可以先保存文件，或等窗口到期后刷新。宿主缺少事件字段、状态不可写或响应格式无法确认时，Hook 返回空对象，由 PinK 正常处理调用。
- 状态文件位于 `temp/cocos-read-progress.sqlite3`。只保留散列、行号边界、次数及时间。新的提交清除此会话上一次提交的状态，并清理七天前的会话。只检查显式请求的单个路径，首次读取不会打开源文件内容。取得匹配的原生工具完成事件后才计算文件字节摘要。停用时移除上述三项配置即可。

## 核验

在装有 PinK 的临时 Cocos 项目里发起一个请求，通过内置文件读取工具顺次读取同一个现有脚本的同一范围三次。确认前两次返回源码，第三次的工具结果给出重复读取原因。接着读至少包含一个新行的范围，应能获得对应内容。验证跨范围规则时，另发一个请求，对一份超过 260 行的文件按上面的 1–150、151–250、130–180、85–130、245–260 顺序读取，预期结果依次为可读、可读、可读、拒绝、可读。保存一次文件修改后再读原范围，应能拿到新版本。重新提交一个请求时，此前记录不影响第一读。

本机 PinK 0.0.2.2 的 Copilot 扩展中，`executePreToolUseHook` 接收 `tool_name`、`tool_input` 和 `tool_use_id`。其内置 `read_file` 支持 `filePath/startLine/endLine` 和 `filePath/offset/limit` 两类输入。Workbench 的 `_handlePreToolUseDenial` 在工具执行前应用 `hookSpecificOutput.permissionDecision` 并向模型返回 `permissionDecisionReason`。成功的读取返回 `LanguageModelPromptTsxPart`，宿主组装 Post 时只拼接文本部件，因此本实现接受对应调用的空 `tool_response`。工具抛错或 Pre 拒绝时不会走这条成功分支。协议中没有人工请求 ID 或 `isSystemInitiated`。如果某个系统续轮也触发 `UserPromptSubmit`，它会像新提交一样重置计数。

PinK 0.0.2.2 的显式行号从 1 开始、包含末行，两端裁到文件行数。`SBr` 只在另一种 `offset/limit` 模式里使用 2,000 行上限，`rBe` 在两种模式下都会截断单个过长的行。实测显式请求的第 1–150 与第 1–300 行均能逐行匹配文件，300 行是本 Hook 采用的保守范围。宿主的成功事件表明工具完成了读取，模型后续实际保留多少上下文仍取决于宿主。

从引擎仓库根执行本地测试。

```sh
python3 -B -m unittest discover -s docs/game-agent/cocos-game-development/hooks -p 'test_pink_progress_guard.py'
```
