---
name: cocos-game-development
description: 在使用文本场景的 Cocos 工程中编辑 YAML 场景、预制体和相机后处理，开发玩法、构建并试玩游戏。
---

版本或场景格式不明时，用 `cocos tools profile --guide` 核对。在工程根复用 PinK 或其他宿主本轮开工回执，或运行一次 `cocos tools engine-update check`，按下表追加 `--task`。已检查过时用 `cocos tools engine-update task <任务名>`。

- `CURRENT` 或 `DEFERRED` 直接开发。同一任务复用检查和指引。
- `AGENT_FORMAT_MISMATCH` 时用 `cocos agent update` 查询。收到 `AGENT_UPDATE` 先按[工具包更新](references/updates.md#工具包更新)询问。引擎学习单独授权。
- `FIRST` 或 `UPDATE` 展示来源日期和变化，询问本地学习、从 Git 更新后学习或暂缓。本次任务可用当前回执中的场景挂载和 API 信息。`LEARNING` 继续已获准的[增量学习](references/updates.md)。
- `SOURCES_LIMITED` 核对[来源](references/updates.md#定位来源)。`REMOTE` 按[上游检查](references/upstream.md)询问是否同步。远端查询失败仍可用本地版本继续开发。

编辑资产先读[项目规则](references/rules.md)，直接修改 `.tscene` 和 `.tprefab`。保留未提交改动。修改定制的 Skill、Rule、Hook 或 `AGENTS.md` 前须单独展示差异并获得同意。

任务指引足够时，先在启动场景完成一个可操作的玩法回合，再根据实际错误或 `API_UNRESOLVED` 查单项能力。查单个 API 用 `cocos tools capabilities <符号> --project . --kind api --exact --limit 3`。

| 任务 | 入口 |
| --- | --- |
| 锁定 Game Goal、独立 QA、帧间隔或局部画面要求 | [目标和验收](references/web-playtest.md#可选的项目目标和验收) |
| 核对编辑态 | 宿主提供当前场景查询时用 `cocos tools headless snapshot` 确认场景身份。节点和组件读取已保存的 YAML。 |
| 在 PinK 新工程确认规则生效并验收首个回合 | [PinK 接入与试玩验收](references/pink-playtest.md) |
| 场景、节点、组件引用、预制体和实例覆盖 | `--task text-scene` · [文本场景与预制体](references/tscene.md) |
| 相机内置后处理（Bloom、Tone Mapping、FXAA） | `--task post-process` · [BuiltinPipelineSettings](references/tscene.md#相机内置后处理) |
| 建项、连接 MCP、导入资产、烘焙与构建 | [CLI 和 MCP](references/cli.md) |
| 空白 3D 项目的首个可玩回合 | `--task first-playable-3d` · [挂载与试玩](references/first-playable-3d.md) |
| 输入、UI、物理和游戏逻辑 | `--task ui-buttons` 或 `--task keyboard-grid` · [玩法](references/gameplay.md) |
| 骨骼动画、Worker | [spine-animation](references/spine.md) · [worker-multithreading](references/worker-multithreading.md) |
| 材质、动态网格、自定义 Pass | [effect-material](references/effect.md) · [dynamic-mesh 和 custom-pipeline](references/render-engine.md) |
| 后端与性能 | [gfx-backend](references/gfx-rhi.md) · [profiler-capture](references/profiler.md) |
| 小游戏和跨平台差异 | [mini-game-platform](references/platform-api.md) · [平台实测](references/platform-checks.md) |
| 查接口或陌生子系统 | [按符号查能力](references/capabilities.md) |

首次连接 MCP、切换场景格式或复测设备能力时，核对开工回执，刷新工具列表和[运行观察](references/runtime-probes.md)。查项目经验用 `cocos tools engine-update notes --area <主题> --limit 2`，将可重复验证的用法和证据写入[项目学习库](references/updates.md#积累项目经验)。

主 Agent 负责实现和试玩。只有规则冲突、同一 Cocos 故障经一次针对性修复仍复现，或高影响行为缺少可核验的验收时，才读[按需介入角色](references/role-intervention.md)。

## 交付与修复

- 修改 YAML 后刷新资产，运行 `tscene-validate` 并从磁盘回读变更。校验通过不能替代试玩。
- 修改玩家能看到或操作的内容后，按[实际预览和试玩](references/delivery-playtest.md)启动游戏，逐项执行真实输入，记录结果和截图。只有实际试玩通过才能标记已验收。未验证的操作单独说明。
- 已登记试玩客户端时，使用开工回执中的入口，按[浏览器验收](references/web-playtest.md)把方案关联到本轮需求。已锁定 Game Goal 时只运行 `cocos agent goal verify`，保留验收条件。同版本的通过回执覆盖需求时直接复用。
- 修复时先取得当前失败，只读受影响的项目代码，做最小改动后复验。回执有 `next_step` 时先执行，仍有不明用法再查 `knowledge` 对应章节或单个 API。
