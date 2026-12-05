# 独立 CLI / Engine SDK 本地打包

本入口将 CLI 和 Engine 分别打成可离线使用的目录快照。`pack:cli-sdk` 复制已构建的 CLI；`pack:engine-sdk` 先在所选引擎源码目录准备编译产物，再生成快照。两个命令都要求事先安装好依赖，不更新 Git 仓库或上传产物。CLI 发布也可以复用预编译的 Engine SDK。

## 使用预编译 Engine SDK 发布 CLI

发布 CLI 时，可以指定已解压的 Engine SDK：

```powershell
npm run release -- --nodejs --zip --engine-sdk D:/sdk/cocos-engine-sdk
```

GitHub Actions 的 `Publish` 默认从同仓库的 `Engine tag SDK matrix` 选包。验证通过的 `cocos-engine-sdk-*` ZIP 使用仓库默认的 Actions 制品保留期限。自动选包根据平台、架构、Node ABI 和 CLI 兼容规则选择最高的非实验制品版本，再查找与当前引擎 tag（或矩阵基线分支）提交一致的 SDK。

如果 Actions 和配置的归档中都没有匹配的 SDK，`Publish` 会在默认分支触发一次引擎矩阵。发布页面的 `build-engine` 作业会显示构建链接。矩阵成功后，原发布流程会校验该次运行生成的 SDK，并自动继续构建 CLI。矩阵失败、超时或产物校验失败时，发布终止。手动填写 `engine-sdk-artifact-id` 时只使用指定制品。

本地使用 `--engine-sdk` 时同样会核对 SDK 内的 `commitId`。离线构建、复现历史版本或使用自定义引擎时，可用 `--engine-commit <完整 Git SHA>` 明确指定本次要发布的源码提交。

发布会用所选 SDK 构建 CLI，并用隔离副本跑 Node.js 发布 E2E。CLI 输出中的 `engine-sdk-selection.json` 记录使用的引擎版本和 revision；Actions 下载方式还记录 run ID、artifact ID 和 ZIP 的 SHA-256。

GitHub 制品过期后，发布流程先在归档中查找 GitHub 原文件名。文件已删除或不存在时，再按 GitHub 记录的 ZIP SHA-256 查找本地发布格式的文件名。两种方式都校验 ZIP 摘要。

发布到 FTP 时，如果同名 Engine ZIP 的 SHA-256 相同，流程会跳过该 ZIP 的上传并继续发布 CLI。同名文件摘要不同时会中止发布，保留已有文件。新矩阵生成的发布 ZIP 在文件名中包含引擎提交 SHA，同版本的不同提交可以分别下载。

填写 `engine-sdk-artifact-id` 时，回退仍按同一 ID 查找。使用归档目录下载的 SDK 同样要求原 Actions 运行通过发布门禁，并校验 ZIP 的 SHA-256 和 SDK manifest。如果 GitHub 也已清理上传步骤的日志，且制品信息无法读取，自动回退会报错。`engine-sdk-selection.json` 中的 `downloadSource` 记录实际下载渠道。

## 发布元数据

| 发布包 | 内容 | 下载目录 |
| --- | --- | --- |
| `cocos-cli-*.zip` | Node.js CLI，内置 `packages/engine/`，解压后可独立验证 | `CocosSDK/` |
| `cocos-sdk-*.zip` | PinK 使用的 Electron CLI，运行时选择配套的 Engine SDK | `pink/cli-sdk/` |
| `cocos-engine-sdk-*.zip` | 独立 Engine SDK | `pink/engine-sdk/` |

自动发布时，PinK 管理服务的 CLI 版本记录使用 Electron 包的下载地址。

`npm run release` 在 `.publish/<发布目录>/` 保存发布元数据。Windows 生成 `cli-info-win.json` 和 `engine-info-win.json`，macOS 生成 `cli-info-mac.json` 和 `engine-info-mac.json`。每个发布目标各有一份，文件在 ZIP 生成后写入发布目录，供上传脚本读取。

