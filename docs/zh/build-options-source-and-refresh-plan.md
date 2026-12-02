# 构建参数来源分离与配置刷新实施方案

日期：2026-12-02。状态：部分实施。已完成“显式配置组 key 优先重新解析模块”，并覆盖无 key 的显式列表、连续切换配置组及同组内容更新的回归测试；输入快照、flags 来源分离和 PinK 迁移等其余内容仍待实施。

## 问题与目标

构建面板保存的任务参数混入了上次构建计算出的 includeModules、flags、macroConfig、engineInfo 和 buildEngineParam 等数据。下一次构建将它们当作显式输入，导致切换引擎模块配置或修改项目设置后仍使用旧值。

日志 `C:\Users\Administrator\Desktop\checkProjectSetting.txt` 中，16:04:14.394 的 addBuildTasks 输入已经同时包含 engineModulesConfigKey=migrationsConfig、非空 includeModules 和历史 buildEngineParam。预览调用使用独立参数副本，不能将历史构建参数的来源直接归因于预览。

目标是让每次完整构建读取最新项目设置，并保留用户明确指定的覆盖；仅 make/upload 等后续阶段仍使用对应构建产物的完整配置。不能通过减少 checkProjectSetting 调用次数解决此问题。

## 参数来源与优先级

区分三个对象，不再让同一个 options 同时承担持久化输入和执行结果：

1. 原始构建输入：面板选择、API 显式参数、平台配置。独立保存，执行阶段不回写。
2. 本次执行参数：克隆原始输入，读取当前项目设置并计算派生值，交给插件和构建任务。
3. 产物配置：cocos.compile.config.json，记录本次最终参数，供后续 make/upload 和问题复现。

以下名称为拟新增内部接口，不是现有 API：`prepareBuildInput`、`resolveProjectBuildSettings`、`BuildInputSnapshot`。

| 参数类别 | 新构建处理规则 |
| --- | --- |
| engineModulesConfigKey | 保留用户选择；有效 key 优先决定基础模块列表 |
| includeModules | 有 key 时重新解析该配置组；无 key 时保留 API 显式列表，否则读取项目有效配置 |
| flags | 加载宏缺省值 → 当前配置组或项目 flags → 原始输入中的显式 flags；禁止用上次计算出的 flags 覆盖 |
| macroConfig | 当前项目宏 → 原始输入中的显式宏 → 面板宏覆盖；继承时不施加面板覆盖 |
| designResolution、renderPipeline、physicsConfig、customLayers、sortingLayers、splashScreen | 面板任务默认继承当前项目值；API 显式覆盖仍有效，整体对象/数组替换语义保持不变 |
| engineInfo | 普通面板新构建使用当前 Engine.getInfo()；API 引擎选择沿用现有引擎初始化入口，不通过旧任务快照切换引擎 |
| customPipeline | 根据最终模块列表计算，不能保留历史 true |
| md5CacheOptions | 克隆原始规则后追加本次规则，输出去重；保留用户规则，不能直接置空 |
| platformType、resolution、appTemplateData、buildEngineParam、buildScriptParam、assetSerializeOptions | 每次生成，不写回面板原始输入 |
| platform、场景、输出目录、debug、压缩和缓存开关、overwriteProjectSettings、packages | 保留原始用户配置；平台动态凭据按既有运行时注入方式处理 |

“有 key 时优先读取配置组”是有意调整现有 API 优先级。若调用者需要完全自定义模块列表，应不传 engineModulesConfigKey。必须在接口注释和测试中明确这一点。

## CLI 修改清单

以下路径均相对于 `H:\cocossolution\cocos-cliori\cocos-cli`。

### 新增 src/core/builder/share/build-options-input.ts

职责：接收已确认来源的原始输入，深拷贝后创建执行参数；集中定义执行期字段；提供输入快照的版本校验。不要用“字段存在”判断该字段是否是用户显式输入。

建议内部快照形态：

```ts
interface BuildInputSnapshot {
    version: 1;
    options: IBuildOptionBase;
}
```

快照保存在任务记录独立字段中，不混入插件 packages，不把构建完成后的 options 当作快照。只保存允许持久化的原始输入，运行时注入的 accessToken 等凭据不新增持久化副本。

不要以公共 schema 白名单简单过滤所有参数：平台插件可能存在合法的隐藏选项和自定义输入。对已明确属于 CLI 执行期的数据集中处理，插件参数按插件契约保存。

