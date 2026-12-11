# 微信小游戏构建面板与 Editor 的差异核对

补充核对：2026-12-04，`useBuiltinServer` 的公共定义、默认值、中英文标签及微信面板显示已完成；运行时地址注入等仍待实现，详见 [实施方案](./use-builtin-server-implementation-plan.md)。其余对比保留 2026-12-03 的历史结果，未在本次全面重验。

核对日期：2026-12-03。结论：CLI 微信小游戏的构建参数配置与 Editor 并不完全一致，差异涉及字段默认值、字段是否进入面板 schema、禁用条件，以及中文标签和帮助文本。

本次对比本地源代码：CLI `00fc050`、微信插件 `eacf471`、Editor `a4724ddf`。CLI 根目录为 `H:\cocossolution\cocos-cliori\cocos-cli`，微信插件位于其 `platforms\cocos-pal-wechat`；Editor 根目录为 `H:\cocossolution\cocos-editor`。仅列差异，不列一致项。默认值指新建配置时的源码默认值，已有任务保存值可能覆盖它。自定义视图差异以该视图被宿主加载为前提；本文不把源码配置直接等同于所有版本 PinK 的最终显示效果。

## 参数与交互差异

| 参数或行为 | cocos-cli 微信小游戏 | cocos-editor 微信小游戏 | 核对要点与源码 |
| --- | --- | --- | --- |
| `sourceMaps` 默认值 | `'inline'`，默认内联 | `'false'`，默认关闭 | 新配置的行为不同。见 C1、E1 的 `sourceMaps`。 |
| `useBuiltinServer` 内置服务器 | 已有公共 boolean 定义、默认 false、中英文标签和说明，微信平台设置 hidden: false，面板已能显示 | 完整定义并显示，同时具备地址生成和界面联动 | 2026-12-04 更新：字段和显示不再是缺口；API/类型、校验、地址注入、微信 remote 忽略规则及真机服务仍需补齐，见实施方案。 |
| `useSplashScreen` 启动画面 | 公共默认 `true`，平台仅设置 `hidden: false` | 公共默认 `true`，平台覆盖 `render.attributes.disabled: true` | CLI 平台配置没有携带 Editor 的禁用约束。最终控件是否另被宿主禁用需界面核对。见 C2、E2。 |
| `appid` 输入提示 | 字段未配置 placeholder；语言包虽有对应文案但该字段未引用 | placeholder 引用 `options.appid_holder`：不能为空，请填写项目 appid | 缺少输入框空值提示的字段元数据；必填规则仍存在。见 C2、E2。 |
| `buildOpenDataContextTemplate` 默认值类型 | 布尔值 `false` | 空字符串 `''` | 都可呈现未勾选，但原始默认值类型不同。见 C2、E2。 |
| `wasmSubpackage` 默认值 | 显式 `false` | 未声明 default | 不等于勾选状态必然不同，但初始化和序列化值可能不同。见 C2、E2。 |
| `separateEngine` 引擎类型校验 | 读取 `options.engineInfo?.typescript?.type`，类型缺失时放行 | 主动查询 `engine/query-engine-info`，判断类型是否为 `builtin` | 两边都在未启用分离引擎或 `debug` 为真时直接通过；差异在信息来源和类型缺失时的处理。CLI 还在字段上显式挂载 `verifyRules: ['separateEngine']`，Editor 此字段未显式挂载该规则。见 C2、E2。 |
| `separateEngine` 功能开关 | 平台配置未读取对应 feature 开关 | `load()` 读取 `utils.features.wechat-separation-engine`，关闭时删除配置中的该字段 | 配置注册行为不同；Editor 自定义 HTML 仍定义该控件，不能仅据删除字段断定整行一定隐藏。见 C2、E2。 |
| `separateEngine` 版本限制 | 自定义视图读取引擎版本，以 `!version` 或严格 `x.y.z` 判断；取不到版本时允许 | 读取 `Editor.App.version`，使用 `/\d*\.\d*\.\d*$/`，或 `Editor.App.dev` 放行 | 判断对象、正则和开发模式例外都不同，可能导致禁用状态不同。见 C6、E3。 |
| 分离引擎非正式版提示 | 除 tooltip 外，增加可见提示行“引擎分离仅在 Cocos 正式版中可用。” | HTML 只在 tooltip 引用该提示 key，没有单独的非正式版提示行；本地微信中文语言包没有定义此 key | 缺失 key 的最终显示取决于 Editor 翻译回退，不直接判定为空。见 C6、C7、E4、E5。 |
| `outputName` 字段标签元数据 | 配置标签“输出名称”，说明为“构建的输出目录名，将会作为后续构建任务上的名称” | 同一说明，但字段未定义 label，且源码注释说明该数据界面不显示 | CLI 提供可用于自动渲染的标签；是否实际展示由宿主布局决定。见 C1、C8、E1。 |
| 运行操作说明 | 附带“在微信开发者工具中启动当前构建产物” | `customBuildStages` 只有操作标签，没有 description | 操作说明元数据不同，按钮标签均为“运行”。见 C2、C7、E2。 |