- `cli-info-*.json` 从 CLI 的 `package.json` 读取版本、名称、作者和兼容范围，`recommended_engine_version` 记录本次构建实际使用的引擎版本。生成 ZIP 时，`hash` 记录带 `sha256:` 前缀的 ZIP 摘要。
- `engine-info-*.json` 记录本次使用的引擎版本、源码 commit、SDK revision、平台、架构和 Node ABI。`sha256` 是实际发布的 Engine ZIP 摘要。本地复用下载的 SDK 时，可搭配 `--engine-sdk-receipt` 指定下载记录，并将原始 ZIP 以记录中的文件名放在记录旁。

## 使用方式

在 CLI 仓库根目录执行：

```powershell
npm run pack:cli-sdk -- --dry-run
npm run pack:engine-sdk -- --dry-run
npm run pack:cli-sdk
npm run pack:engine-sdk
# 只使用已有产物，保留原来的快照行为
npm run pack:engine-sdk -- --skip-build
# 构建 Web 产物，跳过本机模拟器和原生预览的编译
npm run pack:engine-sdk -- --skip-simulator
npm run test:pack-sdk
```

默认输出：

```text
.publish/sdk/cocos-cli-sdk-<CLI版本>-<平台>-<架构>/
.publish/sdk/cocos-engine-sdk-<Engine版本>-<平台>-<架构>/
```

目录已存在时直接失败，不删除或覆盖已有产物。复测请显式使用新的输出目录：

```powershell
npm run pack:cli-sdk -- --output .publish/sdk/cli-check-2
npm run pack:engine-sdk -- --source D:/engines/my-engine --output .publish/sdk/custom-engine-check
```

`--source` 指向对应 SDK 的根目录。Engine 版本读取该目录的 `package.json`，不读取 CLI 版本或 `repo.json` 中的目标 tag。CLI 打包不读取或重编 Engine；更新 CLI 后可只重新打包 CLI。

Engine 源码打包前先安装引擎依赖并准备声明文件和 adapter。默认打包会补编缺失的 editor/Web `dev-cli`，运行引擎自己的 `build:min` 生成 `bin/dev/cc-min`，并在 Windows x64 或 macOS 上调用现有模拟器脚本生成 `bin/simulator`、`bin/native-preview` 和 `native/simulator/Release`。原生部分需要引擎版本匹配的 `native/external` 及本机构建工具（CMake 和 Visual Studio 2022 或 Xcode）。所需编译产物验证通过后才写 SDK 目录。`--skip-simulator` 只跳过这个编译步骤，源目录已有的模拟器产物仍会打包。

`--dry-run` 只预览当前已有文件；它不会执行构建，也不会把尚未编译的文件计入预览。已有预编译产物时可用 `--skip-build` 直接打包。

## 打包内容

- CLI：编译后的 dist、static、cc-module 桥接、engine-compiler 构建工具、平台资源，以及运行依赖。
- Engine：引擎源码、配置、editor 资源、native/external、pal、模板、声明文件、dev-cli loader、adapter、`cc-min`、模拟器产物（如已生成），以及引擎自己的运行依赖。Xcode 辅助库及其运行依赖保持原有目录布局。`ios-xcframework` 随所选版本的 `native/external` 收录；打包流程不会从旧引擎复制或生成 XCFramework。
- 依赖：从实际安装环境追踪 dependencies、optionalDependencies 和 peerDependencies，保留嵌套解析布局。未安装的可选依赖记录在清单；缺少必需依赖时失败。devDependencies 和不被运行依赖引用的安装包不主动纳入。
- workspace 链接物化为目录，使产物不依赖源码位置。指向 SDK 源码根之外的依赖链接或从外部目录解析到的依赖会被拒绝，应先在 SDK 源目录准备正确依赖。
- 产物顶层 package.json 移除开发脚本、devDependencies 和 workspaces，标记 private；这是预安装目录快照，不是用于发布到 npm registry 的包，不应在产物中重新运行 npm install。

