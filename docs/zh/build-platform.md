# Cocos CLI 构建平台适配包开发指南

Cocos CLI 支持通过插件包的形式扩展构建平台。开发者可以开发自定义的平台适配包，将其放置在 `packages/platforms` 目录下，CLI 会自动扫描并加载。

## 1. 基础结构

一个标准的平台适配包应包含 `package.json` 文件，并在其中声明 `contributes.builder` 字段。之所以使用 `contributes` 而不是之前 Cocos Creator 使用的 `contribution`，主要是因为 `contributes` 是 VSCode 的扩展机制字段，后续这个字段将可能继续在编辑器扩展内使用。

**目录结构示例:**

```text
[platform]/
├── package.json    # 插件描述文件，包含注册信息
├── adapter/        # 适配器源码（可选，不随 CLI 发布）
├── i18n/           # 多语言文件（可选）
├── dist/           # 编译后的输出目录
│   ├── adapter/    # 构建钩子需要的适配器产物（可选）
│   ├── config.js   # 构建配置
│   └── hooks.js    # 构建钩子
├── src/            # 源码目录
│   ├── config.ts
│   └── hooks.ts
└── static/         # 静态资源模板（可选，按照 hooks 实际需求准备）
```

如果钩子需要适配器，请在插件构建时将运行文件输出到 `dist/adapter/`。在 `dist/hooks.js` 中使用 `path.join(__dirname, 'adapter', 文件名)` 访问这些文件。CLI 发布包不包含插件根目录下的 `adapter/` 源码。

**package.json 配置:**

```json5
{
    "name": "[platform]",
    "version": "1.0.0",
    "contributes": {
        "builder": {
            "register": true,              // 必须为 true，标识这是一个平台注册插件
            "platform": "[platform]",      // 平台标识符，需全局唯一
            "config": "./dist/config",     // 指向构建配置模块 (CommonJS)
            "hooks": "./dist/hooks"        // 指向构建钩子模块 (CommonJS)
        }
    }
}
```

## 2. 构建配置 (Config)

`config` 模块用于定义平台特有的构建选项、校验规则以及通用选项的覆盖。它需要默认导出 (`export default`) 一个符合 `IPlatformBuildPluginConfig` 接口的对象。

**示例 (`src/config.ts`):**

```typescript
import { IPlatformBuildPluginConfig } from '@cocos/cocos-cli-types/builder';

const config: IPlatformBuildPluginConfig = {
    displayName: '[Platform Name]', // 构建面板显示的名称
    platformType: 'HTML5',       // 平台宏类型 (HTML5, WINDOWS 等)，用于引擎的宏剔除等

    // 平台特有的构建选项，配置规则与 JSON Schema 的定义规则一致
    options: {
        orientation: {
            label: '屏幕方向',
            default: 'auto',
            type: 'enum',
            items: ['auto', 'landscape', 'portrait'],
        },
        appid: {
            label: 'AppID',
            default: '',
            type: 'string',
        }
    },

    // 覆盖通用构建选项的默认值
    commonOptions: {
        polyfills: {
            default: {
                asyncFunctions: true,
            },
        },
    },
    
    // 纹理压缩配置，用于配置默认支持的格式列表，这样在构建时会自动剔除不支持的格式
    textureCompressConfig: {
        platformType: 'mini-game',
        support: {
            rgb: ['etc2_rgb', 'astc_4x4'],
            rgba: ['etc2_rgba', 'astc_4x4'],
        },
    },
};

export default config;
```

### 关键字段说明

* **displayName**: 在构建面板中显示的平台名称。
* **platformType**: 平台的宏定义，必填项，用于脚本、引擎编译过程的宏剔除等
* **options**: 定义该平台独有的构建参数，支持 `type` (string, boolean, number, enum, array, object), `default`, `label`, `description`, `verifyRules` 等属性。
* **commonOptions**: 用于修改或覆盖构建通用构建选项（如 `outputName`, `mainBundleCompressionType` 等）的默认值或隐藏一些不支持的选项。