### 修改 src/core/builder/index.ts

在 createBuildTask 中、创建 BuildTask 之前，为新构建准备独立执行参数。即使 skipCheck=true，也要执行输入来源整理；skipCheck 只跳过原有校验，不跳过本次参数初始化。

此处建立原始输入快照，随后执行默认值补全和参数校验；确保补全出的项目继承值不会被误标记为显式覆盖。原始输入与执行对象应保持引用隔离。

不要将清理逻辑放入 createBuildStageTask、executeBuildStageTask 或 readBuildOptionsForBuildStage。它们需要读取已有产物配置，且当前 web 与非 web 路径存在不同读取行为，应维持现有阶段契约。

### 修改 src/core/builder/share/common-options-validator.ts

将“仅缺失时补全”的处理改为从原始输入和当前 Engine 配置解析，而不是读取上次执行结果。

模块解析核心规则：

```ts
if (input.engineModulesConfigKey) {
    modules = resolveIncludeModulesFromEngineConfig(engineConfig, input.engineModulesConfigKey);
} else if (input.includeModules?.length) {
    modules = [...input.includeModules];
} else {
    modules = resolveIncludeModulesFromEngineConfig(engineConfig);
}
```

解析后保持与 Editor 对齐的顺序：

1. 解析基础模块及 graphics 管线配置。
2. 使用 BUILD/PREVIEW、目标平台和空 flags 进行环境过滤。
3. 合并当前配置组 flags 与原始显式 flags。
4. 重新读取项目宏，合并原始显式宏，应用 cleanupImageCache 的 on/off 覆盖。
5. 应用 overwriteProjectSettings.includeModules，不再次过滤面板覆盖结果。
6. 根据最终模块确定 customPipeline。

原始输入中的 inherit-project-setting 不产生覆盖。不要将上次宏对象作为新的项目宏基础，否则从 off 切回继承仍会保留 false。

项目配置对象必须克隆；false、空数组和显式清空值不能简单用真假判断为“没有设置”。各字段的清空语义应按现有 API 契约分别验证。

指定不存在的配置组应报错，不能静默回退到其他组。当前空模块组被视为无效，是否允许空组属于另一项行为变更，不在本方案中顺带调整。

### 修改 src/core/builder/worker/builder/index.ts

initOptions 使用本次独立执行参数，调用上述解析逻辑后再生成 resolution、appTemplateData、buildEngineParam、buildScriptParam 和 assetSerializeOptions。

不要在此无条件 delete flags、macroConfig、packages，也不要在 onBeforeInit 之后再次从原始输入覆盖插件刚修改的参数。必须保留现有 onBeforeBuild/onBeforeInit 钩子修改本次执行参数的能力；原始输入快照用于辨别历史来源，而非反复覆盖插件结果。

管线规范化还需覆盖以下边界：从内置自定义管线切到其他自定义管线时，去掉不再适用的 custom-pipeline-builtin-scripts；传统管线继续移除自定义管线相关残留。

### 修改 src/core/builder/worker/builder/manager/build-result.ts

目前 rawOptions 在构造时复制 task.options。应保留其现有插件调用语义，不直接把它改成新输入快照：外部插件钩子仍会接收 rawOptions。

如需保存输入快照，新增独立内部字段，并确认它的捕获时机早于项目设置补全。不要因复用 rawOptions 名称而改变外部插件所见参数。

### 检查 MD5 规则追加处

重点文件：

- src/core/builder/worker/builder/tasks/postprocess-task/template.ts
- src/core/builder/worker/builder/tasks/postprocess-task/suffix.ts
- src/core/builder/worker/builder/tasks/build-task/asset.ts
- 各平台 hooks.ts 中的 md5CacheOptions 追加逻辑。

首先保证每次构建从原始规则副本开始；在交给 MD5 处理器前对 includes/excludes/replaceOnly 去重。仅去重不能修复跨平台残留，历史派生规则必须通过输入来源分离解决。

## PinK 构建面板修改清单

安装包代码可用于定位，但正式修改应在 PinK 源码仓库完成，不直接编辑安装目录的打包文件。

当前定位文件：

`D:\PinK-win32-x64-2611301736-0.0.2.3\resources\app\extensions\SUD.pink-builder\dist\web\custom-views\PlatformConfigPage.js`

打包区域标识包含 `web/build-ui/fullFormModel.ts` 和 `web/build-ui/fullFormPort.ts`，其对应源码和扩展端任务存储实现需要在 PinK 仓库中继续定位，不能把压缩后的函数名作为源码接口。

