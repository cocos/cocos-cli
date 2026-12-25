# 小游戏适配与 API 开发

适用于给游戏增加平台能力、移植小游戏、定位“Web 正常但小游戏失败”，以及新增引擎公开 API。将 `CLI_ROOT` 和 `ENGINE_ROOT` 设为实际使用的工具与引擎根目录，`GAME_ROOT` 设为游戏项目目录。排查时把引擎版本、工具版本、构建目标和运行结果对应起来。

## 从需求定位代码

| 开发者需要做什么 | 从哪里追 | 修改与验证 |
| --- | --- | --- |
| 玩家点击、生命周期、安全区域、音频等通用功能 | 游戏脚本 `import … from 'cc'` → `cocos4/exports/base.ts` → `cocos/core/platform/sys.ts`、`cocos/game/game.ts`、`cocos/input/` | 在游戏组件中使用现有公开 API。验证组件反复启用、禁用和场景切换后不会重复注册事件。 |
| 平台登录、激励视频、分享、平台支付等业务能力 | 游戏项目中已有的平台服务/SDK → 对应厂商 SDK 的当前签名和执行域 | 在项目封装处定义输入、成功、取消、拒绝及不支持的行为。区分平台实现、设备能力、用户授权和服务端结果。引擎的 `sys.hasFeature` 只接受它定义的 Feature。 |
| 宿主回调、屏幕方向、Worker 等通用能力表现异常 | 项目使用的公开 API 与当前类型声明 → 构建配置 → 宿主运行观测 | 核对能力、调用结果和可行的降级行为，按[平台能力与真机验证](platform-checks.md)在目标设备复测。 |
| 包入口、分包、第三方 SDK 注入、manifest、工具启动 | `cocos-cli/src/core/builder/manager/plugin.ts` → 平台包 `package.json` → `src/config.ts`、`src/hooks.ts`、`static/`，部分平台另有 `adapter/` | 仅影响本游戏时优先使用项目 `build-templates/<平台注册名>/` 中该插件实际读取的模板。多个项目都需要同一修复时，修改对应平台包源码、重建其清单指向的 dist 入口，并用干净输出目录重建。 |
| 新增面向游戏脚本的引擎 API | 从相邻的公开符号向外追到模块 barrel、`exports/`、`cc.config.json.features` 和 `bin/.declarations/cc.d.ts` | 在所属模块实现和导出，再生成声明，编译含 `import { 新符号 } from 'cc'` 的最小游戏脚本。若功能受引擎裁剪控制，再验证功能开启和关闭两种配置。 |

例如要处理切后台，在组件的 `onEnable` 订阅 `game.on(Game.EVENT_HIDE, this.handleHide, this)`，在 `onDisable` 用相同事件、函数和目标调用 `game.off(...)`。恢复用 `Game.EVENT_SHOW`。通过 `sys.getSafeAreaRect()` 取得引擎坐标系的安全区域时，先确认默认的对称处理是否符合 UI 布局。可在 `cocos/core/platform/sys.ts` 对照参数和转换，再在刘海屏与旋转后的窗口检查结果。

## 核实可用平台

CLI 插件的目录名、构建命令使用的平台注册名、引擎编译常量是三个不同的值。比如微信插件目录叫 `wechat`，命令传 `wechatgame`，编译选择 `WECHAT`。平台插件依赖独立分发；同一个 CLI checkout 在不同机器上能装到不同的插件。下面是本次本地源树中的路由索引，**表内条目只说明源码路径**。

