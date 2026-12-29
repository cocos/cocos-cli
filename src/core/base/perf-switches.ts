/**
 * 冷启动性能优化开关集中治理模块。
 * 所有开关统一通过 `COCOS_PERF_*` 环境变量控制（默认开启）：
 * - 设为 '0' / 'false' / 'off' / 'no' 时关闭对应优化；设为 '1' / 'true' / 'on' / 'yes' 或缺省时开启。
 * 每次冷启动会在日志中输出一次 `[perf-switches]` JSON 快照，便于按轮追溯实际生效配置。
 */
export interface PerfSwitchDescriptor {
    readonly key: string;
    readonly defaultEnabled: boolean;
    readonly description: string;
}

export const PERF_SWITCH_DEFINITIONS = {
    legacyModulesIncludeConfigFix: {
        key: 'COCOS_PERF_LEGACY_MODULES_INCLUDE_FIX',
        defaultEnabled: true,
        description: '兼容 3.x 工程旧版 settings/v2/packages/engine.json 的 modules.includeModules 与 cache 配置：旧迁移逻辑只迁移 modules.configs，导致存量工程迁移后 settings/cocos.config.json 的 engine 组丢失 includeModules，Engine 回退到默认模块列表（漏掉项目勾选的 spine 等模块，进而丢 spine-3.8 编译模块及依赖它的 spine 资源入包）。开启时：1) 迁移器把旧 modules.includeModules 归一化（group feature 如 "spine" 按 cache._option 或 default:true 选项展开为 "spine-3.8" 等叶子 ID，剔除 cache._value===false 的 group）写入 engine.includeModules；2) Engine.init 读取 <settings>/v2/packages/engine.json，在 projectConfig 未显式配置 includeModules 且未选中 configs 组时回退采用旧列表与 flags；3) filterEngineModules 兜底把列表中的 group feature 名展开为叶子 ID。设 0/false/off/no 完全恢复原行为',
    },
    defaultBuildScenesFix: {
        key: 'COCOS_PERF_DEFAULT_BUILD_SCENES_FIX',
        defaultEnabled: true,
        description: '修复默认构建 scenes 只剩启动场景 1 项导致运行时加载其他场景报 Error 1209 / main bundle 场景列表不全：CLI schema/default 原先给 scenes:[]，而 PinK 构建面板把空数组解释为「尚未勾选」并自动折叠成 [startScene]（无 bundle 字段）提交，CLI checkScenes 见非空合法数组便保留 1 项，与 CLI 对 [] 补全 getDefaultScenes() 的语义冲突。开启时在 pluginManager.getOptionsByPlatform 与 getPlatformBuildSchema 的 scenes default 返回 getDefaultScenes() 全量场景（含 bundle 字段），并在 startScene 为空时补 getDefaultStartScene()；用户显式选择的非空 scenes 子集或数组完全不覆盖。设 0/false/off/no 恢复原 scenes:[] 默认',
    },
    buildCustomPipelineFallback: {
        key: 'COCOS_PERF_BUILD_CUSTOM_PIPELINE_FALLBACK',
        defaultEnabled: true,
        description: '正式构建（含 PinK 默认 joint-build、pluginManager.checkOptions 与 BuildTask checkProjectSetting）的自定义管线兜底：当 macroConfig.CUSTOM_PIPELINE_NAME 为 "Deferred" 且 custom-pipeline 模块开启时，克隆 macroConfig 回退为内置 "Builtin" 并补齐 custom-pipeline-builtin-scripts 模块，打印 console.warn；不改写 Engine._config 或磁盘工程 macroConfig 引用。原因：4.0 自定义管线框架无内置 "Deferred" builder，会命中工程 3.x extensions/pipeline 调用已删除的 ppl.addRasterPass 每帧抛错，使默认构建产物在浏览器中异常刷屏、场景无法正常运行（预览兜底 previewCustomPipelineFallback 原先只作用于预览/game-config，正式 build 不走）。设 0/false/off/no 关闭正式构建兜底',
    },
    webPipelineGeometryRendererGuard: {
        key: 'COCOS_PERF_WEB_PIPELINE_GEOMETRY_RENDERER_GUARD',
        defaultEnabled: true,
        description: '修复场景编辑器/Game 视图每帧大量 Error: Method not implemented 及 update 阶段抛错打断后续渲染导致视口只见网格不见模型：4.0 自定义 RenderGraph 管线 WebPipeline（extends WebSetter）覆写了已废弃的 pipeline.geometryRenderer getter 为 throw new Error("Method not implemented.")，而工程扩展（StaticOcclusionCulling.debugDraw、world-cluster 等）在 update() 中访问 director.root.pipeline.geometryRenderer 抛错，阻断同一帧随后的渲染阶段。开启时经 /scripting/web-env 下发开关，loader.js 在 director BEGIN_FRAME 与 EVENT_RENDERER_INITED（均早于组件 updatePhase）把 WebPipeline 原型链上抛该错的 geometryRenderer getter 恢复为返回 this._geometryRenderer || null（所有调用方均有 if (!geometryRenderer) return 守卫；camera.geometryRenderer 完全不受影响）。设 0/false/off/no 恢复原 getter',
    },
    previewSplashLogoRestore: {
        key: 'COCOS_PERF_PREVIEW_SPLASH_LOGO_RESTORE',
        defaultEnabled: true,
        description: '恢复预览与 PinK 内嵌运行场景启动时 Cocos logo 可见：1) 已安装场景编辑器预览中间件在 /preview/settings.js 返回前把 splashScreen.totalTime 硬编码覆写为 50ms（引擎 SplashScreen 按毫秒累加，首帧卡顿即在一两帧内销毁 splash），开启时在 CLI 生成的预览 settings（不含场景编辑器）的 splashScreen.totalTime 上挂可枚举 getter/setter 抬升到最小显示时长（默认 2000ms，可用 COCOS_PERF_PREVIEW_SPLASH_TOTAL_TIME 指定）；2) PinK 内嵌「运行场景」Game 视图（startPlayRuntime → startEditorRuntime({gameView:true})）走编辑器引擎（CC_EDITOR=true 且 game-config 无 splashScreen，引擎 SplashScreen.init 直接跳过）且画布被 HTML LoadingOverlay 覆盖，开启时经 /scripting/web-env 下发开关与时长，loader.js 在 gameView 加载引擎时显示同等时长的深色 Cocos logo 启动浮层后淡出。设 0/false/off/no 完全恢复原行为',
    },
    bundlePrebuiltPolyfills: {
        key: 'COCOS_PERF_BUNDLE_PREBUILT_POLYFILLS',
        defaultEnabled: true,
        description: 'bundle release 包内使用打包期预生成的标准 polyfills 产物（dist/standalone/vendor/polyfills 下按 coreJs/asyncFunctions/targets 规范化哈希索引、SHA-256 校验的成品文本，打包期用原版 @cocos/build-polyfills 生成）：命中即直接写出目标文件，避免在纯 bundle 包中加载依赖 webpack4 现场编译 core-js 的 @cocos/build-polyfills/core-js-builder；未命中或预生成文件缺失/校验失败时打印告警并回退到运行时 createRequire 加载原版 @cocos/build-polyfills（非 bundle tsc dist 无预生成目录，直接走原路径）。设 0/false/off/no 关闭预生成查询完全走原路径',
    },
    previewCustomPipelineFallback: {
        key: 'COCOS_PERF_PREVIEW_CUSTOM_PIPELINE_FALLBACK',
        defaultEnabled: true,
        description: '浏览器游戏预览与场景编辑器内嵌视口中，若工程开启 custom-pipeline 且 CUSTOM_PIPELINE_NAME 为 "Deferred"（4.0 自定义管线框架没有名为 Deferred 的内置 builder，通常命中工程 3.x 自定义管线扩展如 extensions/pipeline，其 stage 调用已移除的 ppl.addRasterPass 导致 WebPipeline 在 endSetup 前每帧抛错、totalFrames 卡 0 黑屏），自动回退到 4.0 内置 "Builtin" 管线并打印一次 console.warn；仅作用于预览/场景编辑器 settings 与 game-config，不改磁盘工程配置，也不影响 Node scene-process（其 enableCustomPipeline 本就为 false）与正式 build。设 0 关闭兜底完全使用工程配置；另支持 COCOS_PREVIEW_CUSTOM_PIPELINE_NAME 显式指定自定义管线名',
    },
    facetLazyModuleSystem: {
        key: 'COCOS_PERF_FACET_LAZY_MODULE_SYSTEM',
        defaultEnabled: true,
        description: 'ProgrammingFacet 顶层不再急切加载 @cocos/module-system：默认 systemJsBuildWorker=1 时 SystemJS 构建在 worker 线程执行，主进程无需加载 module-system → @cocos/rollup-plugin-typescript → @cocos/typescript（实测该同步 require 链主进程耗时约 138ms）；改为仅在 _buildSystemJs()（非 worker 分支）真正调用时按需 require 模块对象并以原 ms.build 方式调用。设 0 恢复原顶层 import 加载',
    },
    jsonWorkDedup: {
        key: 'COCOS_PERF_JSON_WORK_DEDUP',
        defaultEnabled: false,
        description: '消除导入链两处确定性冗余 JSON/字符串往返：1) MetaManager.applyContent 中 json 来自刚执行的私有 JSON.parse(string)，改用同序同规则的内部 applyParsedMeta 直接接管 userData 与新 subMetas[id] 子树所有权，省去 copyMeta 内 generateJSON 约 1.4 万次 JSON.stringify/JSON.parse 深拷贝往返（公共 copyMeta 与键插入顺序、字段默认值、二次合并规则完全不变）；2) getDependList 字符串分支直接由 classTypes 各项 slice 提取 classId，省去 .toString() 拼接与第二次正则扫描（结果与 Set 顺序逐项相等）。设 0 恢复原路径',
    },
    metaIoOverlap: {
        key: 'COCOS_PERF_META_IO_OVERLAP',
        defaultEnabled: false,
        description: '在 metaAsyncBatchRead 与 assetDbAsyncStat 开启的子系统内，将 AssetDB._checkAssetsStatSync 原先串行 await 的两段纯 I/O 预取（16 并发 .meta 内容预读、64 并发 mtime stat 预取）改为并行重叠执行并将 .meta 预读并发提至 32：消除浅队列 readFile 期间主线程 poll 空转与两段串行 I/O 等待相加；下方消费循环仍在两者完成后统一执行（读到的 path2meta 与 preStatMap 完全一致）。设 0 恢复原串行与 16 并发',
    },
    assetResetFastDelete: {
        key: 'COCOS_PERF_ASSET_RESET_FAST_DELETE',
        defaultEnabled: false,
        description: '资产删除快路径：1) VirtualAsset.reset 对 isExtname 项跳过 fsExists 预检直接经 fsDelete 删除（meta.files 循环后统一置空，消除冷启动对 library 不存在旧文件的上万次异步 stat 预检往返），公共 deleteFromLibrary 与 provider 分发保持不变；2) LocalAssetFileSystemProvider.delete 用原生 fs.promises.rm({force:true, recursive:true, maxRetries:3, retryDelay:100}) 替代 fs-extra 老版 rimraf（消除 defaults 12 项绑定、assert、graceful-fs 与 universalify 多层包装，保留 ENOENT 幂等与 Windows 重试语义）。设 0 恢复原预检与 rimraf 路径',
    },
    scenePrewarmPreloadServices: {
        key: 'COCOS_PERF_SCENE_PREWARM_PRELOAD_SERVICES',
        defaultEnabled: true,
        description: 'Scene 子进程在 beforeAssetsGate 等待父进程资产闸门期间，并行预加载纯本地 ./service 模块树（CJS 模块编译与装饰器注册），藏进父进程 importP 的约 10s 空闲窗口；闸门未放行绝不继续，且 RPC attach 与 initLocalI18n 仍留在闸门后原回调中（主->Scene 未就绪 RPC 忽略行为与 i18n 快照时机不变）。设 0 恢复原闸门后串行 import',
    },
    idleWindowScriptPack: {
        key: 'COCOS_PERF_IDLE_WINDOW_SCRIPT_PACK',
        defaultEnabled: true,
        description: '（默认开启，Wave 70 干净窗口 8 对零重试 A/B 8/8 正向、均值 -1.31%、首试 100% 支持）利用主进程在 preImport 与 addFiles 非巨模型工作全部跑完后、干等超大 FBX 原生转换时的纯 idle 平台期（assetProgressInfo.wait 即 taskManager._waitQueue.size 持续为 0）：所有 DB 的 afterPreImport 完成后，开始每 200ms 检查一次各 DB 等待队列，当所有 DB 等待队列连续为空达到 800ms（确认主线程已进入持续纯空闲平台期而非任务入队间隙）时，通过 forceBuild=true 在 scriptBuildDefer 延迟窗口内执行一次全量脚本 QuickPack 预构建（复用 syncScriptsToPacker 与 Wave 68 同一 earlyScriptPackPromise 槽位，与 COCOS_PERF_EARLY_SCRIPT_PACK 先到先触发互不重复），把原本落在巨模型完成后的关键尾段 QuickPack 工作移入纯 idle 窗口执行；afterStartDB 进入前先停掉监听器、await 预构建完成后仍执行一次原增量确认同步。仅非缓存冷导入且 scriptBuildDefer 开启时生效。设 0/false/off/no 关闭',
    },
    earlyScriptPack: {
        key: 'COCOS_PERF_EARLY_SCRIPT_PACK',
        defaultEnabled: false,
        description: '在冷启动资源预导入阶段全部 DB（assets/internal/pipeline 等本次 start 的库）的 afterPreImport（.ts 预导入批次）都完成后，提前在 scriptBuildDefer 延迟窗口内通过 forceBuild 触发一次全量脚本 QuickPack 构建，把原本被推迟到全部 DB（含超大 FBX）导入完成之后、处于冷启动尾部关键路径上的脚本打包提前藏进巨模型原生转换期间执行；afterStartDB 仍照旧执行原全量同步与 compileScripts 以兜底任何后续增量/JS 脚本变更（实测二次 build 因增量缓存命中从 ~1110ms 降至 ~80ms，targets 脚本 chunk 与 library/.meta 字节一致）。仅非缓存冷导入（!useCache）且 scriptBuildDefer 开启时生效；设 0/false/off/no 完全恢复原只在 afterStartDB 构建的路径',
    },
    scriptBuildDefer: {
        key: 'COCOS_PERF_SCRIPT_BUILD_DEFER',
        defaultEnabled: true,
        description: '初始资源库导入期间合并脚本编译变更，由 afterStartDB 一次性全量构建',
    },
    effectLayoutReuse: {
        key: 'COCOS_PERF_EFFECT_LAYOUT_REUSE',
        defaultEnabled: true,
        description: 'effect.ts buildCustomLayout 复用第一遍 readJSON + cc.deserialize 得到的 EffectAsset 实例供第二遍 lgInfo.addEffect 使用（引擎 mergeEffect 与 addEffect 对 asset 均只读），保持先全部 mergeEffect、再 new LayoutGraphInfo、最后按原顺序 addEffect 顺序不变；消除第二遍全量 effect 库 JSON 读盘解析（实测 70 次共 32.9MB）与 70 次重复反序列化。设 0 恢复原两遍循环各自重读重反序列化',
    },
    fsExistsAsyncStat: {
        key: 'COCOS_PERF_FS_EXISTS_ASYNC_STAT',
        defaultEnabled: true,
        description: '在 fsAsyncExists 开启时，fsExists 由 fs.promises.access（不存在时 reject Error 走 handleErrorFromBinding 抛异常）改为 fs.promises.stat(path, { throwIfNoEntry: false })（C++ 层对 ENOENT/ENOTDIR 直接 resolve undefined 不抛异常），返回 st !== undefined；消除 reset/deleteFromLibrary 冷启动上万次失败 access 探测的 Error 构造与异常开销。设 0 回到原 access 路径',
    },
    shaderPoolPrewarm: {
        key: 'COCOS_PERF_SHADER_POOL_PREWARM',
        defaultEnabled: true,
        description: '在 effectLinkChildPool 开启时，于 afterScan 阶段提前非阻塞预热 shader 链接子进程池（预 fork 空闲槽位，子进程在后台提前完成 require(gl) 建 WebGL 上下文与全扩展开启），首次真实任务前以 prewarmHold（20s 兜底上限）防 2s 空闲回收；设 0 恢复原首批任务时懒 fork',
    },
    importConcurrency16: {
        key: 'COCOS_PERF_IMPORT_CONCURRENCY_16',
        defaultEnabled: true,
        description: '在 highImportConcurrency（并发 12）开启且 distributedImport 关闭时，将资产导入 importConcurrency 由 12 提高到 16；highImportConcurrency 设 0 仍回退 5，distributedImport 设 1 仍为 128。本开关设 0 回到并发 12',
    },
    uvThreadpool32: {
        key: 'COCOS_PERF_UV_THREADPOOL_32',
        defaultEnabled: false,
        description: '在 uvThreadpool16 总开关开启且用户未显式预设 UV_THREADPOOL_SIZE 的前提下，将 libuv 线程池 UV_THREADPOOL_SIZE 由 16 提高为 32（叠加导入并发 12、.meta 16 并发预读、QuickPack 32 并发 chunk 写后缓解 libuv fs 任务池饱和排队）；设 0 回到 16，设 UV_THREADPOOL_16=0 或显式 UV_THREADPOOL_SIZE 环境变量仍优先生效',
    },
    assetDbAsyncStat: {
        key: 'COCOS_PERF_ASSET_DB_ASYNC_STAT',
        defaultEnabled: true,
        description: 'AssetDB _checkAssetsStatSync 前用 64 并发 fs-extra.stat 批量预取源文件与 .meta 的 mtime（原读取点同步消费预取结果、失败在原读取点抛同一错误对象保持惰性语义），并将导入任务完成后的 statSync(asset.source) 改为 await stat；消除 DB 并发启动与导入并发下的主线程同步 stat 串行化。设 0 恢复原 statSync 路径',
    },
    cconEncodeWorkers: {
        key: 'COCOS_PERF_CCON_ENCODE_WORKERS',
        defaultEnabled: false,
        description: '动画剪辑序列化为 CCON 后把纯数据 document 的 notepack 编码与二进制 chunk 拼装（encodeCCONBinary 等价逻辑）卸载到 4 个轻量 worker_threads（不加载引擎运行时，空闲 2s 自动销毁），结果 ArrayBuffer 零拷贝 transfer 回主线程；worker 异常/超时/不可克隆数据一律 console.warn 回退本地 encodeCCONBinary，主线程 EditorExtends.serialize 与序列化选项完全不变。设 0 恢复原主线程同步 encodeCCONBinary',
    },
    effectMigrationCache: {
        key: 'COCOS_PERF_EFFECT_MIGRATION_CACHE',
        defaultEnabled: true,
        description: '材质升级 upgradeProperties 按 effect library json 路径+mtimeMs+size 缓存已解析 EffectAsset（上限 256 条 FIFO，只读不改写），替代每个材质重复 existsSync+readJSONSync 同步读同一 effect 库 JSON；设 0 恢复原每材质同步重读路径',
    },
    quickPackAsyncChunkWrite: {
        key: 'COCOS_PERF_QUICK_PACK_ASYNC_CHUNK_WRITE',
        defaultEnabled: true,
        description: 'QuickPack build 期间 ChunkWriter.addChunk 将 chunk .js/.map 磁盘写入放入按目录合并 mkdir、限流 32 并发的 fs.promises 异步队列（内存 this._build.chunks 记录、chunkId 与 codeWithMap 字节保持原样），并在 QuickPack.build finally 中统一 await 落盘后再返回/抛错；build 外部调用与设 0 均完全走原 outputFileSync 同步写',
    },
    serializeLazyDefault: {
        key: 'COCOS_PERF_SERIALIZE_LAZY_DEFAULT',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 102 供同 dist A/B）序列化 parser.enumerateClass 的 defaultValue 按需惰性求值与按类预拼接 Attr key 字符串：原实现对每个对象实例的每个字段无条件执行 getDefault(attrs[propName + DEFAULT])（其中 CCClass.getDefault 对函数型默认值会立即调用工厂函数 defaultVal()，连数组默认工厂 function(){return []} 也会在序列化每个实例时白跑并 new 出临时对象后丢弃），外加每字段 3 次 propName+后缀 字符串拼接（editorOnly / formerlySerializedAs / default）。全 serialize/ 目录核实 defaultValue 仅两处被消费：(1) enumerateClass 第 387 行 equalsToDefault（仅当 this.exporting && !this.dontStripDefault 时才调用）；(2) CompiledBuilder.setProperty_ValueType 中 options.defaultValue instanceof cc.ValueType（仅当字段值 val instanceof ValueType 经 parseField→parseObjField 走到 setProperty_ValueType 才触发；DynamicBuilder.setProperty_ValueType 与所有其它 setProperty_* 均不读 defaultValue，已由全目录 grep 证实）。本开关开启时：仅当 needEquals（exporting && !dontStripDefault）或 val instanceof ValueType 时才调用 getDefault 并（按需）做 equalsToDefault 比较，其余字段传 defaultValue=undefined（下游无读取点，等价性由不变量保证）；同时用模块级 WeakMap<ccclass, Map<propName, {editorOnlyKey, formerlyKey, defaultKey}>> 缓存预拼接好的三个 Attr key 字符串（WeakMap 不阻碍类卸载，支持 customProps/superProperties 任意子集键查询，attr 值仍每次从 attrs 实时读取不缓存值本身）。保持 fastRawNoAlloc 与 equalsToDefault 原语义，OFF（设 0/false/off/no）时循环逐字走原代码分支、key 字符串原样现场拼接与 getDefault 原样无条件调用，行为零变化；单测覆盖 DynamicBuilder JSON 逐字节相等、CompiledBuilder 内部数据树（含 ValueTypeCreated dataTypeID）toEqual、以及函数默认工厂调用次数下降证明机制生效。',
    },
    serializeRawNoAlloc: {
        key: 'COCOS_PERF_SERIALIZE_RAW_NO_ALLOC',
        defaultEnabled: false,
        description: '（实验，默认关）序列化 enumerateClass 非对象字段直接走 builder.setProperty_Raw（复用单 scratch 传别名，无别名传 null），减少 options 对象分配；Wave 31 Windows A/B 墙钟未稳定正向故默认关，设 1 显式开启，设 0 恢复原每属性分配',
    },
    systemJsBuildWorker: {
        key: 'COCOS_PERF_SYSTEMJS_BUILD_WORKER',
        defaultEnabled: true,
        description: 'SystemJS 预览运行时包（@cocos/module-system 固定产物）在后台 worker_threads 中构建，不阻塞资产导入前的主线程串行初始化；消费方读取前等待就绪 Promise。设 0 恢复原主线程同步串行 await 构建',
    },
    statsQueryLeafImport: {
        key: 'COCOS_PERF_STATS_QUERY_LEAF_IMPORT',
        defaultEnabled: true,
        description: 'StatsQuery 从 @cocos/ccbuild 包内叶子模块路径加载，避免主线程冷启动顶层 import @cocos/ccbuild 根 barrel 连带加载 dts-bundler/tfig/额外 TS 副本；两者导出同一 StatsQuery 类对象。设 0 恢复原根 barrel 导入；build 命令下自动回退根 barrel 以避免构建原生模块加载冲突',
    },
    gltfAccessorFastpath: {
        key: 'COCOS_PERF_GLTF_ACCESSOR_FASTPATH',
        defaultEnabled: true,
        description: 'glTF accessor 读取消除逐元素 DataView 分配（整数紧打包直接内存拷贝）',
    },
    metaAsyncBatchRead: {
        key: 'COCOS_PERF_META_ASYNC_BATCH_READ',
        defaultEnabled: true,
        description: 'AssetDB _checkAssetsStatSync 处理本批 addFiles 前，先由 libuv 线程池以 16 并发异步 fs.promises.readFile 并发读取 .meta，再按原数组顺序同步解析填入 path2meta 缓存，消除主线程逐文件串行 openSync 阻塞；读不到或解析失败的项保留原 get 回退路径，解析与 copyMeta 逻辑完全共用。设 0 恢复原串行同步 readFileSync',
    },
    wasmMeshByteOps: {
        key: 'COCOS_PERF_WASM_MESH_BYTE_OPS',
        defaultEnabled: true,
        description: '网格/顶点字节快路径组合：① mummer 哈希 murmurHash2Uint8 走 Rust WASM 原生 u32 wrapping_mul 循环（与 Legacy/Imul 30,000 组 fuzz 逐位 0 差异）；② accessor-reader 紧排 float32（inputStride===outputStride===elementBytes）用原生 Uint8Array.set 批量字节拷贝替代逐分量 getFloat32/setFloat32 循环（cyberpunk 6,681 个真实 accessor 共 117.8MiB 回放 0 字节差异）。设 0 恢复原 JS 哈希与 float32 分量循环路径',
    },
    accessorWasmRowPack: {
        key: 'COCOS_PERF_ACCESSOR_WASM_ROW_PACK',
        defaultEnabled: false,
        description: '（实验默认关，设 1 显式开启）非 float 跨 stride rowCopy 分支的 Rust+SIMD WASM 行拷贝；字节 fuzz 全等但实测 cyberpunk 1,021 个 glTF 中非 float 跨 stride rowCopy 触发 0 次（全走紧排 .set），故后续独立 commit 设为默认关保留溯源；开启后 WASM 缺失或异常带 console.warn 回退原 subarray 循环',
    },
    effectLinkChildPool: {
        key: 'COCOS_PERF_EFFECT_LINK_CHILD_POOL',
        defaultEnabled: true,
        description: 'effect 导入器（effect.ts 两处 async 调用点）的 finalTypeCheck GL 编译/链接校验委派给最多 4 个短生命周期独立子进程并行执行（原版 stock gl.linkProgram，不改 gl 原型），主线程并行做其它导入工作，在写 library 前 await 本批校验结果；任何子进程异常/超时/失败项都回主线程原样跑原版同步 finalTypeCheck 兜底（失败日志与 throw 行为完全一致）；空闲 2s 自动 kill 子进程不残留内存；设 0 恢复原同步 buildEffect 内联校验',
    },
    effectWaitWorkerReady: {
        key: 'COCOS_PERF_EFFECT_WAIT_WORKER_READY',
        defaultEnabled: false,
        description: '实验开关。首次同步构建 Effect 前短暂等待导入 Worker 就绪，让主进程先完成索引通知。',
    },
    shaderDependencyScan: {
        key: 'COCOS_PERF_SHADER_DEPENDENCY_SCAN',
        defaultEnabled: process.platform === 'darwin' && process.arch === 'arm64',
        description: 'Wave 128，macOS arm64 默认开启单次扫描，保持声明顺序、重载和引用次数。设 0 恢复逐函数扫描。',
    },
    hdrIdleOnly: {
        key: 'COCOS_PERF_HDR_IDLE_ONLY',
        defaultEnabled: false,
        description: '仅 CPU 空闲时提前启动 HDR 烘焙',
    },
    cubemapBoundedEncode: {
        key: 'COCOS_PERF_CUBEMAP_BOUNDED_ENCODE',
        defaultEnabled: false,
        description: '有界并发编码 Cubemap 面',
    },
    imageStageTrace: {
        key: 'COCOS_PERF_IMAGE_STAGE_TRACE',
        defaultEnabled: false,
        description: '图像处理分段诊断',
    },
    modelProfile: {
        key: 'COCOS_PERF_MODEL_PROFILE',
        defaultEnabled: false,
        description: '模型导入分段诊断',
    },
    gltfReaderCoalesce: {
        key: 'COCOS_PERF_GLTF_READER_COALESCE',
        defaultEnabled: false,
        description: '合并同一导入期间重复的 GLTF 读取',
    },
    effectReadAhead: {
        key: 'COCOS_PERF_EFFECT_READ_AHEAD',
        defaultEnabled: false,
        description: '构建布局时按四份一组读取 Effect，保持反序列化与合并顺序。',
    },
    meshWriteView: {
        key: 'COCOS_PERF_MESH_WRITE_VIEW',
        defaultEnabled: false,
        description: '分布式 Worker 写入独占 Mesh 数据时直接借用最终缓冲区。',
    },
    gltfDirectLayout: {
        key: 'COCOS_PERF_GLTF_DIRECT_LAYOUT',
        defaultEnabled: false,
        description: 'GLTF 直接写入目标布局',
    },
    indexThread: {
        key: 'COCOS_PERF_INDEX_THREAD',
        defaultEnabled: false,
        description: '独立线程构建冷启动 UUID 索引',
    },
    startupTrace: {
        key: 'COCOS_PERF_STARTUP_TRACE',
        defaultEnabled: false,
        description: '输出冷启动阶段时间戳，诊断时使用',
    },
    hdrAlongsideFbx: {
        key: 'COCOS_PERF_HDR_ALONGSIDE_FBX',
        defaultEnabled: false,
        description: '实验开关。fbxImportFirst 生效时，将同批第一份 HDR 排在最大 FBX 之后，以便两者并行导入。',
    },
    internalPriority: {
        key: 'COCOS_PERF_INTERNAL_PRIORITY',
        defaultEnabled: false,
        description: '实验开关。提高内置库普通资源的优先级，提早释放依赖其完成的场景预热。',
    },
    stageOrder: {
        key: 'COCOS_PERF_STAGE_ORDER',
        defaultEnabled: false,
        description: '保留预导入边界，按像素处理配置和暂存命中调整已注册项目任务入队顺序。',
    },
    stageHdr: {
        key: 'COCOS_PERF_STAGE_HDR',
        defaultEnabled: false,
        description: '扫描后暂存首个符合条件的 HDR 卷积结果。仅在正式导入时校验和发布。',
    },
    stagePng: {
        key: 'COCOS_PERF_STAGE_PNG',
        defaultEnabled: false,
        description: '扫描后由独立进程提前处理 RGBA8 PNG，按输入摘要在正式导入时复用。',
    },
    hdrEarlyBake: {
        key: 'COCOS_PERF_HDR_EARLY_BAKE',
        defaultEnabled: false,
        description: '实验开关。在冷启动导入期间提前执行 HDR 卷积，仅复用本次启动匹配的结果。',
    },
    effectBuildChild: {
        key: 'COCOS_PERF_EFFECT_BUILD_CHILD',
        defaultEnabled: false,
        description: 'Wave 126 实验。首次导入 Effect 时使用独立进程执行同步预处理和构建，主进程复用已有 GL 校验池。仅适用于普通 CLI、JS 编译器和已开启的链接池。',
    },
    effectBuildTurnYield: {
        key: 'COCOS_PERF_EFFECT_BUILD_YIELD',
        defaultEnabled: process.platform === 'darwin' && process.arch === 'arm64',
        description: '（Wave 124，macOS arm64 启动时默认开，显式开启仍覆盖重导入）effect 导入器同步 buildEffect 之间的事件循环回合让出与门闩隔离。实测依据（Wave 103 子步骤探针与 1ms CPU profile 互证）：preImport 同时混入全部 .ts/.chunk/.effect 与目录，workflow-extra ParallelQueue.start() 在单个同步 while 循环里一次启动最多 importConcurrency（fast 模式 256）个任务；effect 的 buildEffect 在首个 await 之前整段同步执行（profile 全程 buildEffect 子树 self CPU 约 0.82s 几乎全挤在一段 973.8ms 连续非 idle 窗口内：glsl300to100 宏/函数替换正则、tokenizer readtoken、eliminateDeadCode sig_match、chunk 解析与 existsSync/readFileSync 等），导致同一批已发出 fsWriteFile 的 82 个 .ts 任务的 libuv IO 回调被饿住约 1.03s 后同时放行（单任务墙钟 >=1s 共 82 个，importAsset 均值 ~304ms），拉长 preImport waitQueue/afterPreImport 与 ParallelQueue 槽位占用并推迟主批次与 worker 派发。本开关开启时：1) 仅把同步 buildEffect 段（含 prepareSync 重设当前 effect 的 closure.root/dir、typeCheckInterceptor 收集设置与 finally 恢复，全部收在单个无 await 同步闭包内）放入 FIFO 门闩 runSyncInIsolatedTurn，每次执行前 await 一个 setImmediate 完整回合，使两次同步 buildEffect 之间必然经过 libuv poll/IO 阶段及时派发 .ts 写盘、worker IPC 与定时器回调；2) 段 2 的 runTypeChecksInPool 子进程 GL 链接与失败内联兜底完全放在门闩外并行执行，前一个 effect 的子进程校验与后一个 effect 的主线程 buildEffect 以及后续 effect 入池重叠，不降低 4 个子进程槽位供给；3) effectLinkChildPool 关闭时同步 buildEffect 也经同一门闩隔离；buildEffect 算法、输入文本、include 解析规则、序列化与写盘内容全部不变。设 0/false/off/no 完全恢复原 effect 导入调度路径',
    },
    shdcWasm: {
        key: 'COCOS_PERF_SHDC_WASM',
        defaultEnabled: false,
        description: '（实验默认关，Wave 116 供同 dist A/B）使用 Rust+WASM 包 shdc-wasm（工作区 cocos/shdc-wasm）完整替代 shdc-lib 的 effect 编译纯 CPU 段：注释剥离、addChunk/deprecate、include 展开与 alternative/chunkSearch 宿主桥、函数/字面宏与 subpass 展开、死代码消除、glsl-tokenizer 词法、define/rate/unfilterable/参数反射与 std140 检查、版本裁剪/glsl300to100/layout/binding 装饰、miscChecks、shaderFactory.build 分类/builtin/statistics/murmur 哈希、parseEffect 与 mapPassParam；yaml.load、Sampler.computeHash、getFormat、finalTypeCheck GL 编译链接、warn/error 格式化 throw 规则与可选 glsl-parser 经宿主导入原样同步调用，宿主抛出的 JS 值原样穿透。离线验证：13/13 真实冷启动录制 build 的 JSON/record Set/sideCalls/tcJobs/linkPool inputs/globalChunks 全等，84 个 effect × 3 模式（生产抛错/非抛错告警/parser 检查）252/252 全字节一致。buildEffectWithLinkPool 仍由原 runTypeChecksInPool 子进程池做 GL 链接，失败项回主线程原 finalTypeCheck 兜底；options 对象与 shdc-lib.options 共享同一引用（effect.ts 的 throwOnWarning/skipParserTest/closure 闭包即时生效）。addChunk 路由到当前激活后端的 globalChunks（进程内开关固定，设 0/false/off/no 完全走原 shdc-lib 全部函数与 globalChunks）',
    },
    shaderNativeLink: {
        key: 'COCOS_PERF_SHADER_NATIVE_LINK',
        defaultEnabled: true,
        description: 'effect shdc-lib finalTypeCheck 编译链接校验跳过 gl 包装层 _fixupLink 的 attribute 重绑与第二次冗余原生 link 及全量 uniform 反射枚举（仅在单次同步 link 内临时替换原型 _fixupLink 为原生 LINK_STATUS 直查并在 finally 恢复，原生失败 info log 保持一致）；设 0 恢复原 linkProgram 双链接流程',
    },
    cubemapFaceWorkers: {
        key: 'COCOS_PERF_CUBEMAP_FACE_WORKERS',
        defaultEnabled: true,
        description: '全景转立方体贴图的 6 个面在按需创建的 worker_threads 池中并行计算（纯 JS 像素循环同一份实现、结果 ArrayBuffer 零拷贝回传，空闲 3s 自动销毁不残留内存；异常带日志回退主线程串行）。设 0 恢复原主线程串行计算',
    },
    cubemapFaceParallel: {
        key: 'COCOS_PERF_CUBEMAP_FACE_PARALLEL',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 104 供同 dist A/B）全景/反射探针立方体贴图（erp-texture-cube）导入的跨线程零拷贝输入共享与 6 面 sharp PNG 编码并行。实测依据（Wave 104 worker 子步骤探针）：image 子树占全部 worker importerImport 墙钟约一半（~19.8s/39s），其中 6 个 erp-texture-cube 子资产 import 墙钟合计 6.39s（均值 1,065ms/个）；非卷积 equirect 4 个立方体各自 eqToFaces 均值 686ms、6 个面串行 await sharp(...).toBuffer() PNG 编码均值 141ms，且 cubemap-face-pool 对 6 个 face 任务各 postMessage 完整拷贝一次 inPixels.data（3 张 2048×1024 reflectionProbe 各 8MB，每立方体 6×8MB=48MB 跨线程结构化克隆复制，3 个共 ~144MB）。本开关开启时：1) cubemap-face-pool 在开关 cubemapFaceParallel 开启且 SharedArrayBuffer 可用时把只读 inPixels.data 一次性拷入 SAB，6 个 postMessage 携带 SAB 视图（V8 只共享 SAB 句柄、零字节复制；worker 内 transformSingleFace 对 inData 纯读不写，计算字节完全不变；SAB 创建异常带 console.warn 回退原 per-message 克隆）；2) equirect 路径 6 个独立 sharp 管线的 PNG 编码改为 Promise.all 并行（编码后按原 right/left/top/bottom/front/back 键序组装对象），单路输入与 toFormat 参数与原串行完全一致故每面 PNG Buffer 逐字节一致；3) BAKED_CONVOLUTION_MAP（cmft 卷积结果已就绪后）先用 Promise.all 并行完成 6 个面各自的 metadata()+PNG toBuffer()，随后严格按原顺序串行执行 saveMipmaps、mipmapLayoutList、swapSpaceMip、createSubAsset 与 mipmapAtlas 赋值，保证 subAssets 与 .meta 插入顺序、键序与文件内容零变化。设 0/false/off/no 完全恢复原 per-message 深拷贝克隆与原串行面编码/循环路径',
    },
    cubemapPowLut: {
        key: 'COCOS_PERF_CUBEMAP_POW_LUT',
        defaultEnabled: false,
        description: '（实验，默认关）全景转立方体 pow 使用 V8 原函数预算的 256 项精确 LUT：逐位一致，transformSingleFace+floatToRGBE self 合计省约 161ms，但非 profile A/B 墙钟未证实正向；设 1 显式开启',
    },
    accessorRowCopy: {
        key: 'COCOS_PERF_ACCESSOR_ROW_COPY',
        defaultEnabled: true,
        description: 'glTF 整数 accessor 跨步读取按行用 Uint8Array.set 原生拷贝（跳过逐分量 DataView 回调），float32 跨步保持原回调循环',
    },
    asyncMediaDuration: {
        key: 'COCOS_PERF_ASYNC_MEDIA_DURATION',
        defaultEnabled: true,
        description: '音频/视频时长探测使用有界并发异步 execFile，替代阻塞主线程的 execSync',
    },
    scriptTransformWorkers: {
        key: 'COCOS_PERF_SCRIPT_WORKER_TRANSFORM',
        defaultEnabled: true,
        description: 'QuickPack 构建前用 worker_threads 线程池并行预编译脚本模块，主线程命中预编译缓存',
    },
    scriptEarlyPrecompile: {
        key: 'COCOS_PERF_SCRIPT_EARLY_PRECOMPILE',
        defaultEnabled: true,
        description: '资源扫描建库后立即在后台 worker 池启动脚本预编译，与资产导入重叠执行',
    },
    parallelDbStartup: {
        key: 'COCOS_PERF_PARALLEL_DB_STARTUP',
        defaultEnabled: true,
        description: '直接冷启动模式下用 Promise.all 并发启动多个 asset-db 实例（internal/assets/pipeline 预导入与扫描阶段重叠）；Wave 46 在 Wave 39/40/43/45 移除主线程串行 IO/WASM 瓶颈且导入并发已为 12 的环境下单独复验默认开启（预验证批 6/8 正、t=2.62，主表在其上叠加并发 12 新默认单独测 0/1）。设 0 恢复按库优先级顺序串行启动',
    },
    nodeCompileCache: {
        key: 'COCOS_PERF_NODE_COMPILE_CACHE',
        defaultEnabled: false,
        description: '（实验，默认关闭）Node V8 字节码编译缓存；A/B 实测开启后冷启动反而慢约 1.9s，保留作溯源对照',
    },
    highImportConcurrency: {
        key: 'COCOS_PERF_HIGH_IMPORT_CONCURRENCY',
        defaultEnabled: true,
        description: '将 asset-db 导入并发从 5 提高到 12（patchAssetDBInfo importConcurrency）；Wave 45 在 Windows 24 核/大内存干净窗口、且 Wave 39（meta 异步预读）/40（FBX worker）/43（存在性异步探测）已移除主线程同步 IO/WASM 瓶颈后重新验证：预验证 w45ic 8/8 对正向、均值省 750ms、t=15.39 默认开启（历史 Wave 23 默认关在旧瓶颈环境下测得，已不适应当前路径）。设 0 恢复导入并发 5',
    },
    assetDbPathKeyMemo: {
        key: 'COCOS_PERF_PATH_KEY_MEMO',
        defaultEnabled: true,
        description: 'asset-db 纯函数 toPathKey 结果有界 memo，减少重复 path.normalize/parse',
    },
    assetDbContextPruneThrottle: {
        key: 'COCOS_PERF_ASSET_CONTEXT_PRUNE_THROTTLE',
        defaultEnabled: true,
        description: 'asset-db 操作上下文全表过期扫描限频，读取端按单条精确判断 TTL',
    },
    assetFsWriteFastpath: {
        key: 'COCOS_PERF_ASSET_FS_WRITE_FASTPATH',
        defaultEnabled: true,
        description: 'asset-db 本地 writeFile 先用 fs.promises.writeFile 直写（已存在目录仅 1 次打开写系统调用，免去 ensureDir 的 mkdir+EEXIST/stat 与 outputFile 的 access 共 3 次多余探测），仅 ENOENT 时 fs.promises.mkdir(recursive) 建父目录后重试一次（重试失败与非 ENOENT 错误均抛给调用方）；设 0 恢复原 ensureDir+outputFile 串行流程',
    },
    fastDistributedImport: {
        key: 'COCOS_PERF_FAST_DISTRIBUTED_IMPORT',
        defaultEnabled: true,
        description: '（默认开启，Wave 72 干净窗口 8 对零重试 A/B 8/8 正向且 OFF/ON 区间完全分离、均值 -5.2%（15,421.8→14,619.2ms）、首试 16/16、0 回退任务支持）中央队列拉取式 + LPT 预估耗时优先的并行导入（非 FBX 子树 worker 化 + FBX 主进程异步重叠）：与旧 COCOS_PERF_DISTRIBUTED_IMPORT 独立开关（两者同开时本开关优先）。（1）严格空闲拉取任务池（worker 内无排队任务）：中央队列只存于主进程 pool.queue，每 worker 在途槽数 poolConcurrency 由数值环境变量 COCOS_PERF_FAST_DISTRIBUTED_INFLIGHT 指定（默认 1，即严格 worker 空闲才发下一个任务，允许 1~4）。主进程只在收到 worker result 回报（或新 worker ready）且该槽 active.size < poolConcurrency 时才从中央队列头部发任务，绝不向槽已满 worker 预塞任务；poolConcurrency=1 时 worker 内再开 serialJobChain Promise 串行链保险，保证单 worker 同一时刻只执行 1 个任务，杜绝同线程多任务互踩与慢 worker 囤任务队头阻塞。（2）自动化任务时长预期 LPT（estimateDistributedJobMs 纯函数先验：.hdr/.exr 基础 1500ms 起、大贴图/TGA 高于小图、material/json/directory 毫秒级）：任务按预估耗时降序二分插入中央队列（同分按提交顺序 FIFO），预计耗时长的非 FBX 任务先执行、简单任务填缝隙，避免难任务留最后造成 worker 收尾长尾；主进程 DB importConcurrency 设 256 仅让更多就绪任务进入中央队列供 LPT 排序（promise 挂起等待 pool.runJob 不占主线程 CPU，保护 worker 靠槽上限）。worker 一旦 ready 立即拉取首个任务，不等全部 worker 启动完。（3）职责分工：非 FBX 根资产整棵子树委派给 worker（排除 javascript/typescript、effect/effect-header、isPlugin 与全部 fbx；worker 内 execHandler 为 null，子资源在该 worker 本地递归导入落盘，主进程 execHandler 返回后直接 return 跳过整棵子树编排），worker 内 sharp.concurrency 设为 max(1, min(8, floor(cpus/workers)))（8×4=32 libvips 线程避免默认 8×32=256 线程争抢，不改像素字节）；fbx 留在主进程走异步原生转换与 Wave 69 fbxEarliestPreconvert 最早预转换 + Wave 71 fbxParallelAnimStacks 8 路并行原生巨模型转换（原生 EXE 子进程等待在主进程事件循环中异步重叠，不与 worker 跨进程争抢 temp workspace，故本模式下 fbxEarliestPreconvert 保持生效）。（4）Worker 只读引导与快速预扫描：configurationManager.initialize 与 Project.open 可选 readOnly（向后兼容）只读加载 settings 配置与 package.json 到内存，不写 schema/migrate/package.json；initEngine 可选第 4 参 readOnly 跳过 recordInitialization 写 temp/engine-sdk.json（消除多 worker 并发 rename 撞 Windows EPERM 导致 boot-error 判死）；引擎用主进程已准备的 enginePath 只读 selectEnginePath 激活；prescanDbIndex 改 fast-glob 异步 + 64 并发读 .meta 且按批次顺序回写 path2asset/uuid2asset 保持 Map 顺序不变。（5）worker 窗口内脚本预构建：fast 模式下 scriptBuildDefer 开启时在所有 DB afterPreImport 稳定 1500ms 后于 worker 执行窗口触发一次脚本 QuickPack 预构建（分布式下 _waitQueue 非空仅表示任务待派发而非主线程忙；复用 earlyScriptPackPromise 单槽位与 afterStartDB 增量确认，定时器由 stopIdleWatch 清理）。单任务超时 60s 告警回退主进程本地导入；补齐 workerTiming 与 engineMs/prescanMs 埋点。设 0/false/off/no 完全关闭走原默认路径',
    },
    fastDistributedSerialPipeline: {
        key: 'COCOS_PERF_FAST_DISTRIBUTED_SERIAL_PIPELINE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 98 供同 dist A/B）分布式导入「主进程流水预派发 + worker 内严格串行」解耦：fastDistributedImport 默认把 poolConcurrency=1 同时传给主进程池 maxInFlightPerWorker 与 worker poolConcurrency，导致主进程每收一个结果都要等「跨进程管道回传→主进程 libuv 唤醒→结果合并→再 child.send→worker libuv 唤醒」整条空管往返完成后 worker 才拿到下一单（Wave 92 已证把 sendToSlot 改同步微任务无法缩短该 ~5.6ms/任务的 worker 任务间空隙，workerGapSum 恒 ~16.4s，每 worker 约 2.2s 空转；而 INFLIGHT=2 会连带把 worker 内改成并发执行多任务导致 IO/CPU 互踩）。本开关开启时：1) 主进程 pool.maxInFlightPerWorker 提升为数值环境变量 COCOS_PERF_FAST_DISTRIBUTED_SERIAL_PIPELINE_DEPTH（默认 4，范围 1～16，非法值回退 4），中央 LPT 队列一次向每个空闲槽位预填满至多 depth 个任务进入管道；2) 强制下发 payload.poolConcurrency=1，worker 内严格走 serialJobChain 串行链同一时刻只执行 1 个任务（不并发、不改任务内部 IO/线程行为），后续任务已在 worker 本地消息队列中排队，前单 result 发出后下一微任务立即开始下一单，彻底隐藏跨进程往返与主进程合并周转空档；3) slot.bootReady 后 sendToSlot 同步 child.send 减少入管微任务延迟。只改任务派发到 worker 的提前量与跨 worker 分配次序（跨 worker 分配原本就随完成先后非确定），不改任何任务参数、worker 数、LPT 分数或序列化格式；开启时打印一次 [serial-pipeline] 标记日志供核对。设 0/false/off/no 恢复原 poolConcurrency=1 严格单在途拉取路径',
    },
    workerLazyPrescanIndex: {
        key: 'COCOS_PERF_WORKER_LAZY_PRESCAN_INDEX',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 99 供同 dist A/B）分布式导入 worker 的全量 .meta 预扫描索引改为惰性物化 Map：原 fastDistributedImport 下每个 worker 在 boot 期都要串行等 initEngine 后跑 prescanDbIndex（fast-glob 全库 + 64 并发读 ~3,200 个 .meta + 逐个 JSON.parse + 为每个 .meta new Asset，单 worker prescanMs ~0.85s、8 worker 合计约 7s 纯 CPU 与 ~25,000 次 .meta 读取挤在首任务开始前的关键窗口），但每个 worker 在后续 ~360 个任务里实际跨资产引用到的只是其中一小部分。开启后：1) 主进程复用 buildPrescanSnapshotEntries 只做一遍 fast-glob + .meta 读取/JSON.parse（与原 worker prescanDbIndex 完全相同的 glob 参数、64 批次顺序与 uuid 过滤，Map 顺序语义一致），异步写 temp/distributed-prescan/prescan-<pid>.json 并通过 prescan-snapshot 控制消息下发路径，与 worker initEngine 并行完成，stopDistributedImport 统一清理；2) worker setupWorkerDB 将 db.path2asset 替换为 LazyPathMap（继承原 PathMap 键规范化与 getStoredKey 语义）与 db.uuid2asset 替换为 LazyUuidMap，启动收到快照后仅做一次 readFile + 整文件 JSON.parse 并把 {source, meta} 挂入惰性表（不 new Asset、不逐条 plainClone），Map.get/has/getStoredKey 命中惰性项时才用该份 meta new Asset 并写入底层 Map；set/delete 同步移除对应惰性项杜绝删除后从惰性表复活，size 为底层 Map 与惰性表之和，forEach/keys/values/entries/[Symbol.iterator] 迭代前先按原数组顺序物化剩余全部项；3) 快照等待超时（15s unref）或读取/结构异常均 console.warn 并回退原 prescanDbIndex 逐文件扫描。开启时每个 worker 打印一次 [lazy-prescan] 标记（含快照装载耗时）供 A/B 核对。设 0/false/off/no 完全恢复原每 worker 各自 prescanDbIndex 全量预扫描路径',
    },
    workerLazyDiskPrescan: {
        key: 'COCOS_PERF_WORKER_LAZY_DISK_PRESCAN',
        defaultEnabled: true,
        description: '（Wave 105 起默认开启（设 0 回退原全量 .meta 预扫描）；同 dist 两批 16 对交叉 A/B 支持，详见文末【Wave 105 默认开启实测结论】）分布式导入 worker 的预扫描改为「只列路径 + 按 path2asset 查询时才从磁盘读取单个 .meta」，彻底取消 8 个 worker 各自批量读取全库 .meta 的启动 IO 风暴。与 Wave 99 workerLazyPrescanIndex 的本质区别：Wave 99 仍由主进程读取全部 .meta 内容生成全量快照 JSON 发给各 worker（.meta 磁盘读取总量未减、只推迟了 new Asset 物化，且主进程快照读取与主进程 preStat 抢同一窗口 libuv/NTFS 资源，实测 bootMs -0.57s 但 readyMs 未动）；本开关完全不在 boot 期读取任何 .meta 内容（不做主进程快照、不发快照文件）：worker 在 prescanDbIndex 中仅用与原 prescanDbIndex 完全相同的 fast-glob 参数列出 .meta 文件路径得到 source 路径列表（单次约几十 ms，0 次 .meta 内容 readFile），用 LazyDiskPathMap（继承原 PathMap，完全遵循 Wave 99 LazyPathMap 的 size/has/get/getStoredKey/set/delete/forEach/迭代覆盖契约）记录 idKey->source 索引并替换 db.path2asset，db.uuid2asset 使用 LazyDiskUuidMap（自 Wave 109 修复起为完整惰性 Map 契约，详见文末【Wave 109 契约与竞态修复】）。1) 当代码通过 path2asset.get/getStoredKey/has 查询某 source 且尚未物化时，才同步 fs.readFileSync(source + ".meta") + JSON.parse + new Asset 构建该单个资产，并同时登记进 db.uuid2asset 使同资产后续 uuid 查询直接命中同一实例；读取/解析失败或无 uuid 时打 console.warn 并跳过该条（与原 prescanDbIndex 对不可读 meta console.warn 跳过的处理一致，且已从惰性表移除避免重复读盘）。2) handleJob 自身的任务仍沿用 job.meta（主进程已在任务参数中下发）直接 new Asset 并 set 进两个 Map（覆盖同名键时自动移除惰性项，绝不重复构建或从惰性表复活已删除项）；worker 仅在初始导入窗口存活并在 stopDistributedImport 销毁，完整跨资产引用序列化以 uuid 引用描述符写出。3) 原型可行性实测（临时脚本已还原）：在同插桩 dist 上 OFF vs 原型 ON 单轮对照，library/（含 .assets 等点缓存文件）diff=0、.meta 3,217 个 diff=0、0 委派回退 0 池失败，池 spanMs 10,016→9,113ms、8 worker sumExecMs 46,780→38,138ms（-18.5%），随后正式代码以本开关显式 0/1 做 8 对交叉 A/B 与全套哈希/Chrome/PinK 验证。仅 fast 分布式默认路径生效（非 legacy distributedImport）；与 workerLazyPrescanIndex 同时显式开启时本开关在 prescanDbIndex 优先接管（workerLazyDiskPrescan 自 Wave 105 起默认开，workerLazyPrescanIndex 默认关）。开启时每 worker 打印一次 [lazy-disk-prescan] 标记并在 [distributed-timing].workers[].lazyDisk 汇总 lazyMetaLoads/lazyMetaMisses/fullMaterializeCalls 供核对；设 0/false/off/no 完全恢复原每 worker 64 并发读取全量 .meta 的 prescanDbIndex 路径【Wave 105 默认开启实测结论】在实现 commit 74d048108a9e0ce5af8c6bff1b30523fe5282f9a 同一 bundle dist 上显式 =0 vs =1 做两批共 16 对奇偶交叉 A/B（每轮超时 60s，批 1 因 ON 一次 13,586ms 离群值故在干净低负载下补测批 2，两批全量披露不剔除任何轮次）：合并 14/16 对正向（批 1 6/8 正向均值 -0.50%，批 2 8/8 全正向均值 -1.29%），均值 12,608.4→12,495.6ms（-112.8ms，-0.895%）、中位 12,547.0→12,430.5ms（-116.5ms，-0.93%）、最小 12,445→12,199ms（-246ms）；首试成功率 32/32（100%）、0 重试、0 timeout 现场文件。机制核对 ON 快照开关全为 true、OFF 全为 false，8 worker 合计按需 lazyMetaLoads 均值仅 68.8 次（范围 66～71 次，对比原 eager 预扫描约 31,000 次 .meta 内容读取，削减约 99.78%），池 spanMs 均值 9,257.8→9,088.2ms（-169.6ms）。据此在独立后续 commit 将 defaultEnabled 改为 true（不 amend 实现 commit），设 0 完全恢复原路径【Wave 109 契约与竞态修复】Wave 108 默认环境 web-desktop 构建暴露两处潜在缺陷并已根治：① 原实现把 db.uuid2asset 设为普通空 Map（只随 path2asset 物化写入），而 @cocos/asset-db 的模块级 getAsset(uuid)、db.getAsset 与 uuidToPath 均直接读 db.uuid2asset.get(uuid)，导致未物化资产在 worker 内按 UUID 查询返回 undefined（非确定依赖查找不到/缺库文件/构建偶发 Build Assets failed）；现改为 LazyDiskUuidMap（uuid→source 映射由主进程在池启动后用与原 worker 相同的 fast-glob 参数列路径 + 64 路并发 fs.promises.readFile + 正则提取根 uuid 统一异步构建一次并原子写入 temp/distributed-prescan/lazy-uuid-index-<pid>.json，经 sendControlToAll 下发路径（15s unref 超时兜底与异常回退均已 console.warn 并 resolve，绝不悬挂），worker 仅读这一个 JSON 文件构造 Map，不为建索引读取任何 .meta（实测 worker 内各自用 readFileSync 全量扫描 .meta 建索引会因 8 进程 × 3 DB 串行开文件各耗 ~3s，737d20d3 的 JSON.parse 版与 2418689e 的正则版均已在后续独立 commit 被本主进程预建单文件方案取代），再经共享 LazyDiskPathMap 按需物化单个资产，保证 path2asset 与 uuid2asset 返回同一 Asset 实例，get/has/size/迭代/set/delete 完整契约，worker 启动期仍零 .meta 读取，索引临时文件在 stopDistributedImport 清理）。② 原 LazyDiskPathMap.materialize 先删除 lazy key 再读盘，撞到主进程 metaManager.write 非原子写窗口读到半截 JSON（Unexpected end of JSON input）便永久丢失该路径；现改为成功物化后才移除 lazy key，读盘/JSON.parse 失败经 Atomics.wait 短暂退避做有界重试（最多 8 次、间隔 2ms、ENOENT 最多 2 次间隔 1ms），彻底失败才 console.warn 一次并负缓存（仍保持不重复告警），并新增 lazyMetaRetries/lazyUuidIndexBuilds/lazyUuidIndexBuildMs 遥测。开关默认状态不变（仍默认开，设 0 走原全量预扫描）'
    },
    poolMetaIpcCloneSkip: {
        key: 'COCOS_PERF_POOL_META_CLONE_SKIP',
        defaultEnabled: true,
        description: '（Wave 106 起默认开启（设 0 完全恢复原 JSON 深拷贝）；8 对交叉 A/B 7/8 正向、均值与中位均正向支持默认开，实测详情见文末【Wave 106 默认开启实测结论】）去除分布式导入 IPC 前后的冗余 JSON 深拷贝，由 serialization: "advanced" 的 V8 结构化克隆一次到位承担跨进程深拷贝。实测依据（Wave 106 三腿非侵入延迟拆解，2,541 个配对任务链）：worker 与主进程之间的任务往返周转中，主进程内部处理腿（main 收到 result 到 child.send 下一单）中位仅 0.03ms、main→worker 管道腿均值 0.36ms，主要耗时在 worker→main 回报到达与排队等待；同时代码在 IPC 发送前又额外做了多次 JSON.stringify+JSON.parse 全量深拷贝：主进程 manager.ts 构造每个委派 job 时执行 meta: JSON.parse(JSON.stringify(asset.meta))（约 2,903 次全量 asset.meta 含 subMetas/userData 的 JSON 往返与对象图重建），worker handleJob 在 distributedIpcLean 未开时又 plainClone(job.meta) 一次，worker serializeNode 对每个资产及子资产节点再分别 plainClone(asset.meta) 与 plainClone(dataMap 项)——这些克隆出的临时对象随后立即交给 process.send/child.send，而 serialization: "advanced" 本身就会在调用时同步 V8 结构化克隆（实测在 send 后立即修改源对象不影响已发内容）生成独立副本。开启后：1) 主进程 job.meta 直接引用 asset.meta（job 在 pool.queue 等待期间该资产自身的 ImportTask.exec 正挂起 await pool.runJob，不会并发改写 asset.meta，发送时 V8 结构化克隆已生成独立副本）；2) worker new Asset 直接使用 job.meta（复用现有 distributedIpcLean leanIpc 分支已采用并经哈希 diff=0 验证的免 plainClone 语义）；3) serializeNode 的 meta 与 dataEntry 直接引用（root 结果对象构建后立刻传给 process.send 同步序列化为字节，期间无任何中间异步等待或对象修改），省去每个节点两次 JSON 序列化/反序列化 CPU 与临时对象分配（降低 GC 压力）。OFF 分支逐字恢复原 JSON.parse(JSON.stringify(...)) 与 plainClone 调用。设 0/false/off/no 完全恢复原冗余深拷贝路径【Wave 106 默认开启实测结论】在实现 commit 662cda92bf90fda4d493d7c53f11f18eb80c7d5a 同一 bundle dist 上显式 =0 vs =1 做 8 对奇偶交叉 A/B（60s 超时）：7/8 对正向（差值 -125/-126/-220/-111/+147/-8/-310/-100ms），均值 12,517.1→12,410.5ms（-106.6ms，-0.85%）、中位 12,504.5→12,425.0ms（-79.5ms，-0.64%），最小 12,271→12,276ms（基本持平 +5ms），ON 侧区间紧（12,276～12,499ms，ON 最大值低于 OFF 均值），首试 16/16（100%）、0 timeout 文件；披露 ON 运行前外部 cpuBusy 均值（10.62%）低于 OFF（17.95%，measure.mjs 在 spawn 前采样，不代表运行期占用）。设 0 完全恢复原路径'
    },
    preImportDirectoryPriority: {
        key: 'COCOS_PERF_PREIMPORT_DIRECTORY_PRIORITY',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 101 供同 dist A/B）消除「preImport 目录硬闸门」与「池内 LPT 最低权重」之间的跨队列优先级反转。实测依据（Wave 101 对 _startDB 实例级方法计时探针）：assets DB 在 db.start 后前 3.565s 内主资产批次（image/gltf/fbx/material）完全未进入导入队列——其中 _checkAssetsStatSync(preAddFiles) 花 ~1.60s、afterPreImport 内 await db.taskManager.waitQueue() 又串行等 ~1.43s（pipeline DB 的 afterPreImport 更长达 ~2.42s），主 taskManager.waitQueue 直到 ~3.565s 才开始（7.33s 主批次执行窗至 ~10.89s）。原因：getPreImporterHandler 对 !ext 目录返回 true，把 ~664 个 directory 微任务全部放进 preImport 批次，afterPreImport 硬等全部 directory 完成才放行 addFiles；而这些 directory 任务委派进 pool.queue 时 estimateDistributedJobMs 仅给 2 分（lptCalibratedEstimate 更给 1 分），低于 image(20+)/gltf(40+)/material(8)/json(3)，在二分降序插入队列里沉到 pool.queue 最底部，被 internal/pipeline 先进入的高分主批次任务持续插队（Wave 74 设计「简单任务填后段缝隙」忽略了它们是 preImport 硬闸门的组成部分；而 Wave 79 把 directory 改回主进程执行因增加主线程 664 次 asset.save 写 meta 导致 +3.33% 0/8 正向失败，证明 worker 委派本身是对的）。本开关只在 manager.ts 计算 job.estimatedMs 后，当 importerName === "directory" 时把池内排序分覆盖为高分常量 1,000,000（非 directory 任务之间相对 LPT 顺序完全不变，directory 任务彼此保持原 FIFO），使这 664 个真实 worker exec 仅 ~0.24ms 的微任务优先派进 worker 快速清空（预计 ~百毫秒级），让 afterPreImport 提前放行主资产大潮。不改 taskManager/refresh/preImport 生命周期、不改任务参数与 importer 代码，产物等价由任务本身不变保证；开启时启动打印 [dir-prio] enabled，stopDistributedImport 打印 boostedDirectoryJobs 总数供 A/B 核对。设 0/false/off/no 恢复原 estimateDistributedJobMs 分数',
    },
    distributedImport: {
        key: 'COCOS_PERF_DISTRIBUTED_IMPORT',
        defaultEnabled: false,
        description: '（多进程分布式导入架构，默认关闭，开关溯源对照）非脚本类 importer 委派给子进程池并行执行，主进程保留 DB 账本并合并结果；受单个超大 FBX 原生转换关键路径约束',
    },
    giantFbxWorkerImport: {
        key: 'COCOS_PERF_GIANT_FBX_WORKER_IMPORT',
        defaultEnabled: true,
        description: '（Wave 110 起默认开启（设 0 回退巨模型主进程本地导入）；Wave 110 在 Wave 97 WASM 转换器默认开、Wave 100 两段式闸门默认开、Wave 109 修复后惰性预扫描默认开的现代栈上重新评估后默认开启）在 fbxEarliestPreconvert 生效且 fastDistributedImport 开启时，把主进程最早预转换完成的 >=4MB 超大 FBX（cyberpunk 唯一 40.93MB 的 SM_CyborgEnemy01_baked.fbx）也委派给分布式 worker 做缓存命中导入，而不是留在主进程导入。现代栈归因依据：Wave 107/108 插桩与 CPU profile 显示，巨模型转换在 t≈6.2s 完成后其正常导入与全部子资产（含 glTF 后处理、saveOriginalAnimations 的 serializeForLibraryAsync/CCON 编码与 parser 序列化、数千 gltf-mesh/gltf-scene 子资产序列化）在主进程本地执行，是池窗口内主进程事件循环同步阻塞的重要来源（worker 在 send 结果后等待主进程派下一单的 segA 均值 ~11.4ms，主进程被长同步块卡住管道读取派单，形成主进程与 8 worker 乒乓空转）；两段式闸门（Wave 100）已使场景脚本执行提前在 stage-2 闸门前并行完成，readyMs 直接由 importP/池末单排空决定，因此把主进程这段巨模型后处理移到 worker 核上与剩余 image/gltf 并行重叠有望缩短关键路径（Wave 80 旧单闸门原生 EXE 栈 +1.79% 的结论不再直接适用）。本开关机制：1) startEarliestFbxPreconvertIfEnabled 在启动最早预转换时同步预登记每个 >=4MB 候选文件路径的预转换完成 Promise（先登记再执行，finally 兜底 resolve 绝不悬挂），与正常导入共享 modelConvertRoutine 同进程在途去重与 status.json 磁盘缓存语义完全不变；2) manager.ts 在 giantFbxWorkerImport 生效（fastDistributedImport 与 fbxEarliestPreconvert 开启、非 legacy distributedImport）时对 >=4MB fbx 查找该 Promise，找不到则安全回退留主进程（返回 undefined），找到则先 await（保证主进程预转换已完全关闭 status.json 写入并停止触碰 workspace，跨进程零并发写）再 pool.runJob 委派给 worker——worker 内 modelConvertRoutine 优先命中 status.json 缓存（isCacheAvailable 校验 mtime 与 options），缓存命中时不再调用任何转换器（fbxWasmConverter 开启且缓存未命中时也优先走 Rust WASM 转换而非 spawn 原生 EXE），在独立 worker 进程核上执行 glTF 后处理与子资产序列化。3) 委派遥测输出 [giant-fbx-worker] delegating 日志、dispose 时汇总 [giant-fbx-worker] {delegated} 供 A/B 核对委派数。设 0/false/off/no 恢复 >=4MB 巨模型留在主进程本地导入的路径【Wave 110 默认开启实测结论】在基线 commit 9cb32004e4375165cc1fd6956cd15c2c6c34a8b3（初始 defaultEnabled:false）同一 bundle dist 上显式 COCOS_PERF_GIANT_FBX_WORKER_IMPORT=0 vs =1 做两批共 16 对奇偶交叉 A/B（60s 超时，中途不重编 dist，两批全量披露不剔除轮次）：批 1（配对 1～8）7/8 正向、均值 12,835.1→12,238.5ms（-596.6ms，-4.65%）、中位 12,779.5→12,224.5ms；批 2（配对 9～16，独立干净窗口复核）6/8 正向、均值 12,127.4→11,862.0ms（-265.4ms，-2.19%）、中位 12,161.0→11,902.0ms；合并 16 对 13/16 对正向、均值 12,481.2→12,050.2ms（-431.0ms，-3.45%）、中位 12,360.5→12,011.0ms（-349.5ms）、最小 11,836→11,509ms。首试成功率 32/32（100%）、0 重试、0 timeout 现场文件；两批 ON 侧 16/16 轮日志 [giant-fbx-worker] {delegated:1}（每轮恰好 1 个巨模型委派到池 worker）且池 spanMs 均值两批同步下降（批 1 9,139.2→8,549.4ms，批 2 8,777.6→8,486.6ms），机制缩短量与 readyMs 收益一致。据此按规则 5 在独立后续 commit 将 defaultEnabled 改为 true（不 amend 基线 commit）并同步更新单测默认值断言，设 0 完全恢复原主进程本地导入路径',
    },
    localDirectoryImport: {
        key: 'COCOS_PERF_LOCAL_DIRECTORY_IMPORT',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 79 供同 dist A/B）fastDistributedImport 开启时把 directory（目录）微任务从 worker 委派集合中排除、留在主进程走原 TASK_MAP.import.exec 本地导入（保持 preImport 原结构不变，与 typescript/effect/fbx 同等待遇）。实测依据（Wave 78 两段计时分解 wave78-gen-diag）：本地主进程执行的 93 个 directory 任务 _generate 平均仅 2.0ms（最大 2ms），而被委派进 worker 的 664 个 directory 任务在 pool.runJob 里平均等 ~570ms（最大 4.9s），而它们在 worker 内的真实 execMs 均值只有 0.24ms——平均 2ms 的微任务走跨进程 IPC（单次往返 ~20ms + 中央队列等待 + 主进程 applyTreeToMain/asset.save 收尾）造成约 300 倍槽位时间放大，合计吃掉数百个 ParallelQueue 槽位秒，既拖慢 preImport 闸门（preImport 因 directory 与目录同列 preImportExtList 而需等全部 directory 完成才放行 addFiles）又产生 664 次无意义的 IPC 往返、结果树合并与 worker context 切换。将 directory 列为本地导入后：1) 664 次 directory 委派/IPC/merge 全部消除，主进程以 ~2ms/个的本地开销完成目录导入；2) preImport 不再被 664 个低优先级 directory 池任务拖住，真实资产 addFiles 更早放行给 worker 拉取；3) directory 导入器代码、参数、写盘内容完全未改，只是执行进程从子进程改回主进程。设 0/false/off/no 恢复 directory 委派进 worker 的原 fast 行为',
    },
    poolAging: {
        key: 'COCOS_PERF_POOL_AGING',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 78 供同 dist A/B）中央任务队列改带优先级老化的 LPT（Aging-LPT），消除「主进程 ParallelQueue 按 FIFO 放 256 个任务、下游 pool.queue 再按静态 LPT 重排」导致的优先级反转与车龙：实测分解显示 json/material/directory 委派任务在 _generate 内的耗时 98% 以上花在 pool.runJob（json 平均 ~4,203ms pool 等待 vs worker exec 仅 ~3.5ms、material ~3,094ms vs 主进程非池收尾仅 ~42ms），即先到的小分任务沉在 pool.queue 底部被持续后到的 gltf/image 高分任务插队 3～4 秒，同时死死占住 ParallelQueue 256 个槽位阻塞后续资产准入，最终拖长任务完成尾部。开启后：1) runJob 仅做 O(1) FIFO 追加进中央 queue 并记录入队 enqueuedAt 与单调 seq（不再每次二分 splice）；2) pump() 只在槽位 active.size < maxInFlightPerWorker（默认 1，即严格空闲槽）时才扫描当前队列（~百级规模，纯数值无分配循环）挑选 effectiveScore = baseScore + max(0, now-enqueuedAt)*agingFactor 最高的任务派出（同分按 seq 小者即先入队优先），仍严格不向忙 worker 塞任务；3) 数值环境变量 COCOS_PERF_POOL_AGING_FACTOR 控制老化速率（默认 0.2 分/ms，即小任务在队列中每等 ~200ms 提升 40 分、约 0.3～0.5s 内升至典型 image/gltf 之上，杜绝 3～4s 无限饥饿；范围 0～10，非法值回退 0.2；设 0 等价纯静态 LPT 同分 FIFO）。只改中央队列等待与派发先后次序，不改任何任务参数与产物内容；dispose 时输出 [pool-aging] 汇总遥测。设 0/false/off/no 恢复原静态 LPT 二分插入 + shift() 队列逻辑',
    },
    addFilesLptAdmission: {
        key: 'COCOS_PERF_ADD_FILES_LPT_ADMISSION',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 107 供同 dist A/B）把 LPT 预估耗时排序从「仅能重排 ParallelQueue 已准入的 256 个任务小窗口」提前到 ParallelQueue 准入源头（全量 addFiles 入队顺序），消除小窗口 LPT 看不见 FIFO 后段重任务 + pool.queue 内低分任务被新准入高分任务反复插队的双重瓶颈。依据 Wave 107 精确插桩（全链 readyMs≈12.6s 干净轮）：taskManager 的 ParallelQueue（importConcurrency=256）严格按 _incrementalID FIFO 准入且因尾随 setImmediate(_step) 在 _checkAssetsStatSync 过程中就持续边加边消费，pool.queue 长期积压 qAvg≈240 单；最重图片 0.hdr（worker exec 2.93s）与另一张 1.91s 大图直到 t≈6.2s/6.5s 才首次进入 pool.queue（qWait 仅 2ms 却晚起跑 2.5s），同时 audio-clip/material/json 等低分任务在 pool.queue 内平均排队 648ms（极值 ~3.9s 后被饿到池尾统一收尾），而全池 runJobMsSum 中 96.9% 是排队等待而非在途 IPC+exec。本开关在 _startDB 的 afterPreImport 钩子完成（preImport 队列已排空）后给该 db.taskManager 安装 AddFilesLptAdmissionBuffer：把后续 _checkAssetsStatSync(addFiles) 的 addTask 调用先收进独立缓冲区（不提前进入 _waitQueue，避免尾随 _step 提前执行），在官方 afterGenerateMeta 钩子（_checkAssetsStatSync(addFiles) 完成、taskManager.start() 之前）一次性按 estimateDistributedJobMs（若 lptCalibratedEstimate 开启则用 estimateCalibratedDistributedJobMs，与 manager.ts job.estimatedMs 所用 estimateFn 完全一致）降序、同分按原入队顺序 FIFO 排序后调原始 addTask 回放并回填真实 task ID，随后立即恢复原始 addTask。由于新准入任务分数单调不增，下游 pool.queue 的 LPT 二分插入对它们自动保持先进先出不再插队。path2asset/uuid2asset 插入顺序完全不变（library/.assets 等 data.paths 顺序不变），任务参数/importer 代码/并发上限/worker 数均不变；启动异常兜底 restoreMethodOnly 恢复原始 addTask。原型临时验证（同 dist 未提交原型）默认权重 4 对均值 -1.97%、中位 -242ms、ON 极差 177ms（OFF 804ms），calibrated 权重 4/4 正向均值 -1.07%，且 library/（6,571 项含点文件）与 .meta（3,217 项）SHA-256 diff=0。设 0/false/off/no 完全不拦截 addTask、走原 afterPreImport/无 afterGenerateMeta 原路径',
    },
    earlyWorkerPoolBootstrap: {
        key: 'COCOS_PERF_EARLY_WORKER_BOOTSTRAP',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 108 供同 dist A/B）把分布式导入 worker 进程池的两段式启动提前到主进程 engine 包 initEngine 之前并行执行，消除前 ~3s worker 零导入产出窗口。依据 Wave 108 时间轴与插桩：默认路径在 launcher.init()（Project.open、selectProjectEngine）完成后依次跑 engine 包 initEngine（t≈1.38s 才 success）、scripting 包、asset-pipeline 的 initAssetDB（plugin/assetHandler init）与 _prepareStartupDatabases，直到 assetDBManager.start() 内的 startDistributedImport（t≈1.58s）才 fork 8 个 worker；worker 自身还需 Node 进程加载与 initEngine（engineMs ~1.05s）直到 t≈2.9～3.4s 才首次执行导入任务，而 preImport 目录批次在 t≈1.6s 就已开始排入池并占满各槽 active.size=1 空等 slot.ready，preImport 排空（t≈4.2s）、addFiles 大批次准入（t≈4.3s）与 1500ms 脚本预构建盲等定时器（t≈5.74s 触发）整条前段关键链随之顺延。本开关采用两段式协议：1) launcher.importOwned 在 await this.init()（Project.path 与 GlobalPaths.enginePath 已就绪）之后、startPacks(IMPORT_PACKS) 之前调用 startEarlyWorkerPoolCore(projectPath)（仅在 fastDistributedImport 开、非 distributedImport、未开 workerPrescanOverlap/workerPrescanSnapshot/workerLazyPrescanIndex 时生效），立即创建并 pool.start 分布式池，init payload 携带 projectPath、enginePath、readOnlyBoot:true、sharpConcurrency/poolConcurrency 及 deferDbSetup:true、dbs:[]；2) worker 收到 deferDbSetup 的 init 仅执行与当前默认完全一致的 Phase A 核心引导（configurationManager.initialize readOnly、selectEnginePath、Project.open readOnly、initEngine readOnly、sharp.concurrency、initAssetDB、预热 fbx 与 gltf 模块），不发 ready 而是返回等待；3) 主进程 assetDBManager.start() 在 _prepareStartupDatabases 完成后照常调用 startDistributedImport：识别到本进程早启动池（earlyPoolDeferringDbs）时复用原 pool 实例（不重复 pool.start、不重复装 execHandler——setDistributedImportExecHandler、lagTimer、distStats 等照常只由 startDistributedImport 设置一次），按原代码完全相同的 Object.entries(assetDBMap) 生成 dbs 并经 pool.sendControlToAll 发送 init-dbs；4) worker 收到 init-dbs 后 await 核心引导 Promise 完成，执行与默认路径完全相同的 setupWorkerDB(rec) 和 prescan（workerLazyDiskPrescan 开启时 fast-glob 路径预扫描）并更新 prescanMs/bootMs，最后发送 ready；pool.ts 原有 ready→bootReady→slot.ready resolve→pump 语义零改动，worker 在 ready 前绝不会收到任务。worker initEngine 为 readOnly 跳过 recordInitialization 写 temp/engine-sdk.json，Project.open/configuration 亦 readOnly 无写盘竞争；ensureEngineParts 本地齐件时立即返回不写盘。启动/二阶段异常均 console.error/warn 并发送 boot-error 走 pool 原 boot-error 路径或回退正常池启动，绝不静默吞异常；任何启动异常由 startDistributedImport 正常路径兜底。原型临时验证（同 dist 未提交原型，6 对交叉 A/B）6/6 对全部正向（差值 -1221/-304/-125/-8/-521/-212ms，均值 -398.5ms / -3.25%），池 spanMs 均值 8936.2→8371.2ms，两侧 dispatched 均 2903、succeeded 均 2903、failedFallback 均 0，library/ 与 .meta SHA-256 diff=0。设 0/false/off/no 完全跳过 launcher 提前 fork，逐字走原 startDistributedImport 一次 init 带 dbs 原路径',
    },
    unifyPreImportBatch: {
        key: 'COCOS_PERF_UNIFY_PREIMPORT_BATCH',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 77 供同 dist A/B）合并 asset-db 初始导入的 preImport 预导入批次与主 addFiles 批次：开启时 getStartupPreImporterHandler 返回 undefined 并把 db.preImporterHandler 置为 undefined，使 @cocos/asset-db refresh 走 else 分支把所有文件直接放进单一 addFiles 队列（preAddFiles 为空、afterPreImport 的 taskManager.waitQueue 立即返回），不再先单独导入 preImport 批次并等其全部完成。实测依据（Wave 75 默认栈逐行毫秒时间轴与 taskManager 在途采样）：getPreImporterHandler 的默认 preImportExtList 为 .ts/.chunk/.effect 且对无扩展名的目录（!ext）也返回 true，导致 preImport 批次包含全部 ~326 个 .ts（主进程本地导入）、~95 个 .effect（主进程本地导入）与全部 ~664 个 directory（委派给 worker 但在原 LPT 权重下 estimate=2ms 最低优先级）；8 个 import worker 在 ~4.1～4.3s 已完成 boot，却因主进程要先等 preImport 的 .ts 与 directory 全部跑完（脚本预构建 1500ms 定时器在 ~6.94s 触发，倒推 preImport 完成于 ~5.44s）而空等 ~1.2～1.3s 并先消化一堆 directory 微任务。合并后：(1) 非脚本资产任务在 ~3.5～4.2s 即可进入中央 LPT 队列供 worker 拉取，worker 就绪即干活不再等 preImport；(2) 664 个 directory 微任务按 LPT 排到后段填缝隙，不再占用前段队列与 worker 轮次；(3) .ts 在主进程导入与 worker 导入并行交错（复用已开启的 scriptBuildDefer 初始脚本构建延迟与 earlyPrecompile，最终脚本包仍由 afterStartDB 的权威 syncScriptsToPacker 全量同步构建保证，earlyScriptPackPromise 单槽位机制不变）；(4) _checkAssetsStatSync 仍对所有文件完整建立 path2asset/uuid2asset 与 metaManager 缓存、asset.save() 与 infoManager 记录逻辑完全不变。设 0/false/off/no 恢复原 preImport 预导入批次与原 preImporterHandler 逻辑（开关 OFF 时逐字节走原代码分支）',
    },
    workerPrescanSnapshot: {
        key: 'COCOS_PERF_WORKER_PRESCAN_SNAPSHOT',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 76 供同 dist A/B）fastDistributedImport 开启时，worker 预扫描 path2asset/uuid2asset 索引改为读取主进程生成的单文件快照，替代每个 import worker 各自 fast-glob + 读取全部 .meta（默认栈 8 个 worker 合计 ~25,736 次 .meta 文件读取与 8 次 fast-glob，单 worker prescanMs 约 0.5s，且与巨模型预转换、worker initEngine 挤在同一 2.5～4.3s 窗口）。机制：1) 主进程 startDistributedImport 在 pool.start 后立即异步并行调用 buildPrescanSnapshotEntries（使用与原 worker prescanDbIndex 完全相同的 fast-glob 参数 cwd=target/dot:false/ignore node_modules 与 64 批次顺序读取过滤 uuid，保持 metaFiles 顺序与 Map 插入顺序一致）生成各 DB 的 {source, meta} 数组，写入 <project>/temp/distributed-prescan/prescan-<pid>.json（先写 .tmp 再原子 rename，绝不读到半截文件），写完通过 pool.sendControlToAll 发送 prescan-snapshot 控制消息给全部健康 worker（fork 的 IPC 管道可靠有序，无丢失竞态），不阻塞主进程启动 worker。2) worker bootWorker 在 initEngine 完成后若 payload.usePrescanSnapshot 为 true，await 快照通知 Promise（15s unref 超时兜底自动回退本地磁盘扫描并 warn）后读取该单文件 JSON（同一 worker 内多个 DB 共享一次 readFile + JSON.parse 缓存 Promise），按快照数组顺序 new Asset 并 set 进 path2asset/uuid2asset（meta 经 plainClone 深拷贝保证对象独立、Map 顺序与原扫描一致）；若快照缺失某 DB 或读取/解析异常均 console.warn 回退原 prescanDbIndex 逐文件扫描（异常回退前先 clear 两个 Map 保持精确插入顺序）。3) 主进程 stopDistributedImport 在 pool.dispose 后 await 快照写入任务完成再清理 prescan-<pid>.json（含可能的 .tmp），只删 temp 下该进程专属临时文件、非 ENOENT 清理失败打 console.warn。设 0/false/off/no 完全恢复原 worker 各自 prescanDbIndex 磁盘扫描路径',
    },
    fbxPreconvertThenDistribute: {
        key: 'COCOS_PERF_FBX_PRECONVERT_THEN_DISTRIBUTE',
        defaultEnabled: true,
        description: '（默认开启，Wave 75 干净窗口 8 对零重试 A/B 8/8 正向且 OFF/ON 区间完全分离（OFF 最小 13,674ms > ON 最大 13,626ms）、均值 -4.43%（13,928.9→13,312.1ms）、首试 16/16、0 回退任务支持）小 FBX 先由主进程早期有界并发预转换、再交分布式 worker 导入（<4MB 共 96 个），≥4MB 巨模型仍走主进程 fbxEarliestPreconvert 与本地导入。依据：1) 默认栈下 96 个小 FBX 原生 EXE 在 <256ms 内同时拉起（峰值并发 96），几乎同时结束形成「车队同步」，随后在 6.5～12s 间把 ~2.5s 的 FBX→glTF 后处理同步 CPU（saveOriginalAnimations/parser.js 序列化、tga-js、listFile statSync/readdirSync）集中砸在主线程上形成 50～160ms 连续阻塞段，导致 worker→主 IPC 的 pipeToMain 均值达 9.49ms/条、worker 仅 ~52% 忙碌；2) 若不经预转换直接把未转换 fbx 交给 poolConcurrency=1 的 worker，worker 会在串行链里干等自己的原生 EXE（实测 worker 内 fbx 任务平均 267ms、96 个合计 25.6s execMs，把原空闲窗口填满而非缩短墙钟）。本开关取两者之长：(a) 在 _startDB 早期（startEarliestFbxPreconvertIfEnabled 同处）以有界并发槽位池（数值环境变量 COCOS_PERF_SMALL_FBX_PRECONVERT_CONCURRENCY 控制槽数，默认 8（Wave 75 实测 6/8/10/16/24 筛查中 8 最优）、范围 1～32、非法值回退 8）按文件大小降序 LPT 提前运行与正常导入完全相同的 preConvertFbxAsset（同一 buildFbxConvertOptions、同一 temp/fbx.FBX-glTF-conv/<uuid> workspace、status.json 磁盘缓存、skipPrintLogs:true）；(b) manager.ts 在把 <4MB fbx 委派进 pool.runJob 之前先按 asset.source 规范化路径查表并 await 该文件（uuid）的主进程预转换完成 Promise（所有候选文件 Promise 在 _startDB 同步预登记、先登记再异步读 .meta，绝无查不到窗口，保证主进程已完全写完 status.json 并停止触碰该 workspace 后 worker 才开工，跨进程零并发写冲突），随后 worker 命中 isCacheAvailable 缓存不再 spawn 原生 EXE，只在 worker 内并行做 glTF 子资源导入与序列化落盘；(c) 若预转换失败（warn 后 Promise 仍正常 resolve）则 worker 走 modelConvertRoutine 原路径自行转换兜底，绝不丢任务；≥4MB 巨模型因尺寸 >= MIN_EARLIEST_FBX_BYTES 始终留在主进程。设 0/false/off/no 恢复全部 fbx 留在主进程导入的原路径',
    },
    lptCalibratedEstimate: {
        key: 'COCOS_PERF_LPT_CALIBRATED_ESTIMATE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 74 供同 dist A/B 验证）用真实 worker execMs 实测校准 estimateCalibratedDistributedJobMs 替代 fastDistributedImport 原 estimateDistributedJobMs 先验权重，只改中央 LPT 队列排序顺序、不改任何导入参数/并发/worker 数/池槽位数与产物字节。原权重失配实测依据（Wave 73 默认栈 distributed-timing）：gltf 预估 40+mb*120（cyberpunk .gltf 中位 47KB 得 ~46ms），而实测 worker execMs 均值仅 10.3ms（高估约 5 倍），导致 1,026 个约 10ms 的 gltf 任务在 LPT 队列里插队到真正重负载 image（578 个任务占总 worker execMs 57%：19.8s/35.0s，.tga 纯 JS 解码与 .hdr 子资产 CMFT 辐射卷积单任务 1～2.4s）之前执行，形成「短任务先跑、难任务留到最后」的 SPT 反模式拉长收尾长尾。校准后权重按实测量级：.hdr/.exr 2000+mb*100（0.hdr 含 cmft 转换与 1.22s 辐射卷积子任务实测 ~2.42s）；.tga 50+mb*120（大 TGA 纯 JS 解码优先）；image 28+mb*70；prefab 12+mb*140（大 prefab scene-root 实测 ~1.06s）；scene 20+mb*25；gltf 8+mb*20（中位 ~9ms 对齐实测 10.3ms）；material 4、audio-clip 6+mb*15、json 3、directory 1（毫秒级简单任务填后段缝隙）。仅在 fastDistributedImport 开启时生效；设 0/false/off/no 恢复原 estimateDistributedJobMs 权重',
    },
    fbxNativeHighPriority: {
        key: 'COCOS_PERF_FBX_NATIVE_HIGH_PRIORITY',
        defaultEnabled: true,
        description: '（默认开启，Wave 66 安静窗口 6 对零重试 A/B 5/5 完整对正向、ON 首试 6/6 支持）原生 FBX-glTF-conv.exe 子进程调度优化：开启时去掉多余 shell:true 中间层直接 spawn .exe（传干净 argv），并用 Node 内建 os.setPriority(pid, PRIORITY_HIGH) 将子进程设为 HIGH_PRIORITY_CLASS（非实时优先级），减少被主进程/GC/TS worker/场景进程同级线程抢占的时间片损失（时间线实测巨模型子进程 23.65s 单核 CPU 在冷启动中花 ~30.7s 墙钟）。不改转换参数、不改 cwd/outputDir、不改产物内容；os.setPriority 失败打 console.warn 并继续原进程。设 0/false/off/no 恢复原 shell:true 普通优先级路径',
    },
    fbxEarliestPreconvert: {
        key: 'COCOS_PERF_FBX_EARLIEST_PRECONVERT',
        defaultEnabled: true,
        description: '（默认开启，Wave 69 干净窗口 8 对零重试 A/B 8/8 正向且区间完全分离、均值 -4.36% 支持）在 _startDB 调用 db.start() 之前的最早期时机（早于目录扫描、afterScan、preImport 与 addFiles），直接从磁盘读 .fbx.meta（不依赖 db.metaManager 内存态）对 >=4MB 的超大 .fbx 以串行 1 后台调用与正常导入完全相同的 preConvertFbxAsset（同一 buildFbxConvertOptions、同一 temp workspace、同一 modelConvertRoutine 在途 Promise 去重与 status.json 缓存、skipPrintLogs:true）。干净窗口 profile 显示主进程在非巨模型工作完成后有 ~15s 纯 idle 等唯一 40.93MB FBX 原生转换（正常 t≈7s 才起跑），本开关把巨模型原生转换提前到 t≈3.4s 起跑。与 distributedImport 互斥；失败仅 console.warn 正常导入走原路径，不在 ready 后遗留必要工作。设 0/false/off/no 关闭',
    },
    fbxLargePreconvert: {
        key: 'COCOS_PERF_FBX_LARGE_PRECONVERT',
        defaultEnabled: false,
        description: '在最早的 afterScan（早于预导入批次放行）只对源文件 >= 4MB 的超大 .fbx 以串行（并发 1）提前运行与正常导入完全相同的 modelConvertRoutine（共享 buildFbxConvertOptions、同一 temp workspace、skipPrintLogs），借助 modelConvertRoutine 的 workspace 在途 Promise 去重让正常导入命中缓存或等待同一在途任务，使唯一超大原生模型单核转换独占干净核心提前完成，而不像全量预跑那样拉起多个 FBX 子进程争抢 CPU；小 .fbx 完全走原路径。与 COCOS_PERF_DISTRIBUTED_IMPORT 互斥。设 0/false/off/no 关闭',
    },
    fbxEarlyPreconvert: {
        key: 'COCOS_PERF_FBX_EARLY_PRECONVERT',
        defaultEnabled: false,
        description: '在启动 afterPreImport 窗口即按文件大小降序（并发 8）提前运行与正常导入完全相同的 FBX modelConvertRoutine（复用同一 createFbxConverter 参数与 temp workspace，skipPrintLogs 避免重复打日志），并由 modelConvertRoutine 内 workspace 级在途 Promise 去重保证同一转换不会并发执行两次；正常导入随后经 isCacheAvailable 命中本次已写好的 status.json 或在途 Promise 复用结果，不推迟任何必需工作到 ready 之后。早跑失败仅 console.warn 并清理在途项，正常导入走原路径独立重试。与 COCOS_PERF_DISTRIBUTED_IMPORT 互斥（distributedImport 开启时自动跳过，防止跨进程重复转换竞争同一 workspace）。设 0/false/off/no 恢复原逻辑',
    },
    fbxImportFirst: {
        key: 'COCOS_PERF_FBX_IMPORT_FIRST',
        defaultEnabled: true,
        description: '启动冷导入时，在 afterScan 的 addFiles 段内把 .fbx 稳定前置并按源文件大小降序排布（脚本/.chunk/.effect 预导入批次与非 .fbx 相对顺序不变），使单个超大原生 FBX 转换子进程从冷启动导入批次一开始便与贴图/材质/动画导入重叠执行；转换参数、workspace 与产物内容不变。设 0/false/off/no 恢复原顺序',
    },
    fbxMainOffload: {
        key: 'COCOS_PERF_FBX_MAIN_OFFLOAD',
        defaultEnabled: true,
        description: '（默认开启，Wave 73 干净窗口 8 对零重试 A/B 8/8 正向且 OFF/ON 区间完全分离、均值 -5.03%（14,504.5→13,774.2ms）、首试 16/16、0 offload 传输回退支持）把原生 FBX 子进程 spawn 阻塞与并行 FBX 切分/合并计算从主线程移入 worker_threads 后台线程（不改任何转换参数、原生 EXE、产物字节与日志输出语义）。依据 Wave 72 默认栈 profile：主进程 0～10s 近 98% 满载时最大 self 项是 spawn 1,254ms（其中 1,101ms 来自 callFbxGLTFConv 在主线程同步执行 Windows CreateProcess 创建 96 个小 FBX 原生 EXE），os.cpus() 重复系统调用另耗 ~254ms，Wave 71 并行 FBX 切分/合并纯 JS 在主线程耗 ~0.8～1s，主线程同步阻塞还拖慢了对分布式 worker 回报/派发消息的周转（worker busyRatio 仅 39%～55%）。（1）os.cpus() 进程级记忆化缓存（进程生命周期内逻辑核数不变，纯常量读取），并把 <4MB 阈值早退检查放在调用 os.cpus() 之前，消除 97 次 FBX 重复核数系统调用。（2）原生单次 callFbxGLTFConv 的 cp.spawn、stdout/stderr 流收集与 setPriority 放到 2 个轻量 worker_threads 中执行（worker 内使用与主进程原路径完全相同的 shell/参数/priority 分支），主进程只接收 {code, output, errOutput} 并在主进程按原逻辑原样 console.log/console.error 与处理退出码（code===0→true，code===1 静默 false，3221225781 缺 DLL / 126 mac 错误提示一致）；仅当 offload 通道本身异常/超时（传输故障）时 console.warn 回退主进程本地 spawn，若是真实子进程 error 事件则保持原 reject 语义。（3）Wave 71 并行 FBX 整体（切分 plan、8 组原生并行、合并写盘）放到 worker_threads 中调用同一个纯参数驱动的 convertFbxWithParallelAnimStacks（worker 线程直接读写 outputDir 并在 finally 清理 .fbx-par-* 临时目录），主进程只收结果对象；offload 线程异常时 console.warn 并由原并行回退链兜底。worker 线程闲时 unref() 不阻碍进程退出、有在途任务时 ref()，单 spawn 任务超时 120s 取消并告警回退。设 0/false/off/no 完全关闭，恢复主线程本地 spawn 与本地切分合并',
    },
    fbxParallelAnimStacks: {
        key: 'COCOS_PERF_FBX_PARALLEL_ANIM_STACKS',
        defaultEnabled: true,
        description: '（默认开启，Wave 71 干净窗口 8 对零重试 A/B 8/8 正向且区间完全分离、均值 -47.43%（29,452→15,483ms）支持）针对多动画栈超大 FBX（源文件 >=4MB 且 AnimationStack 数 >=2 的二进制 FBX）的纯原生并行转换：不修改 FBX-glTF-conv.exe 二进制与任何转换参数，按 AnimationStack 将 FBX 二进制做原始字节切片（重算节点绝对 EndOffset，多遍扫描建立 Layer/CurveNode/Curve 到 Stack 归属以消除连接顺序依赖，保留 pid/cid=0 根连接与 Takes/Current），按各栈曲线字节权重连续均衡切成最多 8 组，并行运行未修改的原生转换器到独立系统临时目录，再对 out.gltf 做原始 JSON 文本切片拼接（仅对组 g>0 的整数 input/output/bufferView/byteOffset 下标偏移做重映射，不重新序列化任何浮点文本，保留 -0 符号位）并校验各组非动画 accessor/bufferView 原文一致、out.bin 按 BV 原字节拼接，产出与单次原生运行逐字节相同的 out.gltf/out.bin 及合并 log.json；任何解析/切分/子进程非零退出/超时/合并校验失败均 console.warn 并回退原单次原生转换（临时目录在 finally 清理，不写入 project temp）。设 0/false/off/no 关闭',
    },
    fbxWasmConverter: {
        key: 'COCOS_PERF_FBX_WASM_CONVERTER',
        defaultEnabled: true,
        description: '使用 Rust+WASM 转换器（ufbx + Rust 烘焙/焊接/打包）替代原生 FBX-glTF-conv 子进程进行模型转换与动画烘焙，失败打告警日志并回退原生程序。已修复贴图 source 下标错配、内嵌贴图提取丢失、材质贴图 extras 被覆盖、顶点未焊接膨胀、5~8 权重通道丢失与权重错配、索引全 uint32、蒙皮 IBM/骨骼编号与节点 DFS 顺序偏差、材质浮点公式偏差；Wave 97 起已用 Rust 移植与原生 FBX SDK 逐值 bit-exact 的三角剖分/矩阵管线/UCRT 数学/曲线切线/Slerp 归约并闭环字节等价（见下方说明），默认开启，设 0 恢复原生子进程【Wave 97 字节等价闭环】继承原生矩阵管线全部数学函数（UCRT FMA sin/cos/atan2/acos、GetEuler/SetQ/GetS、0x6108 clamp-progressive 切线、InheritType 0/1/2、Phong 大小写材质判定）与 Slerp 归约，并与原生 FBX-glTF-conv.exe 逐值 bit-exact：default22 22/22 binByteEq、84 模型 all-diff 84/84 binByteEq；CLI 冷启动（COCOS_PERF_FBX_WASM_CONVERTER 默认开）产物 library/ 6571 文件哈希 diff=0、.meta 3217 文件 diff=0（仅 targets 下 4 个 *-record.json 允许时序差），并保持 index.cjs 写盘保留 -0.0 符号位。默认开启。',
    },
    animationHashWorkers: {
        key: 'COCOS_PERF_ANIMATION_HASH_WORKERS',
        defaultEnabled: true,
        description: 'glTF 动画 clip 的 _hash 预计算（原 animation.ts 同步 void animationClip.hash 在导入任务内跑 toHashString+murmur，profile inclusive ~550ms）卸载到轻量 worker_threads 池（最多 2 个、纯整数/字符串计算不加载引擎与 Babel、空闲 2s 自动销毁）；worker 内逐字执行原 toPrecision(2)/map/join/toHashString 模板与原版 murmurhash2_32_gc 公式返回相同 uint32 写入 _hash；非量化形状不支持或异常回退原主线程 getter。设 0 恢复原主线程同步计算',
    },
    fsExistsSyncStat: {
        key: 'COCOS_PERF_FS_EXISTS_SYNC_STAT',
        defaultEnabled: true,
        description: '（默认开启，Wave 67 交叉 A/B 6/7 完整对正向、完整对均值 -3.10% 支持）asset-db fsExists 与 Asset.reset/deleteFromLibrary/save/copyToLibrary/existsInLibrary 的存在性探测改用原生同步 fs.statSync(path, { throwIfNoEntry: false }) 直接返回 boolean（不创建 Promise、不调度 libuv 线程池、不因 ENOENT/ENOTDIR 构造异常）。实测冷启动 19,645 次 fs.promises.stat 中 15,858 次（80.7%）返回不存在，微基准 20,000 次（80% 不存在）串行 await fs.promises.stat 墙钟 800ms/CPU 1218ms，而 statSync(throwIfNoEntry:false) 墙钟 282~285ms/CPU 282ms 且零事件循环让出。返回 true/false 与原路径完全一致；非 ENOENT/ENOTDIR 异常 console.warn 后按不存在返回 false。设 0/false/off/no 恢复原 fs.promises.stat 异步路径',
    },
    fsAsyncExists: {
        key: 'COCOS_PERF_ASYNC_FS_EXISTS',
        defaultEnabled: true,
        description: 'asset-db 的 fsExists（Asset.save 源文件探测、deleteFromLibrary 清理前探测、meta.write 探测等）与 Asset.reset 的临时目录探测改由 fs.promises.access 在 libuv 线程池异步执行，在并发导入任务间重叠以消除主线程逐文件同步 existsSync 阻塞（profile self ~980ms 的最大 self 项）；错误语义与原 existsSync 一致（任何访问失败均视为不存在，非 ENOENT 记录 debug 日志）。设 0 完全恢复原同步 existsSync/localProvider.exists',
    },
    pluginBabelWorkerPrefetch: {
        key: 'COCOS_PERF_PLUGIN_BABEL_WORKER_PREFETCH',
        defaultEnabled: true,
        description: '在 asset-db afterScan 钩子非阻塞触发插件脚本（userData.isPlugin 且非 global scope）Babel 包装转换预取：临时 worker_threads（最多 2 个、批次结束即销毁）内调用同一个 transformPluginScript 提前并行计算，_importPluginScript 消费时核对转换参数与源码 SHA-256 一致才复用结果，未命中/源码变化/失败一律回退原主线程 transformPluginScript。产物写入 library 的 .js 字符串与主线程逐字节一致。设 0 关闭预取完全走原主线程转换',
    },
    shaderLazyTypeCheckGL: {
        key: 'COCOS_PERF_SHADER_LAZY_TYPECHECK_GL',
        defaultEnabled: true,
        description: 'shdc-lib 的 finalTypeCheck 懒创建 node-gl 上下文（默认开）：原顶层 IIFE 在 require shdc-lib 时立即创建 GL 上下文并开启全部扩展，子进程链接池默认开时主线程通常不执行 finalTypeCheck，Wave 46 基线 profile 中该同步 initGL 阻塞主线程 566ms；开启后改为首次主线程实际执行 finalTypeCheck 时才以相同参数 (300,150,{preserveDrawingBuffer:true}) 与相同扩展顺序初始化一次。Wave 41 因当轮 OFF 上下文创建仅 72ms 默认关，Wave 47 在干净窗口与最新默认栈上预验证 8/8 正、均值省 389ms 后翻默认开；设 0 恢复原顶层立即创建',
    },
    fbxWasmWorkers: {
        key: 'COCOS_PERF_FBX_WASM_WORKERS',
        defaultEnabled: true,
        description: '将 FBX WASM 转换放入 worker_threads 线程池（最多 4 个 worker，空闲 unref）执行，卸载主线程 WASM fg_convert 阻塞并允许与其他导入重叠；worker 失败打告警日志并回退。仅在 COCOS_PERF_FBX_WASM_CONVERTER 开启 WASM 转换时生效（自 Wave 97 起 fbxWasmConverter 默认开启，本开关随之默认生效）。Wave 40 在 Windows 干净窗口验证默认开（原与 =0 对比两侧均走 WASM）；设 0 恢复原主线程同步执行',
    },
    sharpTgaEncode: {
        key: 'COCOS_PERF_SHARP_TGA_ENCODE',
        defaultEnabled: false,
        description: '（实验，默认关闭）TGA 转 PNG 使用 sharp 原生编码替代 pngjs：实测主线程 pngjs CPU 从 765ms 降为 0，但配对墙钟受负载噪声干扰未稳定正向，保留开关溯源',
    },
    fastMeshHash: {
        key: 'COCOS_PERF_FAST_MESH_HASH',
        defaultEnabled: true,
        description: '在 createMesh 序列化前用直接下标等价实现预计算 mesh._hash（与引擎 murmurhash2_32_gc 结果逐位一致），消除逐字节 .call 间接调用开销',
    },
    fastMurmurImul: {
        key: 'COCOS_PERF_FAST_MURMUR_IMUL',
        defaultEnabled: false,
        description: '（实验，默认关）MurmurHash2 内层乘法改用原生 Math.imul：profile self 降约 145ms，但独立 4 对墙钟均值 +1.68% 未证实正向；设 1 显式开启',
    },
    sentryLazyInit: {
        key: 'COCOS_PERF_SENTRY_LAZY_INIT',
        defaultEnabled: true,
        description: '延迟初始化 Sentry（默认开）：正常冷启动仅注册全局异常/拒绝日志监听，首次报错时才加载 @sentry/node，避免启动期 OTel require/fs/http 钩子与网络开销；设 0 恢复原立即初始化',
    },
    wasmPngFilter: {
        key: 'COCOS_PERF_WASM_PNG_FILTER',
        defaultEnabled: true,
        description: '用纯整数 Rust WASM 替代 pngjs 行 filter 计算（结果字节完全一致，最终 PNG 压缩字节一致）',
    },
    scenePrewarm: {
        key: 'COCOS_PERF_SCENE_PREWARM',
        defaultEnabled: true,
        description: 'Scene 子进程预热重叠：HTTP 服务与资产导入并行提前启动并 fork Scene 子进程跑完引擎包预载/离屏 WebGL 上下文，在 IPC 闸门处等资产与脚本导入完成后放行，减少主进程纯等子进程启动的 idle',
    },
    scenePrewarmGateTimer: {
        key: 'COCOS_PERF_SCENE_PREWARM_GATE_TIMER',
        defaultEnabled: true,
        description: '预热闸门未放行期间不消耗 Scene 子进程 30s 启动超时预算，放行时才起算，且启动超时主动取消不触发崩溃自动重启；设 0 恢复原从 fork 起算 30s 行为',
    },
    sceneGateBeforeBuildCore: {
        key: 'COCOS_PERF_SCENE_GATE_BEFORE_BUILD_CORE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 85 供同 dist A/B）在 startupWithScenePrewarm 的 await importP 完成后先 initScene 并 releaseOnce 放行场景预热闸门，再执行 startPacks(preScenePacks)（initBuildCore 平台插件注册），使主进程 initBuildCore 与场景进程 cc.game.init/脚本加载并行，而不是让场景在闸门里空等主进程跑完 initBuildCore。依据 Wave 85 对 debug.log 与主进程 profile 的时间戳对齐：importP（资产导入+afterStartDB 的 compileEffect 与 syncScriptsToPacker）结束后，原顺序在 launcher.ts 先 await startPacks(preScenePacks)（含 build-core 的 initBuildCore 平台注册，实测约 200ms 主进程 CPU/模块加载）再 initScene/releaseOnce，导致场景进程在闸门内额外多等这一段；而场景在 importP 完成后其所需条件（全部资产已导入、effect.bin 已编译、脚本包已同步）已经全部满足——本波与 Wave 81 的本质区别在于：严格保持场景闸门在 importP 之后才放行（场景启动相对资产/effect 编译完成的时点不提前！），仅把场景放行与互不依赖的 initBuildCore 重叠。本开关仅在 twoStageGate（sceneTwoStageGate）关闭时生效（两者互斥，避免两个场景闸门开关叠加混淆），开启后先 await initScene()（幂等 sceneInitPromise，提前注册 SceneMiddleware 与 sceneConfigInstance 保证场景 HTTP/RPC 路由可用）再 await releaseOnce()（原幂等函数，打一条 [scene-gate-before-build-core] released 标记日志）再 await this.startPacks(preScenePacks)；随后 startPacks(SERVICE_PACKS)（其中 scene pack 的 startupScene 会 await scenePrewarmPromise 等场景完全 ready、再 ensureOwnedSceneSession）与 ownership.publish({state: ready}) 的执行顺序完全不变（startPacks 对已在 startedPacks 中的包跳过，因此 scene 仍在 builder-common 之后启动）。设 0/false/off/no 恢复 importP 后先 startPacks(preScenePacks) 再 initScene/releaseOnce 的原顺序',
    },
    distributedWorkerScale: {
        key: 'COCOS_PERF_DISTRIBUTED_WORKER_SCALE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 86 供同 dist A/B）fastDistributedImport（fast 模式）下把中央拉取池 worker 进程数上限由 getFastDistributedWorkerCount 硬编码的 min(8, floor(cpus/2)) 放宽到 getScaledFastDistributedWorkerCount 的 min(24, floor(cpus/2))（32 逻辑核机器由 8 提到 16，CPU 不足 16 线程时不超过原默认值），poolConcurrency 仍由 COCOS_PERF_FAST_DISTRIBUTED_INFLIGHT 决定（默认 1，严格 worker 空闲才从主进程中央队列拉下一个任务、serialJobChain 串行执行不变，不向忙 worker 预塞）。依据 W84 默认栈 16 份 [distributed-timing] 聚合：总 execMs 约 38,900～39,500ms（均值 ~13.4ms/任务），但 worker 活跃窗口（firstJobAtMs→lastJobAtMs）合计 56,078～58,811ms，扣除 exec 与 setup+serialize（~800ms）后任务间空隙高达 16,428～18,787ms（平均 5.8～6.5ms/任务的 IPC 往返+主线程消息调度延迟）；8 个 worker 各串行约 363 个任务，363×(13.4+6.1+0.3)ms≈7.2s 与实测活跃跨度 7.1s 吻合，即池窗口 spanMs ~9.4s 中约 2.3s 是单 worker 串行链上的轮次往返空隙而非导入计算。32 逻辑核本机冷启动平均 cpuBusyPct 仅 ~19%、min freeMem 超 17GB（单 worker maxRss ~450～540MB），将 worker 数翻倍到 16 可使单 worker 任务轮次减半（~181 轮），从而把每 worker 串行链上的往返空隙总量减半，同时 sharpConcurrency 公式 floor(cpus/workerCount) 自动由 4 降为 2（libvips 总线程预算 32 不变，避免图像编码线程超订）。只改并行 worker 进程数与任务在 worker 间的分配（原本就随完成先后非确定分配，产物由各任务确定性 exec 决定），不改任何任务参数、importer 逻辑或序列化格式；开启时打印一次 [distributed-worker-scale] workerCount=... poolConcurrency=... sharpConcurrency=... 供核对。设 0/false/off/no 恢复原 min(8, floor(cpus/2)) worker 数【实测结论（Wave 86 正式 8 对零重试交叉 A/B）】本开关保持 defaultEnabled: false：8 对中 0 对正向，readyMs 均值 13,272.8→15,217.6ms（+1,944.8ms，+14.65%），中位 13,272.5→15,209.0ms，最小 13,012→14,926ms，首试成功率 16/16（0 timeout、0 委派回退）。机制指标证实假设不成立的原因：worker 数确实从 8 变为 16（poolConcurrency 两侧均为 1），但单 worker 首任务平均开始时刻 firstJobAtMeanMs 反而从 2,166.3ms 推迟到 2,990.8ms（+824.5ms，16 进程并发 initEngine/prescan 与启动期争抢 CPU），且任务间空隙合计 interJobGapSum 从 15,629ms 暴涨到 41,529.8ms（单任务平均空隙从 ~5.4ms 升至 ~14.3ms——主进程 IPC 服务与 Windows 跨进程唤醒周转在更高并发请求速率下排队延迟非线性上升），同时总 execSumMs 从 38,980.2ms 升至 63,670.4ms（worker 内异步 exec 相互争抢 I/O 与 CPU 使墙钟膨胀），池 spanMs 均值反而从 9,360ms 增至 9,937.2ms。结合非侵入式 --require 探针对默认 8-worker 栈 2,842 个顶层任务周期的分解（serializeNode+process.send 同步耗时仅 0.24ms/任务，sendEnd→下一任务到达 worker 的纯 IPC+主进程周转达 4.4ms/任务），证明当前导入池瓶颈不在 worker 进程数不足，而在主进程周转与跨进程往返本身；故保持默认关仅留作显式溯源，上文早期「往返空隙总量减半」的预期以本实测为准',
    },
    fbxFastPreconvertSplitMerge: {
        key: 'COCOS_PERF_FBX_FAST_PRECONVERT_SPLIT_MERGE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 87 供同 dist A/B）针对 cyberpunk 唯一 ≥4MB 巨模型 SM_CyborgEnemy01_baked.fbx 并行预转换关键路径（实测 kick t0 后 preConvertFbxAsset 耗时约 8.3s、done 落在进程启动后 ~10.24s，随后主进程串行做 ~1.85s glTF 后处理至 ~12.09s 才排空 assets 导入队列，巨模型根任务是最后一个完成的大任务，直接卡住场景放闸与 MCP ready）：仅对 fbxParallelAnimStacks 开启且文件 ≥4MB 的原生并行分支生效，在不改变 K=8 分组、不改变组内 stack 顺序与成员、不改变任何 sub-FBX 与合并产物字节的前提下做四处等价提速：1) buildFbxAnimSplitPlanFast 使用数值 typeCode 解析与 O(曲线×所属栈数) 的倒置权重累加替代 O(栈数×曲线数) 双层扫描（同一栈内浮点加法顺序完全不变，stackWeights 位级相等），并改单 Buffer 预分配直写 buildSubFbxBufferFast 替代每节点递归 Buffer.concat（part 文件字节逐字节一致）；2) 用 4 个 worker_threads 在共享内存 SharedArrayBuffer 上并行计算各组 sub-FBX Buffer（线程异常/超时打 console.warn 回退主线程串行 buildSubFbxBufferFromPlan），再 Promise.all 并发异步写出 8 个 part{i}.fbx 后再启动原生 EXE；3) mergeParallelFbxOutputsFast 用 charCodeAt 数值扫描与缓存 RegExp 加速原样 JSON 拼接并保留原 JSON.parse 校验（gltfText/bin/logs 逐字节一致），合并后的 out.bin/out.gltf/log.json 改为异步并发写且全部 await 完成后再返回（保证 modelConvertRoutine 后续 getMtimeTree 读到的 output 已完整落盘）；4) tmpRoot 临时目录（outputDir 的同级目录，不在 outputDir 内、不被导入器或 status.json 引用）改为不阻塞 Promise 返回的后台异步 fs.promises.rm 清理（失败 console.warn），避免 finally 中同步递归删除数十 MB 临时文件拖延巨模型根任务恢复。开启时输出 [fbx-fast-split-merge] 标记日志供核对；设 0/false/off/no 完全恢复原串行切分、同步 merge/写盘与 finally 同步 rmSync 路径【实测结论（Wave 87 正式 8 对零重试交叉 A/B）】本开关保持 defaultEnabled: false：8 对中 0 对正向，readyMs 均值 13,400.9→13,751.1ms（+350.2ms，+2.61%），中位 13,400.0→13,707.0ms，最小 13,250→13,397ms，首试成功率 OFF 8/8、ON 8/8（16/16，0 timeout、两侧分布式委派回退均为 0）。机制执行层面 ON 8/8 均触发 parallel split workers=4 并行切分成功日志（0 次回退串行）与快速 merge 提交日志，但实测 splitMs 均值反而从 777.1ms 升至 1,254.5ms（+477.4ms），mergeMs 均值仅从 737.5ms 变为 710.4ms（-27.1ms，几乎不变），convMs 均值从 5,091.8ms 变为 4,987.9ms（原生 EXE 阶段正常波动），预转换完成偏移均值反而从 9,901.4ms 推迟到 10,088.9ms（+187.5ms），导致巨模型根任务完成与放闸时点整体后移。失败原因：4 个新建 worker_threads 各自对同一份 40.93MB FBX 重新执行了一遍完整 parseFbxBinaryTree 与索引构建（合计 4 倍解析 CPU 与大量节点对象分配），并叠加 4 次线程创建开销与 8 组 Buffer 跨线程消息传输，且该窗口恰逢 t≈2.5～4.5s 主进程 CJS 编译与 8 个导入 worker 启动最拥挤的 CPU 争抢期；单组 out.gltf 仅约 1MB，merge 字符串扫描优化与异步写盘节省的开销不足以弥补 4 倍解析与线程通信成本。产物等价性在单测与哈希核验中验证通过，但墙钟显著负向，故保持默认关仅作显式开启溯源，上文早期预期以本实测为准',
    },
    fbxGroupExeHighPriority: {
        key: 'COCOS_PERF_FBX_GROUP_EXE_HIGH_PRIORITY',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 88 供同 dist A/B）给巨模型 FBX 并行原生转换的 8 个分组 FBX-glTF-conv.exe 子进程设置 Windows HIGH_PRIORITY_CLASS（os.setPriority(pid, PRIORITY_HIGH)，非实时优先级），消除优先级倒挂。依据 Wave 87 非侵入 cp.spawn 探针在默认栈实测：巨模型 SM_CyborgEnemy01_baked.fbx 的 8 个分组 EXE 在 t≈4.15～4.23s 几乎同时启动，但组 0 跑了 5,393ms（到 9,543ms）才结束，其余 7 组仅 2,738～3,853ms（6,966～8,027ms 全部结束），组 0 形成 ~1.5～2.6s 独占长尾直接推迟 merge 与后续主进程后处理；同时普通 FBX（小模型预转换等）EXE 路径 callFbxGLTFConv 默认传 isPerfSwitchEnabled(fbxNativeHighPriority)=true 给子进程设了 PRIORITY_HIGH（Windows 优先级类 8 高于普通 4），而 runGroupProcess 中并行分组的 8 个 EXE 用普通优先级 spawn 后未做任何 setPriority，导致关键路径上的巨模型分组 EXE 在 t=4～9s 窗口反而被高优先级小 FBX EXE 与导入 worker 抢占 CPU。开启后在 runGroupProcess spawn 成功且 pid 有效时对每个分组 EXE 调 applyGroupExeHighPriority（内部查 isPerfSwitchEnabled，os.setPriority 失败打 console.warn 继续原进程，pid 缺失打 console.warn；成功时每组打一条 [fbx-group-exe-high-priority] applied pid=... 供 A/B 核对）。只改子进程 OS 调度优先级，不改 part 输入字节、不改任何 EXE 命令行参数、不改转换逻辑与输出 glTF/bin 字节，故产物等价由输入与参数不变保证。设 0/false/off/no 恢复原普通优先级 spawn【实测结论（Wave 88 正式 8 对零重试交叉 A/B）】本开关保持 defaultEnabled: false：8 对中 5 对正向，墙钟未达稳定正向，readyMs 均值 13,464.0→13,390.4ms（-73.6ms，-0.55%，属噪声区间），中位 13,425.0→13,377.0ms，最小 13,172→13,145ms，首试成功率 OFF 8/8、ON 8/8（16/16，0 timeout、两侧分布式委派回退均为 0）。机制层面完全生效且阶段指标大幅改善：ON 每轮 8 个分组 EXE 全部成功设置 PRIORITY_HIGH（applied 均值 8，OFF 0，0 条优先级告警）；原生分组转换 convMs 均值从 5,005.0ms 大幅降至 3,283.8ms（-1,721.2ms，-34.4%），并行阶段 totalMs 均值从 7,242.8ms 降至 5,153.4ms（-2,089.4ms），mergeMs 均值从 801.0ms 降至 510.9ms，巨模型预转换完成偏移均值从 9,931.5ms 提前到 7,880.2ms（提前 2,051.3ms）。重要证伪结论：尽管巨模型预转换完成时间提前了约 2.05 秒，总冷启动 readyMs 却几乎不变（仅 -0.55%）——这证明在当前默认栈下巨模型原生转换与后处理总时长本来就与资产导入池窗口重叠并行，巨模型根任务在 OFF 下于 ~12.1s 完成只是与池尾部任务（gltf/image/json 在 ~12.1s 集中完成）「巧合同点收尾」，并非真正卡住 taskManager.waitQueue 的唯一瓶颈；提前完成巨模型后，导入队列仍等到分布式导入池窗口结束（worker 首任务 exec 约 5.2s 才开始、池内任务间 IPC 往返空隙每 worker 约 2.3～3.3s）才排空，因此后续优化应直接针对资产导入池启动时间与池内有效吞吐，而非继续围绕巨模型预转换起点/优先级做调整。本开关对原生转换阶段加速效果显著且产物 diff=0，留作默认关供显式开启溯源（或未来在导入池窗口缩短后重新复验其组合收益），上文早期关于缩短 readyMs 的预期以本实测为准',
    },
    workerPrescanOverlap: {
        key: 'COCOS_PERF_WORKER_PRESCAN_OVERLAP',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 89 供同 dist A/B）fastDistributedImport 导入 worker 的 bootWorker 中把 setupWorkerDB 与 prescan 索引预扫描（原在 initEngine 和 initAssetDB 之后串行执行，实测 prescanMs 约 0.6～0.9s/worker）提前到与 initEngine（实测 engineMs 约 1.1～1.3s/worker）并发执行（Promise.all 同时启动两路 Promise），重叠纯 Node 的 .meta 文件 glob/读取/JSON.parse/Asset 构建与引擎 CJS 加载初始化。可行性依据：@cocos/asset-db 的 dist 代码中 require("cc") 与全局 cc 引用均为 0（纯 Node 资产库），setupWorkerDB 仅用 createAssetDB 与覆写 importerManager.find/dependencyManager/emit（find 闭包只在后续 handleJob 时才调用 assetHandlerManager，boot 期间不触发），prescanDbIndex/prescanAllDbsWithSnapshot 仅使用 fast-glob、fs.promises.readFile、JSON.parse、plainClone 与 new Asset(source, meta, db) 写入 db.path2asset/uuid2asset，均不依赖 initEngine 或 initAssetDB 的任何副作用。boot 期间不发送 ready 信号（ready 仍在 Promise.all 完成并执行完原 initAssetDB 与 fbx/gltf 预热之后发送），handleJob 绝不在索引未就绪时执行；workerDbs 与 db.path2asset/uuid2asset 填充内容、插入顺序与串行路径完全一致，因此后续任务执行逻辑与 library/.meta 产物字节完全不变。开启时打印一次 [worker-prescan-overlap] 标记日志（含 engineMs、prescanMs、bootMs）供核对。设 0/false/off/no 完全恢复原「initEngine → sharp → initAssetDB/fbx/gltf → setupWorkerDB → prescan」串行顺序【实测结论（Wave 89 正式 8 对零重试交叉 A/B）】本开关保持 defaultEnabled: false：8 对中 4 对正向，readyMs 均值 13,406.2→13,314.8ms（-91.4ms，-0.68%），但中位数几乎完全未变（13,330.0→13,328.5ms，-1.5ms），最小 13,036→12,961ms，首试成功率 OFF 8/8、ON 8/8（16/16，0 timeout、两侧分布式委派回退均为 0）。机制执行无错误（ON 8/8 输出 8 个 worker 的 [worker-prescan-overlap] 标记、8 worker 进程数不变、无回退），bootMs 均值仅从 2,161.1ms 降至 2,081.8ms（-79.3ms），首任务平均开始偏移 firstJobAtMeanMs 仅从 2,167.5ms 提前到 2,097.1ms（-70.4ms），池 spanMs 均值几乎不变（9,398.8→9,384.5ms，-14.3ms），故墙钟中位数没有收益。原因：prescanDbIndex 虽无 cc 依赖，但其主体成本是 ~3,700 个 .meta 的 JSON.parse 与 new Asset 构建对象（纯 CPU 工作而非空闲 I/O 等待），与 initEngine 并发执行后在同一批 CPU 核上互相争抢，导致 prescanMs 从 882.2ms 被拉长到 1,963.7ms（+1,081.5ms）、engineMs 也上升；因此两路并发后的总墙钟 max(engine, prescan) 与原来串行和 engine+prescan 几乎相等（节省的只是被争抢吃掉的极小部分重叠）。这进一步印证当前导入池窗口（spanMs 恒 ~9.4s）不是简单由 worker boot 中某两段串行耗时决定，后续不应再做 boot 子任务并发叠加，保持默认关留作显式开启溯源，上文早期预期以本实测为准',
    },
    macroPrecomputedForWorkers: {
        key: 'COCOS_PERF_MACRO_PRECOMPUTED_FOR_WORKERS',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 90 供同 dist A/B）消除 8 个导入 worker 在 boot 期重复加载 8MB TypeScript 编译器包（node_modules/typescript/lib/typescript.js，实测 worker 模块自耗时第一名，8 个 worker 合计 ~1,253ms 自耗时即每 worker ~157ms，父模块 engine/dynamic-metadata.js）：dynamic-metadata.ts 去掉顶层静态 import ts from typescript，改为 getTypeScript() 函数内按需 require 并缓存模块实例；collectMacroDescriptors 增加按 engineRoot 的进程内结果缓存（每次返回克隆副本、字段与键插入顺序完全保持 key/descriptions(en,zh)/default）并支持 setPrecomputedMacroDescriptors 注入预计算描述符。主进程 startDistributedImport（fast 模式）在 fork worker 前通过 getOrCollectMacroDescriptors(GlobalPaths.enginePath) 读取主进程在 engine/pack initEngine 阶段已经算好的缓存描述符（命中缓存不触发任何额外解析），随 DistributedWorkerInitPayload.macroDescriptors 结构化克隆传给 worker；worker bootWorker 在 initEngine 之前 setPrecomputedMacroDescriptors 注入模块缓存，使随后 Engine.init → resolveDefaultConfig → getEngineDynamicConfigDefaults → readDynamicConfig → collectMacroDescriptors 直接命中注入缓存而完全跳过 require(typescript)。描述符由主进程同一 collectMacroDescriptorsUncached（同一 ts.createSourceFile 解析）产出并经结构化克隆原样传输，buildMacroDefaults 与 buildMacroProperties 输入完全相等，故 engine 默认配置与 library/.meta 产物字节完全一致。预计算注入成功打印 [macro-precomputed] worker ... injected 标记日志供核对；设 0/false/off/no 时 worker 不注入（走本地正常解析，仅顶层 import 变懒加载后仍由 initEngine 内 collectMacroDescriptors 在第一次调用时 require typescript，产物完全不变）【实测结论（Wave 90 正式 8 对零重试交叉 A/B）】本开关保持 defaultEnabled: false：8 对中 6 对正向，readyMs 均值 13,395.5→13,302.5ms（-93.0ms，-0.69%），中位 13,400.5→13,302.5ms（-98.0ms），最小 13,073→13,108ms（OFF 最小值反而低于 ON 最小值，两侧分布高度重叠），首试成功率 OFF 8/8、ON 8/8（16/16，0 timeout、两侧分布式委派回退均为 0）。机制注入本身 ON 8/8 全部成功（主进程附带 macroDescriptors 日志 1 次、8 个 worker 注入成功标记均值 8、OFF 0，0 条注入失败/回退告警）；但 worker 启动指标几乎未变：bootMs 均值仅从 2,128.5ms 变为 2,121.4ms（-7.1ms），engineMs 均值仅从 1,143.8ms 变为 1,123.8ms（-20.0ms），首任务平均开始偏移仅从 2,134.8ms 变为 2,128.3ms（-6.5ms），池 spanMs 均值 9,321→9,327.2ms（未缩短）。原因：单测已证明隔离注册表中仅本模块使用 ts 时预注入可做到 0 次加载 typescript 且 macroConfig 与 macroProperties 完全一致，但在真实冷启动中 worker 的 initEngine 链路除了 dynamic-metadata 之外还有其它模块（引擎脚本编译/transpile 等）会 require TypeScript 编译器，因此 worker 仍加载了 typescript.js，本开关只省下了 macro.ts 一次局部 createSourceFile 解析（毫秒级）而未省下 8MB 编译器加载（~150ms+/worker），总收益落在噪声重叠区间，按规则 5 保持默认关留作显式溯源，上文早期关于省去 worker TypeScript 加载的预期以本实测为准',
    },
    packerLazyIdeDeps: {
        key: 'COCOS_PERF_PACKER_LAZY_IDE_DEPS',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 91 供同 dist A/B）将 packer-driver/index.ts 对两个仅 IDE/主进程脚本构建使用的依赖类——LanguageServiceAdapter（../language-service，顶层 import ts 加载 TypeScript 语言服务）与 TypeScriptConfigBuilder（../intelligence，顶层 import ts 配置编译选项）由顶层静态 import 改为 import type + 按开关控制模块加载时机。开关 OFF 时在 packer-driver 模块加载期立即 require ../language-service 与 ../intelligence（保持原相对 require 顺序与模块加载时机，模块引用缓存与运行时行为与原版完全一致）；开关 ON 时 packer-driver 模块加载期不 require 这两个模块（两个缓存变量保持 null），仅在后续真正使用值时才经 loadLanguageServiceAdapterModule()/loadIntelligenceModule() 懒 require 并缓存模块引用：LanguageServiceAdapter 在 updateDatabases 内 update() 的 new 处（原第 361 行）加载，TypeScriptConfigBuilder 在 PackerDriver.create 的 new 处（原第 163 行）加载（主进程启动期 PackerDriver.create 与 updateDatabases 均会正常触发懒加载，拿到同一个类、同一个 typescript 模块实例，构造参数与后续逻辑完全不变）。依据 Wave 91 非侵入 Module._load 栈探针实测：worker 中 typescript/lib/typescript.js（单模块自耗时 157ms+/worker）由 language-service/index.js 与 intelligence/index.js 两个静态链拉入（当仅关闭前者时钩子立即抓到后者），而导入 worker 只通过 createAssetDB/setupWorkerDB 做非脚本资产导入，从不调用 PackerDriver.create 或 packerDriver.updateDatabases，因此 ON 时两个 IDE 模块与 TypeScript 编译器在全部 8 个 worker 中均不再被加载，显著减少每个 worker 启动窗口的 CJS 编译与内存分配。设 0/false/off/no 恢复原顶层静态加载时机【实测结论（Wave 91 正式 8 对零重试交叉 A/B）】本开关保持 defaultEnabled: false（组合所需另一开关 macroPrecomputedForWorkers 同样保持默认 false）：因可行性阶段用非侵入 Module._load 钩子逐层证明——仅开本开关（packerLazyIdeDeps=1）时 worker 仍会从 dynamic-metadata 链加载 typescript.js，仅开 macroPrecomputedForWorkers=1 时 worker 仍会从 packer-driver 顶层 language-service/index 或 intelligence/index 链加载 typescript.js，只有两开关同开（COCOS_PERF_PACKER_LAZY_IDE_DEPS=1 + COCOS_PERF_MACRO_PRECOMPUTED_FOR_WORKERS=1）钩子实测 8 个 worker 加载 ts 文件数为 0（OFF 为 8/8 加载），故正式 A/B 采用双开关组合口径：OFF 显式两开关均 =0，ON 显式两开关均 =1，在同一 dist（实现 commit 7f1d0755）上奇偶交替、60s 上限、零自动重试跑 8 对。实测 8 对中仅 4 对正向：readyMs 均值 13,290.5→13,403.0ms（+112.5ms，+0.85% 变慢），中位 13,360.0→13,422.0ms（+62.0ms），最小 12,887→13,047ms（ON 最小值高于 OFF 最小值，分布高度重叠），配对差（ON-OFF）依次为 +625、-7、+519、-215、+314、-361、-67、+92ms；首试成功率 OFF 8/8、ON 8/8（16/16，0 timeout 现场文件，两侧分布式委派回退 failedFallback 均为 0，平均外部 cpuBusyPct 15.5%、最小可用内存 17,006MB）。机制指标证实 ts 加载确实被剪掉但收益被其它环节抵消：ON 侧 worker 注入标记均值 8（OFF 0）、主进程附带标记 1 次、0 条注入告警；worker engineMs 均值从 1,155.3ms 降至 1,099.3ms（-56.0ms），但 worker prescanMs 均值从 851.6ms 升至 924.4ms（+72.8ms），bootMs 均值从 2,126.3ms 升至 2,142.0ms（+15.7ms），首任务平均开始偏移从 2,133.2ms 变为 2,150.2ms（+17.0ms），池 spanMs 均值从 9,349.1ms 变为 9,156.5ms（-192.6ms）。原因分析：省去 8 个 worker 各自解析/执行 typescript.js 约省 56ms/worker 引擎段 CPU（且在 8 个并行 worker 间被多核并行吸收，不直接 1:1 反映到主进程墙钟），同时主进程额外执行 getOrCollectMacroDescriptors 序列化宏描述符并随 IPC 发给 8 个 worker、worker 侧解析注入缓存，加上 packer-driver 懒 require 改变模块初始化时序，导致 preImport/prescan 段小幅变慢（+73ms）并抵消 engineMs 收益，最终墙钟 +0.85% 落在噪声重叠区间。按规则 5 保持两开关默认关留作显式开启溯源，本描述上文早期关于省去 worker ts 加载即可缩短总墙钟的预期以本实测结论为准',
    },
    fbxPreconvertBeforeInternalDb: {
        key: 'COCOS_PERF_FBX_PRECONVERT_BEFORE_INTERNAL',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 84 供同 dist A/B）在 assetDBManager.start() 的 _startDirectly 启动 internal DB 之前即对所有已创建 DB 调用现有的 FBX 早期预转换入口，把 assets 巨模型/小模型预转换提前约 1.4～1.5s 与 internal DB 导入及主进程启动初始化重叠。依据 Wave 84 精确时间线测量：_startDirectly 在非 parallelDbStartup（默认）下串行先 await _startDB(internal) 再 await _startDB(assets)，而 startEarliestFbxPreconvertIfEnabled / startSmallFbxPreconvertIfEnabled 是在各 _startDB 内（db.start 之前）才调用的，导致 assets 巨模型 SM_CyborgEnemy01_baked.fbx（40.93MB）预转换 kick 推迟到进程启动后约 1.96～2.01s（t0 实测偏移 1,972～2,009ms），预转换耗时约 7.7～8.7s（其中并行原生栈 totalMs 6.8～7.4s），直到 t≈10.1s 才完成，随后主进程串行后处理把 afterStartDB 拖到 t≈12.5s（仅余 ~0.8～0.9s 给池销毁、initBuildCore 与场景放闸后初始化，场景本身仅 ~0.6s）。而在 assetDBManager.start() 执行到 startDistributedImport(this) 时：1) Launcher 已完成 Project.open、initAssetDB 已完成 assetConfig.init()（buildFbxConvertOptions 读取 assetConfig.getProject 已可用）；2) _prepareStartupDatabases 已对所有 DB 调过 _createDB（含 scripting.updateDatabases 注册域），assetDBMap 中每个 db 实例的 options.target / options.temp 完整可用；3) engine/scripting packs 已在 asset-pipeline 之前启动（reader-manager 动态 import 可用）。因此在此处提前对 Object.values(this.assetDBMap) 调用与 _startDB 内完全相同的 startEarliestFbxPreconvertIfEnabled(db) 与 startSmallFbxPreconvertIfEnabled(db)（并先打印结构化标记 [fbx-preconvert-before-internal] {kickedDbCount}）：两者内部均有 startedKeys / smallStartedKeys（key 为 temp::target）同步去重，后续 _startDB 里原有的第 528～529 行调用命中 startedKeys 直接 return 变成空操作——不会重复 spawn EXE、不改变 preConvertFbxAsset 的任何参数/version/userData/status.json workspace、不改变预登记 Promise 语义（仅把登记与启动时刻提前），与正常导入共享同一 modelConvertRoutine 在途去重与 status.json 缓存的路径和原来一模一样，故产物字节等价由同函数同参数不变式保证。仅非 useCache 冷启动路径生效（useCache 时跳过提前调用，保持 _startFromCache 原流程）；开关设 0/false/off/no 时不做提前调用，完全恢复原 _startDB 内启动时机。【实测更正（Wave 84 正式 8 对交叉 A/B 结论）】该开关保持 defaultEnabled: false：实测提前调用后巨模型 kick 相对 spawn 的偏移均值并未提前（OFF 1,977.4ms vs ON 1,977.2ms）——进一步核对日志时序发现 kick 原本就紧接在 assetDBManager.start() 起点（internal 预导入极快，并未把 kick 推迟 1.5s），真正占掉 spawn 后前 ~1.98s 的是进入 assetDBManager.start() 之前的 heap 自重拉、CJS 加载、Launcher.init 与 engine/scripting/initAssetDB 阶段（此时 assetConfig/db 尚未就绪，无法在 start() 内绕过）。因起点无可提前空间，ON 仅多了提前遍历调用并伴随启动期争抢：A/B 均值 13,260.9→13,481.0ms（+1.66%，0/8 对正向），ON 预转换完成偏移反而后移（9,611→9,950ms），故留作默认关显式溯源，描述中早期关于提前 1.4～1.5s 的预估以本更正实测为准',
    },
    wideDistributedAdmission: {
        key: 'COCOS_PERF_WIDE_DISTRIBUTED_ADMISSION',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 83 供同 dist A/B）放宽 fast 分布式模式下主进程 taskManager（ParallelQueue）准入并发上限 importConcurrency，消除两级队列车龙。依据 Wave 83 对当前默认栈 [distributed-timing] 与 main.cpuprofile 的联合分析：1) worker 内真实 execMs 总和仅约 39,600ms（平均每任务 ~13.6ms），但 pool.runJobMsSum 高达 ~1,853,166ms（平均每任务在 pool.runJob 内墙钟 ~640ms，前 12 个最慢任务全部是 material、耗时 6,167～6,224ms 挤在不到 60ms 的同一窗口内起止），而全部 240 个 material 在 worker 内的 execMs 总和仅 763ms（平均 ~3.2ms）；2) estimateDistributedJobMs 给 material 固定 ~8 分，低于 image（20+）与 gltf/fbx（40+），静态 LPT 使先准入的 material 沉到 pool.queue 底部长时间排队；3) 上游 taskManager 是 workflow-extra 的 ParallelQueue（严格按 _execID FIFO 准入，最多 _thread = importConcurrency = 256 个并发 _generate 在途），material 在 pool.runJob 内等 6.2s 期间持续占着 ParallelQueue 槽位（240 个 material 可占掉 256 槽中的 240 个），导致后续高 LPT 分的 image/gltf 任务无法及时进入 pool.queue，pool.queue 供养不足——于是出现主进程在 4.3～5.3s 与 6.05～7.3s 合计约 2 秒 85～98% idle 与 8 个 worker 在各自 2.18s～9.13s 活跃窗口内约 33% 空闲并存。本开关在 fastDistributedImport 开启且 wideDistributedAdmission 开启时把 patchAssetDBInfo 的 importConcurrency 从 256 改为数值环境变量 COCOS_PERF_WIDE_DISTRIBUTED_IMPORT_CONCURRENCY 指定值（默认 1024，最小 32，>4096 截断到 4096，非数字或 <32 打 warn 回退 1024），并在首次应用时打印一次结构化日志 [wide-distributed-admission] {importConcurrency} 供核对。ParallelQueue 仍严格按原 _execID FIFO 顺序准入、任务处理代码与执行顺序不变，仅允许更多 execHandler/pool.runJob 提前进入中央 LPT 池队列，让中央池始终有充足高分任务可供 worker 拉取；worker 侧 maxInFlightPerWorker（poolConcurrency 默认 1，严格空闲拉取）完全不变。设 0/false/off/no 恢复 importConcurrency=256 原值',
    },
    modLoResolveCache: {
        key: 'COCOS_PERF_MODLO_RESOLVE_CACHE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 82 供同 dist A/B）mod-lo-swc 模块解析的文件系统元数据缓存（按 ModLo 实例持有，PackerDriver._build 开始时统一清空）。依据 Wave 82 对 b24c09ed 默认栈 main.cpuprofile 的归因：module-resolution-diagnostics 包装的 resolver.resolve 子树在主进程累计约 404ms CPU（调用方 _resolve@quick-pack 379.9ms + _resolveEntry 23.9ms），其中 lstat 157.1ms（占全进程 lstat self 75%）、stat 93.4ms、statSync 31.7ms、createNonExistentStats 21.2ms、URL 构造 ~32ms。根因：mod-lo-swc 的 esm-resolve.js 的 readPackageJson（每次 readFileSync+JSON.parse）、readPackageScope（每次从当前文件目录沿父目录逐级向上探测 package.json）、tryStat（每次 statSync 且失败后调 createNonExistentStats 内部再 statSync(\'.\') 做一次额外磁盘 stat 并用 Object.create 建 15 个属性描述符）以及 cjs-resolve.js 的 resolve.sync（每次基于 basedir 遍历 node_modules 大量 lstatSync/statSync/realpathSync）全部零缓存，单次全量 cleanResolution 中同目录数百模块反复探测同一批目录和 package.json（QuickPack 的 moduleRecord.resolutions 缓存只管单模块跨次链接，管不到同次构建内不同模块间的目录级共享开销）。本开关为每个 ModLo 实例提供 5 个有界 Map（每 Map 上限 65,536 条）：packageJson（按 package.json URL href 缓存解析后的只读字段对象，含不存在标记但不缓存抛出的解析异常）、packageScope（按目录 URL href 缓存 scope 结果，键与文件路径无关因此对同目录所有文件等价）、stat（esm-resolve 的 fileExists/dirExists 结果，按 URL href 缓存原始 Stats/模拟 Stats 返回对象）、modLoStat（ModLo._tryStat 按 path 缓存返回值，消除 _tryExtensionLessResolve 与 _doEsmResolve 对同一目标路径的重复 stat 与双 stat 惩罚）、cjsResolve（按 parentURL.href + 分隔符 + specifier 缓存成功解析的 URL 对象；失败抛 ModuleNotFoundError 绝不入缓存，且 resolve 一旦抛出任何异常（如 ModuleNotFoundError 文件未找到）会立即清空整个 resolveFsCache bag，保证调用方在磁盘写入新文件后的第一次重试 resolve 就必定走全新磁盘状态解析，绝不因负 stat 缓存而漏掉新建文件）。失效规则保证产物等价：每次 PackerDriver._build() 开始调用 ModLo.clearResolveCache() 清空全部 5 个 Map（确保两次构建之间磁盘新增/修改脚本或 package.json 永远读到最新状态，不会跨构建残留旧负缓存），且 setImportMap / setLoadMappings / setExtraExportsConditions / setExternals / setAssetPrefixes 也同步清空；构造完成后 ModLo 实例环境固定，_detectImportRestriction 仍在缓存外每次执行。开关 OFF 时 ModLo 不创建缓存 bag（undefined），所有函数走原代码分支、仅多一层可选参数传递，行为与原路径完全一致',
    },
    sceneTwoStageGate: {
        key: 'COCOS_PERF_SCENE_TWO_STAGE_GATE',
        defaultEnabled: true,
        description: '（Wave 100 起默认开启（设 0 回单闸门）：早期 Wave 81 两批独立 8 对零重试 A/B 在 CLI MCP readyMs 上稳定正向（批次1 -2.28% 6/8 正向、批次2 -3.41% 8/8 正向、合并 -2.85% 14/16 正向），CLI library/.meta 哈希 diff=0、web-desktop Chrome 验证通过；但在默认开 commit 39db53e2 的 PinK 默认环境复杂场景验收中预览 boot 失败（Failed to start game preview: download failed: assets/internal/import/84/84ac6f69-...json status: 0(error)，sceneUuid=null、totalFrames=0、3s 帧增量 0），违反不影响功能硬规则，故按规则在独立 commit 改回 defaultEnabled: false，默认完全走原单闸门路径；显式设 1 时启用）两段式场景预热闸门，把不依赖资产库导入完成的 cc.game.init/脚本编译执行提前并行到资产导入窗口。依据当前默认栈干净 profile：场景进程 fork 后约 1.5s 即完成引擎 CJS 加载与 WebGL 离屏上下文，随后在 beforeAssetsGate 空睡约 10s（scene profile 直方图 1.7s～11.5s 几乎 100% idle）；父进程 await importP 与 startPacks(preScenePacks) 结束后才放闸，场景进程再串行执行 cc.game.init（加载编译约 500 个脚本 chunk、约 2000 个类，窗口约 1.0～1.2s）与 Rpc/i18n 初始化后才进入 cc.game.run/服务初始化，形成约 1.2s 纯串行尾段。本开关将场景拆为两道闸门：1) 第一闸门（原 beforeAssetsGate，resume-prewarm）在「早期脚本 QuickPack 预构建 earlyScriptPackPromise 已落定（onEarlyScriptPackSettled 通知；外部订阅者列表不被 assetDBManager.start() 内的 resetEarlyScriptPackTracking 清空，确保 start() 前注册的订阅仍生效）+ internal DB 已完成启动（assetDBInfo.internal.state===startup 或 db-started 事件）+ 场景子进程已发出 prewarm-waiting 握手确认已停在第一闸门（waitForPrewarmGateWaiting，确认后才调 releaseOnce 发 resume-prewarm，杜绝一次性 IPC 消息提前到达被吞）」即由后台提前触发 initScene（幂等注册 SceneMiddleware）与 releaseOnce（幂等放行第一闸门并武装 30s 启动超时），8s 上限超时或条件未满足则放弃提前放行并回退原正常放行路径（正常 releaseOnce 路径保持原样）；随后场景立即并行执行 queryInternalAssetList（本地 cc.config.json）、Rpc.startup、initLocalI18n 与 cc.game.init 脚本加载编译执行；2) 第二闸门（engine/index.ts 新增可选 beforeGameRunGate，位于 cc.game.init 之后、onAfterGameInit/cc.game.run 之前）挂好监听后先向父进程发送 scene-process:game-run-gate-waiting 握手、再等待 scene-process:resume-game-run；父进程在 await importP 完成后调用 SceneWorker.releaseGameRunGate 记录放行请求，只有当子进程已到达第二闸门（gameRunGateArrived）时才投递 resume-game-run（两个方向先后任意均不丢消息，投递一次后幂等），使 cc.game.run 与依赖已编译 effect/资产的场景服务初始化（如 effect 服务 queryEffectUuids/register）仍在编译完成后的安全时点执行，并与 startPacks(preScenePacks)（initBuildCore）并行。launcher 原 await importP、startPacks 顺序、scene pack startupScene 与 ensureOwnedSceneSession、publish ready 全部不变；catch 兜底同时放行两道闸门防卡死。设 0/false/off/no 完全不传 beforeGameRunGate、不设 COCOS_SCENE_TWO_STAGE_GATE（值为 0），逐字走原单闸门路径【Wave 100 根因修复：当年 PinK 预览失败（download failed: assets/internal/import/84/... status: 0）根因定位为 stage-1 提前调用 initScene() 将 SceneMiddleware 提前注册到 GamePreview/EditorWeb 之前，而 SceneMiddleware 的宽泛路由 /:dir/:uuid.:ext 会把 /preview/settings.js 与 /scene/<uuid>.json（均恰为两段路径）匹配后未命中即直接返回 404（不 next()），导致预览页拿不到 _CCSettings 与启动场景 JSON 而 boot 失败；本修复在 sceneTwoStageGate 开启时给 SceneMiddleware 两个宽泛路由（/:dir/:uuid.:ext 与 /:dir/:uuid/:nativeName.:ext）增加非扁平库资源命名空间（preview/scene/assets/remote/sim-assets/scene-editor/scripting/static/chunks 等）next() 放行与 !filePath 未命中 next() 放行（express 末尾仍兜底 404），并使 getLibraryDirs 在该开关下实时读取 assetDBInfo 不缓存永久目录列表，使提前注册的 SceneMiddleware 与后续注册的 GamePreview/EditorWeb 路由完全无冲突；sceneTwoStageGate 关闭（OFF）时 SceneMiddleware 逐字执行原逻辑零改动。【Wave 100 默认开启实测结论】在实现 commit 69dfe90e 的同一份 bundle dist 上显式 =0 vs =1 奇偶交叉 8 对（60s 超时、0 自动重试失败）：8/8 对全部正向（配对差 -4515/-404/-363/-764/-466/-602/-641/-98ms），均值 13,926.4→12,944.8ms（-981.6ms，-7.05%），中位 13,515→12,932ms（-583ms，-4.31%），最小 13,041→12,783ms；首试成功率 16/16（0 timeout），stage-1 提前放行 8/8 轮触发（after 均值约 7.2s）且 skip 回退 0 次、分布式委派失败回退 0 次；ON 侧 library/（6,571 项）与 .meta（3,217 项）SHA-256 与 OFF diff=0（仅 targets 下 4 个 *-record.json 时序差）。PinK 显式 COCOS_PERF_SCENE_TWO_STAGE_GATE=1 复杂场景验收通过：coldReady=true、detailed.scene 预览 +170 帧/3s、未捕获异常 0、Failed to start game preview=0（Wave 81 原失败点消除）、编辑态打开成功；另查明 PinK Cocos Host 按模块逐个加载初始化（loadCocosModule lib/*），不走 Launcher.startupWithScenePrewarm，故 PinK 验收验证的是本开关默认开及 SceneMiddleware ON 守卫在 PinK 下完全安全无回归，墙钟收益体现在走 Launcher 的 start-mcp-server 冷启动链。据此按规则 5 在独立后续 commit 将 defaultEnabled 改为 true（设 0 完全恢复原单闸门与 SceneMiddleware 原路由行为）',
    },
    uvThreadpool16: {
        key: 'COCOS_PERF_UV_THREADPOOL_16',
        defaultEnabled: true,
        description: '启动早期将 libuv 线程池 UV_THREADPOOL_SIZE 从默认 4 提高到 16（sharp PNG 编码等 native 任务在 4 线程池排队导致主进程 idle 等待；设 0 恢复默认）',
    },
    mp3FastDuration: {
        key: 'COCOS_PERF_MP3_FAST_DURATION',
        defaultEnabled: true,
        description: 'MP3 时长直接读取 Xing/Info 帧数与采样率精确计算（与 ffprobe format=duration 六位小数结果一致），免去外部 ffprobe 子进程 spawn 与主进程空等；非 MP3/非 Xing 头或解析异常 warn 回退原 ffprobe',
    },
    pluginSyncBabel: {
        key: 'COCOS_PERF_PLUGIN_SYNC_BABEL',
        defaultEnabled: true,
        description: '插件脚本 transformPluginScript 仅含同步 Program visitor 且 Program 不嵌套，改用 transformSync + Program 末尾 path.skip() 跳过无意义的全子树遍历（产物 code 与原 transformAsync 完全一致）',
    },
    maxOldSpace3072: {
        key: 'COCOS_PERF_MAX_OLD_SPACE_3072',
        defaultEnabled: false,
        description: '（Wave 121 起默认关；设 1 恢复旧的 3072MB 堆上限与自重执行行为）原机制：以 --max-old-space-size=3072 限制老生代堆上限（早期高负载大堆栈曾实测配对 GC 时长不增且就绪墙钟改善，峰值常驻堆降低约 30MB），子进程经 NODE_OPTIONS 继承，CLI 主入口 cli.ts 第 4 行 applyMaxOldSpaceSizeBootstrap 发现当前堆上限不在 3072～3328MB 时用 spawnSync 以 3072 自重执行一次并退出外层进程。默认翻为 false 的依据：当前 bundle + 纯 SWC + 多轮分配削减后的代码栈中主进程 GC 占比已降至约 1.7%（约 190ms），3072 上限的 GC 控制收益已消失，而每轮启动早期先跑一遍外层进程再 spawnSync 重开完整 Node 进程、外层驻留阻塞干等的固定开销仍在；Wave 117 窗口内探索 8 对实测 =0（不 relaunch、保持 Node 默认约 4288MB 堆上限）相对 =1（relaunch）均值 9606.1 vs 9946.2ms（-340.1ms，-3.42%）、中位 9570.5 vs 9967.5ms、最小 9341 vs 9664ms、6/8 对 =0 更快，relaunch 计数 off=0 / on=1。默认关时首行直接返回，不改写 process.env.NODE_OPTIONS、不 spawnSync 二次启动；设 1/true/on 显式开启旧 relaunch 行为供溯源',
    },
    wasmAsciiRegexScan: {
        key: 'COCOS_PERF_WASM_ASCII_REGEX_SCAN',
        defaultEnabled: true,
        description: '用 Rust WASM 字节级等价扫描器替代 UUID 字符串正则与 effect 死代码消除 sigRE 回溯匹配（sigRE 非 ASCII 自动回退原正则，失败 warn 回退）',
    },
    wasmImageByteOps: {
        key: 'COCOS_PERF_WASM_IMAGE_BYTE_OPS',
        defaultEnabled: true,
        description: '图片导入的 alpha=0 预扫描（SIMD128）与绿通道反转（v128 XOR）使用 Rust WASM 纯整数内核替代 JS 逐像素循环（输出字节一致，失败 warn 回退原循环）',
    },
    wasmVertexInterleave: {
        key: 'COCOS_PERF_WASM_VERTEX_INTERLEAVE',
        defaultEnabled: true,
        description: 'interleaveVertices 顶点属性交错写入用 Rust WASM 定长块字节拷贝替代逐分量 DataView 回调写入（纯字节搬运结果位模式一致；失败 warn 回退原循环）',
    },
    wasmPngFilterV2: {
        key: 'COCOS_PERF_WASM_PNG_FILTER_V2',
        defaultEnabled: true,
        description: 'PNG 行过滤使用单遍融合 + WASM SIMD128 快速内核（输出与 Wave 14 V1 WASM/pngjs 逐字节一致；关闭则回退 V1 WASM）',
    },
    u8DependListFastpath: {
        key: 'COCOS_PERF_U8_DEPEND_LIST_FASTPATH',
        defaultEnabled: true,
        description: '依赖 UUID 提取遇到无 __type__ 的 Uint8Array 时直接返回空列表，跳过 cc.deserialize 把 CCON 二进制逐字节当普通对象属性遍历的纯浪费',
    },
    fbxMatchMeshNamesDefaultFix: {
        key: 'COCOS_PERF_FBX_MATCH_MESH_NAMES_FIX',
        defaultEnabled: true,
        description: '修复老版本 .meta 的 userData.fbx 未存 matchMeshNames 字段时 reader-manager 回退到 true（而 fbx.ts schema 与 migrateFbxMatchMeshNames 默认均为 false）导致多 primitive 网格子资产名由 <name>_Material0.mesh 变成 <name>.mesh、后缀 UUID 漂移（如 SM_MainHero 1efe6→d1dca、polySurface2 cdc9d→db573）使场景/预制体 _mesh 引用落空不渲染；开启后缺省回退为 false（.meta 显式设置 matchMeshNames 时仍尊重其值）。设 0 恢复原 ?? true 回退',
    },
    sceneEditorStubFix: {
        key: 'COCOS_PERF_SCENE_EDITOR_STUB_FIX',
        defaultEnabled: true,
        description: '补齐场景编辑器 editor-stub-preload 桩缺口：window.require 增加 path（纯 JS 路径实现）与 globby（经后端 /engine/glob-sync 走 globbySync，异常打 warn 兜底），Editor 增加 Project.path（取 WebEnv.projectPath），Editor.Message.request 支持 asset-db query-path（经后端 /engine/query-path 调 assetManager.queryPath），fsMock.readFileSync 支持 utf8 编码返回字符串；消除管线扩展 npm.ts 等脚本因 require("path")/Editor.Project.path/UTF8 读取异常而中断执行导致的 Missing class 与材质贴图资源路径解析失败。设 0 完全恢复原桩行为',
    },
    sceneEditorCceGlobalsFix: {
        key: 'COCOS_PERF_SCENE_EDITOR_CCE_GLOBALS_FIX',
        defaultEnabled: true,
        description: '补齐场景编辑器浏览器运行时 window.cce 兼容全局缺口：引擎 4.0 浏览器运行时与场景编辑器 installEditorGlobals 只安装 cce.Script 与 cce.Engine，不安装 Creator 编辑器传统兼容对象 cce.Camera 与 cce.Node，导致带自定义管线扩展的工程（如 cyberpunk extensions/pipeline 的 camera-setting.ts 读取 globalThis.cce.Camera._camera、pipeline-graph.ts 读取 globalThis.cce.Node.emit）在编辑态渲染每帧抛 TypeError（Cannot read properties of undefined (reading \'_camera\') / reading \'emit\'），ExponentialHeightFog.updateUBO 与 getGeometryRender 中断使编辑器视口只剩网格、建筑 mesh 不渲染。开启后 editor-stub-preload 在引擎与项目脚本加载前预置 window.cce.Camera（动态 getter 实时从运行时就绪后的 cli.Scene.Camera（CameraService）经 getCamera()/camera/_camera 取真实编辑器 EditorCameraComponent 实例，读取异常打印一次 console.warn 并返回 undefined 而不抛错）与 window.cce.Node（独立 EventEmitter 兼容对象，支持 on/addListener/once/off/removeListener/emit/removeAllListeners/listenerCount，与内部 SceneEvents messageManager 隔离不串消息）。与 scene-bundle 的 installEditorGlobals 完全兼容（其使用 cce = cce || {} 且只补 Script/Engine 不覆盖 Camera/Node）。设 0/false/off/no 关闭则不预置 Camera/Node，恢复原行为',
    },
    distributedIpcLean: {
        key: 'COCOS_PERF_DISTRIBUTED_IPC_LEAN',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 92 供同 dist A/B）fastDistributedImport 中央池的纯 IPC/周转精简（不改 worker 数 8、不改 poolConcurrency=1 严格 worker 空闲拉取一个任务、不改 LPT 队列分数与顺序、不改 job.meta/root/depCalls/events 内容与 TASK_MAP.import.exec 逻辑）：1) pool.sendToSlot 在 worker boot 已完成（slot.bootReady=true）时收到 result 触发 pump 立即同步 child.send 派发下一个任务（原为 slot.ready.then 多一跳微任务，排在 active.resolve 的业务合并微任务之后，导致空闲 worker 额外等主进程跑完上一轮 applyTreeToMain/depCalls 合并才开始收任务），使 worker 在下一轮主进程合并/依赖回放期间并行执行新任务（slot.active.size 严格不超过 maxInFlightPerWorker=1）；2) applyTreeToMain 在 ON 时走同步递归 applyTreeToMainSync（原 async 递归对无 I/O 的子资产逐个 await，每个子资产产生一次微任务让出，ON 时单趟原子完成相同字段赋值/subMetas 同步/陈旧子资产删除，导出 async 签名保持可 await 兼容单测）；3) worker handleJob 不再对已是由主进程 JSON.parse(JSON.stringify(meta)) 生成且经 V8 advanced serialization 每次消息独立深拷贝送达的 job.meta 再做一次冗余 plainClone（JSON.parse(JSON.stringify)）后直接传给 new Asset（job.meta 此后不再被读取）；4) worker handleJob 返回值不再附带累计 workerTiming（含 byImporter 字典与 15 项 slowestExec 数组，每任务重复结构化克隆/反序列化一次，主进程原先每轮覆盖 timingStats.workers[idx] 只在 stopDistributedImport 打印一次日志才读），改为在 stopDistributedImport 的 pool.dispose() 之前通过 pool.requestTimings(2000) 向全部健康 worker 发 get-timing 控制消息并并行收集一次性 timing-report 回包（带 2000ms 超时与 exit/send 失败 console.warn 兜底，不静默吞异常），收集后按 slot.index 填入 timingStats.workers 保证最终 [distributed-timing] 日志 workers/jobs/execMs/slowestExec/topImporters 统计口径与 OFF 完全一致。设 0/false/off/no 完全恢复原 sendToSlot 微任务派发、async applyTreeToMain、job.meta plainClone 与逐任务携带 workerTiming 路径【实测结论（Wave 92 正式 8 对零自动重试交叉 A/B）】本开关保持 defaultEnabled: false：在实现 commit 8348d805 编译的同一份 dist 上，单开关显式 COCOS_PERF_DISTRIBUTED_IPC_LEAN=0（OFF，与当前默认栈一致）vs =1（ON）奇偶交替（奇数对 OFF→ON、偶数对 ON→OFF）、每轮 --timeout-ms 60000（最多等 1 分钟）、零自动重试。实测 8 对中 5 对正向：readyMs 均值 13,303.5→13,174.2ms（-129.3ms，-0.97%），中位 13,192.0→13,163.0ms，最小 12,994→13,054ms；配对差（ON-OFF）依次为 -514、-291、-19、-16、+168、-721、+221、+138ms；首试成功率 OFF 8/8（100%）、ON 8/8（100%），timeout 现场文件 0 个，两侧分布式委派回退 failedFallback 均为 0，平均外部 cpuBusyPct 16.0%、最小可用内存 17,043MB。机制与池指标前后对比：导入池 spanMs 均值 9338.4→9297.2ms，主进程 ipcMsSum 均值 52474.1→52321ms，worker 任务间空隙合计 workerGapSum 均值 16332.5→16404.2ms，主进程合并 applyMsSum 均值 240.6→69.4ms，事件循环 >100ms 停顿累计 loopLag.over100MsSum 均值 1153.2→1078.6ms；ON 侧 timing 一次性收集次数均值 1（全部 8 个 worker 的 jobs 合计与主进程 succeeded 逐轮完全相等，证明 get-timing/timing-report 握手无丢失无重复），同步直派次数均值 2895，pump 调用均值 5814 次中「有空闲槽但队列为空」次数均值 68.9 次、平均队列长度 queueLenMean 201.8。结论：上述纯 IPC/微任务精简在严格保持 worker 数 8、maxInFlightPerWorker=1（worker 空闲才拉一个任务）与 LPT 顺序不变的前提下，未在墙钟上取得稳定正向收益，按规则 5 保持默认关留作显式开启溯源，上文早期预期以本实测为准',
    },
    cjsBundleDist: {
        key: 'COCOS_PERF_CJS_BUNDLE_DIST',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 93 供同 dist A/B，按用户「将 cocos-cli 的代码 bundle 输出到 dist 来提高效率」方向实现）将 tsc 已编译到 dist 的 CJS 模块连同其纯 JS npm 依赖按角色（main/worker/scene/thread）以 CJS 模块表形式预构建到 dist/cjs-bundle/<role>.cjs（构建脚本 workflow/build-cjs-bundle.cjs，剥离 inline source map 大字符串，原 tsc dist/*.js 原样保留在同一份 dist 中供 OFF 与回退路径加载）。开启时在进程最前置入口（src/cli.ts、src/entry/cli.ts 在其余 import 前调用 cjs-bundle-bootstrap）安装统一模块缓存的 Module._load 拦截：对命中模块表的内部请求走内存表与共享 cache（先查 Module._cache 再查 bundle cache，保证 pre-import 已原生加载的模块也不产生第二实例），模块包装函数接收原文件的 __filename 与 __dirname 并按原目录缓存原生 createRequire 处理外部包/原生扩展/引擎 packages，预计算字面量 require 边映射使 bundle 内 require 零路径解析零文件 stat；同时经 NODE_OPTIONS --require 与包装 worker_threads.Worker 的 execArgv 将引导传播到 fork/worker 子进程（主入口脚本本身仍由 Node 原生加载以保持 require.main/process.mainModule 原生语义，其内部 require 全部命中 bundle 映射；unknown 角色辅助子进程不预载角色包直接走原生加载）。OFF（默认）引导仅做一次环境变量判断立即返回，不加载 bundle 文件、不安装任何 Module/Worker 钩子，运行时行为与原版完全一致。设 0/false/off/no 关闭，设 1/true 开启【实测结论（Wave 93 正式 8 对零自动重试交叉 A/B）】本开关保持 defaultEnabled: false：在实现 commit 6145b97a 编译并构建角色 bundle 的同一份 dist 上，OFF 显式 COCOS_PERF_CJS_BUNDLE_DIST=0、ON 显式 =1 奇偶交叉（奇数对 OFF→ON、偶数对 ON→OFF）、每次 --timeout-ms 60000、零自动重试。实测 8 对中 6 对正向：readyMs 均值 13,430.6→13,298.8ms（-131.8ms，-0.98%），中位 13,354.0→13,206.0ms，最小 13,139→13,101ms；配对差（ON-OFF）依次为 +774、-212、-863、-193、-495、-173、-23、+130ms；首试成功率 OFF 8/8（100%）、ON 8/8（100%），timeout 现场文件 0 个，两侧分布式委派回退 failedFallback 均为 0，所有轮次 [cjs-bundle] 告警行数均为 0 且无 Cannot find module 错误；平均外部预跑 cpuBusyPct 17.9%、最小可用内存 16,706MB。机制指标前后对比：worker bootMs 均值 2113.9→2088.5ms，engineMs 均值 1140.8→1152.6ms，prescanMs 均值 862.2→817.4ms，首任务平均开始偏移 firstJobAtMeanMs 2119.3→2092.8ms，导入池 spanMs 均值 9306.9→9432.8ms，worker 任务间空隙合计均值 16087.6→16662.9ms，主进程事件循环 >100ms 停顿累计 loopLag.over100MsSum 均值 1142.1→1110.5ms。结论：按规则 5 墙钟未稳定正向（正向对数与区间分离度不足），保持默认关留作显式开启溯源，上文早期机制预期以本实测结论为准',
    },
    standaloneCjsBundle: {
        key: 'COCOS_PERF_STANDALONE_CJS_BUNDLE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 94 供同 dist A/B，按用户「bundle 到少数 JS + split 共享依赖 + .node 放 dist/native + .wasm 放 dist/wasm + 不再需要 node_modules」与「依赖目录路径执行程序的代码在 bundle 条件下调整」要求实现）workflow/build-standalone-bundle.cjs 用 esbuild 对 tsc 编译后的 dist JS（完整保留装饰器 __metadata）做自包含打包：1) 3 个主角色入口 dist/standalone/cli.js（来自 cli-main）、distributed-worker.js、scene-process.js 用 format:esm + splitting:true 代码分割共享公共 chunk（共享依赖在进程内走 ESM/__commonJS 单例缓存）；13+2 个轻量子进程/worker 辅助入口各自独立以 format:cjs + splitting:false 打成 dist/standalone/helpers/*.cjs 自包含小文件（避免所有小进程共载同一大 chunk）；重型懒加载工具链（typescript、@cocos/ccbuild 根 barrel、@cocos/module-system、pino transport、fs-extra、stats-query 叶子）打成 dist/standalone/vendor/*.cjs 按需加载。2) 原生 .node 与依赖 DLL 统一放 dist/native/，非引擎 WASM 文件统一放 dist/wasm/ 并在运行时映射读取到该目录（引擎 SDK packages/engine 自带物理库 WASM 仍由外置引擎目录读取）。3) 所有依赖目录路径执行程序的代码在 bundle 开关下显式改走 bundle 路径/注册表而非原 dist 或 node_modules 脚本路径：子进程 fork/spawn（pool.ts worker-entry、scene-worker scene-process、client.ts project-backend、scripting/engine compile-worker、builder sub-process、shader-type-check-child、validation-worker）与 worker_threads 入口（transform/systemjs-build/plugin-babel/fbx-wasm/ccon-encode/cubemap-face/animation-hash/fbx-main-offload）经 resolveStandaloneScriptPath 映射到 dist/standalone 对应入口；reader-manager 的 node_modules/gltfpack/bin/gltfpack.js fork 映射到 helpers/gltfpack-bin.cjs；requirePackModule 在开关下优先查 STANDALONE_PACK_THUNKS 返回 bundle 内同一 module.exports 而不按 packRoot 目录 require 原 dist 文件；bundle 模块内非字面量 require 改写为 dynRequireFromBundle 优先查 STANDALONE_DYN_THUNKS。4) 开关在 src/cli.ts 最前置分流：OFF（默认）仅一次开关读取后 require ./cli-main（与原逻辑同一模块体），不安装任何钩子；ON 安装 dist/standalone/runtime.cjs（仅做 .node/.wasm/vendor 路径映射与 thread-stream Worker 入口映射）后执行 dist/standalone/cli.js，不依赖任何外部 Module._load 模块表钩子。设 0/false/off/no 关闭，设 1/true 开启【实测结论（Wave 94 正式 8 对零自动重试交叉 A/B）】本开关保持 defaultEnabled: false：在实现 commit b6191972 编译并执行 build:standalone-bundle 的同一份 dist 上，OFF 显式 COCOS_PERF_STANDALONE_CJS_BUNDLE=0、ON 显式 =1 奇偶交叉（奇数对 OFF→ON、偶数对 ON→OFF）、每次 --timeout-ms 60000、零自动重试。实测 8 对中 7 对正向：readyMs 均值 14,651.4→14,308.1ms（-343.3ms，-2.34%），中位 14,635.5→14,263.0ms，最小 14,329→13,933ms；配对差（ON-OFF）依次为 -61、-661、+36、-227、-290、-968、-42、-533ms；首试成功率 OFF 8/8（100%）、ON 8/8（100%），timeout 现场文件 0 个，两侧分布式委派回退 failedFallback 均为 0，所有轮次 [standalone-bundle] 未命中/告警行均为 0（ON runtime active 标记行均 >0、OFF 均为 0）且无真实模块缺失错误；平均外部预跑 cpuBusyPct 18.9%、最小可用内存 11,984MB。机制指标前后对比：worker bootMs 均值 2298.4→2217.2ms，engineMs 均值 1277.6→1252.6ms，prescanMs 均值 901.2→910.4ms，首任务平均开始偏移 firstJobAtMeanMs 2303.6→2224.1ms，导入池 spanMs 均值 10293.2→10372.4ms，worker 任务间空隙合计均值 21776.2→22134.6ms，主进程事件循环 >100ms 停顿累计 loopLag.over100MsSum 均值 1378.8→1448.2ms。另经只读观测探针验证 ON 全进程及全部 worker 线程 require.cache 中 node_modules JS 文件数为 0、原生 .node 全部从 dist/native 加载、非引擎 .wasm 全部从 dist/wasm 读取。结论：虽然均值 -2.34%、7/8 对正向，但仍有 1 对 +36ms 微反向且两侧极值区间轻微重叠（OFF 最小 14,329ms < ON 最大 14,515ms），按规则 5 判定为尚未达到区间分离的稳定正向，保持默认关留作显式开启溯源，上文早期机制预期以本实测结论为准',
    },
    packerResolveResultMemo: {
        key: 'COCOS_PERF_PACKER_RESOLVE_MEMO',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 95 供同 dist A/B，按用户「优先解决 CPU 时间构成大头 idle / 缩短主线程同步长块对 worker 的饥饿阻塞」与「任务池只派给空闲 worker」规则实现）在 packer-driver 创建每个 new ModLo 实例后、attachModuleResolutionDiagnostics 包装之前，仅在开关开启时对实例自身的 resolve 方法安装成功结果记忆（module-resolve-memo.ts），按精确键 `${importer.href} + NUL + specifier + NUL + fromType` 缓存成功的 ResolveResult，命中返回浅拷贝并跳过底层 ModLo.resolve 的 _doEsmResolve/_doCjsResolve 字符串/URL 计算与 FS stat/lstat 探测。位于 diagnostics 包装器之下意味着 diagnostics 的透传调用计数、返回引用、reported 失败去重、missingRelativeImports WeakMap 与 report 行为契约完全不变（module-resolution-diagnostics.ts 原文件零改动）。依据 Wave 95 可行性探针实测：当前纯 SWC 默认栈冷启动主进程 ModLo.resolve 共 5,078 次调用，精确入参重复键占 67.9%（唯一键 1,628 个），resolve 主体耗时 343.6ms 中 62.2%（213.7ms）花在精确键重复调用上；worker IPC 分段探针（2,900 任务 × 2 轮）显示主进程 child.send 序列化仅 0.05ms、池 mainTurnMs 中位仅 0.03ms，而 worker 结果等待（resPipe）约 13～16s/池，其中 0.8% 的消息（延迟 ≥100ms）贡献 28～36% 等待总量——主进程 QuickPack _link 中两个 329ms/296ms 的 resolver.resolve 同步长 macrotask 是饿死空闲 worker 的主因之一。与 Wave 82 modLoResolveCache（默认关、保持不动）缓存底层 FS 元数据不同，本开关缓存 resolve 最终产物、绝不缓存任何抛出的异常（失败不写入 memo），且在每次 PackerDriver._build 开始调用的 modLo.clearResolveCache()、全部 5 个配置 setter（setImportMap/setLoadMappings/setExtraExportsConditions/setExternals/setAssetPrefixes）以及任何一次 resolve 抛错时立即全量清空 memo，消除跨构建与文件落盘后重试的陈旧正缓存风险；memo 上限 65,536 条防内存膨胀。开关 OFF（默认）不调用 installModLoResolveResultMemo、不修改 ModLo 实例任何方法，逐字走原路径；设 0/false/off/no 关闭，设 1/true 开启【实测结论（Wave 95 正式 8 对零自动重试交叉 A/B）】在实现 commit be32a649 编译的同一份 dist 上，OFF 显式 COCOS_PERF_PACKER_RESOLVE_MEMO=0、ON 显式 =1 奇偶交叉（奇数对 OFF→ON、偶数对 ON→OFF）、每次 --timeout-ms 60000、零自动重试。实测 8 对中 4 对正向：readyMs 均值 14,322.6→14,454.0ms（+131.4ms，+0.92%），中位 14,299.0→14,400.0ms，最小 13,796→14,039ms，最大 14,707→15,075ms；配对差（ON-OFF）依次为 -102、-155、+610、+316、-296、+726、+160、-208ms（非负差 +610、+316、+726、+160ms）；首试成功率 OFF 8/8（100%）、ON 8/8（100%），timeout 现场文件 0 个，两侧分布式委派回退 failedFallback 均为 0，每轮 perfSwitches 快照均与显式传入开关一致且无模块缺失错误；平均外部预跑 cpuBusyPct 20.2%、最小可用内存 12,703MB。机制指标前后对比：worker bootMs 均值 2196.2→2193.4ms，engineMs 均值 1247.5→1247.7ms，prescanMs 均值 824.0→826.1ms，首任务平均开始偏移 firstJobAtMeanMs 2200.4→2197.8ms，导入池 spanMs 均值 10097.4→10116.9ms，worker 任务间空隙合计均值 21568.8→21498.2ms，主进程事件循环 >100ms 停顿累计 loopLag.over100MsSum 均值 1381.9→1405.1ms。结论：虽有均值变化 +0.92%（正向 4/8 对），但未满足「全部配对正向且 ON 最大 < OFF 最小」的区间完全分离标准（OFF 最小 13,796ms，ON 最大 15,075ms，两侧极值区间重叠），按规则 5 判定为墙钟未稳定正向，保持 defaultEnabled: false 留作显式开启溯源，上文早期机制预期以本实测结论为准',
    },
    quickPackCooperativeYield: {
        key: 'COCOS_PERF_QUICK_PACK_YIELD',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 96 供同 dist A/B，按用户「优先解决 CPU 时间构成大头 idle / 竭尽全力把 idle 挤掉」与「worker 池只在空闲时领任务」要求实现）在 PackerDriver.create 安装 async chunk write 之后叠加安装协作式 QuickPack.build 包装（quick-pack-yield.ts，每次调用动态读开关）：开关 OFF（默认）立即委托原 build（含 quickPackAsyncChunkWrite 包装），零行为变化；开关 ON 时用保持原 build 逐语句逻辑（lock/unlock/save/chunkAlias/setEntryChunks/_serializeMainRecord/_getDepsGraphFromModuleRecords/catch 清理）的协作体替代原同步全图遍历：把原 build 在 await lock() 与 await save() 之间一次性同步跑完所有入口 _getOrCreateInspectRecord + 递归 _instantiateAll（其内部 _link/_resolve/modLo.resolve/_inspect 全同步）改为在「模块粒度边界」按 12ms 时间预算执行 await setImmediate 让出。不变量保证：1) 每个模块的 _getOrCreateInspectRecord 与 linkCb()（即原 _link）均一次性同步原子执行完，inspectRecord.dependencies 在递归子节点前先赋值（与原 quick-pack.js 第 241 行一致，环保存与 mtime 缓存语义不变）；2) 保持原逐入口 new Set() 的 visited 语义、共享 context.modules 缓存、DFS 先序访问顺序、specifiers 单次迭代、_moduleRecords 键插入顺序与 chunk.imports 排序键不变；3) 让出点只位于完整链接完成的模块之间，且 PackTarget.applyAssetChanges/setEngineIndexModuleSource 在 _buildPromise 存在时本就 await 它不会并发改 _modLo，故重入安全。依据 Wave 96 可行性探针：本机 i9-14900HX 32 逻辑核下，池窗口（首单到末单回主 ~7.26s）内 worker 合计 execMs 仅 ~5.5s/人、非执行空隙 ~2.1s/人，其中 ≥30ms 停顿集中于 9 个同步簇（合计 9.35s 跨 worker 等待），65～293ms 的 resPipe 大簇经对齐 cpuprofile 精确归因到主进程 QuickPack 第 1 轮（idleWindowScriptPack 触发，7.19～9.25s）_link 内的 modLo.resolve/stat/lstat 同步长块；让出后每个 libuv 循环 poll 阶段可及时处理 worker 结果并派下一单，消除 worker 集体饿死。设 0/false/off/no 关闭，设 1/true 开启【实测结论（Wave 96 正式 8 对零自动重试交叉 A/B）】在实现 commit 78d1cb0e 编译的同一份 dist 上，OFF 显式 COCOS_PERF_QUICK_PACK_YIELD=0、ON 显式 =1 奇偶交叉（奇数对 OFF→ON、偶数对 ON→OFF）、每次 --timeout-ms 60000、零自动重试。实测 8 对中 5 对正向：readyMs 均值 14,044.0→13,958.9ms（-85.1ms，-0.61%），中位 13,871.5→13,914.0ms，最小 13,592→13,542ms，最大 14,759→14,491ms；配对差（ON-OFF）依次为 -448、+250、+654、-43、-928、+152、-259、-59ms（非负差 +250、+654、+152ms）；首试成功率 OFF 8/8（100%）、ON 8/8（100%），timeout 现场文件 0 个，两侧分布式委派回退 failedFallback 均为 0，每轮 perfSwitches 快照均与显式传入开关一致且无模块缺失错误；平均外部预跑 cpuBusyPct 21.8%、最小可用内存 13,141MB。机制指标前后对比：worker bootMs 均值 2162.7→2218.7ms，engineMs 均值 1207.1→1214.9ms，prescanMs 均值 844.5→891.0ms，首任务平均开始偏移 firstJobAtMeanMs 2168.7→2224.0ms，导入池 spanMs 均值 9890.6→9733.1ms，worker 任务间空隙合计均值 18424→18328.1ms，主进程事件循环 >100ms 停顿累计 loopLag.over100MsSum 均值 1277.2→1113.1ms。结论：虽有均值变化 -0.61%（正向 5/8 对），但未满足「全部配对正向且 ON 最大 < OFF 最小」的区间完全分离标准（OFF 最小 13,592ms，ON 最大 14,491ms，两侧极值区间重叠），按规则 5 判定为墙钟未稳定正向，保持 defaultEnabled: false 留作显式开启溯源，上文早期机制预期以本实测结论为准',
    },
    workerTimingReportOnce: {
        key: 'COCOS_PERF_WORKER_TIMING_REPORT_ONCE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 111 供同 dist A/B；依据主进程 CPU 热力图 idle 占关键路径约 36% 与 worker→main IPC 字节插桩归因）把分布式导入 worker 的运行统计 workerTiming 从「每个任务 result 中回传一份完整快照」改为「全部任务完成后 stopDistributedImport 内一次性通过现有 pool.requestTimings(2000) 发 get-timing 收集 timing-report」。精确归因依据（16 个 worker 实测 v8 序列化字节与主进程 profile）：1) workerTiming（含 byImporter 字典、15 项 slowestExec 数组、lazyDisk 对象）平均每单 ~1.89KB，占全部 worker→main result 序列化字节总量的 38.94%（5.00MB / 12.83MB）；而主进程原先每收到一单只在 timingStats.workers[workerIndex] = result.workerTiming 覆盖旧快照，~2,650 份快照中除最后 8 份外其余全部反序列化后立刻丢弃（约 20 万个临时对象直接进 GC），既烧 parseChannelMessages self（主进程关键路径 ~287ms，早期轮 371ms）又拉长主进程 channel.onread 处理与派下一单的周转；2) 开启后 worker handleJob 不再把 result.workerTiming 挂到每单返回值（worker 本地 workerTiming 计数照常累加，统计口径不变），pool 派发、LPT 分数与顺序、worker 数（8）、maxInFlightPerWorker（1，严格空闲拉取）、任务参数、job.meta/root/depCalls/events、applyTreeToMain 全部保持默认路径不变；3) stopDistributedImport 在 dispose 前调用现有 pool.requestTimings(2000) 一次性按 slot.index 收集全部健康 worker 的最终快照填入 timingStats.workers（worker-entry 对 get-timing 的 timing-report 应答原本就是无条件支持的），最终 [distributed-timing] 日志的 workers/jobs/execMs/byImporter/slowestExec 统计口径保持且比「最后一单覆盖」更完整（0 任务 worker 也能上报），并打印 [worker-timing-once] collected worker timings count=N 供核对；requestTimings 自带超时 console.warn 与 send 异常 console.warn 兜底，不静默吞异常；collect 异常同样 console.warn 后继续原 dispose 流程。设 0/false/off/no 完全恢复每单附带 result.workerTiming 且 stopDistributedImport 不发 requestTimings 的原默认路径',
    },
    stageOneScriptsLongWait: {
        key: 'COCOS_PERF_STAGE_ONE_SCRIPTS_LONG_WAIT',
        defaultEnabled: true,
        description: '（实验开关，默认关，Wave 115 供同 dist A/B）治理两段式场景闸门（launcher.ts startupWithScenePrewarm 的 stageOne）对 scripts（earlyScriptPack 完成回调 onEarlyScriptPackSettled）设置的固定 8,000ms 硬超时引发的「+4.5～7.8s 双峰跳崖」：OFF 保持原 8,000ms 超时不变（scriptsReady 与 remainingBudgetMs 均用 8,000ms）。开启后 scriptsReady 与 gateReady 的 remainingBudgetMs 预算改为 20,000ms（internalReady 原 8,000ms 与所有其他逻辑不动），启动闸门时两侧均打印 [stage-one-gate] scripts budget=N ms 日志供机制核对。机制依据：earlyScriptPack 在全部 preImport 完成并经过 1,500ms 盲等后才启动（maybeStartIdleWindowScriptPackWatch），实测预构建本身耗时 1.1～2.5s，因此 earlyScriptPackSettled 通常在闸门启动后 ~7.1～8.5s 才触发，距离 8,000ms 死线经常只剩 ~0～1s 余量；一旦因微小 IO/CPU 抖动晚于 8s，闸门以 scripts=timeout 放弃提前放行并打印 skip early stage-1 release，导致场景脚本模块加载与执行从与导入池重叠退化为 importP 后串行，readyMs 从 ~10.0s 跳升至实测 14,767 / 17,433 / 17,830ms（Wave 114 干净栈实测 OFF 侧多次复现）。严格非劣安全性：该 stage-1 观察器为 void (async()=>...)() 后台 fire-and-forget 协程，从不阻塞 await importP；原代码在 importP 后照常执行 initScene + releaseOnce 正常放行，且 released/releaseOnce/initScene 均有幂等保护（IIFE 内 released 检查与原逻辑一致）。因此放大预算只是允许「预构建在 8～20s 之间才完成时仍能提前释放重叠执行」；若预构建 <8s 完成则与 OFF 逐字一致；若极端卡死至 20s 未完成，仍按原 scripts=timeout 路径 console.warn 回退到 importP 后正常放行，不会永久悬挂。【Wave 115 正式 8 对同 dist 交叉 A/B 实测结论（初始 defaultEnabled:false 基线 commit 3271d3a3efc418ab0fa52c7e5797c8f490a0de81，延续 Wave 114 的 library/temp/build 产物目录可逆 Defender 实时扫描排除干净条件）：正向 7/8 对，均值 10,970.2→10,570.5ms（-399.8ms，-3.64%），中位 10,886.5→10,331.5ms（-555.0ms），最小 10,325→10,052ms，最大 11,767→11,816ms；首试成功率 16/16（100%）、0 timeout；预算日志核验 OFF 8/8 为 8000ms、ON 8/8 为 20000ms。均值与中位数一致正向、正向对数 7/8，符合规则 5，在独立后续 commit 将 defaultEnabled 翻为 true（不 amend 基线 commit）并同步更新单测默认值断言】。设 0/false/off/no 完全恢复 8,000ms 原超时与日志行为',
    },
    lazyUuidIndexAfterPreStat: {
        key: 'COCOS_PERF_LAZY_UUID_INDEX_AFTER_PRESTAT',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 114 供同 dist A/B）把 lazy-uuid 共享索引构建与 DB preStat 的 MetaManager.prefetch(...,16) 从「同时启动互抢主进程 16 线程 libuv 池」改为「时序串行、先后各自独占 libuv 池」：OFF 时索引在 startDistributedImport（t≈1.74s）立即以 3×64=192 并发启动，与 preStat 16 路 .meta 预读互相排队，结果 preStat 拖到 ~3.7s、索引自身也要到 ~3.9s 才 ready（索引自身花 ~2.1s），两头都慢。开启后 startDistributedImport 只登记索引启动闭包与写盘 Promise（不立即读 .meta），在第一个 DB 的 preStat（_checkAssetsStatSync(preAddFiles)，含 .meta 预读与循环入队）完成并进入 afterPreImport 钩子的瞬间立即触发原封不动的 buildLazyUuidSourceIndex（原 Promise.all 3×64 并发参数不动）与 writeLazyUuidSourceIndexAtomic、notifyWorkersLazyUuidIndex，并打印 [lazy-uuid-index] after-preStat deferred index ready 日志（含 triggerDelayMs 与 buildWriteMs）。设计预期（由 Wave 112 addStat 2,228 个 .meta 预读仅 170ms 与离线 3,217 个 .meta 仅 ~50ms 推得）：preStat 独占 libuv 后从 ~1.7s 缩到 ~0.1～0.2s，随后索引独占 libuv 在 ~0.2s 内完成，使 preImport 派单提前 ~1s 且索引完成时刻早于 worker prescan 尾部（worker 不再等索引）。安全性：幂等单次触发（其余 DB 的 preStat 回调为 no-op）；6s 未收到 preStat 回调的 unref 兜底 timer 自动触发并 console.warn；stopDistributedImport 在 await lazyUuidIndexWritePromise 前先冲刷未触发闭包并清理 timer，保证任何路径下 Promise 不悬挂、临时索引文件清理照旧；构建/写盘失败 console.warn 并通知 path=空串回退（worker 侧原超时与回退逻辑不变）。设 0/false/off/no 完全恢复在 startDistributedImport 立即启动索引的原路径',
    },
    uuidSharedRead: {
        key: 'COCOS_PERF_UUID_SHARED_SCAN',
        defaultEnabled: false,
        description: '同一启动周期共享经文件身份验证的 Meta 读取',
    },
    imageDecodeReuse: {
        key: 'COCOS_PERF_IMAGE_DECODE_REUSE',
        defaultEnabled: false,
        description: '在同一导入任务内复用图片解码结果',
    },
    uuidBatchTrace: {
        key: 'COCOS_PERF_UUID_BATCH_TRACE',
        defaultEnabled: false,
        description: '记录 UUID 批次与读取延迟',
    },
    uuidWindow: {
        key: 'COCOS_PERF_UUID_WINDOW',
        defaultEnabled: false,
        description: '按库滑窗读取 Meta',
    },
    uuidStream: {
        key: 'COCOS_PERF_UUID_STREAM',
        defaultEnabled: false,
        description: '枚举时并行提取 UUID',
    },
    uuidEarlyDb: {
        key: 'COCOS_PERF_UUID_EARLY_DB',
        defaultEnabled: false,
        description: '按库提前发布完成的索引',
    },
    lazyUuidIndexBoundedConcurrency: {
        key: 'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_CONCURRENCY',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 113 供同 dist A/B）治理主进程 buildLazyUuidSourceIndex 在 preStat 窗口以 3×64=192 路并发 fs.promises.readFile 挤满 16 线程 libuv 池、把关键路径上 MetaManager.prefetch(...,16) 从空闲 ~50ms 拖慢到 1.4～1.8s 的问题：开启时 buildLazyUuidSourceIndex 仍保留在主进程构建（与 OFF 同时启动、同一 notifyWorkersLazyUuidIndex 通知协议，不走 Wave 112 拖慢 worker prescan 的 worker-0 卸载），但把全部 DB 的 .meta readFile 收敛到一个全局共享并发上限 8 的游标池（最多 8 路在途 readFile，而非每 DB 64 路），读取结果先按输入顺序存入定长数组再顺序回填去重（确定性顺序、不受 IO 完成先后影响），fast-glob 参数、extractRootUuidFromMetaText 正则与失败 console.warn 跳过语义与 OFF 完全一致，并打印 [lazy-uuid-index] bounded-concurrency (cap=8) index built in N ms 标记日志。依据（Wave 113 同钟探针实测）：1) 主进程 pre-MCP idle 约 3.73～3.91s 中 82～87% 与 8 个 worker >80% 忙重叠（主进程只是活少而非互相等待，纯双闲仅 ~0.38～0.62s）；2) 首个池任务在 t≈3.8～3.9s 才派发，preStat 的 metaPrefetch16（877 个 .meta）耗时 1,764ms，而同窗口 statPrefetch64 仅 82ms、过了 lazy-uuid-index 洪峰后的 addStat metaPrefetch16（2,228 个 .meta）仅 170ms——证明瓶颈是索引 192 路并发挤占主进程 16 线程 libuv FIFO 队列而非磁盘上限；3) 索引需早于 worker prescan 尾部（t≈3.7s）完成，8 路并发足以在低争用下及时完成而不拖慢 worker boot/prescan。设 0/false/off/no 完全恢复主进程 Promise.all 各 DB 64 路并发批读原路径。【Wave 113 正式 8 对 A/B 实测结论（commit b75ec0f0）：3/8 对正向，均值 12,226.9→12,422.0ms（+1.60% 变慢），中位 12,055.5→12,278.0ms，首试 16/16，0 超时；firstDispatchAtMs 虽提前 56ms，但全局 cap 8 使索引自身构建均值达 2,546.6ms（完成晚于 worker prescan），worker prescanMean 从 257.8 升至 661.6ms（+404ms）、bootMean +413ms，按规则 5 保持默认关】',
        // 默认关：供同 dist 显式 =0 / =1 交叉 A/B 判定，规则 5 达标后再独立 commit 翻默认。
    },
    lazyUuidIndexBoundedIo: {
        key: 'COCOS_PERF_LAZY_UUID_INDEX_BOUNDED_IO',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 112 供同 dist A/B）把共享 lazy-uuid 索引（uuid→source）的构建从主进程卸载到已 fork 的 worker 0 进程内（worker 0 自身 16 线程 libuv 池、按 DB 顺序每批 16 并发异步 fs.promises.readFile，随 worker 0 boot 并行推进），主进程既不读 .meta 也不占用主进程 libuv 线程池、不冻结主线程事件循环；worker 0 写完临时 JSON 后经控制消息 lazy-uuid-index-built 回传主进程，主进程复用现有 notifyWorkersLazyUuidIndex 协议把路径转发给全部 8 个 worker（worker 端 loadLazyUuidSourceIndex 与 LazyDiskUuidMap 消费逻辑零改动，worker 原本在 prescanDbIndex 内等待该通知，16 线程有界批量在 worker 0 内 ~百毫秒级完成早于 worker 自身 initEngine 完成时间，不与 worker boot 冲突），临时索引文件清理沿用 stopDistributedImport 原逻辑。超时 12s 或 worker 构建失败均有 console.warn 并通知 path=空串回退（worker 侧原 15s 超时与警告兜底不变）。设计归因：前段 DB 插桩实测主进程 MetaManager.prefetch（3 DB × 16=48 并发 async readFile）在 t0≈2.28～4.07s 耗时 1.4～1.8s 读 .meta，而主进程 lazy-uuid-index 原构建用 Promise.all 对 3 DB 并行跑各自 64 一批 readFile（理论 3×64=192 并发）挤爆主进程 16 线程 libuv 池（readFile 在途峰值实测 186）；两版中间原型（主进程 readFileSync + 每 128 文件 setImmediate 让出 commit c4683513、纯 readFileSync 一次性主线程同步读 commit 0b1c0b61）经实测前者索引耗时 4.57s、后者纯 syncIoMs 2.76～3.99s 冻结主线程，均已中止 A/B 并保留现场在报告附录披露；本版改为完全移出主进程与主进程 libuv 池的 worker 0 卸载构建；OFF 走原主进程路径，不调用 sendControlToSlot、不设置 onLazyUuidIndexBuilt 回调。【Wave 112 正式 8 对 A/B 实测结论（commit edfcb32d）：1/8 对正向，均值 11,860.6→12,005.4ms（+1.22% 变慢），中位 +112ms，首试 16/16，0 超时，0 索引缺失告警；主进程首次派单 firstDispatchAtMs 虽提前 107.6ms，但 worker 0 内串行索引构建 workerBuildMs 均值 1,781.5ms 拖慢全体 worker 等索引通知，prescanMean +334ms、bootMean +325ms，故按规则 5 保持默认关】。设 0/false/off/no 完全恢复原主进程 Promise.all 3×64 并发异步批读路径',
    },
    fsStatWrapperFastPath: {
        key: 'COCOS_PERF_FS_STAT_WRAPPER_FAST_PATH',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 117 供同 dist A/B；按 fs-cross-domain-ideas.html F4 方案）bundle runtime.cjs 全局 fs.statSync / fs.existsSync 包装的零分配短路：原包装 mapFfprobePath 每次调用都对路径执行 split(\\).join(/).toLowerCase() 三次字符串分配，且 statSync 包装用 ...rest 每次分配数组；本机微基准实测包装使 statSync 正命中从 5,538ns 涨到 6,709ns（+21%）。开启后 statSync 包装改为固定 (p, opt) 形参并对非候选路径（非字符串、长度 <20 或不含任意大小写 ffprobe 子串——原映射条件 /@ffprobe-installer/ 长 20 字符必含小写 ffprobe，非候选绝无可能命中映射）零分配直接透传 origStat，existsSync 负向分支同样先经廉价候选判断再决定是否调 mapFfprobePath，ffprobe 映射与 .wasm/.node 映射逻辑、调用顺序与参数透传完全一致，并在安装时打印一次 [fs-stat-wrapper-fastpath] active 日志供核对。设 0/false/off/no 恢复安装原包装函数（OFF 代码逐字保留原路径）',
    },
    vooyaMetaFs: {
        key: 'COCOS_PERF_VOOYA_META_FS',
        defaultEnabled: true,
        description: '（Wave 119 实测支持后默认开启；按用户对 @rush-fs/core 及继任者 @vooya/fs 的评估落地，仅使用原生批量/异步接口）使用入库在 static/native/vooya-fs.win32-x64-msvc.node（@vooya/fs@0.1.2 MIT 原生预编译 NAPI 绑定，LICENSE 同目录入库）加速批量 .meta 读取：1) MetaManager.prefetch 游标池 worker 数、cursor 领取与 strings[i] 下标回填顺序完全不变，仅把单文件 fsPromises.readFile(p, utf8) 换为原生 readFile(p, {encoding:utf8})（读回 utf8 字符串与 Node 逐字节一致，applyContent 顺序与结果完全不变）；读取失败时把原生 GenericFailure 且消息含 ENOENT:/ENOTDIR:/EACCES:/EPERM: 前缀的错误规范化为对应 error.code 后原样抛出（不吞异常），保持原 catch 的 ENOENT 计数与非 ENOENT warn 分类一致；2) buildLazyUuidSourceIndex 默认分支中列 .meta 由 fast-glob 换为原生异步 native.glob(**/*.meta, {cwd, concurrency:8}, true) 并在 JS 按路径段严格剔除点开头条目与 node_modules（对齐 dot:false 与 ignore **/node_modules/**），再按相同 BATCH=64 批与 !(uuid in map) 去重规则读取建 uuid→source 映射；其余批次分支与单文件 stat/exists 路径完全不动。原生绑定仅加载 win32-x64 版本，非 win32-x64 平台或所有候选路径加载失败均打 console.error 日志并回退原 Node fs 实现；首次成功加载打印一次 [vooya-meta-fs] native binding loaded 日志供 A/B 核对。设 0/false/off/no 完全不加载原生模块、100% 走原 fsPromises.readFile 与 fast-glob 路径；【Wave 119 正式 8 对同 dist 交叉 A/B 实测结论（初始 defaultEnabled:false 基线 commit 7451c524b9fb0e8ec9a92e5d45b9758abd709f6c，延续 library/temp/build 产物目录 Defender 实时扫描排除并停闭后台干扰进程 Wu.exe/magpie.exe，两侧同环境交叉）：正向 7/8 对，均值 9,934.4→9,688.1ms（-246.2ms，-2.48%），中位 9,959.5→9,672.5ms（-287.0ms），最小 9,713→9,549ms，最大 10,091→9,822ms；首试成功 16/16；ON 轮原生绑定加载标记 100% 覆盖、回退日志 0 条、OFF 轮 0 条标记，两侧 failedFallback 均为 0。均值与中位数一致正向，符合规则 5，在独立后续 commit 将 perf-switches.ts 与 VOOYA_META_FS_DEFAULT 一并翻为 true（不 amend 基线 commit）并同步更新单测默认值断言】',
    },
    fsDirEntryCache: {
        key: 'COCOS_PERF_FS_DIR_ENTRY_CACHE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 118 供同 dist A/B；按 fs-cross-domain-ideas.html F2 方案）library 与 temp 两位十六进制桶目录的条目 Set 正/负缓存：作用域严格限定在已注册 options.library 与 options.temp 根下形如 <root>/<2位hex>/<name> 的直接子项（绝不缓存桶内更深路径，也不缓存桶目录本身、非 hex 目录或 .assets 等点文件），首次访问某桶目录只做一次 readdirSync 把全部条目名（Windows 小写归一）存入内存 Set，之后 fsExistsSyncStatPath 对该桶直接子项的存在性查询直接查 Set（正命中与负扑空均零 syscall，替代 Asset.reset() 的 this.temp 检查与 deleteFromLibrary 检查等海量 statSync）。缓存一致性维护：1) 同一资产 UUID（及 uuid@subId 命名空间）在单个冷启动内只由导入该资产树的同一个进程创建/删除，跨 worker 进程在公共桶内其它 UUID 条目互不干扰；2) 本进程所有 filesystem 封装写/删/改名/拷贝（fsWriteFile/fsCreateDirectory/fsDelete/fsRename/fsCopy）成功后同步增删桶 Set（并向上同步已缓存祖先桶、删除时清理子树缓存）；3) Asset.reset() 内 fs-extra removeSync(this.temp) 后立即调 noteFsDirEntryCacheRemoved；4) 不经 filesystem 封装直接 ensureDir/outputFile 创建 asset.temp 的 4 处已知代码点（erp-texture-cube、image-mics 三处 ensureDirSync、gltf/mesh、gltf/image EXR outputFile）显式调用 noteFsDirEntryCacheCreated 登记。未命中作用域或 readdir 非 ENOENT 异常均 console.warn（非 ENOENT）并回退原 statSync syscall。stopDistributedImport 在开关开启时打印一次主进程 [fs-dir-entry-cache] stats JSON 供 A/B 核对 lookups>0。设 0/false/off/no 完全走原 statSync({throwIfNoEntry:false}) 路径',
    },
    sharedDirTreeSnapshot: {
        key: 'COCOS_PERF_SHARED_DIR_TREE_SNAPSHOT',
        defaultEnabled: true,
        description: '（Wave 120 实测支持后默认开启；按 fs-cross-domain-ideas.html F1 共享一次目录树快照方案落地）在 AssetDBManager.start() 同一同步执行栈内，collectScriptCandidateUrls、collectLargeFbxFiles、collectSmallFbxFiles 共享按 rootDir（path.resolve）缓存的一次不剪枝 DFS 扁平目录项快照（readdirSync withFileTypes:true）：每个节点记录 isDir/isFile 与 scriptExcluded（自身或祖先目录为点开头/node_modules，或文件自身点开头，与原脚本剪枝条件数学等价），FBX 大小收集器共享一次 statSync size（失败记 size=0 与错误消息，由各收集器按原 warn 前缀打印并按各自阈值过滤），排序保持 (b.size - a.size) || (a.index - b.index) 的严格 DFS 序号 tie-break，脚本 URL 仍走 Set + sort 且 pathToFileURL(full) 字符串与原 join 路径逐字一致；缓存仅存活于当前同步 tick，queueMicrotask 立即清空，跨任何 await/事件后自动重读磁盘，稳态零额外驻留内存。设 0/false/off/no 100% 走原三次独立 walk 路径；【Wave 120 正式 8 对同 dist 交叉 A/B 实测结论（初始 defaultEnabled:false 基线 commit 9dd7554c15e853a9ab45883d22c0a10e85f1a63d，延续 library/temp/build 产物目录 Defender 实时扫描排除并停闭后台干扰进程 Wu.exe/magpie.exe，两侧同环境交叉）：正向 7/8 对，均值 9,769.1→9,629.2ms（-139.9ms，-1.43%），中位 9,724.5→9,631.5ms（-93.0ms），最小 9,496→9,461ms，最大 10,221→9,929ms；首试成功 16/16；ON 轮共享快照构建日志 100% 覆盖、OFF 轮 0 条日志，两侧 scriptsTimeout 与 failedFallback 均为 0。均值与中位数一致正向，符合规则 5，在独立后续 commit 将 perf-switches.ts 的 defaultEnabled 翻为 true（不 amend 基线 commit）并同步更新单测默认值断言】',
    },
    scriptPrebuildFastSettle: {
        key: 'COCOS_PERF_SCRIPT_PREBUILD_FAST_SETTLE',
        defaultEnabled: true,
        description: '（Wave 122 实测支持后默认开启；设 0 恢复 1500ms 沉降）fastDistributedImport 下 early script pack 预构建的 preImport 沉降等待从硬编码 1500ms 缩短为 250ms：当前所有 DB 的 afterPreImport 完成时刻约距 stage-one 起点 3.6s，但 maybeStartIdleWindowScriptPackWatch 在 fast 分支固定再等 1500ms 才 startEarlyScriptPackOnce（实测脚本预构建本身约 819ms），导致 onEarlyScriptPackSettled 拖到 stage-one 起算约 5.94s 才触发，sceneTwoStageGate 的 stage-1 场景第一闸门放行也跟着等到 5.94s；场景在第一闸门放行后立即执行 queryInternalAssetList/Rpc.startup/initLocalI18n 与 cc.game.init（约 500 个脚本 chunk 加载编译，约 1.0～1.2s），随后停在第二闸门 beforeGameRunGate 等 importP 完成。缩短沉降为 250ms 让脚本预构建与第一闸门放行提前约 1.25s，使场景 cc.game.init 脚本加载编译更充分地与后半段资产导入重叠完成，减少 importP 完成后场景仍在 cc.game.init/尚未到达第二闸门的串行尾段。安全边界完全不变：afterStartDB 仍执行权威增量确认 syncScriptsToPacker(false)，场景第二闸门仍在 importP 完成后由 releaseGameRunGate 放行，cc.game.run 与依赖 effect/资产的场景服务初始化时点不变，sceneTwoStageGate 关闭时不走 stage-1 也仅影响预构建开始时机。开启时打 [script-prebuild-fast-settle] 日志供 A/B 机制核对；设 0/false/off/no 恢复 1500ms 沉降与逐字原日志；【Wave 122 正式 8 对同 dist 交叉 A/B 实测结论（初始 defaultEnabled:false 基线 commit 6d2d59f0e4763f9d0fa4d7fd4e5bdf955dafe4ff，延续 library/temp/build 产物目录 Defender 实时扫描排除并停闭后台干扰进程 Wu.exe/magpie.exe，两侧同环境交叉）：正向 6/8 对，均值 9,240.9→9,118.9ms（-122.0ms，-1.32%），中位 9,211.5→9,105.0ms（-106.5ms），最小 9,074→8,955ms，最大 9,562→9,329ms；首试成功 16/16；stage-1 场景第一闸门放行均值 5,933.9→4,698.5ms（提前 1,235.4ms），skip early stage-1 release 两侧均为 0，failedFallback 均为 0。均值与中位数一致正向，符合规则 5，在独立后续 commit 将 perf-switches.ts 的 defaultEnabled 翻为 true（不 amend 基线 commit）并同步更新单测默认值断言】',
    },
    engineBundleCodeCache: {
        key: 'COCOS_PERF_ENGINE_BUNDLE_CODE_CACHE',
        defaultEnabled: false,
        description: '（实验开关，默认关，Wave 123 供同 dist A/B）为引擎 13.6MB SystemJS bundle（packages/engine/bin/.cache/dev-cli/editor/bundled/index.js，由引擎 loader.js wrapExecute 经 new Function("System", source) 现场编译）提供基于 vm.Script cachedData 的跨进程 V8 字节码缓存：开关开启时，在 EngineManager.initEngine 的 await preload(...) 窗口内临时用 Proxy 包装 globalThis.Function，仅精确拦截参数恰好为 2 个且第 1 参严格等于 "System"、第 2 参字符串长度 ≥5MB 的调用，其它一切 Function 调用（含 new/直接调用/原型）100% 通过 Reflect 原生透传。命中拦截后用 (function anonymous(System) { <原 body 逐字内容> }) 构造源码，按 sourcePath + stat size + mtimeMs + process.version 的 sha256 作为缓存键读写 os.tmpdir()/cocos-cli-engine-bundle-code-cache/<key>.bin（多进程安全：写 pid 临时文件后 rename 原子替换）：缓存命中且 cachedDataRejected=false 时以 vm.Script 编译并 runInThisContext 返回等价全局函数对象（实测全新 Node 进程编译耗时从均值 97.4ms 降至含读盘总耗时 7.0ms）；缓存未命中时正常编译并以 produceCachedData 生成字节码原子写盘供后续 worker/scene/下次冷启动复用；若 cachedDataRejected=true 或读写/编译异常均 console.warn 并回退原生 new Function 路径（不吞异常、不阻断启动）。proxy 在 preload Promise 结束后于 finally 中立即恢复原 globalThis.Function 引用。预期收益：冷启动时主进程先生成缓存后，随后加载引擎的 8 个分布式 worker 与场景进程直接命中共享磁盘字节码（每个进程省约 90ms 引擎 bundle 编译 CPU，降低 worker boot 争抢与引擎加载延迟）；跨轮缓存已热时主进程自身亦省去首次编译。不修改引擎文件、不修改导入参数与序列化逻辑。设 0/false/off/no 完全不包装 Function、100% 走原引擎 new Function 加载',
    },
} as const satisfies Record<string, PerfSwitchDescriptor>;

export type PerfSwitchName = keyof typeof PERF_SWITCH_DEFINITIONS;

const FALSY_VALUES = new Set(['0', 'false', 'off', 'no']);
let cachedSwitchValues: Record<string, boolean> | null = null;

export function refreshPerfSwitchCache(): void {
    cachedSwitchValues = null;
}

export function isPerfSwitchEnabled(name: PerfSwitchName): boolean {
    if (!cachedSwitchValues) {
        const values: Record<string, boolean> = {};
        for (const key of Object.keys(PERF_SWITCH_DEFINITIONS) as PerfSwitchName[]) {
            const def = PERF_SWITCH_DEFINITIONS[key];
            const raw = process.env[def.key];
            values[key] = (raw === undefined || raw === '') ? def.defaultEnabled : !FALSY_VALUES.has(raw.trim().toLowerCase());
        }
        cachedSwitchValues = values;
    }
    return cachedSwitchValues[name];
}

export function getPerfSwitchSnapshot(): Record<string, boolean> {
    const snapshot: Record<string, boolean> = {};
    for (const name of Object.keys(PERF_SWITCH_DEFINITIONS) as PerfSwitchName[]) {
        snapshot[PERF_SWITCH_DEFINITIONS[name].key] = isPerfSwitchEnabled(name);
    }
    return snapshot;
}