## 中文标签和说明差异

以下按公共构建字段引用的中文语言 key 自动逐项比对。表内仅列值不同或缺失的 key；同一字段的标题、枚举选项、提示分开列出，以便逐条核对。HTML 换行标签保留为转义文本。公共语言文件见 C9、E6，字段引用见 C1、E1。

| 语言 key（builder 命名空间） | CLI 中文文本 | Editor 中文文本 |
| --- | --- | --- |
| `options.platform` | 平台 | 发布平台 |
| `options.name` | 名称 | 游戏名称 |
| `options.remote_server_address` | 远程服务器地址 | 服务器地址 |
| `options.remote_server_address_tips` | 用于加载远程资源的服务器地址 | 用于下载远程资源的服务器地址，当项目的构建后体积超过平台的包体限制时可以把部分资源存放到服务器进行下载 |
| `options.sourceMap` | Source Map | Source Maps |
| `options.sourceMapTips` | 配置构建时 Source Map 的生成方式 | 将已转换的代码映射到源码，以便可以直接查看和调试源码，定位问题。&lt;br&gt;&lt;b&gt;【关闭】&lt;/b&gt;: 关闭 source map 的生成。这在生产环境中用于减少开发时的资源消耗和提高性能，但会牺牲代码可维护性和调试能力。&lt;br&gt;&lt;b&gt;【启用(内联)】&lt;/b&gt;: 选择此选项时，source map 信息将作为数据 URI 内联在生成的代码中，通常作为注释。这可以减少 HTTP 请求，但可能会增加生成文件的大小。&lt;br&gt;&lt;b&gt;【启用 (独立文件)】&lt;/b&gt;: 当用户选择此选项时，将会为转换后的代码生成一个源代码与转换代码之间的映射文件，该文件是独立的，并与主文件分开存储。这有助于在开发工具中跟踪源代码。 |
| `options.sourceMapsInline` | 内联 Source Map | 启用 (内联) |
| `options.standaloneSourceMaps` | 独立 Source Map | 启用 (独立文件) |
| `options.experimental_erase_modules` | 实验性模块裁剪 | 擦除模块结构 |
| `options.experimental_erase_modules_tips` | 在脚本构建时裁剪未使用模块 | 选择后会获得更快的脚本导入速度，但无法再使用模块特性，如 import.meta、import() 等。 |
| `options.start_scene_asset_bundle` | 初始场景资源 Bundle | 初始场景分包 |
| `options.start_scene_asset_bundle_tips` | 将初始场景放入资源 Bundle | 将开始场景所依赖的所有资产打包到一个名为 "start-scene" 的资产包中。 |
| `options.includeBundles` | 包含的 Bundle | 包含的 Bundles |
| `options.build_path` | 构建路径 | 发布路径 |
| `options.debugTips` | 是否在构建产物中启用调试输出 | 若不勾选该项，则处于发布（release）模式，会对资源的 UUID、构建出来的引擎脚本和项目脚本进行压缩和混淆，并且对同类资源的 json 做分包处理，减少资源加载的次数。&lt;br&gt;若勾选该项，则处于调试模式，同时也可以配合勾选 Source Maps 选项，对项目进行调试，更方便定位问题。 |
| `options.mangleProperties` | 混淆属性名 | 压缩引擎内部属性 |
| `options.manglePropertiesTip` | 构建时对指定属性名进行混淆 | 开启后会对引擎 TS 代码的内部属性进行压缩，能够有效减少代码体积。当项目构建后会在根目录生成 'engine-mangle-config.json' 配置文件，用户可以在其中自定义添加压缩属性。此功能暂不支持原生平台。若项目启用分离引擎插件功能，那么构建时将忽略此配置。 |
| `options.inlineEnumTip` | 在脚本构建时内联枚举值 | 开启后会把引擎 TS 代码中的枚举值替换为具体的数值，也会禁用枚举双端映射（ Reverse-Mapping ）功能，能够有效减少代码体积。如果你需要为某些枚举生成双端映射，那么可以用 'cc.Enum(your_enum)' 函数修饰对应的枚举动态地生成双端映射。若项目启用分离引擎插件功能，那么构建时将忽略此配置。 |
| `options.md5CacheTips` | 为构建资源追加 MD5 哈希 | 给构建后的所有资源文件名将加上 MD5 信息，解决 CDN 资源缓存问题 |
| `options.main_bundle_is_remote` | 主 Bundle 为远程包 | 配置主包为远程包 |
| `options.main_bundle_compression_type` | 主 Bundle 压缩类型 | 主包压缩类型 |
| `bundleCommonChunkTips` | 在 Bundle 中包含所有依赖的公共脚本，确保 Bundle 可以被跨项目单独加载。此选项仅在只构建 Bundle 时生效，正常构建时将默认禁用。 | 在 Bundle 中包含所有依赖的公共脚本，确保 Bundle 可以被跨项目单独加载。此选项仅在只构建 Bundle 时生效，正常构建时将默认禁用。&lt;br&gt;&lt;b&gt;【未勾选时】&lt;/b&gt;： 在构建 Bundle 时，会将不同 Bundle 之间公用的一些 helper 之类的内容生成在 src/chunk 内的 bundle.js 内，减少整体脚本的体积。但这样构建出来的 Bundle 是和项目相耦合的，无法跨项目复用。&lt;br&gt;&lt;b&gt;【勾选时】&lt;/b&gt;： 不再提取 Bundle 依赖的公共 JS 库内而是直接构建在 Bundle 的内部。这样的 Bundle 可以跨项目使用（因为所需的脚本都在 Bundle 的内部，而引用相同代码的 Bundle 可能会有重复的部分），缺陷是由于脚本资源都在 Bundle 内部，因此最终的 Bundle 体积会增大。 |
| `options.pack_autoAtlas` | 打包自动图集 | 自动图集 |
| `options.startSceneTips` | 游戏启动时使用的初始场景 | 设置打开游戏后进入的第一个场景。可以在 参与构建的场景 列表中搜索所需的场景，&lt;br/&gt;将鼠标移动到所需场景栏，然后点击右侧出现的按钮&lt;ui-icon value='home'&gt;&lt;/ui-icon&gt;，即可将其设置为初始场景。 |
| `options.scenes` | 场景 | 参与构建场景 |
| `options.bin_group_config` | 二进制分组配置 | 二进制分组 |
| `options.enable_cconb_group` | 启用 CCONB 分组 | 合并所有 AnimationClip 文件 |
| `options.enable_cconb_group_tips` | 构建时启用分组 CCONB 输出 | 将所有小于 16KB 的 AnimationClip 文件合并为一个文件，减少 HTTP 请求次数。 |
| `options.use_builtin_server` | 使用构建内置服务器（2026-12-04 已一致） | 使用构建内置服务器 |
| `options.use_builtin_server_tips` | 已补齐，与右侧 Editor 文案一致（2026-12-04） | 使用构建内置的 HTTP 服务器地址快速验证，勾选后将会在构建阶段自动填充内置服务器地址，一些需要 HTTPS 服务器的游戏平台请关掉开发者工具域名校验或者自行搭建服务器。 |