| 宿主 | CLI 插件目录与平台注册名 | config 顶层 platformType | 最先检查 |
| --- | --- | --- | --- |
| 微信小游戏、微信试玩 | `wechat → wechatgame`、`wechat-playable → wechatgame-playable` | `WECHAT` | 普通包与试玩包分别验证。普通包检查 `game.js`、`game.json`、`project.config.json`、分包路径和微信开发者工具启动。 |
| 字节跳动 | `bytedance → bytedance-mini-game` | `BYTEDANCE` | 入口、宿主 `tt` 能力和分包加载。 |
| 支付宝、淘宝小游戏 | `alipay → alipay-mini-game`、`taobao → taobao-mini-game` | `ALIPAY`、`TAOBAO_MINIGAME` | 两者都可能使用 `my`，分别验收模板、窗口 API、音频、设备能力。 |
| OPPO、vivo | `oppo → oppo-mini-game`、`vivo → vivo-mini-game` | `OPPO / VIVO` | 各自插件准备入口、分包、签名和 RPK；按目标厂商验收包安装和首屏。 |
| 华为、荣耀 | `huawei → huawei-quick-game`、`honor → honor-mini-game` | `HUAWEI / HONOR` | 区分快游戏与原生 HarmonyOS 构建，检查 manifest、调试器及目标系统版本。 |
| SUD、OpenPaaS | `sud → sud-mini-game`、`sudv2 → openpaas` | `SUD / SUDV2` | 查看各自 `src/share.ts` 及 hooks，确认宿主上下文、分包及阶段依赖。 |
| Meta Instant Games | `meta → fb-instant-games` | `HTML5` | 平台 SDK 准备和 Web 宿主展示分别验收。 |
| 小米、百度、微信小程序等其他目标 | 此版 CLI 清单需核实单独的平台入口 | 引擎配置含 `XIAOMI`、`WECHAT_MINI_PROGRAM` | 以已安装的平台注册、可构建产物和目标宿主验收为准。 |

查看当前安装的插件（只列注册清单和入口状态）；还应检查 `plugin.ts` 的内置平台路径、启动日志，以及该项目 MCP 实例公开的工具。

```sh
(cd "$CLI_ROOT" && node - <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const root = 'packages/platforms';
for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
  const dir = path.join(root, entry.name);
  const manifest = path.join(dir, 'package.json');
  if (!entry.isDirectory() || !fs.existsSync(manifest)) continue;
  const builder = JSON.parse(fs.readFileSync(manifest, 'utf8')).contributes?.builder;
  if (!builder?.register) continue;
  let state = '入口可解析';
  try {
    require.resolve(path.resolve(dir, builder.config));
    if (builder.hooks) require.resolve(path.resolve(dir, builder.hooks));
  } catch { state = '入口缺失，检查插件构建'; }
  console.log(entry.name, builder.platform, state);
}
JS
)
```

构建目标与运行时系统型号是两个字段。按各平台构建日志核对入口、模板和 SDK。

## 完成一个真实平台任务

1. **确定输入和结果。** 记录目标平台注册名、SDK/基础库版本、引擎版本、游戏场景、设备、调试或发布包。把验收描述为玩家动作，例如“首屏进入菜单 → 触摸开始 → 切后台再恢复 → 本地存档可读”。目标测试版本缺信息时，先使用现有项目配置完成包内检查，列出待真机核实的值。
2. **选修改点。** 游戏逻辑通过组件和项目服务接入，工程配置用平台注册名作为 `packages` 键。运行时可选接口需要明确降级。Worker 的脚本路径、可用性和 transfer 支持分别检查。涉及公共引擎行为时交付最小复现、声明签名、构建标识和目标宿主结果。
3. **执行构建。** 查询实际暴露的 `builder-query-default-build-config` 并保存返回的默认值，沿用游戏原有场景列表和启动场景，按 builder 的顶层 schema 填场景，按插件 `src/config.ts` 填平台参数。微信示例在 `packages.wechatgame` 设置 `orientation`、项目自己的 `appid` 等字段。输出目录使用本次工作专用目录，避免覆盖已签名或仍需比较的旧包。
4. **检查构建结果。** 核对构建返回的 `dest`、启动脚本、第一场景、包内文件、manifest 的分包根目录和实际文件是否一致。更改资源压缩、Wasm、远程 Bundle 或引擎分离时，分别验证主包内启动和首次跨包加载。微信模板入口见 `packages/platforms/wechat/static/templates/game.ejs`，OPPO 的共享修复入口见 `packages/platforms/oppo/src/hooks.ts` 的 `onBeforeCopyBuildTemplate`、`onAfterCopyBuildTemplate`、`make`。
5. **进入目标宿主。** 检查插件 `customBuildStages` 和 hook 实现。微信的 run 打开开发者工具；本地 OPPO 和华为插件虽然列有 run，源码实现会抛出 `run not support`。这类目标用 make 生成实际包后由匹配的调试器/设备打开。构建与出包授权不包含上传、发布、使用生产签名或发起真实交易。
6. **交付证据。** 逐项记录“类型/单测”“构建及包内检查”“开发者工具”“指定机型与基础库的真机操作”。写明成功、失败原因或尚未验证。报告包路径、日志片段、场景和复测操作，敏感令牌、签名和用户身份数据保留在本地受控配置中。

