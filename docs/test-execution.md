# 测试执行

## Unit 分组

`npm test` 和 `npm run test:quiet` 顺序启动两个 Jest 进程：

1. parallel：`maxWorkers: 2`，关闭 `detectOpenHandles`，不加载项目清理钩子。
2. serial：等待 parallel 进程退出后，以 `--runInBand` 执行其余测试。

PR Test 把串行文件拆成三片：主任务跑 `--serial-shard=1/3 --exclude-isolated`，Windows 的 `pr-test-serial` 跑 `--serial-only --serial-shard=2/3` 和 `3/3`，macOS 由 `pr-test-serial-macos` 顺序跑这两片，同样排除独立文件。安装测试在 `pr-test-agent-install` 里用 3 个 worker 跑。Windows 把合同测试和 Web 试玩客户端合同分别放到 `pr-test-agent-install-contracts` 与 `pr-test-agent-install-web-client`；macOS 在同一个安装作业里继续跑这两项，避免托管 runner 排队被取消。这些作业都设置 `COCOS_TEST_CLI=dist`。安装和合同作业走已经编译好的 `dist/cli.js`。Web 客户端直接跑 `client.test.cjs`。本地默认仍用 `tsx` 跑 `src/cli.ts`，并由 `tests/agent-install-web-client.test.ts` 调用同一份客户端合同。合同测试内部的 Node 用例用 `--test-concurrency=4`。分片按 `workflow/serial-durations.json` 里的耗时装箱，避免慢文件挤在同一片。E2E 拆成 `pr-test-e2e`、`pr-test-e2e-builder`、`pr-test-e2e-cli-build`，Windows 另有 `pr-test-e2e-windows-build`。Windows 构建用例再按 web-desktop 和 web-mobile 分到两个作业；macOS 在一个构建作业里跑完这两个平台。类型检查、CLI 组件和模拟器构建在 `pr-test-checks`。同一进程里对已构建 CLI 的 dry-run 规划会复用第一次结果。模拟器运行时按引擎和构建脚本缓存，命中且产物完整时跳过重编。引擎内部资源库 `packages/engine/editor/library` 按引擎提交缓存，命中后场景和 E2E 启动不再重新导入这批内部资源。本地默认仍一次跑完全部串行文件。Windows 作业使用 bash，这样 `npm run` 后面的分片参数能传到 `workflow/test.js`。

普通 `test/it` 在同一文件内仍顺序执行。第一组测试失败后继续执行第二组，最终返回失败；进程启动失败或被中断则停止。

并行文件列在 `workflow/parallel-tests.json`，新文件默认串行。加入白名单前，需要确认测试及其依赖不修改共享项目、引擎缓存、输出目录或服务状态。

| 测试类型 | 处理方式 |
| --- | --- |
| 纯逻辑、schema、完全 mock 的 API | 可以加入并行白名单 |
| 使用 mkdtemp 的文件测试 | 确认读写和清理均限定在独立目录后加入 |
| config-sync、资源操作/导入、脚本编译、真实场景 | 保持串行；这些测试共享 fixture、library 或引擎状态 |
| e2e/ | 保持单 worker；自动端口分配尚不能隔离共享项目和资源目录 |

`npm run test:groups` 使用 Jest 实际发现结果，检查白名单路径有效、两组互斥且并集等于原测试集。分组仅覆盖根 Jest 配置的 `src/core` 和 `tests`；AssetDB 包、类型包和 `e2e/` 保留各自入口。`src/core/scene/test/*.e2e.test.ts` 属于根 Jest 配置，仍在串行组。

## 命令

```sh
npm test
npm run test:quiet
npm run test:quiet -- --serial-shard=1/3
npm run test:quiet -- --serial-only --serial-shard=2/3
npm run test:quiet -- --serial-only --serial-shard=3/3
npm run test:parallel
npm run test:serial
npm run test:groups
node --test workflow/test-runner.test.cjs workflow/postinstall.test.cjs
# 仅覆盖 parallel 的 worker 数量
npm test -- --maxWorkers=4
```

`npx jest` 仍使用基础配置，默认单 worker。不要从多个终端同时运行共享项目测试；调度器只保证本次调用的两个阶段不重叠。

`test:watch`、`test:coverage` 保留单次完整 Jest 调用。向 `npm test` 传入 watch、coverage、JSON/outputFile 或 detectOpenHandles 时，也使用一次完整串行调用，以保留交互行为和完整报告。自定义 config/projects/filter 请直接调用 Jest。

路径筛选允许其中一组为空。调度器先做一次不执行测试的文件发现检查；两组均无匹配时返回失败，除非显式指定 `--passWithNoTests`。

