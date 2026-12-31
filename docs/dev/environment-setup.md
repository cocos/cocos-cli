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

CLI 和 PinK 共用 `cocos-cli/engine-selection`。按以下顺序选择，命中后如有错误会报告具体原因，不会自动换用低优先级引擎。

1. 本次调用的 `explicitPath`（CLI 命令行 `--engine-path` 或启动参数 `enginePath`）。相对路径从当前工作目录解析。显式路径只对本次调用生效，可以使用与项目指定版本不同的引擎。CLI 仍检查实际引擎的完整性和兼容性，不改写项目绑定。
2. 项目根目录 `package.json` 中的 `engineSdk.selection`。
3. 本机 `~/.cocos/engines/config.json` 中的 `engineSdk.selection`。
4. CLI 根目录 `config.local.json` 的 `enginePath`，然后是内置 `packages/engine`，最后是已下载且兼容的最新完整基础分包。首次安装时 CLI 使用下载源的默认版本。

### 项目配置

`package.json` 的 `engineSdk.selection` 指定项目引擎。省略 `selection` 即可跟随全局默认。`engineSdk.fallbackCli` 由 PinK 定义和维护。共享选版模块只读写 `selection`，更新时保留 `fallbackCli` 和其他无关字段。

```json
{
  "engineSdk": {
    "selection": { "type": "official", "version": "4.0.0-beta.3" },
    "fallbackCli": { "version": "0.2.0-beta.2" }
  }
}
```

自定义引擎需填写目录名 `dirName` 和完整版本号。项目中不保存本机绝对路径。

```json
{
  "engineSdk": {
    "selection": { "type": "custom", "version": "4.0.0-beta.3", "dirName": "engine-01" }
  }
}
```

### 本机配置

在 `~/.cocos/engines/config.json` 中，`engineSdk.selection` 指定全局默认引擎。`engineSdk.customEngines` 记录本机手动添加的绝对路径，添加目录不会切换引擎。

```json
{
  "engineSdk": {
    "selection": { "type": "custom", "version": "4.0.0-beta.3", "dirName": "engine-01" },
    "officialLocation": "D:/Cocos/cocos-default",
    "customEngines": ["D:/Projects/GameA/engine-01", "E:/Projects/GameB/engine"]
  }
}
```

运行时选版按路径末级目录名和引擎 `package.json.version` 匹配自定义引擎。换机时只需在新设备上登记同名同版本的目录。未登记时报告 `ENGINE_NOT_REGISTERED`，同名同版本对应多条路径时报告 `ENGINE_SELECTION_AMBIGUOUS`。移除重复记录或更改目录名后重新添加即可。

设置 `engineSdk.officialLocation` 后，官方引擎安装在 `<officialLocation>/engines/<version>`。未设置时，CLI 和 PinK 在下列目录中按版本号创建或查找子目录。

| 系统 | 默认官方引擎目录 |
| --- | --- |
| macOS | `~/Library/Application Support/cocos-default/engines` |
| Windows | `%APPDATA%\cocos-default\engines` |
| Linux 等其他系统 | `~/.cocos/engines` |

全局配置文件仍位于 `~/.cocos/engines/config.json`。`COCOS_ENGINE_STORE` 可覆盖默认引擎目录，并将配置文件位置改为 `<COCOS_ENGINE_STORE>/config.json`。Windows 路径请包含盘符或使用 UNC 共享路径。自定义目录不能与官方安装目录重合，不能包含官方安装器的 `.engine-parts/engine.json`。CLI 不会向自定义目录补装官方分包。

### PinK 独立调用

轻量 npm 包和完整 SDK 都提供选版入口。PinK 可在启动 CLI 之前调用，整个选版过程不会打开项目、加载引擎代码或下载分包。直接使用解压后的 SDK 时也可以通过 `require(path.join(cliRoot, 'workflow/engine-selection.js'))` 加载。

#### 只解析项目和全局引擎配置

```ts
import { resolveConfiguredEngine } from 'cocos-cli/engine-selection';

const target = resolveConfiguredEngine({ projectRoot });
if (target) {
    console.log(target.source, target.type, target.version, target.path);
}
```

`resolveConfiguredEngine({ projectRoot })` 优先读取项目 `package.json` 的 `engineSdk.selection`，项目未指定时使用全局配置。省略 `projectRoot` 时只查询全局配置。传入空字符串、纯空白字符串或 `null` 会触发 `ENGINE_CONFIG_INVALID`。在项目中启用自定义引擎时，传入这些值也会被拒绝，避免误改全局默认引擎。也可调用 `createEngineSelector({ projectRoot }).resolveConfiguredEngine()`。

