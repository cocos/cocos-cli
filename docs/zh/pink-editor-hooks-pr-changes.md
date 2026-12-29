# PinK 编辑器构建钩子迁移 PR 修改清单

## 2026-12-29：PR 1101 首次构建与独立 Make 修正

核对 `tangkaikk/cocos-pal-wechat` 最新 `main`（`4fe2edc`）后，微信仍通过 `src/editor-hooks.ts` 直接导出 `preStageHook`，在阶段执行前读取开发者工具路径。原生平台还需要覆盖首次 Build，因此八个原生平台入口同时导出 `preBuildHook` 和 `preStageHook`，共用同一个解析函数，不依赖宿主把首次 Build 当作独立阶段调用。

自动注入的路径通过平台包内的 `__resolvedProgramPaths` 保存上次解析值。再次执行时，仍等于该记录的路径重新读取全局设置；与记录不同的非空路径保留为显式覆盖。自动派生的 `javaPath` 随 JDK 更新；清空全局设置也会清除旧自动值。宿主合并钩子补丁和保存构建选项时，应保留该记录。

历史构建产物没有来源记录，无法可靠区分手工路径和旧默认值，因此保留为显式覆盖。需要让旧任务重新跟随全局设置时，清空对应任务中的工具路径并重新 Build，生成带来源记录的新配置。显式指定与上次自动值完全相同的路径也无法仅凭值区分；固定这类路径时需同时移除对应来源记录。

独立 Make 将本次工具路径覆盖到实际传给原生工具的 `cocosParams` / `platformParams`，保留其他历史构建参数。Android（含 Huawei AGC）、Google Play 和 HarmonyOS Next 在 Make 前同步对应 `local.properties`；Android 系列还刷新 NDK 路径和版本，保留无关工程属性。

验证：`node --test workflow/test/platform-editor-hooks.test.cjs`、主工程 TypeScript 检查。尚未在真实 PinK 宿主及完整原生工具链上执行打包验收。

核对日期：2026-12-10。本文记录三个 PR 在本次核对时的远端版本，三者均未合并。

共同变化是将编辑器钩子直接声明为 `editorHooks`，替换此前的独立 `pinkBuildHooks` 和 `activate()` 返回 `buildHooks` 的方式。构建执行侧的 `hooks` 与编辑器侧的 `editorHooks` 保持不同职责。