`test:quiet` 的 `--silent` 会屏蔽测试中的 console 输出，断言失败和异常栈仍会显示。`detectOpenHandles` 用于排查未关闭的定时器、连接等资源，有额外开销，不应用它测量并行性能。

普通运行默认关闭 `detectOpenHandles`。需要定位泄漏时执行 `npm test -- --detectOpenHandles`，该命令仍使用一次完整串行运行。

配置校验的 mock 用例放入 parallel 组，真实场景 UUID/URL 校验放在资产查询文件中，共用其项目初始化。

## E2E 环境

每次运行使用 `e2e/.workspace/run-*` 独立目录。全局 setup 启动一个 MCP 服务，并通过环境变量传递端口和项目路径；普通 API 测试文件连接该服务，不重复复制项目或启动服务。文件开始时关闭当前场景，文件结束时关闭客户端连接，全局 teardown 最后停止服务并清理工作区。构建、prefab 操作和自定义端口测试各自使用单独的项目和服务，避免复用残留的引擎与资源状态。

E2E 仍以单 worker 执行。共享服务中的当前场景和资源状态不能并发修改；后续并行需要为每个执行组分配独立服务和项目。

## CI 构建

共享 `setup-env` action 在安装步骤设置 `COCOS_SKIP_POSTINSTALL_BUILD=true`。postinstall 仍编译引擎、生成 cc 模块和 i18n 类型、下载工具；CLI 在后续 `Build project` 步骤构建一次。

该开关只在安装步骤生效。本地安装仍执行完整 postinstall。使用共享 setup 的 workflow 无需再次从根目录执行 `npm ci`。

共享 setup 缓存 npm 下载目录和 `static/tools`，安装与构建步骤仍每次执行。npm 缓存按系统、架构、Node 版本、根 lockfile 和 `repo.json` 区分；依赖变化时可以复用同平台的已下载包。工具缓存按系统、架构、minimal 模式和下载脚本内容精确匹配，不回退到旧版本工具。

CI 工具下载失败会终止安装，缓存仅在安装成功后保存，并在测试开始前完成保存。PR 检查会缓存引擎源码和引擎依赖；命中后用 `workflow/engine-source-ready.js` 核对 tag 与 `node_modules`，一致则跳过重新 fetch 和 `install:engine`。编译产物仍按 Editor/Web 快速编译缓存复用。PR 检查还会缓存 CLI 的 `node_modules`、`packages/asset-db/node_modules` 和 `dist` 等构建产物；命中后仍重新执行构建，只保留已有输出做增量编译。测试项目不缓存。首次运行填充缓存，后续命中时才可评估收益；比较环境准备总耗时时需包含缓存恢复与保存的时间。

单元测试、串行分片和 `pr-test-checks` 会生成公开 DTS，因为这些作业要核对 `packages/cocos-cli-types`。E2E 和安装作业跳过公开 DTS。Check DTS 使用 `build-profile: dts`：安装引擎声明、生成 cc-module 类型并编译 TypeScript，跳过引擎快速编译、工具下载和引擎选择测试。仅文档变更时，`workflow/ci-pr-changes.js` 会跳过 PR Test 和 Check DTS；`static/` 下的运行时说明仍会跑全量检查。仅 DTS 文件变更时仍跳过 PR Test，Check DTS 继续运行。

## 耗时对比

PR Test 在 unit 执行前恢复 `.cache/jest`，测试成功后保存。缓存按系统、架构、Node 版本、依赖和测试配置区分，并以提交 SHA 更新；后续提交可恢复相同配置下的最近缓存。修改 CI Node 版本时需同步更新缓存键中的版本。

该缓存包含 Jest 转换结果，不包含测试项目或引擎运行状态，也不跳过类型检查。当前 ts-jest 的缓存键包含依赖文件修改时间，重新检出和安装依赖可能降低命中率。评估收益应包含恢复、测试和保存三个步骤；本地连续运行的热缓存收益不能直接代表 CI。

使用相同 Node 版本、构建产物和缓存条件，对比步骤墙钟时间、测试文件/用例数量及失败、跳过情况。Windows 原生构建在单独的 `pr-test-e2e-windows-build` 作业里，不能和 macOS 的 CLI 构建作业直接对比。

调度器输出每组墙钟时间。需要文件级耗时和堆使用量时，分别生成报告：

```sh
npm run test:parallel -- --json --outputFile=parallel-results.json --logHeapUsage
npm run test:serial -- --json --outputFile=serial-results.json --logHeapUsage
```

比较 `testResults[].perfStats`，并区分首次运行和重复运行。失败导致的超时不应作为正常用例性能。
