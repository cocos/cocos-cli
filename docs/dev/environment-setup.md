# CLI 与 Engine 环境配置

## CLI 源码和开发脚本的默认引擎

在 CLI 根目录的 `config.local.json` 中保留现有配置并增加 `enginePath`：

```json
{
  "project": "D:/projects/game",
  "enginePath": "packages/engine"
}
```

也可写 `"enginePath": "../custom-engine"`，相对 CLI 根目录解析，不受命令工作目录影响。不配置时默认 `packages/engine`。配置文件已被 Git 忽略，不应提交本机路径；模板见 `config.local.example.json`。配置无效时明确报错，不静默换回默认引擎。修改后重启 CLI 进程。

源码依赖安装、引擎编译、cc-module 生成、脚本打包和 Engine SDK 打包读取同一本机默认值。开发脚本的显式 `--engine-path`、SDK 打包的 `--source` 可以覆盖它；这些命令不会读取游戏项目配置。

## 运行时选择引擎

CLI 和 PinK 共用 `workflow/engine-path.js`。运行时按以下顺序选择，命中后不会因为目录缺失、版本错误或不兼容而改用下一项。

1. 本次调用的 API 参数 `enginePath` 或命令行 `--engine-path`。相对路径从当前工作目录解析。项目指定了版本时仍须精确匹配。若路径指向已配置的自定义引擎目录，CLI 不会向其中安装官方分包。
2. 项目根目录 `package.json` 的 `engineSdk`。
3. 本机 `~/.cocos/engines/config.json` 的 `engineSdk` 默认版本。
4. CLI 根目录 `config.local.json` 的 `enginePath`，然后是内置 `packages/engine`。两者都没有时，优先用已下载且兼容的最新完整基础分包，首次安装使用下载源的默认版本。

### 项目配置

将以下字段与项目的其他字段一起保存在 `package.json`，随项目提交。

```json
{
  "engineSdk": { "type": "official", "version": "4.0.0-beta.3" },
  "fallbackCli": { "version": "0.2.0-beta.2" }
}
```

自定义引擎改用 `"engineSdk": { "type": "custom", "version": "4.0.0-beta.3", "dirName": "team-engine" }`。`dirName` 是单层目录名。两类引擎都要求完整版本号，加载前会与引擎的 `package.json.version` 核对。项目不指定引擎时省略整个 `engineSdk`。`fallbackCli.version` 仅记录 PinK 最近成功使用的备用 CLI，不参与引擎选择。

### 本机配置

在 `~/.cocos/engines/config.json` 设置安装根目录和可选的全局默认版本。

```json
{
  "engineSdk": {
    "type": "official",
    "version": "4.0.0-beta.2",
    "officialLocation": "D:/Cocos/cocos-default",
    "customLocation": "E:/Cocos/cocos-custom"
  }
}
```

- 官方目录为 `<officialLocation>/engines/<version>`，自定义目录为 `<customLocation>/engines/<dirName>`。上面的项目会使用 `D:/Cocos/cocos-default/engines/4.0.0-beta.3`，换成自定义示例后使用 `E:/Cocos/cocos-custom/engines/team-engine`。
- 安装根目录应为绝对路径。Windows 请包含盘符或使用 UNC 共享路径。两个安装根目录可分别省略，默认直接在 `~/.cocos/engines` 下按版本或目录名查找。`COCOS_ENGINE_STORE` 可替换这个默认目录和其中的 `config.json`，方便 CI 隔离。只设置目录时省略 `type`、`version` 和 `dirName`。
- 如果项目和全局分别指定官方与自定义引擎，两个引擎必须位于不同目录。若自定义目录名恰好是官方版本号，可修改 `dirName` 或分开设置 `officialLocation` 和 `customLocation`。
- 官方版本缺失且配置了下载源时，CLI 按指定版本安装。自定义引擎需事先放到对应目录。请使用完整的自定义引擎目录。如果目录中保留了官方安装器的 `.engine-parts/engine.json`，CLI 会停止选版，避免后续补装分包时覆盖自定义文件。

### 迁移与集成

启动时，若项目设置、开发者本地设置或根目录旧配置无法读取，或内容不是合法的 JSON 对象，CLI 会停止加载。请按报错中的路径修复文件再重试，避免迁移时丢失原有设置。