最小新项目可以将下面结构合并进当前平台的 build config。UUID 和 URL 来自 `assets-query-asset-info`，appid 来自目标游戏。已有项目保留默认配置中的其他场景和原入口。单独通过 CLI 调用微信 `run` 时，需在构建前提供开发者工具的本机安装根目录（macOS 为 .app 根目录，Windows 为安装目录）。插件会在 run 阶段读取。仅构建/手动将 dest 导入开发者工具时可省去该字段。不要将个人机器路径提交为团队默认值。

```json
{
  "scenes": [{"url": "<实际场景的完整 db:// URL>", "uuid": "<实际场景 UUID>"}],
  "startScene": "<实际启动场景 UUID>",
  "packages": {
    "wechatgame": {
      "orientation": "portrait",
      "appid": "<目标游戏 AppID>",
      "wechatToolsPath": "<本机微信开发者工具安装目录>"
    }
  }
}
```

CLI 工作流（假定已经构建好 CLI，`BUILD_CONFIG` 为本地 JSON 路径；`BUILD_DEST` 使用这次 build 实际返回值）：

```sh
node "$CLI_ROOT/dist/cli.js" build --help
node "$CLI_ROOT/dist/cli.js" build --project "$GAME_ROOT" --platform wechatgame --build-config "$BUILD_CONFIG"
node "$CLI_ROOT/dist/cli.js" run --platform wechatgame --dest "$BUILD_DEST"
```

快游戏目标示例：先 build 时将平台注册名和对应 JSON 都切换到 `oppo-mini-game`；再执行 `node "$CLI_ROOT/dist/cli.js" make --platform oppo-mini-game --dest "$BUILD_DEST"`。从产物中识别实际 RPK，验证 manifest、签名主体、包名和平台准入是否一致。可选的宿主登录/广告 SDK 应在游戏内单独验收，成功条件包括正常响应、用户取消、无权限、平台不支持，以及后台切换后重复调用的处理。

## 公开 API 变更

- **公开面。** 引擎侧查 `cocos/core/platform/index.ts` 等导出文件，通过 `exports/base.ts` 或相应 feature 的 `exports/*.ts` 暴露给 `cc`。例如通用触摸能力可用 `sys.hasFeature(sys.Feature.INPUT_TOUCH)`。若加新公开 API，将最小调用写到消费工程的 TS 组件，用对应版本的 `cc.d.ts` 编译，再通过真实平台构建确认运行时代码也被打包。CLI 的 `src/api/` 是编辑/构建服务 API，运行中的游戏使用 `cc` 和已接入的项目 SDK。
- **业务 API。** 先确认项目实际接入何种 SDK。若项目使用独立 `cocos-api`/ccapi-sdk，检查该产物 `src/platforms/<目标>.ts`、`src/runtime.ts` 的 `getApiStatus` 和实际 `src/adapters/<目标>/`。状态中关注 `bundled`、`support`、`conditions`；调用还要处理当前宿主是否真的提供该方法以及错误回调。未集成 SDK 的游戏可在项目服务定义自己的小接口，将宿主绑定集中在适配器，再注入游戏组件。
- **验证命令。** 在相应引擎根执行 `npm run build:declaration`、`npm run test:dts`，然后用游戏实际声明完成类型检查和目标构建。运行时能力按[平台能力与真机验证](platform-checks.md)复测。
