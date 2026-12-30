# Claude Code 可选资产编辑提示

如希望 Claude 在直接改写 Cocos 资源后复查序列化结果，可在**游戏项目根目录**接入此命令 Hook。它从标准输入读取事件，对项目 `assets/` 下的 `.tscene`、`.tprefab` 和 `.meta` 改动返回一条简短的 `additionalContext`。处理过程中不写文件、不运行导入器，不把资产内容或路径拼进提示。它与 Git 提交前检查各自独立。[Claude Code Hooks 协议](https://code.claude.com/docs/en/hooks#posttooluse)

1. 从游戏根运行 `cocos agent install`，确认项目工具目录中存在 `tools/cocos-game-development/hooks/claude-asset-review.cjs`。使用 Cocos CLI 的 Node.js。
2. 将下列条目合并进项目的 `.claude/settings.local.json`（个人使用）或 `.claude/settings.json`（团队共享）。已有 `PostToolUse` 时追加数组元素，保留原配置。以下命令使用 macOS/Linux shell。
3. 在此游戏根目录启动 Claude Code，用 `/hooks` 确认该 handler 已加载。用现有测试场景完成一次小修改，确认收到 `tscene-validate` 提示。按[文本场景与预制体](../references/tscene.md)校验改动，回读场景的节点路径、组件挂载和资源引用。预制体还应检查根节点与实例覆盖。要停用，移除这个数组元素即可。

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "^(Write|Edit|MultiEdit|Bash)$",
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PROJECT_DIR}/tools/cocos-game-development/hooks/claude-asset-review.cjs\"",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

`Write`、`Edit` 读取 `tool_input.file_path`。也兼容仍以同一字段报告的 `MultiEdit` 事件。批量改文件的 Bash 操作只消费宿主报告的 `tool_response.bashEditDiff.changedFiles`，一次调用每类资源最多提醒一次。该字段在支持此功能并实际记录 diff 的 Claude Code 环境才会出现。事件来源没有提供改动路径时脚本静默退出。边界取自 `CLAUDE_PROJECT_DIR`，不会随 shell 的 `cd` 扩大。从工作树根目录单独启动会话可使该工作树成为项目。通过 Cocos MCP 编辑的资产遵循技能中该操作的读回流程。[宿主的文件变动记录](https://code.claude.com/docs/en/hooks#bash)

从游戏项目根目录运行以下本地协议自检，仅使用模拟事件，磁盘上无需存在对应场景（需要项目有 `assets/` 目录）。第一条应输出含 `hookSpecificOutput.additionalContext` 的 JSON，第二条无输出。

```sh
node -e 'console.log(JSON.stringify({hook_event_name:"PostToolUse",tool_name:"Edit",tool_input:{file_path:require("node:path").resolve("assets/Test.tscene")}}))' | CLAUDE_PROJECT_DIR="$PWD" node tools/cocos-game-development/hooks/claude-asset-review.cjs
printf '{}' | CLAUDE_PROJECT_DIR="$PWD" node tools/cocos-game-development/hooks/claude-asset-review.cjs
```

从 cocos-cli 仓库根运行 `node --test tests/game-tools-hooks.test.cjs` 可检查实际 stdin/stdout 协议、批量去重、越界与符号链接等用例。测试使用临时目录，无需打开 Claude 会话。