## 3. 构建钩子 (Hooks)

`hooks` 模块导出一系列生命周期函数，用于介入构建流程的各个阶段。

**支持的钩子函数:**

| 钩子名称 | 说明 |
| :--- | :--- |
| `onBeforeInit` | 构建初始化之前，可用于修改初始构建参数 |
| `onAfterInit` | 构建初始化之后，参数已准备就绪，可用于修改一些初始化后生成的内置参数，比如 `buildEngineParam` 等 |
| `onBeforeBundleInit` | Bundle 构建初始化前，独立构建 Bundle 和常规构建都会触发此流程 |
| `onAfterBundleInit` | Bundle 构建初始化后 |
| `onBeforeBuildAssets` | 资源构建之前 |
| `onAfterBuildAssets` | 资源构建之后 |
| `onBeforeCompressSettings` | 压缩配置准备之前，可用于修改 `result.settings` |
| `onAfterCompressSettings` | 压缩配置准备之后 |
| `onBeforeCopyBuildTemplate` | 拷贝构建模板之前，常用于生成平台特定的模板文件 (如 `index.html`, `game.js`) |
| `onAfterCopyBuildTemplate` | 拷贝构建模板之后 |
| `onAfterBuild` | 构建流程结束，可用于生成配置文件 (如 `project.config.json`) 或处理最终输出 |
| `onError` | 构建出错时触发 |
| `run` | (可选) 实现 `run` 命令的逻辑，用于运行构建后的项目 |

> 注意：不同时期的钩子函数中得到的入参具体数据内容有所不同，接口定义并无法准确描述所有可能的入参情况，例如在 `onBeforeInit` 之前一些内置参数尚未生成，无法访问到。请根据实际需求选择合适的钩子函数进行修改，更多的流程细则可以参考源码实现 [`src/core/builder/worker/builder/index.ts`](../../src/core/builder/worker/builder/index.ts)。请尽量使用修改构建参数、调用公开方法的方式，来影响构建结果方式而不是直接去操作文件，除非确实无法满足满足，以避免版本升级后无法通过定义提示得到正确的更新提示。

**Hooks 生命周期流程图:**

```mermaid
graph TD
    Start(开始构建) --> onBeforeInit
    onBeforeInit --> Init[初始化构建参数]
    Init --> onAfterInit
    onAfterInit --> onBeforeBundleInit
    onBeforeBundleInit --> BundleInit[Bundle 初始化]
    BundleInit --> onAfterBundleInit
    onAfterBundleInit --> onBeforeBuildAssets
    onBeforeBuildAssets --> BuildAssets[构建资源]
    BuildAssets --> onAfterBuildAssets
    onAfterBuildAssets --> onBeforeCompressSettings
    onBeforeCompressSettings --> CompressSettings[生成 Settings]
    CompressSettings --> onAfterCompressSettings
    onAfterCompressSettings --> onBeforeCopyBuildTemplate
    onBeforeCopyBuildTemplate --> CopyTemplate[拷贝/生成模板文件]
    CopyTemplate --> onAfterCopyBuildTemplate
    onAfterCopyBuildTemplate --> onAfterBuild
    onAfterBuild --> End(构建完成)

    subgraph ErrorHandling [错误处理]
        onError
    end
```

**示例 (`src/hooks.ts`):**

```typescript
import { IInterBuildTaskOption, InternalBuildResult, BuilderCache, IBuilder } from '@cocos/cocos-cli-types/builder';
import { join } from 'path';
import { outputFileSync } from 'fs-extra';

export async function onAfterInit(options: IInterBuildTaskOption, result: InternalBuildResult, cache: BuilderCache) {
    // 修改引擎构建参数
    options.buildEngineParam.split = false;
}

export async function onAfterBuild(this: IBuilder, options: IInterBuildTaskOption, result: InternalBuildResult) {
    // 生成平台配置文件
    const configPath = join(result.paths.dir, 'config.json');
    outputFileSync(configPath, JSON.stringify({
        appid: options.packages['my-platform'].appid
    }));
    
    console.log('Build success!');
}
```