`pack:cli-sdk` 生成独立 CLI 快照。可将配套 Engine SDK 放入 `<CLI SDK>/packages/engine`，或在 CLI 根目录的 `config.local.json` 中配置 `enginePath`。该本机配置不会打包，解压后的 CLI SDK 如需外部引擎地址，应在其根目录另建配置。`pack:engine-sdk` 默认使用配置路径，`--source` 可覆盖它。CLI 运行时还可以用项目的 `engineSdk.path` 或命令行 `--engine-path` 选引擎，详见[环境配置](environment-setup.md)。CLI SDK 包含 engine-compatibility.json 及其检查脚本，加载引擎时执行支持范围、必需文件和接口检查。没有引擎、又配置了下载源时，CLI 按分包下载引擎，见下一节。全版本矩阵仍属于后续工作。

## 引擎分包与按需下载

整份 Engine SDK 约 3 GB，其中大部分是各原生平台的预编译库。`engine-parts.json` 把引擎目录切成分包，CLI 用到哪个才下载哪个：

| 分包 | 内容 | 什么时候下载 |
| --- | --- | --- |
| `core` | 编辑器引擎（Node 用）、声明文件、功能配置、wasm | 打开工程 |
| `browser-engine` | 编译好、给浏览器加载的引擎，包含全部引擎模块 | 启动预览或场景 |
| `browser-engine-maps` | 上面这份引擎的 source map | 不会自动下载，`cocos engine install browser-engine-maps` |
| `build-tools` | 引擎的 node_modules，随系统和 CPU 架构不同 | 第一次构建 |
| `source` | 引擎 TypeScript 源码、Web 模板 | 第一次构建 |
| `native-common` | 原生引擎源码、各原生平台共用的模板 | 构建任一原生平台 |
| `native-<平台>` | 该平台的预编译库和模板 | 构建该平台 |
| `simulator` | 编译好的模拟器，随系统和 CPU 架构不同 | 构建模拟器；下载源没有时照旧在本机编译 |

分包解压到同一个引擎目录，还原成完整引擎的目录结构。一个分包按路径前缀认领文件，最长的前缀胜出；写了 `extensions` 的分包只认领它路径下以这些后缀结尾的文件，优先于认领同一个前缀的分包，`browser-engine-maps` 就是这样把 `.map` 从 `browser-engine` 里分出来的。构建平台对应哪些分包写在 `engine-parts.json` 的 `platforms` 里；没有列出的平台只要引擎源码。

生成下载源：

```sh
npm run pack:engine-parts -- --dry-run
npm run pack:engine-parts                                   # 输出到 .publish/engine-registry
npm run pack:engine-parts -- --parts build-tools,simulator  # 在另一种机器上补上随机器不同的分包
npm run test:engine-parts
```

```text
<下载源>/index.json                      有哪些引擎版本，默认用哪个
<下载源>/<引擎版本>/index.json            每个分包的压缩包、大小、文件数、SHA-256
<下载源>/<引擎版本>/<分包>[-<系统>-<架构>].tgz
```

引擎里有文件不属于任何分包时打包失败，需要先在 `engine-parts.json` 里给它指定分包。`revision` 是对不随机器变化的全部文件清单计算的 SHA-256；同一个版本目录只收同一个 revision 的分包。把输出目录原样放到任意静态文件服务即可。

使用下载源：设置环境变量 `COCOS_ENGINE_REGISTRY`，或在 CLI 根目录的 `config.local.json` 里写 `engineRegistry`，值是 http(s) 地址或本机目录。

- 没有指定引擎目录、CLI 也没有自带 `packages/engine` 时，引擎装到 `~/.cocos/engines/<引擎版本>`（`COCOS_ENGINE_STORE` 可改）。版本取工程的 `engineSdk.version`，没有就取下载源的默认版本。
- 指定的引擎目录（`--engine-path`、工程 `engineSdk.path`、`config.local.json` 的 `enginePath`）不存在或为空时，引擎装在那个目录里。
- 只有这样装出来的引擎目录会被补装分包。源码目录和整份 Engine SDK 当作完整引擎使用，CLI 不向里面下载，也不检查分包。
- 下载按索引核对大小和 SHA-256，压缩包里只接受普通文件。同一个引擎目录同时只有一个进程在装，其它进程等它装完。下载源换成了同版本的另一个 revision 时报错，不混装。