旧项目请将 `settings/cocos.config.json` 或根目录 `cocos.config.json` 的 `engineSdk` 改写到 `package.json`。旧的 `path` 无法自动判断引擎类型，请根据引擎来源填写类型、实际版本和对应目录名。只有旧路径或版本时，CLI 会保留原配置并提示迁移，避免误用全局默认引擎。项目根目录的旧配置搬到 `settings/` 时也会保留这些字段。写入格式有效的 `package.json` 引擎配置后，CLI 优先使用新配置，并在下次保存工程设置时清除旧字段。若要改用全局默认引擎，请移除旧配置中的 `engineSdk`。CLI 不读取或改写 PinK 的 `cocos.toolchain`。临时使用其他引擎目录可以运行以下命令。

```sh
cocos build --project D:/projects/game --engine-path "D:/engines/custom engine" --platform web-desktop
```

PinK 可直接从 CLI 安装目录加载共用模块，无需启动 CLI 或打开工程。

```js
const engines = require('./workflow/engine-path');
const { checkEngineCompatibility } = require('./workflow/engine-compatibility');
const selection = engines.resolveEngineSelection(cliRoot, { projectRoot });
checkEngineCompatibility(selection, cliRoot);
```

`readProjectEngineConfig(projectRoot)` 只返回项目已配置的 `engineSdk` 和 `fallbackCli` 字段。`writeProjectEngineConfig(projectRoot, changes)` 只更新传入的字段，传 `null` 可清除对应字段。`readGlobalEngineConfig()` 和 `writeGlobalEngineConfig(engineSdk)` 读取和替换本机的整个 `engineSdk` 对象。只改版本时需保留现有安装目录。

PinK 和 CLI 应通过共用模块更新项目绑定。`writeProjectEngineConfig` 和 `Project.updateInfo` 在读取项目清单前获取同一把文件锁，写入临时文件后原子替换原文件。不同进程同时修改不同字段时会保留双方的更新。同一字段以最后一次写入为准。持锁进程短时暂停不会丢失锁。本机进程异常退出后，下一次写入会回收遗留的锁。锁被占用时同步写入最多等待 5 秒，超时后共用模块抛出 `ELOCKED`，`Project.updateInfo` 返回 `false`。直接修改 JSON 文件的其他程序不受这把锁约束。

SDK 自带的 `engine-sdk.json` 仍用于识别制品。该清单须包含 `schemaVersion: 1`、与实际引擎版本匹配的 `engineVersion` 和非空的 `revision`。源码引擎可以没有这份清单。

### 引擎兼容性

CLI 根目录的 `engine-compatibility.json` 声明支持范围，与 CLI SDK 一起打包：

- 稳定版本为 `~4.0.0`，接受稳定 `4.0.x`。
- 当前开发过渡系列为 `4.0.0-alpha.N`，N >= 32。
- 后继开发系列为 `4.1.0-alpha.N`，N >= 0；选择时输出实验性支持提示。
- 其他预发布标识、不同核心版本、缺失或非法版本均拒绝；不会因为版本号更高而自动接受。构建元信息可保留，自定义引擎同样检查。

选择引擎时检查源码与功能配置文件；初始化运行时前检查 loader、适配器及声明文件；Launcher 初始化还要求 Web loader。加载时检查必需模块，随后在引擎启动前检查关键接口。失败信息包含实际版本、路径、支持范围和缺失项。源码准备阶段不要求已经生成运行时产物。

SortingLayers.getBuiltinLayers 属于可选能力：存在时调用，缺失时返回空列表。SDK 声明的 capabilities 不代替实际接口检查。

运行 `npm run test:engine-compatibility` 验证规则边界、必需文件、加载失败和可选能力。当前真实 SDK 加载验证使用 `4.0.0-alpha.32`；稳定及后继系列的真实全版本构建尚待步骤 6，范围声明和模拟测试不代表这些版本已经完成构建验收。

显式路径不存在时会报错。CLI 创建项目时先按同样的规则选择引擎，再生成项目默认设置。

SDK 的 engine 模块支持 `init(projectPath, { enginePath })`；已有 `initEngine(enginePath, projectPath)` 保留。内部 Launcher 可接收第二个参数 `{ enginePath }`。引擎信息查询返回实际路径、version，以及可用的 revision。

选定引擎后，本进程的场景和编译子进程使用同一路径。一个进程只使用一个引擎，尝试切换到不同路径或身份会报错，需新进程。帮助和 CLI 版本查询不读取本机引擎配置，也不访问引擎文件。

## 安装与构建分离

