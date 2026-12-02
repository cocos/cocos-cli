# cocos-cli 引擎模块配置与 Editor 对齐方案

更新日期：2026-12-02。

本文记录构建面板引擎模块覆盖和管线状态修复，以及与 cocos-editor 配置处理流程的对齐情况。中、高优先级内容已实施，低优先级宏清理仍待处理。修复分支为 `fix/engine-modules-align-editor-beta3`，基于更新后的 `upstream/v0.2.0-beta.3` 创建。

## 已完成修改

### 应用构建面板模块覆盖

文件：`H:\cocossolution\cocos-cliori\cocos-cli\src\core\builder\share\common-options-validator.ts`

在 `checkProjectSetting` 中，先解析基础 `includeModules`，再调用 `handleOverwriteProjectSettings(options)`，随后推导管线状态。调用发生在生成 `buildEngineParam` 之前，使面板中的模块启用、关闭和物理后端替换能够进入引擎构建参数。

```ts
if (!options.includeModules || !options.includeModules.length) {
    options.includeModules = resolveIncludeModulesFromEngineConfig(engineConfig, options.engineModulesConfigKey);
}
handleOverwriteProjectSettings(options);
```

### 根据最终模块列表确定管线状态

同一文件中，将原来的逻辑：

```ts
options.customPipeline = options.customPipeline || options.includeModules.includes('custom-pipeline');
```

改为：

```ts
options.customPipeline = options.includeModules.includes('custom-pipeline');
```

旧逻辑会保留历史 `true`，导致面板关闭自定义管线后，后续流程再次加入自定义管线模块。现在以应用覆盖后的模块列表为准。

### 清理传统管线分支中的残留模块

文件：`H:\cocossolution\cocos-cliori\cocos-cli\src\core\builder\worker\builder\index.ts`

传统管线分支移除 `custom-pipeline` 和 `custom-pipeline-builtin-scripts`，然后确保包含 `legacy-pipeline`：

```ts
this.options.includeModules = this.options.includeModules.filter((module: string) =>
    module !== 'custom-pipeline' && module !== 'custom-pipeline-builtin-scripts');
!this.options.includeModules.includes('legacy-pipeline') && this.options.includeModules.push('legacy-pipeline');
```

### 保留 debug-renderer 默认配置并删除构建强制追加

`src/core/engine/index.ts` 的 `createFallbackDefaultConfig` 兜底模块列表保留 `debug-renderer`，使用兜底配置时默认包含该模块。仅删除 `common-options-validator.ts` 中无条件追加 `debug-renderer` 的代码。用户或项目显式选择仍会保留；面板关闭该模块后，不再被构建校验自动加回。引擎的模块定义和功能支持保持不变。

### 验证结果

- `src/core/builder/test/common-options-validator.spec.ts` 和 `filter-engine-modules.spec.ts` 共 26 项测试通过，覆盖模块覆盖、配置组 flags、图形配置聚合、平台过滤、缓存宏及 debug-renderer 选择。
- `node node_modules/typescript/bin/tsc -b` 编译通过。
- `git diff --check` 通过。
- 尚未执行实际游戏打包验证。

## Editor 行为对齐状态

| 优先级 | 内容 | 状态 | 实现或后续处理 |
| --- | --- | --- | --- |
| 高 | 配置组 flags 合并 | 已完成 | 指定配置组时读取该组 flags；未指定时使用 Engine 有效 flags。显式 `options.flags` 优先，保留两个加载宏的缺省值，并避免修改源配置 |
| 高 | 平台模块限制与 fallback | 已完成 | 与 Editor 一致，在 flags 合并和面板覆盖之前调用 `Engine.filterEngineModules`，传入 BUILD/PREVIEW、目标平台及空 flags。根据引擎环境限制回退或移除基础模块，并输出提示；不再次过滤面板覆盖结果 |
| 高 | 指定配置组的图形管线聚合 | 已完成 | `resolveIncludeModulesFromEngineConfig` 读取配置组时复用 `normalizeIncludeModulesWithGraphics`，聚合 graphics 中的管线和后处理配置；指定配置组优先重新解析；无 key 时保留显式模块列表 |
| 中 | 图片缓存宏覆盖 | 已完成 | on/off 分别设置 `CLEANUP_IMAGE_CACHE` 为 true/false；inherit-project-setting 保留原值 |
| 低 | 宏配置清理 | 待处理 | 在应用面板宏覆盖前清理 undefined 和与默认值相同的宏；先核对 CLI 默认宏来源和运行时合并语义 |

上述项目集中在引擎模块及相邻构建配置流程，不代表整个 Editor 与 CLI 的完整差异清单。处理顺序为：解析基础模块 → 使用空 flags 进行平台过滤 → 合并构建 flags → 应用图片缓存宏覆盖 → 应用面板模块覆盖 → 确定最终管线状态。显式传入的模块和配置组模块均参与基础过滤，面板覆盖后的模块不再过滤，与 Editor 的调用顺序一致。

## 需要单独处理的问题

`handleOverwriteProjectSettings` 在找不到待替换的物理模块时直接 `return`，可能跳过后续覆盖项。Editor 也存在同类逻辑，这属于共同缺陷，不能通过直接照搬解决。建议单独明确“原列表没有物理后端”时的替换规则，并避免提前退出整个覆盖流程。

未指定 `engineModulesConfigKey` 时，保留显式非空 `includeModules`。指定 key 时，每次按对应配置组重新解析，避免历史任务中的非空列表阻止更新；这是为处理历史任务复用而明确调整的优先级。

## 对照源码

Editor 构建配置校验、flags 合并和宏覆盖：

`H:\cocossolution\cocos-editor\app\builtin\builder\source\share\common-options-validator.ts`

Editor 配置组查询、模块环境过滤和图形管线聚合：

`H:\cocossolution\cocos-editor\app\builtin\engine\source\browser\index.ts`

CLI 全局引擎配置初始化：

`H:\cocossolution\cocos-cliori\cocos-cli\src\core\engine\index.ts`

CLI 分离引擎已有的模块过滤：

`H:\cocossolution\cocos-cliori\cocos-cli\src\core\builder\worker\builder\asset-handler\script\separate-engine.ts`