| 配置情况 | 结果 |
| --- | --- |
| 项目指定引擎 | `source` 为 `project` |
| 只有全局默认引擎 | `source` 为 `global` |
| 两处都未指定 | 返回 `undefined`，由 PinK 决定默认版本 |
| 目标尚未安装 | 仍返回配置的版本和预期绝对路径 |
| 配置损坏或字段无效 | 抛出 `ENGINE_CONFIG_INVALID`，不会改选其他引擎 |

自定义引擎通过 `dirName` 匹配本机 `customEngines` 的末级目录名。没有匹配项时抛出 `ENGINE_NOT_REGISTERED`。如果多个目录同名，配置本身无法区分它们的版本，接口会抛出 `ENGINE_SELECTION_AMBIGUOUS`。此接口不读取安装目录、不检查兼容性，也不使用 CLI 本机路径、内置引擎或已下载版本。PinK 继续负责路径锁定、CLI 匹配和安装流程。

#### 按 CLI 策略选版

```js
const engines = require('cocos-cli/engine-selection');
const options = { projectRoot }; // 可传 cliRoot 指定要检查的 CLI 安装目录
const location = engines.locateEngine(options); // 只解析候选目录，允许尚未安装
const selection = engines.selectEngine(options); // 校验引擎和 CLI 兼容性，失败时抛出错误
console.log(selection.source, selection.path, selection.version);
```

#### 查询官方引擎安装目录

```js
const engines = require('cocos-cli/engine-selection');
const defaultDir = engines.getDefaultEngineInstallPath();
const currentDir = engines.getEngineInstallPath();
```

两个接口都返回包含 `engines`、不含版本号的目录（`COCOS_ENGINE_STORE` 指定的目录直接使用）。无需打开项目或安装引擎，也不会创建目录或写入配置。

- `getDefaultEngineInstallPath()` 返回平台默认目录或 `COCOS_ENGINE_STORE`，不读取全局配置文件。
- `getEngineInstallPath()` 每次读取全局配置。设置了 `officialLocation` 时返回 `<officialLocation>/engines`，否则返回默认目录。配置文件损坏时会报错，避免误用其他目录。

#### 扫描本地引擎安装

PinK 尚未选择 CLI 时，调用 `validateEngineInstallation(directory, options)` 检查引擎自身。传入引擎根目录的绝对路径，可选填 `type` 和预期的精确 `version`。接口不读取项目配置、全局绑定或 CLI 兼容性策略，不加载引擎代码，也不会下载分包。通过选择器实例调用时同样忽略实例绑定的 CLI。

```js
const { validateEngineInstallation } = require('cocos-cli/engine-selection');
const installation = validateEngineInstallation(directory);
if (installation.status === 'ready') {
    console.log(installation.path, installation.version);
} else {
    console.warn(installation.code, installation.reason, installation.file);
}
```

扫描会检查版本格式、引擎元数据、安装标记、配置文件和 SDK 必需文件。`ready` 表示安装完整。目录不存在时返回 `missing`，其他校验失败返回 `incompatible`，具体原因见 `code`。扫描不会返回 `ENGINE_INCOMPATIBLE` 或 `CLI_POLICY_INVALID`。

#### 校验候选 CLI 与引擎的兼容性

选出候选 CLI 后，调用 `validateEngineDirectory(directory, { cliRoot })` 校验该 CLI 的版本范围和文件要求。省略 `cliRoot` 时使用模块自带的 CLI 策略。也可为每个候选 CLI 创建选版实例。两种校验都不要求先登记引擎目录。

```js
const selector = engines.createEngineSelector({ projectRoot, cliRoot });
const check = selector.validateEngineDirectory(directory, {
    type: 'custom',
    version: '4.0.0', // 可选，传入时校验精确版本
});
if (check.status === 'ready') {
    console.log(check.path, check.version);
} else {
    console.warn(check.code, check.reason, check.file);
}
```

`type` 可省略。官方分包安装的引擎按运行时要求检查，Web 分包可延后安装。完整安装和自定义引擎需同时具备运行时和 Web 产物。传入 `type: 'custom'` 还会拒绝官方分包的安装标记。候选 CLI 校验返回 `ready` 后才可启用。失败时可按 `code` 显示简短文案，在详情中展示 `reason` 和可选的 `file`。

| 错误码 | 面板提示建议 |
| --- | --- |
| `ENGINE_PATH_MISSING` | 引擎路径已失效，可重新选择目录或移除记录 |
| `ENGINE_PATH_INVALID` | 请选择引擎根目录的绝对路径 |
| `ENGINE_PATH_UNREADABLE` | 无法读取引擎，请检查目录权限 |
| `ENGINE_METADATA_INVALID` | 引擎元数据缺失或格式错误 |
| `ENGINE_VERSION_MISMATCH` | 引擎版本与配置或安装记录不一致 |
| `ENGINE_TYPE_MISMATCH` | 官方分包安装目录不能用作自定义引擎 |
| `ENGINE_BUILD_INCOMPLETE` | 引擎构建产物缺失或安装未完成 |
| `ENGINE_INCOMPATIBLE` | 当前 CLI 不支持此引擎版本或接口 |
| `CLI_POLICY_INVALID` | 无法读取 CLI 的兼容性配置 |