| 命令 | 行为 |
| --- | --- |
| `npm install` / `npm ci` | 默认沿用旧 postinstall：编译引擎、生成 cc-module/i18n、构建 CLI 并下载工具；COCOS_SKIP_POSTINSTALL_PREPARE=true 时仅跳过根项目自动准备，依赖包原生安装脚本仍执行 |
| `npm run setup:cli` | 要求现成 Engine SDK，生成 CLI 的 cc-module、构建 CLI、下载开发工具，不编译引擎 |
| `npm run setup:dev` | 显式编译引擎并准备 CLI；`-- --force` 强制重编，`-- --minimal-tools` 仅下载最小工具集 |
| `npm run init` | 默认同步缺失仓库和 CLI 管理的干净检出，然后安装引擎依赖并构建。现成 SDK 和自定义引擎产物会直接复用 |
| `npm run init:update` | 先将各子仓库的本地改动保存到各自的 Git stash，再切换到 `repo.json` 指定的 tag 或分支，安装依赖并重新构建 |
| `npm run fetch:engine` | 按 repo.json 下载缺失源码；已有目录及其子仓库保持原样 |
| `npm run update:repos` | 显式更新官方源码；拒绝非 Git 目录、未提交改动和 origin 不匹配的自定义仓库；分支仅允许快进 |
| `npm run install:engine` | 在配置的引擎源码目录安装依赖；拒绝对带 engine-sdk.json 的预装 SDK 重装 |
| `npm run compiler:engine` | 仅强制编译配置的引擎源码 |
| `npm run build` / `npm run compiler` | 构建 CLI，不通过重新安装依赖触发引擎编译 |

`fetch:engine` / `update:repos` 只管理 repo.json 的官方源码地址。当 enginePath 指向别处时会报错，外部或自定义源码由开发者自行管理。更新不使用 reset --hard，不删除目录，失败后不回退到重新克隆。若首次下载中断留下不完整目录，先检查并自行处理该目录再重试。

`init` 默认使用 `soft`。对配置了 tag 的仓库，只会同步已经检出在 tag 上的干净 detached HEAD。对配置了分支的仓库，只会快进当前位于该分支的干净检出。开发分支、本地修改或不同的远端仓库会被保留，其引擎需要已有编译产物。`npm run init -- --checkout=hard` 可以把干净的官方子仓库切到 `repo.json` 指定的 tag 或分支。

需要保留本地改动并切换版本时，执行 `npm run init:update`。命令先检查所有已有子仓库的 `origin` 和 Git 操作状态，再由内向外执行 `git stash push --include-untracked`。保存范围包括已暂存、未暂存和未跟踪的文件，不包括 Git 忽略的文件。干净的仓库会跳过 stash。CLI 主仓库、另行配置的引擎和预编译 SDK 不会被 stash。

指定 tag 时会进入 detached HEAD，指定分支时只允许快进。更新成功或失败后，命令都会保留已创建的 stash，不会自动应用。请在日志标明的子仓库中切回原分支（原先处于 detached HEAD 时切回原提交），再执行 `git stash apply --index <日志中的 stash SHA>`。可用 `git stash list` 查看记录。分支更新后恢复改动可能出现冲突，确认恢复成功后再清理对应的 stash。

已有 GitHub 子仓库沿用配置的 `origin`，SSH 和 HTTPS 地址只要指向同一个仓库就可以更新。首次克隆使用 `repo.json` 的地址。可用 `npm run init -- --protocol=git` 选择 SSH，或用 `npm run init -- --protocol=https` 选择 HTTPS。`fetch:engine` 和 `update:repos` 也接收 `--protocol`。

## 两种首次准备方式

使用已准备好的 Engine SDK：

```sh
npm ci
# 将 SDK 放入 packages/engine，或配置 config.local.json
npm run setup:cli
```

开发官方引擎源码（下载步骤需要访问 GitHub）：

```sh
COCOS_SKIP_POSTINSTALL_PREPARE=true npm ci
npm run init
```

自定义引擎源码先配置本机路径，再执行 `install:engine` 和 `setup:dev`。不要在预装 Engine SDK 中重新安装依赖。`setup:cli` 要求引擎已有声明文件和 dev-cli loader；源码缺少产物时使用 `setup:dev`。

## 在 CLI 发布包中编译自定义引擎