`cocos engine list` 查看已装的分包，`cocos engine install [分包...] [-p 平台...] [--all]` 提前下载，`cocos doctor` 也会列出分包。

## CLI 组件与按需下载

CLI 自己也可以按需下载：npm 只装一个命令入口，里面是命令清单和组件管理，装完连依赖约 4 MB；其余代码和它们用到的第三方依赖分成组件，第一次执行某个命令时下载它需要的组件。

代码先按引用关系分成能力包，写在 `src/core/packs/packs.json` 里，每个包写明自己的源码路径、依赖哪些包、提供哪些命令。下载的单位是组件，写在 `src/entry/catalog.json` 里，一个组件包含一个或几个能力包，外加按路径前缀指定的其它文件。主要的组件：

| 组件 | 能力包 | 什么时候下载 |
| --- | --- | --- |
| `project` | `entry`、`kernel`、`backend` | `create`、`doctor`、`engine`，以及下面所有命令 |
| `assets` | `engine`、`scripting`、`asset-pipeline` | 要打开工程、导入资源的命令 |
| `build-base` | `build-core`、`platform-web-desktop` | 预览或构建。预览和构建共用的部分在这里 |
| `preview` | `preview`、`preview-server` | `start-preview-server`、`stop-preview-server` |
| `scene` | `scene` | `start-mcp-server` |
| `build-web` | `builder-common`、`builder-web-*` | `build`、`make`、`run`、`upload`、`publish`；`start-mcp-server` |
| `mcp` | `mcp` | `start-mcp-server` |
| `native-common`、`native-<平台>` | `builder-native-common`、`builder-<平台>` | 构建对应的原生平台 |
| `native-cmake` | 无，只有 `static/tools/cmake/` | 构建 mac、ios、windows |
| `platform-<名字>` | 无，是 `packages/platforms` 下的一个平台插件 | 构建这个平台 |
| `extras` | 无，是没有任何组件引用的依赖和工具 | 不会自动下载 |

预览服务只需要 `project`、`assets`、`build-base`、`preview` 四个组件，不需要执行构建的 `build-web` 和场景编辑的 `scene`。公开 npm 入口默认提供的组件是游戏预览 + MCP：`project`、`assets`、`build-base`、`preview`、`mcp`、`scene`、`build-web`（`assets` 只覆盖游戏资源导入与加载，不含独立资源查看器）。PinK 宿主继续打全量组件，输出到另一目录。

生成下载源和 npm 入口包（需要一份已编译、依赖已安装的 CLI）：

```sh
npm run pack:cli-components -- --dry-run
npm run pack:cli-components                                  # 公开版 → .publish/cli-registry
npm run pack:cli-components:pink                             # PinK 全量 → .publish/pink-cli-registry
npm run pack:cli-components -- --registry <组件下载源地址> --engine-registry <引擎下载源地址>
npm run test:cli-components
```

```text
<下载源>/index.json                               有哪些 CLI 版本，各自的 revision
<下载源>/<CLI 版本>/<revision 前 12 位>/index.json   每个组件的依赖、能力包、压缩包大小和 SHA-256
<下载源>/<CLI 版本>/<revision 前 12 位>/<组件>[-<系统>-<架构>].tgz
<下载源>/npm/<包名>-<版本>.tgz                     只有命令入口的 npm 包
```