## 隐藏字段与条件显示项

`polyfills`、其子项和 `buildScriptTargets` 在当前微信平台配置中为隐藏项，以下文案差异不代表当前面板一定能看到。`buildScriptTargets` 的默认值还存在 CLI 为 `''`、Editor 未声明 default 的差异。

| 语言 key（builder 命名空间） | CLI 中文文本 | Editor 中文文本 |
| --- | --- | --- |
| `options.polyfills` | Polyfills | JavaScript Polyfills |
| `options.polyfills_tips` | 构建时使用的 Polyfills 配置 | 实现运行环境并不支持的 JavaScript 标准库 |
| `options.async_functions_tips` | 是否包含 async function 的兼容垫片 | 异步函数支持 |
| `options.core_js` | Core-JS | 标准库 |
| `options.core_js_tips` | 是否包含 core-js 兼容垫片 | 包含绝大多数的标准库支持 |
| `options.buildScriptTargets` | 构建脚本目标 | 目标环境 |
| `options.buildScriptTargetsTips` | 额外的脚本构建目标 | 项目需要支持的目标环境信息，可以传递一个和 browserslist 兼容的查询字符串，例如：&gt; 0.4% |

`bundleCommonChunk` 的说明属于 Bundle 公共脚本处理，是否展示取决于构建类型及宿主布局，不能将其当作微信专有参数。

