---
name: cocos-game-development
description: 在使用文本场景的 Cocos 工程中编辑 YAML 场景、预制体和相机后处理，开发玩法、构建并试玩游戏。
---

在工程根复用 PinK 本轮开工回执，或运行一次 `cocos tools engine-update check`，按下表追加 `--task`。已检查过时用 `cocos tools engine-update task <任务名>`。

- `CURRENT` 或 `DEFERRED` 直接开发。`AGENT_UPDATE` 先按[工具包更新](references/updates.md#工具包更新)询问。引擎学习单独授权。
- `FIRST` 或 `UPDATE` 展示来源和变化，询问本地学习、更新后学习或暂缓。`LEARNING` 继续已获准的[增量学习](references/updates.md)。`SOURCES_LIMITED` 核对[来源](references/updates.md#定位来源)。`REMOTE` 按[上游检查](references/upstream.md)处理。

本工程直接编辑 `.tscene` 和 `.tprefab`。通用玩法示例中的建项、挂载和保存步骤统一按下表的文本场景与 CLI 指引执行。先读[项目规则](references/rules.md)，保留项目已有定制和未提交改动。

| 任务 | 入口 |
| --- | --- |
| 场景、节点、组件引用、预制体和实例覆盖 | `--task text-scene` · [文本场景与预制体](references/tscene.md) |
| 相机内置后处理（Bloom、Tone Mapping、FXAA） | `--task post-process` · [BuiltinPipelineSettings](references/tscene.md#相机内置后处理) |
| 建项、连接 MCP、导入资产、烘焙与构建 | [CLI 和 MCP](references/cli.md) |
| 空白 3D 项目的首个可玩回合 | `--task first-playable-3d` · [挂载与试玩](references/first-playable-3d.md) |
| 输入、UI、物理和游戏逻辑 | `--task ui-buttons` 或 `--task keyboard-grid` · [玩法](references/gameplay.md) |
| 骨骼动画、Worker | [spine-animation](references/spine.md) · [worker-multithreading](references/worker-multithreading.md) |
| 材质、动态网格、自定义 Pass | [effect-material](references/effect.md) · [dynamic-mesh 和 custom-pipeline](references/render-engine.md) |
| 后端与性能 | [gfx-backend](references/gfx-rhi.md) · [profiler-capture](references/profiler.md) |
| 小游戏和跨平台差异 | [mini-game-platform](references/platform-api.md) · [平台实测](references/platform-checks.md) |
| 查接口或排查持续失败 | [按符号查能力](references/capabilities.md) · [按需介入角色](references/role-intervention.md) |

改完 YAML 后运行 `tscene-validate`，回读变更。切换格式后核对开工回执和当前工具列表。修改玩家可见行为时，按[实际预览和试玩](references/delivery-playtest.md)启动游戏，执行真实输入并记录结果。已有试玩客户端时，按[浏览器验收](references/web-playtest.md)把方案关联到本轮需求，复用同版本、覆盖需求的通过回执。未验证的操作单独说明。
