# 独立 CLI / Engine SDK 本地打包

本入口将 CLI 和 Engine 分别打成可离线使用的目录快照。`pack:cli-sdk` 复制已构建的 CLI；`pack:engine-sdk` 先在所选引擎源码目录准备编译产物，再生成快照。两个命令都要求事先安装好依赖。配置了[平台插件自动补发](#从-cdn-使用已发布的平台插件)时，`pack:cli-sdk` 可能更新 protection 仓库并发布平台 npm 包。CLI 发布也可以复用预编译的 Engine SDK。

## 使用预编译 Engine SDK 发布 CLI

发布 CLI 时，可以指定已解压的 Engine SDK：

```powershell
npm run release -- --nodejs --zip --engine-sdk D:/sdk/cocos-engine-sdk
```

`npm run release` 和 GitHub Actions 的 `Publish` 使用同一流程。发布时按引擎源码版本、完整 Git commit、平台、架构和 Node ABI 查找已验证的 Engine SDK。CDN 记录包含 ZIP 文件名、SHA-256 和 SDK 身份信息，记录匹配后才下载 ZIP。

`native/external` 随 Engine 提交中的 `native/external-config.json` 一起更新。默认源码发布会在同步 external 前校验 CLI 的 `repo.json` 是否与该声明指定同一仓库和 tag。发布使用的 external tag 不应移动。

自动查找的 SDK 缺失或校验失败时，发布流程会尝试从源码编译引擎，需要准备下文列出的原生构建工具。启用上传时，若重建会覆盖已有发布记录，流程会提前停止。网络异常或显式指定的 SDK 校验失败也会中止发布。默认源码目录 `packages/engine` 会先执行 `update:repos`。该目录有未提交修改时，即使只打包也会停止。若要验证本地修改，可在 `config.local.json` 中将 `enginePath` 指向另一个自定义源码目录。自定义源码有未提交修改或缺少 Git 提交时，允许只打包，不复用 CDN，也不能上传该引擎。

本地使用 `--engine-sdk` 和 `--engine-sdk-receipt` 时，相对路径从执行命令的目录解析。发布流程先检查本地 SDK 的兼容性，再核对清单中的引擎 commit。指定下载记录时，还会校验原始 ZIP 的摘要和清单中的引擎身份，通过后才逐文件校验本地 SDK 并完整解压 ZIP。构建、测试和打包使用该 ZIP 的独立副本。目录中仍有 `.sdk-incomplete` 时，即使清单已经写入，也不能使用或重新打包该 SDK。`cc-min` 和当前平台的模拟器等必要产物必须同时存在于清单和实际目录中。

Actions 在测试通过后、生成 ZIP 前会再次检查引擎提交、工作区标记、必要产物和清单中的文件摘要。归档和解压校验会拒绝清单以外的文件及符号链接，清单本身 `engine-sdk.json` 除外。直接指定本地 SDK 目录时，运行缓存可以保留在原目录，发布快照只复制清单内的文件。

打包前后检测到引擎工作区有未提交修改，或打包期间 Git 提交发生变化时，`pack:engine-sdk` 会在 `engine-sdk.json` 中标记 `sourceDirty: true`。此类 SDK 可用于本地验证，正式上传前需要从干净的引擎仓库重新打包。

使用 `--skip-build` 直接打包源码目录时，请先确认本地编译产物与当前提交一致。重新打包已解压的 SDK 时，脚本会校验原始清单、文件摘要和打包后的 revision，内容变化时需要从源码重新构建。

本地发布同样会核对 SDK 内的 `commitId`。离线构建、复现历史版本或使用自定义引擎时，可用 `--engine-commit <完整 Git SHA>` 明确指定本次要发布的源码提交。GitHub Actions 的 `release` action 可通过 `engine-commit` 输入传入下载阶段已经确定的完整 SHA。

仅本地打包时，`--engine-sdk-receipt` 可使用早于 `buildProvenance` 字段的旧 ZIP，仍会核对源码提交、ZIP 摘要和清单内容。本地 receipt 不可用于将缺少构建来源证明的旧包上传为新制品。

发布会用所选 SDK 构建 CLI，并用隔离副本跑 Node.js 发布 E2E。`engine-sdk-selection.json` 记录使用的引擎版本和 revision。macOS 会核对清单中的 Unix 权限，并检查模拟器入口是否可执行。

`pack:cli-sdk` 生成的独立快照和 Node.js、Electron 发布包都使用包内 `packages/cocos-cli-types/` 的声明文件。独立快照中的 `packages/cc-module/cc.d.ts` 和 `node_modules/cc/cc.d.ts`（如有）共用相同的相对引用。自定义引擎源码目录移动或删除后，这些引用仍能解析。使用临时 Engine SDK 时，构建结束后会恢复工作区原有的 `packages/cc-module/cc.d.ts`。如果构建前没有该文件，则删除临时生成的文件。

本地和 Actions 发布都会准备当前平台的完整工具集。工具通过 HTTPS 下载，解压前校验预先记录的 SHA-256。下载器会记录解压后文件清单的摘要，复用时核对文件路径、内容和权限。缺少匹配记录或校验失败时，只重新下载受影响的工具。发布前再次检查入口文件和安装目录摘要。工具目录、上级目录或下载暂存目录使用符号链接或 Windows Junction 时会停止处理。工具下载、解压或校验失败时会中止发布。macOS 启用公证时，只有公证结果为 `Accepted` 才会继续发布。下载暂存目录 `.temp/`、指定的引擎下载记录及其同目录下对应的 ZIP 不会进入 CLI 包。

`pack:cli-sdk -- --dry-run` 只提示需要升级的旧 HTTP 工具记录，不下载或修改文件。实际执行 `npm run pack:cli-sdk` 时会在所选源码目录更新已安装的工具，首次升级需要联网。工具来源与当前平台不符时，先执行 `npm run download-tools`。

`pack:cli-sdk` 和 `npm run release` 都保留小游戏平台的运行文件和工具 ZIP，排除平台根目录下的 `adapter/`、`scripts/` 及构建产物中的源码映射。

CLI 发布包、独立 CLI SDK 和 npm 组件保留各依赖所需的 `typescript` 和 `@cocos/typescript` 版本，包括编译器 API、`tsc`、类型声明和本地化诊断信息。打包时排除 `tsserver`、`typingsInstaller` 等编辑器服务文件，并同步移除对应的 `tsserver` 命令声明。需要语言服务的编辑器应使用自己的 TypeScript 安装。开发目录、Engine SDK 和独立工具自带的依赖不受此裁剪影响。

### 从 CDN 使用已发布的平台插件

SDK 和 npm 发布的外部平台插件统一使用远程密钥，由 `cocos-platform-protection` 的 `remote-key-management` 分支打包。旧版内置密钥插件需要重新发布。内置 Web 和 Native 平台保持原有流程，构建时无需登录或请求平台密钥。选择受保护的外部插件时才需要鉴权。

| 产物 | 平台包渠道 | 获取 accessToken |
| --- | --- | --- |
| PinK 无引擎 SDK（Electron 的 `cocos-sdk` 或 `npm run pack:cli-sdk`） | `pink` | 由 PinK 扩展宿主获取 |
| 带引擎的 Node.js CLI | `npm` | OAuth，客户端为 `cocos-cli` |
| npm 组件（包括 `pink`）及其他渠道 SDK | 对应 partner | OAuth，客户端与密钥渠道匹配 |

- 仅无引擎 PinK SDK 在最终插件清单中写入 `cocosPlatformAuth: "pink"`。构建时调用 `vscode.authentication.getSession('pink', [], { createIfNone: true })`，复用已有会话或提示登录。密钥服务返回 401 时请求新会话并重试一次，用户取消则终止。需要在扩展宿主中运行。
- 其他方式先用 `cocos auth` 登录。非默认客户端需要在登录和构建时设置相同的 `COCOS_OAUTH_CLIENT_ID`，与包的 `cocosPlatformKey.channelCode` 一致。不同客户端各自保存 OAuth 会话。`OPENPAAS_ACCESS_TOKEN` 不能代替平台密钥授权。
- `COCOS_SDK_PLATFORM_PARTNER` 指定无引擎 SDK 的渠道。未指定时沿用标准 CDN 地址中的渠道，旧地址或未带渠道时默认使用 `pink`。`COCOS_NPM_COMPONENTS_ENVIRONMENT` 指定密钥环境，可选 `dev`、`fat`、`prod`，默认沿用地址中的环境或使用 `prod`。测试环境需显式设置，登录服务与密钥服务须处于同一环境。
- 标准 CDN 目录为 `npm/v1/<partner>/<environment>/`。打包时按产物替换标准目录或旧的 `npm/v1/cocos-cli/` 后缀。自定义镜像同时发布两个渠道时，在地址中使用 `{partner}`、`{environment}` 占位符。

在打包机上将 `COCOS_NPM_URL` 设为平台 npm 包的完整下载目录 URL，即可启用 CDN 平台包流程。CLI 从该目录的 `locks/latest.json` 读取最近一次完整发布的锁文件 SHA-256，也可分别用 `COCOS_PLATFORM_RELEASE_LOCK_SHA256`（无引擎 SDK）和 `COCOS_NODE_PLATFORM_RELEASE_LOCK_SHA256`（带引擎 CLI）固定各自的发布锁。两种方式都会通过 GitHub API 校验锁中的每个 commit 是否等于对应 `cocos-pal-*` 默认分支的当前 HEAD。无法读取仓库时，CLI 会终止打包。

在打包机配置可读取各平台仓库的 `COCOS_SOURCE_READ_TOKEN`，或使用已登录且有相同读取权限的 GitHub CLI。使用 GitHub Actions 时，将 `COCOS_NPM_URL` 配置为 CLI 仓库的 Actions Secret。自托管打包机已有符合权限的 GitHub CLI 登录时，`COCOS_SOURCE_READ_TOKEN` 可留空。要启用自动跟随 CDN 索引，清除对应的发布锁变量。

在打包机上配置 `COCOS_PLATFORM_PROTECTION_REPO` 后，启用上传的 `npm run release` 和非预演模式的 `npm run pack:cli-sdk` 可以自动补发过期的 SDK 平台包。固定发布锁后，对应产物若校验失败，打包会停止，不会自动补发或切换到其他版本。仅生成本地 ZIP 时也不会补发。

`npm run release` 和 `npm run pack:cli-sdk` 都会按照发布锁下载各平台的 npm `.tgz`，校验 commit、大小与 SHA-256，并仅保留目标系统的原生加载器。下载的插件在打包阶段安装运行时依赖，已构建的 CLI 可以直接使用这些产物，无需检出 `cocos-platform-protection` 或平台插件仓库。

CLI 发布会过滤本机私有配置和工作流测试文件，清理只作用于发布目录。本地预编译或从 CDN 下载的 Engine SDK 若包含本机私有配置，须重新打包后才能用于发布。

在 `main` 上执行 `npm run release` 时，脚本会查询远端的 `vX.Y.Z-beta.N` 分支，按语义化版本选出最高版本，再将 beta 序号加一。例如最新分支为 `v0.2.0-beta.5` 时，Node.js 和 Electron 均使用 `0.2.0-beta.6`。重复打包不会继续递增，源码中的版本号保持不变。查询失败或找不到匹配的分支时，发布会停止。其他分支仍使用根目录 `package.json` 中的版本号。

无参数执行 `npm run release` 会构建两个目标并上传。指定参数时请使用 `npm run release --` 传递参数，并明确选择 `--nodejs` 或 `--electron`。发布脚本不支持 `--dry-run` 或 `--no-upload`。发布参数无效或未正确传递时，脚本会在构建前退出。

Node.js 和 Electron 主 ZIP 在 Windows 默认使用压缩等级 `5`，macOS 默认使用 `9`，无需配置环境变量。可用 `COCOS_RELEASE_ZIP_LEVEL` 调整默认值，或用优先级更高的 `--zip-level` 指定单次打包等级。两者都只接受一位数字 `0` 到 `9`，其中 `0` 表示只存储。此设置不影响独立 Engine ZIP、npm 分包或 macOS 公证包。

以下命令仅在本地生成 Node.js 发布包，使用压缩等级 `3`，不会上传。

```sh
npm run release -- --nodejs --zip --zip-level 3
```

日志按 `[release:nodejs]`、`[release:electron]` 和 `[release:shared]` 记录各阶段的秒数。`pack` 总耗时已包含 `zip (level N)` 压缩和 `hashReleaseZip` 摘要计算。两个目标可能并行执行，各项耗时不宜直接相加。

npm 分包 ZIP 生成后，发布目录内会保留当前宿主的展开版，例如 `win32-x64/{cli-registry,engine-registry,npm}` 或 `darwin-arm64/{cli-registry,engine-registry,npm}`。只构建引擎分包时，目录只包含 `engine-registry`。FTP 同时保留 ZIP 下载，并将展开版发布到 `npm/component/<宿主>-<时间>-<版本>/`，例如 `npm/component/mac-20261220210000-beta.5/`。时间保留到秒，以区分同一小时内的发布。CLI 组件 ZIP 和引擎分包 ZIP 独立构建和上传，展开版校验通过后公开目录。

发布时，CLI 组件和引擎分包各用一个 Node.js 子进程生成索引并压缩 `.tgz`。只构建一组时只启动对应的子进程。默认每个进程最多并发压缩 4 个分包，两组同时运行时合计最多 8 个。每组子进程成功退出后，主进程调用 ZIP 工具以等级 `0` 封装该组文件。任一组失败时，流程等待已启动的任务结束后再清理本次构建产物。

上传时先并发传输两个 npm ZIP，全部成功后再通过独立 FTP 连接并发上传展开目录中的文件。每个文件都要通过 SHA-256 校验。重试时，若远端已有同名目录，先按本地清单核对目录结构、文件名和类型，再并发校验文件摘要。发现多余、缺失或不匹配的文件时，停止本次发布并保留远端原目录。

以下环境变量也可设为 GitHub Actions 同名仓库变量。取值为 `1` 到 `8` 的整数，留空使用默认值。发布流程会在准备引擎前校验本次启用的并发参数。仅本地打包时，上传并发参数不参与校验。

| 环境变量 | 默认值 | 并发范围 |
| --- | --- | --- |
| `COCOS_NPM_PACK_CONCURRENCY` | 4 | 每个子进程同时压缩的分包数。设为 1 时，CLI 和引擎仍可同时构建，各组内逐个压缩 |
| `COCOS_NPM_UPLOAD_CONCURRENCY` | 3 | npm ZIP 或展开文件同时传输的文件数。另有一个管理目录和发布锁的 FTP 连接 |

Actions 发布前会保留最近 6 个已完成的 CLI 发布目录。每个目录及其 ZIP、MD5 校验文件计为一组，仍被保留组引用的 Engine ZIP 会一起保留。

所有发布目标构建和测试成功后，流程会在上传前核对 ZIP 摘要、推荐引擎版本和架构。首次发布先上传独立 Engine ZIP，再写入对应的 CDN 记录，最后上传 CLI 包并登记元数据。CDN 命中时跳过 Engine 文件上传。旧 ZIP 缺少对应记录时，首次发布会从源码重新构建。只打包不上传可执行 `npm run release -- --nodejs --zip` 或 `npm run release -- --electron --zip`。

引擎分包优先使用已验证的 Engine SDK。旧 SDK 缺少模拟器构建依赖时，流程会尝试从同一提交的源码目录补齐。指定 `--engine-sdk` 仅在本地打包时，如果分包需要重新编译引擎，流程会提示并跳过分包，继续生成普通 ZIP。上传或显式指定 `--engine-parts` 时，必要时会从源码重建。可用 `--no-engine-parts` 跳过分包。

指定 `--engine-parts` 或 `--npm-platforms` 时，需同时指定 `--zip` 或 `--upload`。上传时默认生成 CLI 组件 ZIP，可用 `--no-npm-platforms` 跳过。即使不上传 CLI ZIP，`--npm-platforms` 和 `npm run release:npm` 也会触发平台包发布，需要相应的发布权限。使用本地分包时，将每个 ZIP 解压到单独的空目录，将对应环境变量指向包含 `index.json` 的解压目录。

| 分包 | 文件名 | 环境变量 |
| --- | --- | --- |
| CLI 组件 | `*-npm-components.zip` | `COCOS_CLI_REGISTRY` |
| 引擎 | `*-npm-parts.zip` | `COCOS_ENGINE_REGISTRY` |

CLI 组件 ZIP 默认包含 `npm` 在 `prod` 环境发布的全部平台插件。打包机可以通过环境变量选择发布方和环境。GitHub Actions 发布时读取同名仓库变量。

| 环境变量 | 含义 |
| --- | --- |
| `COCOS_NPM_COMPONENTS_PARTNERS` | 发布方名称，默认 `npm`。多个名称用逗号隔开，每个登录通道只能选一个发布方 |
| `COCOS_NPM_COMPONENTS_ENVIRONMENT` | 平台包的加密环境，默认 `prod`。一个组件 ZIP 只放一个环境的包 |
| `COCOS_NPM_COMPONENTS_PLATFORM_URL` | 不重新发布、直接用已发布的平台包时的下载目录。带多个合作方时在地址里合作方名字的位置写 `{partner}` |

- 每个平台插件按登录通道登记在索引的 `partners.<通道名>` 下。`npm` 发布的插件使用默认的 `cocos-cli` 通道。CLI 和入口包由各通道共用。
- 修订号包含所有合作方的平台发布锁：任何一个合作方的包重新发布，都要重新出组件 ZIP 和入口包，得到新的修订号。已经装好的 CLI 不会被换掉，装新的入口包才用到新的平台包。
- 打包时逐项校验发布锁中的插件，检查每个包的登录通道、环境、发布 ID 和构建平台标识。

命令行指定 `--upload` 或 Actions 勾选 FTP 上传时会自动创建 ZIP。CLI 默认文件名中的时间精确到秒（YYMMDDHHmmss）。FTP 上已有同名 ZIP 时，SHA-256 一致则复用，内容不同则停止上传并保留旧文件。

使用 `--publish-name` 自定义产物名称时，请只指定 `--nodejs` 或 `--electron` 其中一个目标。已有同名输出目录、ZIP 或校验文件时，请换一个名称或发布位置。Actions 仅清理默认命名且可通过发布元数据识别的旧产物。

任一发布目标构建失败时，流程会等待此次启动的所有目标结束，再清理本次创建的 CLI 产物和暂存 Engine SDK。构建全部完成后，如果上传或元数据登记失败，已完成的本地产物会保留，便于重试。

仅打包 Electron 时，如果 CDN 未命中，发布流程会生成临时 Engine SDK 快照并验证必要产物。Electron ZIP 包含 `engine-sdk-selection.json`，不内置引擎。打包前会用发布目录中的 CLI 选择外部引擎，并检查路径、版本、内容摘要和 Web 运行所需的文件。发布目录下的 `engine-info-*.json` 记录同一个 revision。未生成独立 Engine ZIP 时，记录中的引擎下载地址和 ZIP 摘要留空。

使用 `config.local.json` 的 `enginePath` 指定自定义源码时，原生模拟器和模拟器运行时均使用该目录。发布时按 CDN 记录加锁，同一记录的并发发布会提示锁冲突，可等当前任务完成后重试。已有记录和 ZIP 一致时直接复用。如果记录指向其他制品且源站上的 ZIP 仍在，发布会停止并保留原记录。只有确认原 ZIP 在 FTP 源站缺失时，才允许用重新构建的 ZIP 修复记录。

### FTP 断线恢复

Engine 和 CLI 的 ZIP 上传到临时文件后，脚本会核对 SHA-256。FTP 服务器不支持 HASH 命令时，脚本会回读文件计算摘要。校验通过后才会改为正式文件名。

上传任务会在每个锁目录内创建唯一的 `owner-<UUID>` 子目录。断线后，脚本尝试重新连接并清理本次任务的 `.upload-<UUID>` 临时文件和锁。若清理失败，日志会保留原始错误和需要检查的远端路径。传输失败仍会报错，恢复连接后请重新执行发布。脚本不会根据锁的存在时间强制解锁。

如果连接在首次 `MKD` 返回前断开，源站可能已创建空锁，但客户端没有收到确认。此时脚本会报告锁路径并保留该锁，因为空锁也可能属于另一条正在发布的连接。请按下述步骤核对后清理。

如果报错提示 `Cannot release FTP lock` 或重试时仍提示锁冲突，请由发布管理员执行以下检查。

1. 根据错误中的目录名，在 FTP 源站的 `pink/engine-sdk/` 下定位对应的 `.lock-<文件名>`。先暂停同一制品的新发布，确认所有相关的本地任务和 CI 任务都已结束。
2. 核对日志里的 `owner-<UUID>` 与锁内标记。标记不匹配、目录里有其他文件或无法确认归属时，保留该锁并联系原发布人。
3. 确认任务已终止后，仅移除对应的空标记目录和空锁目录。标记已清理时，只需移除已确认归属的空锁目录。记录锁和 ZIP 锁应分别核对。保留已有 ZIP 和 JSON，然后重试发布。

`Engine tag SDK matrix` 仍可独立运行和下载测试产物。`Publish` 不会触发该矩阵或等待矩阵完成。

## 发布元数据

| 发布包 | 内容 | 下载目录 |
| --- | --- | --- |
| `cocos-cli-*.zip` | Node.js CLI，内置 `packages/engine/`，解压后可独立验证 | `CocosSDK/` |
| `cocos-sdk-*.zip` | PinK 使用的 Electron CLI，运行时选择配套的 Engine SDK | `pink/cli-sdk/` |
| `cocos-engine-sdk-*.zip` | 独立 Engine SDK | `pink/engine-sdk/` |

只有成功上传或校验复用 ZIP 后，发布流程才会向管理服务登记对应的元数据。仅生成本地 ZIP 时不会登记 CLI 或引擎版本。PinK 管理服务的 CLI 版本记录使用 Electron 包的下载地址。

`npm run release` 在 `.publish/<发布目录>/` 保存发布元数据。Windows 生成 `cli-info-win.json` 和 `engine-info-win.json`，macOS 生成 `cli-info-mac.json` 和 `engine-info-mac.json`。每个发布目标各有一份，文件在 ZIP 生成后写入发布目录，供上传脚本读取。

- `cli-info-*.json` 从 CLI 的 `package.json` 读取版本、名称、作者和兼容范围，`recommended_engine_version` 记录本次构建实际使用的引擎版本。补发 CLI 时只接受 `releaseType` 为 `electron` 的记录，`--cli-url` 只能覆盖地址。旧记录缺少该字段时，请先核实产物属于 Electron，再在本地记录中补上 `"releaseType": "electron"`。Node.js 发布目录可用 `--only engine` 单独补发引擎。生成 ZIP 时，`hash` 记录带 `sha256:` 前缀的 ZIP 摘要。
- `engine-info-*.json` 记录本次使用的引擎版本、源码 commit、SDK revision、平台、架构和 Node ABI。`sha256` 是实际发布的 Engine ZIP 摘要。目录中存在 `engine-sdk-selection.json` 时，补发前始终核对 ZIP 摘要及记录中已有的引擎身份字段，填写 URL 或使用 `--engine-url` 不会跳过检查。本地复用下载的 SDK 时，可搭配 `--engine-sdk-receipt` 指定下载记录，并将原始 ZIP 以记录中的文件名放在记录旁。

### PinK 平台插件入口

平台包中 `pinkBuildPlatforms` 和 `pinkBuildPlugins` 声明的 `config`、`hooks` 和 `editorHooks` 必须指向随包发布的文件。`editorHooks` 在 PinK 扩展宿主中运行。平台根目录的 `package.nls.json` 和 `package.nls.<语言>.json` 会随 SDK 和 npm 组件一起发布。已生成的 ZIP 如果缺少入口文件，需要重新打包。

### FTP 中断后补传并登记版本

如果 `npm run release` 已打完 ZIP，在 FTP 阶段失败，请保留原来的 `.publish` 目录、发布子目录和 ZIP。在原 Windows 或 macOS 打包机的仓库根目录，使用原来的 `DOWNLOAD_BASE_URL` 和发布环境变量。以下示例取自文件名 `cocos-cli-win-261220121600-0.2.0-beta.4.zip` 中的 12 位时间戳。

```powershell
# 先在本地校验，列出将提交的请求
npm run release:resume -- 261220121600

# 确认文件属于同一次发布后，补传并向 DEV、FAT 和 RELEASE 登记
npm run release:resume -- 261220121600 --upload
```

默认查找相同时间戳的 Node.js 和 Electron 目录。两个目录的生成时间可能相差几秒，请按原发布日志核对。如果 `cocos-sdk-win-*` 的时间戳为 `261220121602`，请在两条命令后都加上 `--electron 261220121602`。只构建了一个目标时，使用该目标的时间戳和 `--node-only` 或 `--electron-only`。Node.js 单目标仅登记引擎。用 `--publish-dir <目录>` 指定其他输出目录。补传按标准文件名查找产物，不支持自定义 `--publish-name`。

命令校验 CLI 和已记录的 npm ZIP 摘要，复用原发布选中的 CDN 引擎。对本地引擎，命令从输出目录读取 `engine-sdk-selection.json` 指向的原始 ZIP，并重新校验 SDK。如果原 ZIP 保存在单独的下载目录，请先把它按原名复制到输出目录。

发布包含展开的 npm 分包时，请一并保留 `npm-layout.json` 和宿主目录。补传会核对清单摘要、原始宿主、时间戳、版本和入口包中的下载地址。校验失败时会在上传和登记前停止，请从同一次构建恢复缺失或变动的文件。旧版仅生成 ZIP 的发布仍可补传。

加上 `--upload` 后，FTP 超时为 5 分钟。服务器上同名且 SHA-256 一致的 ZIP 会跳过，内容冲突时停止。全部 ZIP 和展开目录上传或校验成功后，命令补写 npm 回执，再向三个环境提交发布数据。旧版上传中断留下的零字节回执可自动补写，已有回执内容冲突时会停止登记。如果只有部分环境的登记失败，请用 `npm run upload:release-info -- --release-dir <发布子目录> --env <环境> --only <engine|cli|compatibility>` 补交对应请求，避免重复提交已成功的记录。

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

Engine 源码打包前先安装引擎依赖并准备 adapter。独立执行 `pack:engine-sdk` 会重新生成声明文件并强制编译 editor/Web `dev-cli`，运行引擎自己的 `build:min` 生成 `bin/dev/cc-min`，并在 Windows x64 或 macOS 上调用现有模拟器脚本生成 `bin/simulator`、`bin/native-preview` 和 `native/simulator/Release`。原生部分需要引擎版本匹配的 `native/external` 及本机构建工具（CMake 和 Visual Studio 2022 或 Xcode）。所需编译产物验证通过后才写 SDK 目录。`--skip-simulator` 只跳过模拟器编译，已有产物仍需匹配当前源码。

在干净的引擎 Git 仓库中构建时，原生模拟器和运行时各自把引擎提交写入 `simulator-artifact.json`。每次实际重建前都会删除对应的旧标记，构建成功后重新写入。切换提交后，即使引擎版本号不变，也不能复用其他提交或缺少提交记录的旧产物。若重建中断或出现 `Simulator commit mismatch`，请完整重建模拟器及其运行时。此前发布的完整 SDK 仍可按原有清单校验。

`--dry-run` 只预览当前已有文件；它不会执行构建，也不会把尚未编译的文件计入预览。已有预编译产物时可用 `--skip-build` 生成本地快照。直接从源码跳过构建生成的快照不能正式上传。正式发布请使用干净的 Git 工作区执行 `npm run pack:engine-sdk`，或直接运行 `npm run release`。新制品的 `buildProvenance` 必须与引擎提交和文件清单摘要一致。已登记在 CDN 的旧包可以继续复用。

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
| `build-tools` | 引擎的 node_modules，随系统和 CPU 架构不同；包含本机编译模拟器要用的 gulp 等开发依赖 | 第一次构建 |
| `source` | 引擎 TypeScript 源码、Web 模板 | 第一次构建，或编译引擎 |
| `native-common` | 原生引擎源码、各原生平台共用的模板 | 构建任一原生平台 |
| `native-apple` | iOS 和 macOS 共用的 Xcode 打包工具 | 构建 iOS 或 macOS（由 `native-ios`、`native-mac` 依赖） |
| `native-<平台>` | 该平台的预编译库和模板 | 构建该平台 |
| `simulator` | 编译好的模拟器，随系统和 CPU 架构不同 | 构建模拟器；下载源没有时照旧在本机编译 |

分包解压到同一个引擎目录，还原成完整引擎的目录结构。一个分包按路径前缀认领文件，最长的前缀胜出；写了 `extensions` 的分包只认领它路径下以这些后缀结尾的文件，优先于认领同一个前缀的分包，`browser-engine-maps` 就是这样把 `.map` 从 `browser-engine` 里分出来的。构建平台对应哪些分包写在 `engine-parts.json` 的 `platforms` 里；没有列出的平台只要引擎源码。

生成下载源：

```sh
npm run pack:engine-parts -- --dry-run
npm run pack:engine-parts                                   # macOS：any + 本机 host → .publish/engine-registry
npm run pack:engine-parts -- --parts build-tools,simulator  # Windows、另一台 Mac：只补本机 host（any 固定由 macOS 发布）
npm run test:engine-parts
```

`any`（与机器无关的分包）固定由 **macOS** 写入同一份 `index.json`；Windows / Linux 只补 `artifacts[<系统>-<架构>]`。需要在非 Mac 上强行打 any 时用 `--publish-any`（测试用）。

发布顺序和各台机器之间怎么对上：

- **先发基础分包。** 引擎是从基础分包（`engine-parts.json` 的 `base`，现在是 `core`）装起来的，所以一个版本先要有它：下载源里还没有基础分包、这次也不发它的话，命令在写任何文件之前报错。一次发多个分包时基础分包排在最前面。版本只有在基础分包发布之后才写进根目录的 `index.json`、才能成为默认版本。实际流程就是先在 macOS 上发，再到 Windows 上补。
- **只补本机分包的机器不重新算 revision。** 版本的 `index.json` 由发 `any` 的那台机器建立，里面的 `revision` 就是这个版本的 revision，`builtFrom` 记着它是从哪个引擎提交（`engineCommit`）、按哪份 `engine-parts.json`（`catalog`）切出来的。补本机分包的机器核对两件事：自己的 `engine-parts.json` 切法相同；自己的引擎在同一个提交上、没有本地修改（引擎是 Engine SDK 快照时读它的 `engine-sdk.json`）。对上了就直接用索引里的 revision，不比较文件内容——Windows 上 Git 默认把换行转成 CRLF，重新编译的产物也不保证逐字节相同，这些都不影响。提交不同会报错并写出两边的提交。这一条看的是这次运行发不发 `any`，不是看机器：另一台 Mac（比如另一种 CPU 的）用 `--parts build-tools,simulator` 只补本机分包时，同样按提交核对。
- 任何一边没有可用的提交（引擎不是 git 仓库、有本地修改，或者 `any` 是从这样的引擎发的）时，退回到比较文件内容：内容相同才接受。这种情况下换行被转换过的检出对不上，报错里会说明原因。
- **再次发 `any` 的机器也按 `builtFrom` 核对。** 切法和提交这两项对每一台往已有版本里加分包的机器都查，重发 `any` 的那台也一样：`engine-parts.json` 改过（哪怕只改了分包的依赖、文件一个没动）或者引擎换了提交，都会报错。它发的就是 `any` 的文件，所以在这之外仍然按文件内容核对 revision。要按新的切法或新的提交重发这个版本，先删掉下载源里这个版本的目录（或者换一个输出目录），再从基础分包发起。
- **模拟器产物要有对得上的构建标记。** 模拟器的产物被 git 忽略，切换提交之后旧的还留在原地，检出是否干净说明不了它是哪次构建的。所以发布带模拟器产物的分包时读它的 `simulator-artifact.json`。标记是构建的最后一步写的，重新构建时先删旧的，所以没有标记就说明构建没有完成，不发布，不管版本有没有记提交。标记里的引擎版本、系统和架构必须是这个版本、这台机器；版本记了引擎提交的，标记里的提交也必须相同。对不上时报错里写着是哪一项，重新构建模拟器即可。`bin/simulator` 的标记管 `bin/simulator` 和 `bin/native-preview`；`native/simulator/Release` 的标记管整个 `native/simulator`，构建留在 `Release` 旁边的文件也随分包发布，所以同样要有这个标记。
- **编译产物没有构建标记。** `bin` 下的引擎编译产物（声明文件、dev-cli、cc-min 等）也被 git 忽略，但不像模拟器那样带标记；分包命令只切分已经准备好的引擎，不重新编译。所以从源码检出发布时，命令无法证明这些产物是当前提交编译出来的：切换提交后请先重新编译再发布。`pack:engine-sdk` 是在同一次运行里重新编译来保证这一点的，分包命令没有这一步。
- **发布途中不要删版本目录。** 压缩包是在锁外面写的，索引只在锁里面改。往索引里加一个压缩包之前会确认它还在；一次运行刚写完压缩包，版本目录就被删掉重发的话，这次运行报错、不改索引，重跑即可。删版本目录这一步本身不经过锁，请在没有别的机器正在往这个版本发布时再删。
- **`node_modules` 没有构建标记。** `build-tools` 装的是引擎的 `node_modules`，同样被 git 忽略，但没有东西记录它是在哪个提交上安装的，发布时无法证明。能查的是装的版本是否满足引擎 `package.json` 的要求：不满足的列在输出的 `dependencyWarnings` 里并打印到 stderr，不拦截发布。切换提交后请先重新安装依赖再发 `build-tools`。

```text
<下载源>/index.json                      有哪些引擎版本，默认用哪个
<下载源>/<引擎版本>/index.json            每个分包的压缩包、大小、文件数、SHA-256
<下载源>/<引擎版本>/<分包>[-<系统>-<架构>]-<内容哈希>.tgz
```

引擎里有文件不属于任何分包时打包失败，需要先在 `engine-parts.json` 里给它指定分包。`revision` 是对不随机器变化的全部文件（路径、所属分包、内容）计算的 SHA-256，所以把文件挪到另一个分包会得到新的 revision；浏览器和编辑器引擎产物里写着构建机器绝对路径的 `sourceMappingURL` 打包时改成同目录的文件名，换目录构建、再补随机器不同的分包不会被当成另一个构建；同一个版本目录只收同一个 revision 的分包。压缩包按内容命名，索引在压缩包写完之后整体替换，中途中断不会让已发布的索引指向写坏的压缩包；几台机器可以同时往同一个输出目录补分包，索引的读取、合并、写入由输出目录里的 `.publish.lock` 串行。占着锁的进程在本机并且已经不在了，锁会被自动接手；锁里记的进程号正好是当前进程自己的、而当前进程并没有拿着这把锁时也接手（容器每次重启，里面第一个进程的进程号都一样）。有两种情况不会自动接手，等待 10 分钟后报错，报错里写着要删的文件：占着锁的是另一台机器上的进程（从这台机器上分不清它是退出了还是只是慢）；或者锁里记的进程号在本机有进程在用，但可能已经不是拿锁的那个（重启之后进程号会重用）。确认拿锁的进程已经不在之后，删掉 `.publish.lock/<标识>.json` 这一个文件再重跑。这个文件名只属于那一次持锁，删它不会碰到之后别人拿到的锁。压缩包里同一个 inode 的多个文件（硬链接）按各自独立的普通文件打包。把输出目录原样放到任意静态文件服务即可。

使用下载源：设置环境变量 `COCOS_ENGINE_REGISTRY`，或在 CLI 根目录的 `config.local.json` 里写 `engineRegistry`，值是 http(s) 地址或本机目录。两处都没写时，按组件下载的 CLI 用入口包 `cli-entry.json` 里带的引擎下载源。给一个已经装好的引擎补分包时顺序是：环境变量和 `config.local.json` → 装这个引擎时记在 `engine.json` 里的地址 → 入口包带的地址。从镜像装的引擎，之后不设环境变量也接着从那个镜像补。

- 没有指定引擎目录、CLI 也没有自带 `packages/engine` 时，引擎装到 `~/.cocos/engines/<引擎版本>`（`COCOS_ENGINE_STORE` 可改）。版本取工程的 `engineSdk.version`，没有就取下载源的默认版本。目前按“一个 CLI 只用一个引擎版本”来使用：存放目录里已经有这个 CLI 支持的引擎时，没有指定版本的工程直接用已装的（有多个时取最新的一个），不再读下载源的默认版本。同一个存放目录里装了多个版本之后各个工程分别用哪个、下载源换了默认版本之后已装的引擎跟不跟，都不在目前的支持范围内。
- 指定的引擎目录（`--engine-path`、工程 `engineSdk.path`、`config.local.json` 的 `enginePath`）不存在或为空时，引擎装在那个目录里。
- 只有这样装出来的引擎目录会被补装分包。源码目录和整份 Engine SDK 当作完整引擎使用，CLI 不向里面下载，也不检查分包。
- 分包在用到它的地方补装，不依赖从哪个入口进来：创建构建任务时装目标平台的分包，启动场景进程时装场景和预览要读的分包，编译引擎之前装 `source`。SDK 宿主直接调 `Scene.startupWorker`、`Engine.startEngineCompilation` 时和从命令行进来一样。
- 下载按索引核对大小和 SHA-256，压缩包里只接受普通文件。同一个引擎目录同时只有一个进程在装，其它进程等它装完；另一个进程的第一次安装刚开始、目录里已经有了一部分文件时也一样，不会把装到一半的目录当成完整的引擎来用。重装一个分包之前先删掉引擎目录里属于它的旧文件（按 `engine-parts.json` 判断归属，不动别的分包的文件），上一份里有、这一份里没有的文件不会留下。下载源换成了同版本的另一个 revision 时报错，不混装。文件属于哪个分包、分包之间的依赖，CLI 一律按自己的 `engine-parts.json` 算，所以下载源里这个版本如果是按另一份 `engine-parts.json` 切的（索引的 `builtFrom.catalog` 和 CLI 自己的对不上），CLI 不从它安装，报错说明要用发布时的那版 CLI、或者用现在的 CLI 重新发布；`engine.json` 里也记着装进来的分包是按哪一份切的，换了一版切法不同的 CLI 之后，这个引擎目录同样不再使用，报错提示删掉重装。等另一个进程超过 60 分钟（`COCOS_ENGINE_LOCK_TIMEOUT_MS`）时报错并写出要删的锁文件，规则和上面发布用的锁相同。随机器不同的分包（`build-tools`、`simulator`）的记录里写着装的是哪一份；在 Rosetta 和原生 Node 之间切换、或者把引擎目录搬到另一种机器上之后，记录对不上就重新下载这台机器的那一份。`COCOS_ENGINE_REGISTRY` 和 `engineRegistry` 写成相对路径时，记进 `engine.json` 的是绝对路径。

`cocos engine list` 查看已装的分包，`cocos engine install [分包...] [-p 平台...] [--all]` 提前下载，`cocos doctor` 也会列出分包。

## CLI 组件与按需下载

CLI 自己也可以按需下载：npm 只装一个命令入口，里面是命令清单和组件管理，装完连依赖约 4 MB；其余代码和它们用到的第三方依赖分成组件，第一次执行某个命令时下载它需要的组件。

代码先按引用关系分成能力包，写在 `src/core/packs/packs.json` 里，每个包写明自己的源码路径、依赖哪些包、提供哪些命令。下载的单位是组件，写在 `src/entry/catalog.json` 里，一个组件包含一个或几个能力包，外加按路径前缀指定的其它文件。主要的组件：

| 组件 | 能力包 | 什么时候下载 |
| --- | --- | --- |
| `project` | `entry`、`kernel`、`backend` | `create`、`doctor`、`engine`，以及下面所有命令 |
| `assets` | `engine`、`scripting`、`asset-pipeline` | 要打开工程、导入资源的命令 |
| `build-base` | `build-core`、`platform-web-desktop` | 预览或构建。预览和构建共用的部分在这里 |
| `preview` | `preview` | 预览运行时（预览服务命令在单独的 PR） |
| `scene` | `scene` | `start-mcp-server` |
| `build-web` | `builder-common`、`builder-web-*` | `build`、`make`、`run`、`upload`、`publish`；`start-mcp-server` |
| `mcp` | `mcp` | `start-mcp-server` |
| `native-common`、`native-<平台>` | `builder-native-common`、`builder-<平台>` | 构建对应的原生平台 |
| `native-cmake` | 无，只有 `static/tools/cmake/` | 构建 mac、ios、windows |
| `platform-<名字>` | 无，是 `packages/platforms` 下的一个平台插件 | 构建这个平台 |
| `platform-<名字>-<合作方>` | 无，是给一个合作方加密的平台包，只在 `npm run release:npm` 出的组件 ZIP 里 | 这个合作方构建这个平台 |
| `extras` | 无，是没有任何组件引用的依赖和工具 | 不会自动下载 |
| `<组件>-deps` | 无，是这个组件用到的第三方包（`node_modules`） | 跟着它的组件一起下载 |

一个组件里既有 CLI 自己的文件又有第三方包时，打包时自动把第三方包分成 `<组件>-deps`，原组件依赖它，不用写在 `catalog.json` 里。代码每个版本都在变，第三方包很少变，而体积主要在第三方包上；分开之后升级时不用重新下载没变的那一半。平台插件自带的依赖仍在插件自己的组件里。

预览服务只需要 `project`、`assets`、`build-base`、`preview` 四个组件，不需要执行构建的 `build-web` 和场景编辑的 `scene`。公开 npm 入口默认提供的组件是游戏预览 + MCP：`project`、`assets`、`build-base`、`preview`、`mcp`、`scene`、`build-web`（`assets` 只覆盖游戏资源导入与加载，不含独立资源查看器）。PinK 宿主继续打全量组件，输出到另一目录。

`npm run release` 生成的 CLI 组件 ZIP 已包含 npm 入口包。手动生成下载源时，先编译 CLI 并安装依赖，再分别打包组件和入口。

```sh
npm run pack:cli-components -- --dry-run
npm run pack:cli-components                                  # macOS：公开版 any + host → .publish/cli-registry
npm run pack:cli-components:pink                             # PinK 全量 → .publish/pink-cli-registry
# Windows dailybuild：同一输出目录上只补本机 host（any 已由 macOS 写入）
npm run pack:cli-entry -- --registry <组件下载源> --engine-registry <引擎下载源>
npm run test:cli-components
```

```text
<下载源>/index.json                               有哪些 CLI 版本，各自的 revision；这个下载源是公开的还是全量的（profile）
<下载源>/<CLI 版本>/<revision 前 12 位>/index.json   每个组件的依赖、能力包、压缩包大小、SHA-256 和内容摘要
<下载源>/<CLI 版本>/<revision 前 12 位>/<组件>[-<系统>-<架构>]-<内容哈希>.tgz
<下载源>/npm/<包名>-<版本>.tgz                     只有命令入口的 npm 包
```

- `--profile public`（默认）只发布公开组件到 `.publish/cli-registry`；`--profile pink` 发布全部组件到 `.publish/pink-cli-registry`。两套 registry 必须分目录，一个输出目录整个只能是其中一种：根目录的 `index.json` 里记着 `"profile": "public"` 或 `"full"`，公开的修订号索引里也记着 `"profile": "public"`。用另一种 profile 往这个目录里发布会直接报错，什么都不写，新的修订号也一样（它还没有自己的索引，只查它的索引拦不住）。根索引里还没记 profile 的目录（更早的脚本写的）按里面各个修订号的索引判断；那时候写的索引没有 profile 字段，一律算全量，所以更早发布过的公开目录要么删掉旧的修订号目录，要么换一个新目录。输出目录里已有的 `index.json` 不是组件下载源的索引时也报错。
- `--components a,b` 只发布点名的组件，清单必须包含所选组件依赖的组件（否则报错）。列出一个组件时，它的 `-deps` 会一起发布。公开档不能单独点名 `-deps`，它只能跟着它那个公开组件一起发布。索引里已有的其它组件、它们的平台和 `packages.json` 里的记录都保留，所以只重发一个组件不会把别的组件从索引里挤掉。`--components` 不改变档位：不写 `--profile` 就是公开档。公开档只接受公开清单里的组件，点了清单之外的组件直接报错，什么都不写；别的组件用 `--profile pink` 发布到全量下载源。索引里只列组件已经在索引中的平台。
- 一个修订号下必须有放运行时的组件（`project`）：这个修订号里还没有它、这次也不发布它的话，直接报错，什么都不写，根索引不动。只补本机压缩包的机器用和已发布的不是同一份的代码去补一个没有依赖的组件（比如 `extras`）时，就是这种情况：它算出的是一个新的修订号。根索引里这个版本指向哪个修订号，跟着发布运行时组件的那次运行走；只补别的组件的运行不改它。
- 写索引之前会核对索引里登记的每个压缩包都还在输出目录里。有不在的就报错，索引保持原样。两种情况会这样：输出目录里只有这个修订号的索引、没有别的机器发布的压缩包（先把这个修订号的整个目录同步过来）；或者这个修订号的目录在发布期间被清掉过（重新发布应有的全部组件）。
- `any` 固定由 **macOS** 发布；Windows / Linux 只写本机 `artifacts[<系统>-<架构>]`，并保留索引里已有的 any。非 Mac 上要用 `--publish-any` 才能打 any（测试用）。请先 Mac 后 Win：本机修订号下还没有 any 时，非 Mac 的发布直接报错，不写任何文件。
- 修订号按文件字节算，两台机器必须用同一个提交、同一份 lockfile，并且 checkout 不转换换行（Windows 上用 `git clone -c core.autocrlf=false`）。git 把换行转成 CRLF 的 checkout 会算出别的修订号，`pack:cli-components` 和 `pack:cli-entry` 发现后直接报错并列出文件。同一个 registry 目录同时只有一个发布在写（`.publish.lock`），其它的等它写完。
- 索引只在最后写一次：这次要发的压缩包全部写好、索引里每个组件依赖的组件都在之后，才整体替换。发布中途停下时，下载源上还是上一份索引，不会出现组件已经登记、它依赖的组件还没写进来的情况；重跑即可，已经在索引里的压缩包不重写。
- npm 入口：`npm run pack:cli-entry`。`--registry`、`--engine-registry` 写进 `cli-entry.json`；`--name` 换包名和命令名（默认 `cocos`）；`--package-version` 可与 CLI 版本不同。入口里写着修订号，装上之后只到这个修订号下找组件，所以打入口之前同一个输出目录里必须已经发布了这个修订号：索引里有放运行时的 `project` 组件，它和它依赖的组件的压缩包也都在这个目录里、大小和 SHA-256 都和索引里记的一致（安装时两样都查）。否则报错（修订号对不上时说出下载源里现有的修订号）；组件发布在别处时用 `--allow-unpublished` 跳过。同样的内容在同一台机器上再打一次得到同样的字节（时间和权限都写成固定的），文件不动；同名的包已经在而内容不同时报错，不覆盖（换一个 `--package-version`，或者 `--force`）；查那个位置和把包放上去在 `.publish.lock` 里做，两次同时打同名同版本、内容不同的包时只有一个写得进去，另一个报错。
- 每个文件必须恰好归一个组件，否则打包失败。`node_modules` 里的包归到引用它的组件，被多个组件引用时归到这些组件共同依赖的那个，宁可多算不漏。
- 索引里每个压缩包除了自己的 SHA-256，还有一个内容摘要 `digest`：由包里每个文件的路径、内容、是否可执行算出。同样的内容每次打出来的压缩包字节并不相同，所以判断“这个组件和上一个版本一样”靠的是内容摘要，不是压缩包的 SHA-256。
- 含有原生模块、可执行文件或 `static/tools` 的组件按 `<系统>-<架构>` 发布，其余的各种机器通用。是不是原生二进制只看扩展名和文件开头的字节，不看可执行权限（Windows 上任何文件都不报这个权限），所以各台机器算出的修订号一样。在 `catalog.json` 里写了 `static/tools` 下的路径的组件固定按机器发布，不看这台机器上有没有那些工具；点了名（`static/tools/<工具>`）而这台机器该有的工具没装时，`--dry-run` 在 `missingTools` 里列出，真正打包直接报错（先 `npm run download-tools`），不会发布一份不带工具的组件。同一个 revision 下已有的压缩包保留不重写，别的机器可以往同一个下载源里补自己的那一份；`--force` 强制重打。保留之前核对文件的大小和 SHA-256，和索引里记的对不上（文件被改坏了）就重新打一份，索引改记新打的这份。压缩包按内容命名（文件名末尾是 SHA-256 前 16 位），所以已发布的下载地址永远对应同一份内容：重打出不同内容就得到新的文件名，索引改指向它，旧文件原样保留；内容一样则文件名也一样。
- 与机器无关的修订号不包含本机生成的文件：原生二进制、带原生模块的包里 node-gyp 的 `build/`（`config.gypi`、Makefile）、`prebuilds/`、`vendor/`（含 sharp 的 `platform.json`）、`static/tools`。平台插件的收集规则和 CLI SDK 一致：不收 `.npmrc`、`.env*`、`.git` 等，只收发布用的目录，指到插件目录之外的链接直接报错。
- 真正打包（非 `--dry-run`）时，已装的工具按 SDK 的完整性检查核对字节。
- 把输出目录原样放到任意静态文件服务即可，入口包用 `npm publish <下载源>/npm/<包名>-<版本>.tgz` 发布。首次公开发布时应用干净安装对公开 index 跑 `component install --all`，确认只有上述公开组件且 preview / MCP 可用。

使用：

- 组件装在 `~/.cocos/cli/<CLI 版本>-<revision 前 12 位>-<系统>-<架构>`（`COCOS_CLI_STORE` 可改根目录），不同 revision、不同机器架构（比如 Rosetta 下的 x64 和原生 arm64）互不影响。所有组件解压进同一个目录，结构和一份完整的 CLI 一样。
- 合作方就是 client 的名字，取环境变量 `COCOS_OAUTH_CLIENT_ID`，没设就是 `cocos-cli`。CLI 看到的组件是所有 client 共用的加上自己这个合作方的：构建一个平台时装的是给自己加密的那个包，别的合作方的包装不到，`component list`、`component install --all` 里也没有。下载源里这个平台只有别的合作方的包时，构建和 `component install -p` 都直接说明“只给别的 client 发布了”，并写出当前的 client 和这个环境变量，不会装别人的包。每个合作方的包有自己的组件名（`platform-<目录名>-<合作方>`）和自己的平台目录（`packages/platforms/<目录名>@<合作方>`），同一台机器上几个 client 的包并排放着：一个 client 装自己的包不会动别的 client 的目录，别的 client 正在跑的构建不受影响，来回换 client 也不用重装。安装记录里记着这个包是给哪个合作方装的，别的合作方的目录不当作可用的平台。
- 下载源取环境变量 `COCOS_CLI_REGISTRY`，没有设置时取入口包 `cli-entry.json` 里的地址，再没有就取上次装组件时记在组件目录 `.cli-components/cli.json` 里的地址，值是 http(s) 地址或本机目录。所以靠环境变量装过一次之后，不设环境变量也能接着用、接着补装。Mac 和 Windows 的组件修订号、下载源不同时，`cli-entry.json` 用 `platforms` 按机器记下各自的修订号、组件下载源和引擎下载源；先认 `<系统>-<架构>`，再认系统名。这台机器没有对应的一份时，入口直接报错。
- 下载按索引核对大小和 SHA-256。同一个目录同时只有一个进程在装，其它进程等它装完。锁的规则和引擎分包的锁相同：占着锁的进程在本机并且已经不在了，自动接手；别的机器上的进程留下的锁、进程号在本机被别的进程占用的锁不自动接手，等待超过 60 分钟（`COCOS_CLI_LOCK_TIMEOUT_MS`）报错，报错里写着要删的文件，确认那个进程已经不在之后删掉它再重试。本机存着的索引里没有这台机器的压缩包（别的机器先装过）或不认识要装的组件时，会向下载源重新读一次索引；同一个进程 10 秒内不为同一个缺口重复读，过了之后会再读，所以一直开着的进程（MCP）不用重启也看得到下载源事后补发的压缩包。安装记录（`.cli-components/components/<组件>.json`）是空的、写了一半的或者是别的组件的，都当作没装，用到时重装。`packages/platforms` 里下载源提供的平台插件（目录名对应的组件就是提供这个平台的组件）也一样，没有完整的安装记录不使用；其余目录是本机自己放的插件，不看安装记录。开始解压一个组件之前在 `.cli-components/installing/<组件>.json` 留一个记号，装完才删：公开的和全量的下载源装进同一个目录，全量源的组件解压到一半之后换成公开源，它留下的平台目录仍然算解压到一半的，不会被当成本机自己放的插件。解压到一半的平台目录连配置文件也不加载，同一个进程随后把组件装完，用的是装完之后的配置。
- 装一个组件失败时（压缩包在下载源上已经不在，或者大小、SHA-256 和本机存的索引对不上），向下载源重读一次索引；下载源给这个组件登记的是另一份压缩包（同一个修订号重新发布过）就装那一份，还是同一份就报原来的错。每个组件在一次安装里只换一次：换来的那一份也装不上就报错并放开锁，不再问下载源。
- 只有 npm 装的命令入口、以及由它装出来的目录会下载组件。源码目录和整包 CLI SDK 当作完整的 CLI，不下载也不检查。

升级：

```text
~/.cocos/cli/
├── cache/<组件>-<内容摘要>.tgz                      下载过的压缩包
├── <CLI 版本>-<revision 前 12 位>-<系统>-<架构>/    正在用的版本
└── <CLI 版本>-<revision 前 12 位>-<系统>-<架构>/    之前最近用过的版本
```

- 用 npm 装上新版本的入口包之后，新版本装进另一个目录。之后新执行的命令用新目录。
- 下载过的压缩包留在 `cache` 里，文件名是组件名加内容摘要。新版本里内容摘要没变的组件直接从缓存解压，只下载变了的。缓存的文件解不开时丢掉重新下载。
- 每次装完组件后清理：这台机器上的版本目录只留正在用的和之前最近用过的一个，更早的删掉；缓存里留下的版本都用不到的压缩包也删掉。别的系统架构的版本目录不在这里清，它们还用得到的压缩包留着。
- 清理只认名字和自己的记录对得上的版本目录，`~/.cocos/cli` 下别的文件和目录不碰。整个版本目录被搬到别处使用时，不缓存也不清理。
- 下载源的索引里没有内容摘要时（旧的下载源），和以前一样每次下载，不缓存。

`cocos component list` 查看已装的组件，`cocos component install [组件...] [-p 平台...] [--all]` 提前下载。`component list` 和 `component install --all` 每次都向下载源读一次索引（读不到就用本机存的），所以下载源事后给这台机器补发的压缩包看得到；点名安装组件或平台时，本机存的索引里没有要装的东西才重读。`--all` 只装这台机器装得上的组件：组件自己、或者它依赖的某个组件没有这台机器能用的压缩包时，这个组件跳过，其余的照装。`-p` 里有下载源不提供的平台时报错退出，什么都不装，并列出它提供的平台。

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