- `--profile public`（默认）只发布公开组件到 `.publish/cli-registry`；`--profile pink` 发布全部组件到 `.publish/pink-cli-registry`。两套 registry 必须分目录，不要混写。
- `--components a,b` 覆盖 profile 清单。`--registry`、`--engine-registry` 写进入口包的 `cli-entry.json`，是没有设置环境变量时默认使用的下载源。`--name` 换一个 npm 包名，同时也是命令的名字（默认 `cocos`）；`--package-version` 让 npm 包的版本和 CLI 版本不同。
- 每个文件必须恰好归一个组件，否则打包失败。`node_modules` 里的包归到引用它的组件，被多个组件引用时归到这些组件共同依赖的那个，宁可多算不漏。
- 含有原生模块、可执行文件或 `static/tools` 的组件按 `<系统>-<架构>` 发布，其余的各种机器通用。同一个 revision 下已有的压缩包保留不重写，别的机器可以往同一个下载源里补自己的那一份；`--force` 强制重写。
- 把输出目录原样放到任意静态文件服务即可，入口包用 `npm publish <下载源>/npm/<包名>-<版本>.tgz` 发布。首次公开发布时应用干净安装对公开 index 跑 `component install --all`，确认只有上述公开组件且 preview / MCP 可用。

使用：

- 组件装在 `~/.cocos/cli/<CLI 版本>-<revision 前 12 位>`（`COCOS_CLI_STORE` 可改根目录），不同 revision 互不影响。所有组件解压进同一个目录，结构和一份完整的 CLI 一样。
- 下载源取环境变量 `COCOS_CLI_REGISTRY`，没有设置时取入口包 `cli-entry.json` 里的地址，值是 http(s) 地址或本机目录。
- 下载按索引核对大小和 SHA-256。同一个目录同时只有一个进程在装，其它进程等它装完。
- 只有 npm 装的命令入口、以及由它装出来的目录会下载组件。源码目录和整包 CLI SDK 当作完整的 CLI，不下载也不检查。

`cocos component list` 查看已装的组件，`cocos component install [组件...] [-p 平台...] [--all]` 提前下载。

## 清单与校验

每份产物包含 `cli-sdk.json` 或 `engine-sdk.json`：

- 元信息格式版本、自身版本、发行标识。
- 平台、CPU 架构和打包时 Node ABI。
- 实际依赖包位置及版本、缺失的可选依赖、声明与安装版本的差异。
- 全部有效载荷文件的相对路径、大小、权限和 SHA-256。
- `revision`：对排序后的文件清单计算 SHA-256，不包含清单文件自身，避免自引用。

打包开始创建 `.sdk-incomplete`，所有文件及清单写完后才移除。失败后保留不完整目录供排查，不能作为有效 SDK 使用；重新执行需选新目录。

## 验证边界

产物带有本机已安装的原生依赖，不能当作跨平台或跨 Node ABI 的通用包。打包成功说明文件快照生成完成，不代表所有平台构建或自定义引擎兼容性均已验证。

依赖版本不一致会显示在命令结果与元信息中；本地快照可用于排查，但发布候选应先解决这些差异并完成构建验收。

隔离冒烟验证（子进程禁止从 SDK 目录外解析模块，CLI 帮助检查关闭遥测初始化）：

```powershell
node workflow/test/sdk-smoke.cjs .publish/sdk/cocos-cli-sdk-<版本>-win32-x64 cli
node workflow/test/sdk-smoke.cjs .publish/sdk/cocos-engine-sdk-<版本>-win32-x64 engine
```

CLI 检查帮助入口，Engine 检查 ccbuild 能读取引擎功能配置。它们不能替代实际项目的端到端构建。

用真实 Engine SDK 验证当前编译后的 CLI 能按项目配置的路径和版本初始化引擎：

```sh
node workflow/test/engine-sdk-load.cjs <CLI根目录> <EngineSDK目录>
```

该检查读取实际版本和 revision，并在选择外部 SDK 时禁止模块加载退回 CLI 仓库的 `packages/engine`。它验证引擎初始化，不替代完整项目构建。

SDK 不记录发行来源。内部测试通过后可将同一份产物发布为官方包，version / revision 保持不变；引擎内容变更时重新打包计算 revision。发行状态由制品库或发布记录管理。