| PR | 核对时的 HEAD | 修改范围 |
| --- | --- | --- |
| [cocos-pal-wechat #18](https://github.com/cocos/cocos-pal-wechat/pull/18) | `5576593296f62d2dff737763ce9f0ce45a9c8f24` | 微信平台迁移，23 个文件 |
| [cocos-cli #1098](https://github.com/cocos/cocos-cli/pull/1098) | `1824f47428a7aa636fe191294007c7eb0b545b5b` | 三个内置平台编辑器入口调整，10 个文件 |
| [PinK-Docs #46](https://github.com/SUD-GLOBAL/PinK-Docs/pull/46) | `ac1d1e7840e87763b281dfd4356da851be67dcc1` | 插件开发规范与示例更新，11 个文件 |

## 微信平台 PR 18

来源：[PR 文件差异](https://github.com/cocos/cocos-pal-wechat/pull/18/files)。

| 文件或范围 | 修改内容及作用 |
| --- | --- |
| `package.json` | 保留独立 CLI 的 `contributes.builder`；新增 `pinkBuildPlatforms`，集中声明 `config`、`hooks`、`editorHooks`；新增 `publisher` 和 `engines.vscode`。 |
| `src/pink-config.ts` | 新增 PinK 配置入口，显式声明方向、APPID、开放数据域模板、WASM 分包、分离引擎、高性能模式六个字段；复用 CLI 默认值和校验函数，导出 CLI 翻译资源。 |
| `src/editor-hooks.ts` | 直接导出 `preStageHook`。每次阶段执行前读取 `programManager.wechatDevTools`，补充 `packages.wechatgame.wechatToolsPath`；保留显式路径，返回补丁而不修改输入。 |
| `package.json` 的工具配置 | 标题、提示改用多语言引用；文件选择器增加 `bat`、`exe` 和全部文件过滤项。原有全局工具路径设置继续保留。 |
| `src/view/build-config.tsx`、`src/view/build-config-host.ts` | 删除平台自带 React 页面及旧页面宿主。微信专用页面由配套 Builder 提供。 |
| `scripts/build-view.js`、`tsconfig.view.json`、`types/pink-host.d.ts`、`types/pink-ui-kit.d.ts` | 删除旧视图构建和类型支持；移除 React、React 类型和 esbuild 直接依赖。 |
| `scripts/build-nls.js`、`.gitignore` | 从 `i18n` 生成 `package.nls.json` 和 `package.nls.zh.json`，生成文件加入 Git 忽略，不再生成 `package.nls.zh-cn.json`。 |
| `package.json`、`scripts/watch.js` | 构建、监听启动、注册测试和打包流程生成 NLS；新增 `build:nls`、`test:registration`、`pretest:registration`、`prepack`。 |
| `scripts/adapter-release.js` | 发布检查确认两份 NLS 文件进入 npm 发布包。 |
| `scripts/registration.test.cjs` | 覆盖入口声明、Schema 默认值与枚举、校验函数、多语言和编辑器阶段钩子。 |
| `i18n/en.js`、`i18n/zh.js` | 补充文案。 |
| `src/hooks.ts`、`src/type.ts` | 更新编辑器工具路径注入相关说明，构建生命周期钩子的名称、参数和 `this` 约定保持不变。 |
| `docs/migrate-platform-plugin.md`、`docs/pink-build-view.md`、`readme.md` | 更新平台注册、共享 Builder 页面和迁移说明。 |
| `package-lock.json`、`tsconfig.json` | 同步包元数据及编译配置。 |

最新声明形式：

```json
{
  "contributes": {
    "pinkBuildPlatforms": [{
      "platform": "wechatgame",
      "config": "./dist/pink-config.js",
      "hooks": "./dist/hooks.js",
      "editorHooks": "./dist/editor-hooks.js"
    }]
  }
}
```

相比之前查看的 PR 中间版本，当前版本已经移除独立 `pinkBuildHooks` 和 `main: "./dist/editor.js"`，不再通过 `activate()` 返回钩子。中文 NLS 也从两份合并为一份。旧版本的字段说明不能继续作为最新接入规范。

PR 描述记录了 TypeScript 编译、5 项注册测试及发布检查通过；真实 PinK 窗口的完整微信构建、开发者工具启动和页面交互仍需配套版本联调。

## CLI PR 1098

来源：[PR 文件差异](https://github.com/cocos/cocos-cli/pull/1098/files)。

涉及 `src/core/builder/platforms/` 下的 `android`、`google-play`、`harmonyos-next` 三个平台。

| 文件或范围 | 修改内容及作用 |
| --- | --- |
| 三个平台的 `package.json` | 在 `pinkBuildPlatforms[]` 中增加 `editorHooks: "./dist/view/build-config-host.js"`，删除独立 `pinkBuildHooks` 和仅用于钩子注册的顶层 `main`。 |
| 三个平台的 `src/view/build-config-host.ts` | 从 `activate()` 返回 `buildHooks`，改为直接导出 `preBuildHook()`。 |
| 原有参数准备逻辑 | 保留 SDK、NDK 等偏好读取、显式参数优先和参数补丁行为；不修改原始输入。 |
| `workflow/test/platform-editor-hooks.test.cjs` | 新增三个平台的回归测试，验证声明入口、直接导出、默认参数补充、显式覆盖及输入不变。 |
| `.github/workflows/pr-test.yml` | 将新增回归测试接入 PR 检查。 |
| `docs/en/build-platform.md`、`docs/zh/build-platform.md` | 将编辑器钩子说明同步为显式入口。 |

此 PR 调整的是编辑器钩子的注册方式，保留独立 CLI 的 `contributes.builder` 和构建生命周期钩子调用约定。它不负责实现 PinK 的模块加载器，也不是重新实现原生平台构建逻辑。

PR 描述记录了 3 项回归测试通过；未进行完整原生构建和真实 PinK 联调。

## 开发文档 PR 46

来源：[PR 文件差异](https://github.com/SUD-GLOBAL/PinK-Docs/pull/46/files)。以下 Markdown 文件位于 `apps/docs/versions/V1/zh/plugin/builder/`，skill 文件除外。

| 文件 | 修改内容及作用 |
| --- | --- |
| `build-contributions.md` | 新平台注册直接声明 `editorHooks`；说明平台注册的 `config` 必填，以及 PinK 和独立 CLI 两套发现入口与验证要求。 |
| `build-hooks.md` | 将示例改为直接命名导出钩子；补充 CommonJS、ESM、可选 `main` 激活顺序、公共服务复用、模板继承、重复入口去重与执行顺序。 |
| `build-plugin-authoring.md` | 明确扩展已有平台使用 `pinkBuildPlugins`，可按需组合 `config`、`hooks`、`editorHooks`。 |
| `configuration-bridge.md` | 将编辑器配置读取与参数补丁示例同步到显式入口。 |
| `creator-internal-migration.md`、`creator-migration.md` | 更新 Creator 插件迁移路径，区分已有平台扩展和新平台维护者的职责。 |
| `execution-hooks.md` | 区分构建执行侧与编辑器侧钩子，保留构建生命周期的原有参数与内部平台 `this` 约定。 |
| `host-api.md` | 同步入口及宿主 API 说明。 |
| `overview.md` | 补充入口组合、运行环境、权限范围和跨环境参数传递说明；将 `view` 明确为保留字段。 |
| `parameters-and-validation.md` | 增加脚本执行环境和 API 能力说明的链接。 |
| `.agents/skills/creator-to-pink-builder/SKILL.md` | 同步迁移流程中的编辑器钩子入口约定。 |

主要规范如下：

- `pinkBuildPlatforms` 提供新平台；`pinkBuildPlugins` 扩展已有平台。当前两者仅接受获授权的内部插件，外部插件扩展尚未开放。
- `editorHooks` 在扩展宿主执行，可以使用获准的 `pink`、`vscode` API；钩子上下文不是 `activate()` 的 `ExtensionContext`。
- `config`、`hooks`、`assetHandlers` 属于构建侧环境，不能使用编辑器宿主的 `pink`、`vscode` 能力，也不能依赖编辑器模块内存状态。
- 编辑器设置、弹窗结果由前置编辑器钩子返回为任务参数补丁，构建执行钩子再从参数读取。
- `main` 可用于初始化服务、注册命令。宿主等待激活完成后加载 `editorHooks`；没有初始化需求时可省略 `main`。
- 编辑器钩子使用命名导出；模板实例继承来源平台的编辑器钩子，附加贡献按实际平台匹配。同一插件对同一平台重复引用同一脚本时去重。
- `view` 仅为保留字段，声明它不代表已经支持自定义页面。

PR 描述记录了文档链接检查和 `pnpm docs:build` 通过。

## 配套关系与 Sud 当前差异

三者分别负责微信平台示例、CLI 内置平台迁移和开发规范。它们均关联 [PinK #1915](https://github.com/SUD-GLOBAL/PinK/pull/1915) 的显式编辑器钩子加载能力；平台代码和宿主需使用配套版本。

本地 Sud 已提交分支 `feat/pink-platform-registration-20261210`，提交 `ed820fe`，仍是此前的迁移方式。与本次核对的最新约定相比：

| 当前 Sud 实现 | 需要同步的方向 |
| --- | --- |
| `main: "./dist/editor.js"`、独立 `pinkBuildHooks` | 在 `pinkBuildPlatforms[]` 中声明 `editorHooks`；无其他初始化工作时移除 `main` 和独立贡献点。 |
| `src/editor.ts` 的 `activate()` 返回钩子 | 改为编辑器入口直接命名导出钩子，同时核对构建前凭证准备和发布后事件参数约定。 |
| 生成并跟踪三份 NLS | 对齐微信，仅生成默认英文和 `zh` 中文文件；生成文件忽略 Git，确保构建、测试、打包时生成并随包发布。 |
| 注册测试检查旧入口 | 改为验证 `editorHooks` 声明、直接导出和新的 NLS 产物。 |
| README 描述旧入口 | 同步最新注册方式和 Builder 联调要求。 |
| `pink-config.ts` 自动转换 Schema | 与微信显式声明不同，但文档允许用 JavaScript 生成 Schema；自动转换本身不是不兼容原因。如要统一代码风格，可另行改为显式字段。 |

本次仅保存核对结果，不包含上述 Sud 后续代码修改。APPID 下拉、创建游戏等专用交互仍需配套 Builder 的 OpenPaaS 页面支持并联调。