#### 启动错误

直接调用 `selectEngine()`、`Launcher.startup()` 或 `startProjectBackend()` 时，捕获异常后读取 `error.code` 和 `error.message`。后端进程通过 IPC 传递错误，保留可用的 `path` 和 `file`。选版配置错误使用 `ENGINE_CONFIG_INVALID`。项目配置、导入、服务启动阶段没有更具体的错误码时分别使用 `PROJECT_CONFIG_INVALID`、`PROJECT_IMPORT_FAILED`、`SERVER_START_FAILED`。已有的系统错误码（如 `EADDRINUSE`）会保留。

通过命令行启动 `cocos start-mcp-server` 时，可给子进程设置环境变量 `COCOS_CLI_ERROR_FORMAT=json`。从标准错误流逐行读取 `type` 为 `startup-error` 的 JSON，忽略其他日志。默认保留原有终端提示。端口参数无效时返回 `INVALID_PORT`，场景进程参数 `--scene-worker` 或 `--scene-idle-ms` 无效时返回 `INVALID_SCENE_WORKER_POLICY`。

```json
{"type":"startup-error","code":"ENGINE_PATH_MISSING","message":"Engine directory not found","path":"D:/Projects/GameA/engine"}
```

#### 管理自定义引擎

面板可以独立列举和添加引擎，即使当前选中的引擎已失效。

```js
const entries = engines.listCustomEngines({ projectRoot });
const item = engines.addCustomEngine(directory);
if (item.status === 'ready') {
    // 在用户确认启用时调用。省略 projectRoot 则设为全局默认。
    engines.activateCustomEngine(item.path, { projectRoot, version: item.version });
}
```

- `inspectCustomEngine(directory)` 只检查目录。列表还带有 `selected`。目录失效时状态为 `missing`，构建产物缺失、元数据错误、版本不匹配或 CLI 不兼容时为 `incompatible`，两者都提供 `reason`。仅 `ready` 可启用。重复添加同一目录会抛出 `EEXIST`。不同路径的同名同版本引擎会触发 `ENGINE_SELECTION_AMBIGUOUS`。
- 如果调整官方安装目录后，某条自定义记录指向全局默认的官方引擎，项目列表会将其标为 `incompatible`。尝试在项目中启用时会返回 `ENGINE_TYPE_MISMATCH`，原有项目绑定保持不变。此时可以移除登记记录，但不能通过 `trashItem` 删除官方引擎。
- 当项目绑定的版本已移除，同名的其他版本不会被标记为选中。用户确认切换后，调用 `activateCustomEngine` 时传入列表项的 `version`，模块会在写入前重新校验该版本。
- `await engines.removeCustomEngine(directory)` 只移除本机记录并清除匹配的全局默认值，保留磁盘文件和项目绑定。依赖该记录的项目需要重新登记引擎后才能选版。用户确认同时移除文件后，宿主可传入第二个参数 `{ trashItem: dir => shell.trashItem(dir) }`。回收失败时保留记录。
- `readProjectEngineConfig(projectRoot)` 仅返回已设置的 `selection`，`readGlobalEngineConfig()` 返回本机的 `engineSdk` 对象。`writeProjectEngineConfig(projectRoot, changes)` 和 `writeGlobalEngineConfig(changes)` 只更新传入字段。传入 `{ selection: null }` 可清除绑定。

### 迁移

旧项目请将 `settings/cocos.config.json` 中的 `engineSdk` 迁到项目 `package.json`。仅有旧路径或版本时，CLI 提示迁移，避免误用全局默认引擎。有效的项目绑定写入后，CLI 在下次保存工程设置时清理旧字段。旧版按绝对路径配置的自定义引擎请在本机重新登记。CLI 不修改 PinK 的 `.pink/settings.json`。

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
# 显式检查独立 SDK 的实际版本和兼容性，忽略项目绑定
node dist/cli.js doctor --project D:/projects/game --engine-path D:/engines/custom --json
```

安装 CLI 命令后可用 `cocos doctor`。指定 `--engine-path` 时直接检查该目录。未指定路径时，按项目引擎配置或本机默认值选版。退出码 0 表示版本、SDK 清单（如存在）和 Web 所需文件通过检查。检查失败返回 1，原因记录在 `errors`。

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
