---
name: cocos-game-development
description: 在 Cocos 游戏、cocos-cli 和 cocos4 项目中开发玩法、场景、材质、引擎与小游戏，使用当前版本接口并按需学习能力变化。
---

版本不明或跨版本时，先运行 `cocos tools profile --guide`，只用对应版本指引。Creator 2.x 和 3.x 沿用原编辑器验证。

如果 PinK 或其他宿主已返回本轮 Cocos 开工检查状态，直接使用该结果。否则从目标工程根执行一次 `cocos tools engine-update check`。任务匹配下文的 `--task` 时直接追加该参数。已检查过且需要另一项指引时，用 `cocos tools engine-update task <任务名>`。

- 仅遇到 `AGENT_UPDATE` 时按[工具包更新](references/updates.md#工具包更新)询问并代办。引擎学习单独授权。
- `CURRENT` 或 `DEFERRED` 直接开工。同一任务复用这次检查与已读指引。任务指引足以执行时，先在当前启动场景完成一次可操作的玩法，再按实际错误或 `API_UNRESOLVED` 查询单项能力。增量学习说明用于处理待确认或已经获准的更新。
- `FIRST` 或 `UPDATE` 向开发者展示来源日期和变化，询问本地学习、从 Git 更新后学习或暂缓。当前回执里的场景挂载和 API 可以用于本次玩法。开发者选定后按[增量学习](references/updates.md)执行。`LEARNING` 继续此前获准的版本。
- 若已启用远端跟踪且出现 `REMOTE`，按[上游检查](references/upstream.md)询问是否同步；远端查询失败仍可用本地版本。
- 出现 `SOURCES_LIMITED` 或找不到来源时，从实际启动参数或游戏生成的声明定位引擎，详见[来源识别](references/updates.md#定位来源)。开发者的 Skill、Rule、Hook 和 AGENTS.md 各自保留，改写任何定制须单独展示差异并获得同意。

需要其他指引时，从下表选一项。查单个 API 直接运行 `cocos tools capabilities <符号> --project . --kind api --exact --limit 3`。需要本项目经验时用 `cocos tools engine-update notes --area <主题> --limit 2`。编辑资产时按[项目规则](references/rules.md)处理。

主 Agent 默认完成实现和实际试玩。遇到规则冲突、同一 Cocos 故障经一次针对性修复仍复现，或高影响行为缺少可核验的验收时，才读[按需介入角色](references/role-intervention.md)。先用当前 SDK 的一个专题解决引擎问题。本轮验收已完整通过时直接交付。

| 当前需要完成的事 | 主题与入口 |
| --- | --- |
| 锁定 Game Goal、独立复核玩法、帧间隔或指定区域画面 | [目标和验收](references/web-playtest.md#可选的项目目标和验收) |
| 查已打开场景中的节点、组件属性或资源 | `cocos tools headless snapshot --node <路径>`，有确定预期时用 `verify`。编辑态与游戏实测分开。 |
| 在 PinK 新工程确认规则生效并验收首个可玩回合 | [PinK 接入与试玩验收](references/pink-playtest.md) |
| 做按钮界面或键盘棋盘 | `--task ui-buttons` 或 `--task keyboard-grid` |
| 从空白 3D 工程实现第一个可操作的关卡 | `--task first-playable-3d` · [从空 3D 场景到第一次可玩预览](references/first-playable-3d.md) |
| 编辑了玩家能操作或看见的内容，准备交付 | [实际预览和试玩](references/delivery-playtest.md) |
| 查某个类、成员、引擎 feature、注册工具或陌生子系统的用法 | `api` · [按符号或模块查能力](references/capabilities.md) |
| 导入 Spine、播放骨骼动画、处理帧事件、换装或抢断 | `--task spine-animation` · [骨骼资产与动画事件](references/spine.md) |
| 做玩法、输入、UI、动画、物理、音频、存档、资源加载 | `gameplay` · [可玩回合与玩家验收](references/gameplay.md) |
| 持久化增删改场景、节点、组件、Prefab，使用 CLI 或 MCP | `scene / cli / mcp` · [场景操作与工具协议](references/cli.md) |
| 写或修改 .effect、移植 GLSL、排查 shader 编译 | `--task effect-material` · [模板、编译、材质绑定与画面](references/effect.md) |
| 更新运行时网格的顶点、拓扑或包围盒 | `--task dynamic-mesh` · [运行时更新网格](references/render-engine.md#运行时更新网格) |
| 分流 CPU 计算、使用 WorkerPool、排查 Worker 脚本包或同步回退 | `--task worker-multithreading` · [Worker 与多线程](references/worker-multithreading.md) |
| 自定义管线、后处理与引擎编译 | `--task custom-pipeline` · [渲染与引擎](references/render-engine.md) |
| 核对运行图形设备、GFX / RHI 资源或后端能力 | `--task gfx-backend` · [GFX 与 RHI](references/gfx-rhi.md) |
| 定位掉帧、分析录制、对象与 Draw 归因 | `--task profiler-capture` · [引擎统计、商店 Profiler 与 MCP](references/profiler.md) |
| 对接平台 SDK、小游戏构建或修改公开 API | `--task mini-game-platform` · [平台与 API](references/platform-api.md) |
| 排查同一功能在 Web、小游戏或原生表现不同 | `platform` · [平台能力与真机验证](references/platform-checks.md) |

首次连接实际 MCP 或复测目标设备能力时，把可重复的契约/能力写入[运行观察](references/runtime-probes.md)，按返回状态处理变化。

游戏行为交付前实际启动预览、执行玩家输入并读回结果。画面、移动、跳跃、射击涉及本次需求时逐项测试，记录报告和截图。只有实际试玩通过才能标记已验收。持久化编辑保存、重开并回读。开发中得到可重复验证的用法时，可将操作和证据写入[项目学习库](references/updates.md#积累项目经验)。Skill、Rule 和 Hook 的改动由独立的工具包维护任务处理。

已登记项目试玩客户端时，使用开工回执里的入口。可玩版本就绪后，由 Agent 按本轮原需求补齐并关联试玩方案，再执行预览验收。维修先取得当前失败，只读受影响的项目代码，做能够解决已确认问题的最小改动再复验。回执有 `next_step` 时先用它，涉及不明用法再查 `knowledge` 对应章节或查询单个 API。仍需阅读工作区外的 SDK 时，根据项目声明和首错定位到具体 API 与行段。看到当前版本的浏览器 PASS 覆盖需求时，直接汇报修复和已通过的玩家操作。本轮交付复用该回执。