解压 `npm run release` 生成的 CLI 发布包，在包根目录的 `config.local.json` 中显式设置 `enginePath`，指向自定义引擎源码目录，然后在同一目录执行 `npm install`。安装会先准备引擎依赖，再生成引擎目录下 `bin/.cache/dev-cli` 的编辑器和 Web 产物。

源码 ZIP 缺少 `native/external` 时，安装会用 Git 下载引擎 `native/external-config.json` 中指定的 GitHub 仓库和引用。已有的外部依赖目录会被保留。

未设置 `enginePath`、指向带 `engine-sdk.json` 的预编译引擎、或设置 `COCOS_SKIP_POSTINSTALL_PREPARE=true` 时，发布包的安装会跳过引擎编译。引擎依赖已准备好时，可用 `npm run compiler:engine -- --engine-path "D:/engines/custom-engine"` 单独重编。

## CI 与 SDK 打包

共享 CI action 设置 `COCOS_SKIP_POSTINSTALL_PREPARE=true`，依次执行 `npm ci`、安装与打包脚本回归测试、`npm run update:repos`、`npm run install:engine`、`npm run setup:dev -- --force`，显式准备引擎。CI 使用独立、干净的源码目录；自定义引擎任务应改用自行准备的引擎和本机配置。这些脚本测试属于基础回归，全量受支持 Engine SDK 的兼容性验证见源码仓库中的 `docs/dev/sdk-tag-matrix.md`。

从源码打包 CLI SDK，运行 `npm run pack:cli-sdk`。打包引擎 SDK，运行 `npm run pack:engine-sdk`。

默认安装继续支持原有 `FORCE_UPDATE`、交互确认、`MINIMAL_DOWNLOAD_TOOLS` 和 `COCOS_SKIP_POSTINSTALL_BUILD=true`（仅跳过 CLI 构建）。SDK 或兼容性任务使用 `COCOS_SKIP_POSTINSTALL_PREPARE=true` 跳过整套自动准备，再显式调用 setup；需要强制构建可使用 `setup:dev -- --force`。PowerShell 可先设置 `$env:COCOS_SKIP_POSTINSTALL_PREPARE="true"`，安装后用 `Remove-Item Env:COCOS_SKIP_POSTINSTALL_PREPARE` 清除。不要用 `--ignore-scripts` 替代该开关，否则会同时跳过依赖包的安装脚本。

## 诊断与本次引擎记录

```powershell
# 检查本机默认引擎
node dist/cli.js doctor
# 检查项目所选引擎，并与上次初始化记录比较
node dist/cli.js doctor --project D:/projects/game --json
# 显式检查独立 SDK，同样校验项目要求的版本
node dist/cli.js doctor --project D:/projects/game --engine-path D:/engines/custom --json
```

安装 CLI 命令后可用 `cocos doctor`。带 `--project` 时会读取项目的引擎类型和版本要求。不指定项目时，使用命令行引擎路径或本机默认值。退出码 0 表示版本、SDK 清单（如存在）和 Web 所需文件通过检查。检查失败返回 1，原因记录在 `errors`。

JSON 包含 schemaVersion、ok、cli、environment（Node / 平台 / 架构 / ABI）、engine（实际路径 / version / revision / source）、compatibility、runtimeInterfaces、lastInitialization、warnings 和 errors。CLI 的 --version 与报告均从 package.json 读取。source 为 explicit、project、global 或 default，分别表示显式路径、项目指定、全局指定和 CLI 默认选择。

doctor 只读项目设置和上次初始化记录，不迁移或保存项目，也不执行引擎代码。版本和文件检查通过并不证明模块接口或项目构建通过，runtimeInterfaces 始终为 not-tested。自定义源码没有 revision 时输出 null 和警告。

成功初始化引擎后，CLI 在项目 temp/engine-sdk.json 原子写入实际引擎身份、CLI 版本、时间和 status: initialized，并输出 [Engine SDK] 日志。初始化失败时保留上一次记录。temp 文件应保持不提交。

带 --project 的 doctor 会显示 lastInitialization；当该记录与当前所选引擎不同时给出警告。过期或损坏的运行记录不影响引擎选择。

下面是 JSON 报告中的身份字段示例（节选）：

```json
{
  "ok": true,
  "cli": { "version": "0.0.1-alpha.41", "path": "D:/tools/cocos-cli" },
  "engine": {
    "path": "D:/engines/custom",
    "version": "4.0.0",
    "revision": "custom-42",
    "source": "explicit"
  },
  "runtimeInterfaces": "not-tested"
}
```