需要修改的行为：

1. 平台偏好和任务配置保存原始选择；构建完成后不要将完整执行 options 合并回输入。
2. engineModulesConfigKey 切换时，移除任务输入中继承自历史产物的 includeModules 和 flags；明确保存的用户覆盖不得误删。
3. 模块或宏从 on/off 切回 inherit-project-setting 时，只保存继承标记，不保存上次计算结果。
4. updateTaskOptions 和 addBuildTasks 使用原始输入快照；任务结果另存最终执行参数和产物路径。
5. 新建任务采用当前项目默认配置；复制历史任务复制用户输入，不复制 buildEngineParam 等执行期数据。

面板侧不能只在下拉变化时清理 includeModules：用户修改同一配置组内容、未切换 key 的情况也必须生效，最终保障仍在 CLI 每次构建解析。

## 历史任务与 API 兼容

旧记录没有字段来源，不能可靠分辨 flags 等值是用户输入还是构建补全。禁止仅凭与项目默认值相等就认定是派生值，也不能看到 buildEngineParam 就删除所有未知字段。

分两步交付：

1. CLI 优先修复“显式配置组 key 优先”，兼容已有非空 includeModules 的任务；保留无 key 的 API 显式模块列表。
2. PinK 引入版本化输入快照。对已确认来自面板的旧任务，将项目继承字段恢复为继承模式，保留面板配置和插件输入；迁移前备份旧记录，记录迁移状态。来源不明的导入配置按显式输入处理，不静默丢弃。

第二步完成前，flags 和项目继承对象仍不能承诺完全自动消除历史残留。文档和发布说明应明确第一步的修复边界。

cocos.compile.config.json 继续保留完整最终参数。仅 make/upload 必须继续读取原产物配置并应用允许的阶段运行时参数；项目设置随后变化，不应改变已构建产物的模块解释。现有阶段保存配置行为也应保留。

## 回归测试与验收

| 场景 | 预期 |
| --- | --- |
| 旧非空 includeModules + 新配置组 key | 使用新配置组模块，不沿用旧列表 |
| key 不变，修改配置组内容后再次构建 | 获取最新模块和继承 flags |
| 无 key，API 显式传入模块 | 保留显式模块，执行既定平台过滤和面板覆盖 |
| 配置组不存在 | 报错，不静默回退 |
| 面板模块 off → inherit | 从当前项目/配置组恢复，不沿用上次关闭结果 |
| cleanupImageCache off → inherit，项目值为 true | 最终宏恢复为 true |
| flags 显式覆盖与项目继承同时存在 | 仅原始显式覆盖有最高优先级 |
| 修改分辨率、物理配置、层、启动图后重新构建 | 继承字段更新；API 显式字段保留 |
| 切换引擎后新构建 | engineInfo 与 buildEngineParam.entry/version 对应当前引擎 |
| 连续构建两次或跨平台复制任务 | MD5 规则不累积、不携带其他平台派生规则 |
| 内置自定义管线切到其他管线 | 无不再适用的内置管线脚本残留 |
| onBeforeBuild/onBeforeInit 修改参数 | 修改仍对本次构建有效，不污染原始快照 |
| 构建完成后修改项目，再仅 make/upload | 使用原产物配置，不重新解析项目模块 |
| skipCheck=true | 仍执行本次输入整理与参数解析 |
| 预览与正式构建先后执行 | 输入对象隔离，项目源配置不被修改 |

CLI 测试优先落在 `src/core/builder/test/common-options-validator.spec.ts`，新增输入来源与连续构建测试；阶段回归可扩展 `build-task-next-stages.spec.ts`。PinK 补充表单保存、复制任务和旧记录迁移测试。

完成后执行针对性 Jest、TypeScript 编译和 npm run build，再在 PinK 中执行“切配置组 → 构建 → 改配置组内容 → 再构建 → 仅 make/upload”的集成验收。比对最终 includeModules、flags、引擎路径和任务原始输入，不以构建成功作为配置生效的唯一依据。

## 建议实施顺序

先交付 CLI 配置组 key 优先的修复和回归测试，解决当前模块选择不生效；随后完成 PinK 输入快照与历史任务迁移，再扩展到 flags、宏和项目继承字段。最后验证插件钩子、MD5 规则和阶段构建。所有阶段均保留引擎默认配置中的 debug-renderer，但不恢复构建校验中的强制追加。