## 嵌入宿主：显式注册平台与构建插件

独立 CLI 继续通过 `init(platforms?)` 发现自带平台和原有插件入口。已有 MCP 构建及阶段调度行为不变。

编辑器等宿主自行发现插件时，先调用 `init({ discovery: 'external' })` 初始化服务，再逐项调用 `register(input)`。外部发现模式不会扫描或补回默认平台；空清单表示不注册任何平台。宿主先准备配置对象、翻译数据和钩子模块的绝对路径，CLI 不读取该输入对应的 manifest 或约定语言目录。

```ts
await builder.init({ discovery: 'external' });
await builder.register({
    kind: 'platform', platform: 'partner-web', extensionId: 'vendor.platforms',
    root: pluginRoot, config: preparedPlatformConfig, hooks: platformHooksPath,
});
await builder.register({
    kind: 'plugin', platform: 'partner-web', extensionId: 'vendor.stamp',
    root: stampRoot, config: preparedPluginConfig,
});
```

`config` 使用 CLI 现有配置类型，可保留校验函数。`hooks` 指向 worker 可加载的模块，名称、参数及调用方式沿用原约定；纯参数贡献可省略 hooks，纯钩子贡献可省略 config。平台字段归属 `packages[platform]`，附加字段归属 `packages[extensionId]`，含点号的扩展 ID 不会拆成多层对象。

可选 `translations` 按语言提供翻译对象，由注册器挂到对应参数包命名空间。平台注册冲突、参数槽冲突及未注册的平台引用会拒绝当前注册；并发注册按顺序处理。输入复制后使用，不修改调用方的配置对象。注册期间应由宿主暂停新任务；注册失败后宿主不应发布 ready，应重建执行宿主后重新注册完整清单。

此接口不负责模板展开、平台选择、UI、持久化或构建任务编排，这些由宿主处理。

### 自带平台的双入口

自带 Web 和原生平台保留 `contributes.builder`，继续服务独立 CLI。PinK 另读 `pinkBuildPlatforms`，其 config 入口由内部打包适配器提供 schema 和翻译资源。两条入口复用同一执行配置及 hooks，不改生命周期钩子的名称、参数或 `this`。

适配器保留不显示在表单中的执行字段和默认值，并递归保留显示字段的校验元数据。Android、Google Play、HarmonyOS Next 在 pinkBuildPlatforms 的 editorHooks 中指定模块，直接导出 preBuildHook，由 PinK 扩展宿主加载。CLI 生命周期 hooks 及其调用约定不变，独立 CLI 不加载编辑器钩子模块。

这些声明需配合新的 PinK 注册实现使用。独立平台仓库迁移和实际项目构建仍在联调中，因此本次提交保持草稿。

### 资源处理器与任务生命周期

`builder.registrationVersion` 为 `2`。注册项可在 `hooks` 之外提供 `assetHandlers` 模块的绝对路径；纯处理器插件可省略 `config` 和 `hooks`。模块导出 `compressTextures(tasks)`，只从数组中移除已处理完成的任务，剩余任务由后续处理器和默认压缩器继续处理。处理器按注册的平台隔离；显式注册的处理器抛错会使构建失败，旧处理器的错误处理方式不变。没有未缓存的压缩任务时不会调用处理器。

每次普通构建、独立 Bundle 构建或已支持的阶段任务开始前，调用模块实际导出的 `load()`；收尾时按相反顺序调用 `unload()`。同一任务中的相同模块路径只加载一次。这两个函数不接收参数，内部钩子的 `this` 仍绑定当前任务。失败时按原有钩子参数通知一次 `onError`，错误通知或清理过程的异常不会覆盖原始失败。预览任务跳过这些调用。公开生命周期钩子仍使用 `throwError = true` 表达抛错必须中断任务。