## 建议核对顺序

1. `useBuiltinServer` 公共定义、默认值、文案与面板显示已完成；按实施方案补齐 API/类型和运行时行为，不重复添加控件。
2. 确认 `sourceMaps` 是否需要采用 Editor 的关闭默认值；已有构建任务需要另查保存值。
3. 确认微信平台启动画面的禁用要求，核对分离引擎的引擎信息来源、正式版和开发模式判断。
4. 优先修正文案语义：`experimentalEraseModules` 是擦除模块结构，CLI 当前“裁剪未使用模块”的描述与 Editor 不同；`binGroupConfig.enable` 在 Editor 中明确描述 AnimationClip 合并，CLI 的泛化说明丢失了对象与大小限制。
5. 再统一其他标题、选项和提示，以及 AppId 的 placeholder。默认值类型差异可单独处理，不应误判为勾选状态差异。

## 源码定位

- C1：[H:/cocossolution/cocos-cliori/cocos-cli/src/core/builder/share/builder-config.ts](H:/cocossolution/cocos-cliori/cocos-cli/src/core/builder/share/builder-config.ts:23)
- C2：[H:/cocossolution/cocos-cliori/cocos-cli/platforms/cocos-pal-wechat/src/config.ts](H:/cocossolution/cocos-cliori/cocos-cli/platforms/cocos-pal-wechat/src/config.ts:17)
- C3：[H:/cocossolution/cocos-cliori/cocos-cli/src/core/builder/manager/plugin.ts](H:/cocossolution/cocos-cliori/cocos-cli/src/core/builder/manager/plugin.ts:1108)
- C4：[H:/cocossolution/cocos-cliori/cocos-cli/src/core/builder/share/metadata.ts](H:/cocossolution/cocos-cliori/cocos-cli/src/core/builder/share/metadata.ts:118)
- C5：[H:/cocossolution/cocos-cliori/cocos-cli/src/core/configuration/script/metadata.ts](H:/cocossolution/cocos-cliori/cocos-cli/src/core/configuration/script/metadata.ts:168)
- C6：[H:/cocossolution/cocos-cliori/cocos-cli/platforms/cocos-pal-wechat/src/view/build-config.tsx](H:/cocossolution/cocos-cliori/cocos-cli/platforms/cocos-pal-wechat/src/view/build-config.tsx:71)
- C7：[H:/cocossolution/cocos-cliori/cocos-cli/platforms/cocos-pal-wechat/i18n/zh.js](H:/cocossolution/cocos-cliori/cocos-cli/platforms/cocos-pal-wechat/i18n/zh.js)
- C8：[H:/cocossolution/cocos-cliori/cocos-cli/static/i18n/zh/configuration.json](H:/cocossolution/cocos-cliori/cocos-cli/static/i18n/zh/configuration.json)
- C9：[H:/cocossolution/cocos-cliori/cocos-cli/static/i18n/zh/builder.json](H:/cocossolution/cocos-cliori/cocos-cli/static/i18n/zh/builder.json)
- E1：[H:/cocossolution/cocos-editor/app/builtin/builder/source/share/common-options-validator.ts](H:/cocossolution/cocos-editor/app/builtin/builder/source/share/common-options-validator.ts:227)
- E2：[H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/source/build.ts](H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/source/build.ts:8)
- E3：[H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/source/view.ts](H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/source/view.ts:9)
- E4：[H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/static/view.html](H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/static/view.html)
- E5：[H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/i18n/zh.js](H:/cocossolution/cocos-editor/app/modules/platform-extensions/extensions/wechatgame/i18n/zh.js)
- E6：[H:/cocossolution/cocos-editor/app/builtin/builder/i18n/zh.js](H:/cocossolution/cocos-editor/app/builtin/builder/i18n/zh.js)
