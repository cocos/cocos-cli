# 可选的 Git 上游检查

游戏使用检出的引擎源码或 CLI 源码时，可以在任务开始时检查所跟踪分支是否出现本地尚未包含的提交。先按[引擎更新工作流](updates.md)确认游戏实际使用的来源。只有团队决定关注远端时，才在游戏根目录为该来源执行一次：

```sh
python3 .agents/skills/cocos-game-development/scripts/engine_update.py watch --source engine --minutes 60
```

CLI 源码要单独启用，将 `engine` 换为 `cli`。之后沿用正常的开工命令：

```sh
python3 .agents/skills/cocos-game-development/scripts/engine_update.py check
```

检查读取当前检出分支实际配置的上游，只向该远端查询目标 `refs/heads/…` 的提交 ID。相同分支和远端在设定间隔内复用缓存；切换本地分支、更改跟踪引用或远端地址会重新查。若本地刚前进到已缓存的远端提交，检查会立即重新判断两者关系。远端查询使用本机已有的非交互权限，有超时限制。

| 看到的结果 | 如何处理 |
|---|---|
| 没有远端提示 | 远端 ID 与本机一致，或现有本地历史已包含该 ID。继续看本机引擎、声明及构建工具的检查结果。 |
| `REMOTE engine <id>` 或 `REMOTE cli <id>` | 记录来源及远端 ID。它可能是前进、历史分叉或远端改写；先按团队流程决定是否更新本地。暂缓时保留同一 ID 以便复核。游戏当前行为仍按本地快照验证。 |
| `UPSTREAM_UNAVAILABLE` | 查看原因。未配置跟踪分支时，核对本机实际选择的工作树和分支。超时、离线或权限不足时继续本地检查，查询在间隔到期后重试；远端已删除跟踪分支时联系该仓库维护者核对。 |

开发者选择暂缓时，将 `REMOTE` 输出的完整 ID 传给 `python3 .agents/skills/cocos-game-development/scripts/engine_update.py defer-remote --source engine <id>`。后续检查静默该 ID，远端出现不同提交时再次提示。

这条检查只运行只读的 Git 查询。更新本地检出、更新 CLI 所用的引擎、重建、验证游戏需要分别执行。游戏只提供二进制、声明文件，或使用固定提交的 detached HEAD 时，直接使用本地更新工作流。

要撤销一个来源的远端检查，从游戏根目录执行：

```sh
python3 .agents/skills/cocos-game-development/scripts/engine_update.py unwatch --source engine
```
