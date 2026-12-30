# Cocos 游戏开发技能包和 CLI 工具

从游戏根运行 `cocos agent install`。安装器把 Markdown 知识和 Node 工具写入各自的目录，再生成项目 Hook 配置。Agent 从 `AGENTS.md` 进入指南，按当前任务读取一个专题，使用 `cocos tools` 调用实际工具。

默认安装沿用 Cocos CLI 已要求的 Node.js 22.17 或更高版本。SQLite、文件操作、Git 子进程和本地预览服务器均由 Node 处理。开发者可以用现有 Git 运行暂存区检查。需要自动 Web 试玩时，才需要 Playwright 和本机 Chromium 或 Chrome，已有浏览器可以复用。`cocos agent install --with-browser` 在缺少工具时按需准备它们。

## 按任务选用工具

`cocos tools profile --guide` 只读工程版本和选中的 SDK，返回通用指引和当前主版本的一个专题。Creator 2.x 读取 project.json，3.x 和 4.x 优先读取 package.json 的 creator.version，应用版本不作为引擎证据。可传 `--engine <同版源码>` 核对版本。旧工程继续使用匹配的 Creator 导入、预览与构建。版本不明或冲突时先核对来源。

新工程沿用 PinK 默认值。按实际宿主选择 `cocos agent install --host codex` 或 `cocos agent install --host claude`，可附加 `--with-browser`。重复执行可追加另一宿主，升级保留已选组合。工具保留已有自定义 Hook，遇到冲突停止安装。Codex 需在本地受信任项目中用 `/hooks` 审阅具体命令。Claude Code 需支持 command args 且 PATH 能找到 Node.js 22.17+。不要自动批准工作区权限。宿主负责推理、规划和继续执行，Cocos 不启动模型或常驻角色。

### 何时锁定 Game Goal

简单修改沿用现有试玩。需要独立复核、跨轮修复或有明确帧预算时，由需求负责人先核对 `settings/game-agent-playtest.json` 中的原始目标、操作与对照步骤。验收方锁定方案，开发方只改实现。

Cocos 4.x 的 profile 会返回 `sceneFormat`。按[JSON 场景方案](../../static/game-agent/cocos-game-development/references/web-playtest.md)或[文本场景方案](../../static/game-agent/cocos-game-development/variants/text/references/web-playtest.md)填写 `scene` 和 `extraScenes`。回放在输入前核对每个页面的启动场景 UUID 与主场景 `.meta` 是否一致。遇到同名场景误载时，查看 `browser.json` 的 `launchScenes`。

以下命令在托管 Web 工程根运行。

```sh
cocos agent goal set
cocos agent goal verify
cocos agent goal status
```

一次只跟踪一项计划。项目本地状态在忽略的 `.cocos-agent/game-goal.sqlite3`。可用 `pause`、`resume` 暂停或恢复。变更目标须先征得开发者同意，使用 `clear <id>` 清除后重设。此约定用于防止意外漂移，具有项目写权限的人仍能修改本地数据。锁定后不会自动评价未写进方案的需求。

建议在同一终端环境执行 `goal verify` 和 `goal status`。如果试玩宿主使用的工具或构建环境与调用端不同，目标验收会改在调用端执行，需要能在本地启动浏览器。普通试玩仍可使用宿主。

聊天里保留本轮原文绑定。由助手执行开工提示中的 `cocos tools playtest bind`，再用 `cocos agent goal verify` 一次完成试玩和复核。Stop 复核本轮同版证据，失效才重测。单独在终端运行不需要聊天绑定。检查失败时从 diagnostic 和 evidence 找首错，修实现后重试。退出码 0、1、2 分别对应验收通过、验收失败、无法确认。status 查询本身不发起浏览器。自有试玩脚本继续用原流程，不会直接签发托管 Game Goal。

### 画面、性能与编辑器状态

在已有方案中按需加入以下顶层字段。示例用 60 个有效帧间隔和一块预先选定的玩家区域，预算由游戏自行确定。

```json
{
  "quality": {
    "performance": { "samples": 60, "maxP95Ms": 50 },
    "visual": [{ "region": [0.5, 0.78, 0.4, 0.2], "color": [20, 225, 249], "tolerance": 42, "minRatio": 0.002 }]
  }
}
```

浏览器在最后一步后统计 Cocos 帧计数前进时的帧间隔，每次请求性能验收重新采样。游戏截图隐藏统计面板后，按左上角为原点的归一化矩形核对目标颜色占比。该结果不代表真机 GPU 耗时或主观美术质量。详细观测、无输入对照、截图和逐帧数据留在 evidence 对应目录。

在 JSON 场景中，`cocos tools headless snapshot --node Canvas/Score` 复用已就绪的 MCP 工程后端。需要核对预期时运行 `cocos tools headless verify --scene db://assets/Goal.scene --node Canvas/Score --component cc.Label --property string --equals '"Cocos QA"' --asset db://assets/Goal.scene`。用 `--node / --property name` 读取根节点名称。打开预制体时，`--scene` 传预制体的资源地址，后端需要支持按 UUID 查询资源。命令只读。缺少后端或所需查询时返回 UNVERIFIED。持久化要另行保存、重开。

文本场景连接编辑器且提供当前场景查询时，可用 `cocos tools headless snapshot` 核对场景身份。当前 MCP 不提供文本场景的实时节点和组件查询。读取已保存的 YAML，用 `tscene-validate` 校验文件，运行时行为另行试玩。

## CLI 如何找到工具

| 文件 | 职责和调用方式 |
| --- | --- |
| `src/cli.ts` | 从分包清单加载并注册命令，统一处理 CLI 参数和全局 SDK 选择。 |
| `src/core/packs/packs.json` | 在 `kernel` 包声明 `agent` 和 `tools` 命令，加载各命令模块的默认导出。 |
| `src/commands/agent.ts` | `install` 调用安装器，`update` 查看本机分发版本，`update --confirm <id>` 执行获准的增量更新。 |
| `src/commands/tools.ts` | 将公开命令映射到固定的工具文件。用当前 Node 启动工具、传参并传回退出码。`playtest bind`、`playtest --serve` 和普通 `playtest` 分别进入绑定、宿主和作者试玩路径。 |
| `.gitignore` | 排除下载到 `static/tools` 的 SDK 二进制。跨平台的 Cocos 游戏工具随 `static/game-tools` 正常跟踪和分发。 |
| `package.json` | npm 分发清单沿用 `static` 和 `docs`，因此同时包含知识、工具和说明。此次迁移沿用原有 Node 运行时及依赖。 |
| `readme.md`、`README-zh.md` | 面向开发者的接入方式、工具命令、可选试玩依赖和升级入口。 |

## 安装和升级

以下工具路径相对于 CLI 的 `static/game-tools/cocos-game-development/`。安装后，项目里的执行文件位于 `tools/cocos-game-development/`。PinK 从 `.github/hooks/` 加载 JSON 配置。它用 `.cocos-agent/hook-node-path` 找到安装时登记的 Node，即使从图形界面打开 PinK 时没有终端 PATH，也能启动同一入口。

| 文件 | 职责和调用方式 |
| --- | --- |
| `setup.cjs` | 安装总入口。验证项目及运行时，选择当前 SDK，保留工作区中的显式 Hook 设置。处理已有自有预览客户端、可选的 Playwright/Chromium 准备、安装完成提示。 |
| `scripts/agent-release.cjs` | 读取 CLI 版本和分发文件摘要。区分同版本的内容变化，忽略测试、时间戳和文本换行差异。在本机工具配置里单独记录分发位置。 |
| `scripts/agent-update.cjs` | 复用开工检查与本地状态，按项目和候选版本去重。核对确认编号、分发来源和内容，预检通过后才写入变化文件。 |
| `install.cjs` | 安装 Markdown、工具、项目入口和 PinK Hook。分别记录 SHA256 清单。写入前检测共享运行时依赖冲突。显式升级可恢复经清单确认的换行转换，保留其他本地定制。 |
| `legacy-web.cjs` | 识别旧版分发的试玩客户端和配置。核对脚本摘要，再解析旧配置中嵌入的 SDK、Node、Playwright 和浏览器路径。迁移过程由 Node 完成。 |
| `previous-install.json` | 旧版分发文件的摘要清单。安装器据此判断遗留文件是否是可以升级的原分发文件。 |

`--upgrade` 会迁移能核对出归属的旧文件并保留已有定制内容。`package.json` 的 npm 脚本仍直接引用旧版 Python 试玩入口或配套脚本时，升级暂停并指出脚本名。例如，将 `py -3 bench-preview.py` 迁移为 `cocos tools playtest` 后再次升级。维护者可以用 `--use-project-preview` 登记自有 `bench-preview.cjs`、`.js` 或 `.mjs`。编辑已登记的脚本后，核对内容并同时传入 `--upgrade --use-project-preview` 更新摘要。下一次启动预览前还会核对实际执行的入口字节。

托管 Web 试玩按工具分别选择路径。安装时的 `--node`、`--playwright` 和 `--chrome` 优先，并保存到本机的项目配置。后续准备浏览器和试玩时，已显式登记的路径优先于 `COCOS_AGENT_NODE`、`PLAYWRIGHT_MODULE` 和 `CHROME_BIN`。环境变量仍可覆盖自动发现的路径。旧配置没有记录路径来源时，重新显式指定一次即可固定。

| 游戏工程生成的文件 | 用途 |
| --- | --- |
| `AGENTS.md` | 从游戏需求进入本项目的 Cocos 指南。已有团队入口时由维护者合并。 |
| `docs/game-agent/cocos-game-development/GUIDE.md` | PinK 按需读取的主指南，团队已采用 `.agents/skills/` 时继续使用该布局的 `SKILL.md`。 |
| `.vscode/settings.json` | 在缺少明确设置时补充 `chat.useHooks`。保留已有的启用或关闭选择。 |
| `.github/hooks/cocos-game-development-startup.json` | 提交时启动引擎检查。 |
| `.github/hooks/cocos-game-progress.json` | 登记提交及工具调用前后的重复读取保护。 |
| `.github/hooks/cocos-game-development-preview.json` | 关联本轮需求并在 Stop 时核对试玩。自有预览可使用维护者选定的执行模式。 |
| `.github/hooks/cocos-game-preview-feedback.json` | 将可归属的终端回执传给项目交付检查。 |
| `.cocos-agent/skill-install.json`、`tools-install.json`、`web-install.json` | 分别保存已分发知识、工具和 Web 入口的摘要。`web-install.pending.json` 用于首次生成中断后续跑。 |
| `.cocos-agent/agent-release.json` | 记录已接入的分发版本、内容摘要和安装布局。逐文件的分发基线单独保存，保留的本地修改不会被作为新版内容登记。 |
| `.cocos-agent/hook-node-path` | 本机 Node 路径。每台开发机安装时登记，文件由项目内的忽略规则排除。 |
| `.cocos-agent/preview-client.sha256` | 登记实际获准执行的项目预览客户端。 |
| `tools/cocos-game-development/web-playtest/bench-preview.cjs` | 安装器打包出的试玩运行入口，连同回放与所需工具模块一并纳入摘要。 |
| `tools/cocos-game-development/web-playtest/web-request.cjs`、`web-source.cjs` | 项目本地的 Web 请求入口和源码状态工具。 |
| `.cocos-agent/web-playtest.md` | 安装后的 Web 方案格式说明。Agent 写入 `settings/game-agent-playtest.json` 时使用。 |

## Agent 工具包更新

PinK 的开工 Hook 与独立 CLI 都复用 `cocos tools engine-update check` 的检查结果。只读本地分发目录，不访问 npm 或 Git，也不运行候选安装器。构建用的 `--sdk` 可以和分发 CLI 不同。CLI 版本号单独变化不触发更新。开工检查把通知编号存在本机学习库中，内容未变时不增加模型上下文。

| 状态 | Agent 的处理 |
| --- | --- |
| `AGENT_UPDATE` | 报告可用版本，询问开发者。暂缓时继续当前任务。明确同意后由 Agent 运行回执给出的 `cocos agent update --confirm <id>`。 |
| `AGENT_UPDATED` | 报告实际写入和保留数量。若托管试玩客户端发生变化，重启之前启动的试玩宿主。 |
| `AGENT_CURRENT`、`AGENT_OLDER_CLI` | 只在主动查询时返回。内容相同或本机 CLI 版本较旧时保留当前安装。 |

确认编号只适用于当前工程、已装版本和本次候选。升级前同时检查 Markdown、工具及托管试玩客户端。保留本地修改、删除、自有预览、工作区设置与自定义入口。共享运行时或试玩摘要冲突会阻止整批写入。升级不会授权引擎学习或更换 SDK。

暂缓后可用 `cocos agent update` 再次查询。已有 Node 版项目的旧 Hook 不会自行发现新增的检查入口，可先由 Agent 用新版 CLI 执行一次开工检查或主动查询。仍使用旧 Python 布局的工程通过 `cocos agent install --upgrade` 迁移。

## 引擎增量学习

开工先执行 `cocos tools engine-update check`。它核对项目实际使用的 CLI、Engine SDK、声明和相关文件，记录版本、日期与指纹。版本内容没有变化时复用之前的结果。发现变化时，Agent 根据项目的 Markdown 规则向开发者说明，并遵循本地学习、同步指定 Git 上游或暂缓的选择。

`cocos --engine-path <目录> tools engine-update sources` 和 `cocos --engine-path <目录> tools capabilities --project <项目>` 只在本次检查中使用指定目录。项目指定了版本时，临时引擎的版本必须与之匹配。后续检查仍使用原来的绑定。需要为学习工具保存目录时，单独使用 `cocos tools engine-update --engine <目录> sources`。

开发者批准后，`plan` 和 `diff` 按主题查差异，`apply` 再次核对目标指纹、同意状态和受影响主题，随后一次写入验证过的用法。`notes` 和 `remember` 读写项目经验。原有 `.cocos-agent/engine-state-v1.sqlite3` 持续使用，数据库里的压缩 JSON、主题和文件摘要格式沿用原版。

| 文件 | 职责和调用方式 |
| --- | --- |
| `scripts/engine-update.cjs` | 学习主入口。处理 `check`、`task`、`sources`、`begin`、`register`、`defer`、`plan`、`diff`、`apply`、`notes`、`remember`、能力探针和上游命令。维护学习数据库事务。 |
| `scripts/engine-state.cjs` | 统一读写学习库和旧版引擎绑定。保留已有 Git 忽略规则并补齐数据库与日志文件的排除项。 |
| `scripts/engine-format.cjs` | 生成稳定的 JSON、SHA256 和时间戳。维持旧版指纹的序列化规则，让原基线可复用。 |
| `scripts/engine-diff.cjs` | 比较新旧文件内容，生成有限长度的逐行差异。本地 SDK 没有 Git 历史时也可核对已有快照。 |
| `scripts/engine-selection.cjs` | 学习、安装和浏览器试玩共用 SDK 选择规则。CLI 优先读取项目 `package.json` 的 `cocos.toolchain.engine`，其次读取 `~/.cocos/engines/config.json` 的全局默认引擎。直接运行拆分 CLI 时可用当前 CLI 目录兜底。 |
| `scripts/engine-sources.cjs` | 按主题采集引擎、CLI、声明、项目配置及平台产物，缓存摘要和旧内容。覆盖 SDK 的 `bin/dev/cc-min`、`bin/simulator` 和 `bin/native-preview`。 |
| `scripts/engine-baseline.cjs` | 首次登记时识别有可比历史的参考版本。可比时从该基线计算增量，否则记录当前观测。 |
| `scripts/engine-upstream.cjs` | 按设置查询 Git 上游。开发者确认同步且目标满足现有保护条件后，才执行快进更新。 |
| `scripts/engine-probe.cjs` | 校验并规范运行环境与工具能力的观测结果。探针随实际 SDK 和目标记录。 |
| `scripts/engine-tasks.cjs` | 给任务选择一个可按需读取的专题，输出可用 API、示例和对应验收动作。 |
| `scripts/scene-hint.cjs` | 从已保存场景和脚本引用找出可复用的节点及组件挂载，帮助 Agent 就地修改。 |
| `scripts/capabilities.cjs` | 在当前声明、引擎配置、CLI 工具及源码中查询符号。用于复核实际版本的 API 和引擎能力。 |

## 验证工具

| 文件 | 职责和调用方式 |
| --- | --- |
| `scripts/check-assets.cjs` | `cocos tools check-assets` 检查 Git 暂存区里的资产与 `.meta` 配对、元数据 JSON 和场景局部 ID。配对检查覆盖导入器登记的具体扩展名，包括 `.skel`、`.chunk`、`.webp` 和配套的 `.atlas`。 |
| `scripts/check-script.cjs` | `cocos tools check-script` 用选定 SDK 的 Babel 和 Cocos TypeScript 预设做语法解析，保留文件、行列和诊断。项目 API 类型另查实际引擎声明。 |
| `scripts/check-effect.cjs` | `cocos tools check-effect` 调用当前 SDK 的 Effect 编译器，列出实际生成的 technique、pass 和 shader。 |
| `scripts/cocos-mcp.cjs` | `cocos tools mcp` 连接已就绪的本地 MCP，查询、读取 schema 或按显式请求调用工具。 |
| `scripts/project-files.cjs` | 为独立验收、内置试玩和构建副本提供共享清单和源码摘要。按 `asset-db.mount` 声明和开关解析资源目录，合并重叠路径。同步核对 `engine-mangle-config.json`、自定义启动图和脚本映射。仅在副本内重定位工程内的绝对 `script.importMap`、映射键、目标和作用域。 |
| `scripts/playtest-modules.cjs` | 复用 Cocos 的 Babel 预设和 ModLo，按导入文件的模块类型解析依赖，区分 ESM 局部函数与 CommonJS 包装器生成的加载。追踪 `data:text/javascript` 转发的静态引用。副本无法隔离引用或选中不同模块时停止验收。 |
| `scripts/playtest-templates.cjs` | 复用 CLI `BuildTemplate` 的文件查找逻辑，逐个选择任务目录、平台目录或 `common` 的模板和静态文件。只从选中的 `index.ejs`、`index.js.ejs` 和 `application.ejs` 追踪相对路径 include。明确引用的片段即使位于其他平台目录也会纳入摘要和副本。检查时不执行模板，无法确认的动态路径会提示待验。 |
| `scripts/playtest-inputs.cjs` | 核对 CLI、导入引擎、编译引擎、内置扩展和依赖。每次重新解析链接，跟踪实际目录上层的 `node_modules`，相同目录只扫描一次。托管试玩与独立构建共用同一规则。构建期间允许编译器在所选引擎的 `bin/temp` 生成缓存，其他文件仍参与源码核对。回放和回执复用都核对构建后的完整指纹。 |
| `src/commands/build.ts` | 独立 Web 门禁使用 `cocos build --playtest-proof`。解析 `--build-config` 时保留路径和同一份字节的 SHA-256。完成导入和必要分包准备后登记导入引擎和 `engineInfo.typescript.path` 使用的编译引擎，构建结束时复核输入并保存产物摘要。普通构建无需启用。 |
| `scripts/playtest-gate.cjs` | `cocos tools playtest-gate` 核对最近一次试玩的配置、游戏指纹、预览构建、四项验收、无输入对照和独立截图。每次重建分配新 ID。旧版构建记录需要重新构建和验收。 |
| `scripts/playtest-build.cjs` | 独立验收分别复核同源静态资源的正文和响应摘要。状态码、MIME、CSP 等执行条件变化会让旧回执失效。拒绝重定向、无法复核的请求变体和不完整响应。托管试玩检测外部网络输入，决定能否复用结果。 |
| `scripts/playtest-control.cjs` | 两种试玩共用画布检测和无输入对照。比较正常帧与移开画布内容后的参考帧，恢复样式和优先级。整张截图的颜色数只供诊断，CSS 留边的颜色不能用于证明画面有效。 |
| `scripts/playtest-web.cjs` | 用 Playwright 打开预览，实际聚焦、按键、点击和读取运行状态。分别核对就绪、移动、跳跃和射击画面，输出结构化验收报告。 |
| `scripts/serve-web.cjs` | `cocos tools serve-web` 在本地回环地址提供已有 Web 构建。项目自动试玩也复用同一文件服务。 |
| `scripts/test-effect-pixels.cjs` | 编译 Effect 并测试选定像素，供图形专题验证实际输出。 |
| `scripts/test-effect-sprite.cjs` | 在 Sprite 路径验证 Effect，区分 shader 编译和 Sprite 材质绑定。 |

## Hook 和 Web 试玩如何串起来

开工 Hook 检查和提示引擎状态。项目 Web Hook 把本轮用户需求关联到试玩方案。PinK 从图形界面启动且终端找不到 CLI 时，Agent 可执行回执里用已登记 Node 生成的试玩与绑定命令。试玩客户端用实际 SDK 构建隔离副本，执行浏览器输入，输出分阶段回执。Stop 核对本轮需求与当前源码。当前版本已经通过时直接交付，玩法失败时返回第一处诊断和对应引擎资料。

| 文件 | 职责和调用方式 |
| --- | --- |
| `hooks/hook-io.cjs` | 读取限长的 UTF-8 Hook 事件，以 ASCII 转义输出 JSON 便于宿主跨代码页解码。管理项目临时状态和 SQLite 事务，并生成使用当前 Node 的备用命令。 |
| `hooks/pink-startup-check.cjs` | 收到提交事件时调用引擎检查。根据任务类型返回少量 API、场景挂载、自进化状态和验收入口。 |
| `hooks/pink-progress-guard.cjs` | 在同一任务中跟踪对同版本文件的成功读取范围。重复读取时给出可复用上下文提示；文件变化或新任务后恢复读取。 |
| `hooks/pink-delivery-stop.cjs` | 支持项目自有预览、维护者指定的试玩命令和四项玩家验收模式。按当前文件指纹决定交付、补测或显示阻塞原因。 |
| `hooks/pink-command-preview.cjs` | 统一判断未修改工程时是否要求试玩。管理 Stop 的请求隔离、真实执行回执、失败重试和并发状态。长构建期间释放数据库锁。 |
| `hooks/pink-project-preview.cjs` | 按项目登记启动试玩，检查输入证据和退出码。识别第一个引擎错误并定位资料，保存最近回执。`--serve` 使用同一客户端。 |
| `hooks/pinned-preview.cjs` | 从项目入口读取并验证登记过的字节。用 Node 加载钩子执行已核对的入口文件。支持 CommonJS 和 ESM。 |
| `hooks/pink-preview-feedback.cjs` | 按终端试玩启动顺序登记尝试。Stop 只接受会话中最新一次与本轮、客户端和游戏指纹匹配的成功回执。失败时补一条相关资料。 |
| `hooks/project-role.cjs` | 判断独立的再次失败是否值得请 Effect、Spine 或引擎专项角色介入。使用实际 SDK、方案和故障摘要。 |
| `hooks/claude-asset-review.cjs` | 可选的 Claude Code 资产编辑后提示。只提醒本工程资产的场景、Prefab 或 `.meta` 复查。 |
| `hooks/pink-startup-hooks.json` | 手动配置开工 Hook 的参考模板。 |
| `hooks/pink-command-hooks.json` | 已选好自有试玩命令时，接入开工与 Stop 的参考模板。 |
| `hooks/pink-shooter-hooks.json` | 四项玩家操作验收模式的开工和 Stop 模板。 |
| `hooks/pre-commit` | 可选 Git 提交前入口，读取本机 Node 绑定并执行资产检查。 |
| `web-playtest/install.cjs` | 生成可搬运、可校验的试玩客户端，安装 Web 计划和任务 Hook，保护项目自建脚本及已修改的文件。 |
| `web-playtest/client.cjs` | 解析方案后，使用选定的 Node、CLI 和引擎按需准备 Web 组件与引擎分包，再计算指纹。准备过程计入请求时限，超时或宿主退出会终止安装进程。随后构建临时副本、启动本地 Web 服务、运行浏览器回放，保留失败阶段和证据。经 SQLite 传递请求 ID 和选择摘要，宿主独立核对 CLI、引擎及选择来源。请求未指定的引擎不能被宿主的临时参数覆盖。 |
| `web-playtest/build-inputs.cjs` | 向通用输入检查补充 Node、Playwright 和浏览器文件，判断回执能否复用。 |
| `web-playtest/request-hook.cjs` | 处理 `UserPromptSubmit`、`Stop` 和 `bind`。按会话关联原始需求、方案和源码，将依赖与 SDK 绑定计入变更检测，保留模型中断时 PinK 的真实错误。 |
| `web-playtest/web-source.cjs` | 复用项目源码摘要，检查状态库与旁路文件。在同一事务内登记归属并建表。首次写入中断留下的无归属空文件可重试，已有外部数据库保留。 |
| `web-playtest/portable-tools.cjs` | 根据引擎选择模块提供的环境定位 Playwright 和 Chrome。让同一套项目工具可以在不同机器安装。 |
| `web-playtest/replay.cjs` | 分批同步回放玩家和对照页的历史操作，记录输入、状态和截图。支持正向变化和 `unchanged` 状态保持验证。最终画面单独去除 Profiler 后检查。 |
| `web-playtest/hud.cjs` | 在对照页验证 MeshRenderer 的可见像素，测量 Profiler 面板与已登记 HUD 的画面重叠。 |

## Markdown 知识与示例

`static/game-agent/cocos-game-development/` 只分发 Markdown。装到 PinK 项目后，`SKILL.md` 对应 `docs/game-agent/cocos-game-development/GUIDE.md`；已有 `.agents/skills/` 安装继续沿用原布局。

| 文件 | Agent 在什么时候读取 |
| --- | --- |
| `SKILL.md` | 开始 Cocos 任务时核对开工状态，根据本轮需求选择专题。 |
| `references/rules.md` | 写入资产时检查资源身份、引用、保存和回读规则。 |
| `references/updates.md` | 发现实际 SDK 更新时确认，学习变动主题并保存经验。 |
| `references/upstream.md` | 团队希望发现远端更新或明确同步跟踪分支时。 |
| `references/runtime-probes.md` | 验证实际 SDK、运行服务或设备暴露的能力时。 |
| `references/capabilities.md` | 需要定位当前版本的 API、feature、CLI、MCP 或后端能力时。 |
| `references/cli.md` | 使用独立 CLI 或 MCP 修改场景、节点、组件和资产时。 |
| `references/gameplay.md` | 构造可玩的角色、输入、回合和胜败流程时。 |
| `references/first-playable-3d.md` | 从空白工程做首个可操作的 3D 回合时。 |
| `references/pink-playtest.md` | 在 PinK 内持久化编辑并核对游戏画面和玩家动作时。 |
| `references/delivery-playtest.md` | 交付前建立玩法验收和回验证据时。 |
| `references/web-playtest.md` | 写 Web 试玩方案、关联需求、登记观察值及 Profiler HUD 检查时。 |
| `references/effect.md` | 编写或移植 `.effect`、离线编译、排查材质绑定和像素时。 |
| `references/spine.md` | 使用 Spine 动画、事件、覆写、抢断或运行时诊断时。 |
| `references/worker-multithreading.md` | 用 WorkerPool 分流纯数据计算，验证浏览器或小游戏脚本打包、回退、任务生命周期及性能收益时。增量学习使用现有 `engine` 主题。 |
| `references/render-engine.md` | 开发动态 Mesh、自定义管线或修改引擎渲染代码时。 |
| `references/gfx-rhi.md` | 查询实际设备 API 和格式能力、定位 Web 或原生 GFX 后端、验证资源和命令提交时。开工路由复用 `gfx-backend`。 |
| `references/profiler.md` | 定位性能消耗、采集数据或查询 Profiler 结果时。 |
| `references/platform-api.md` | 实现小游戏平台接入、SDK 或公开 API 时。 |
| `references/platform-checks.md` | 在目标宿主核对各平台行为和验证证据时。 |
| `references/role-intervention.md` | 现有单会话修复仍失败，需要判断是否追加专项角色时。 |
| `hooks/claude-post-tool-use.md` | 在 Claude Code 接入资产编辑后回读提示时。 |
| `hooks/pink-command-stop.md` | 在 PinK 接入自有试玩或理解交付 Stop 行为时。 |
| `hooks/pink-progress-guard.md` | 接入或验证 PinK 重复读取保护时。 |
| `hooks/pink-shooter-stop.md` | 给具体验收步骤接入键鼠射击体验验证时。 |

工具包的 `examples/` 保存可运行的示例和历史验收图片。

| 文件 | 职责 |
| --- | --- |
| `CanvasButton2D.ts` | 展示 Canvas、UI 位置和可操作按钮的最小用法。 |
| `KeyboardMovement2D.ts` | 展示键盘输入驱动 2D 玩法及移动。 |
| `PlatformSmoke.ts` | 展示平台能力检查的最小组件。 |
| `TapRound.ts` | 展示计分、三击获胜、额外点击和重开的 Cocos 组件。 |
| `hit-flash.effect` | 可编译、可绑定并可做像素验收的受击闪白 Effect。 |
| `examples/playtest-web/browser-steps.json` | 历史浏览器操作及状态证据，只用于查阅示例。 |
| `examples/playtest-web/browser-victory.png` | 上述历史验证中的胜利帧。 |

## 旧版本入口如何迁移

| 原文件 | 此版本的对应入口 |
| --- | --- |
| `static/game-agent/setup.py`、`static/game-agent/install.py` | 安装命令分别调用 SDK 工具目录的 `setup.cjs` 和 `install.cjs`。原分发文件摘要随工具目录的 `previous-install.json` 迁移。 |
| `scripts/engine_update.py`、`engine_baseline.py`、`engine_probe.py`、`engine_selection.py`、`engine_sources.py`、`engine_tasks.py`、`engine_upstream.py` | 引擎学习模块采用同名的连字符写法和 `.cjs` 扩展名。默认入口是 `cocos tools engine-update`。 |
| `scripts/capabilities.py`、`check-assets.py`、`playtest_gate.py`、`scene_hint.py` | 分别迁移为 `capabilities.cjs`、`check-assets.cjs`、`playtest-gate.cjs`、`scene-hint.cjs`。场景线索由引擎任务路由直接调用，其余有 CLI 子命令。 |
| `hooks/claude_asset_review.py`、`pink_command_preview.py`、`pink_delivery_stop.py`、`pink_preview_feedback.py`、`pink_progress_guard.py`、`pink_project_preview.py`、`pink_startup_check.py`、`project_role.py` | 执行能力迁入工具目录 `hooks/`，采用连字符和 `.cjs`。安装器生成的新 Hook 绑定到这组工具。 |
| `web-playtest/client.py`、`install.py`、`portable_tools.py`、`request_hook.py`、`web_source.py` | Web 试玩功能在工具目录 `web-playtest/` 运行。旧分发配置可验证时，升级保留原来选定的 SDK 和浏览器。 |
| `web-playtest/plan.md` | 移入知识目录 `references/web-playtest.md`，安装器据此生成项目本地的方案指引。 |
| `workflow/sync-game-agent.py` | 原先从引擎源码同步旧目录。此版本直接维护 CLI 仓库中的知识和工具。项目实际引擎版本仍由学习入口检查。 |
| `test_claude_asset_review.py`、`test_pink_command_preview.py`、`test_pink_delivery_stop.py`、`test_pink_progress_guard.py` | Hook 回归迁入 `tests/game-tools-hooks.test.cjs`，CLI 安装测试也执行该回归。 |
| `test_capabilities.py`、`test_engine_baseline.py`、`test_engine_probe.py`、`test_engine_upstream.py`、`test_playtest_gate.py` | 学习相关验收使用 `scripts/test_engine_node.cjs` 和安装测试，试玩相关验收由 Hook 和 Web 测试覆盖。 |

## 回归入口

| 文件 | 覆盖范围 |
| --- | --- |
| `tests/agent-install.test.ts` | 通过真实 CLI 源码入口验证安装、空 PATH 下的 Hook、保留定制、旧布局迁移、拆分 SDK、资产检查、模型异常及学习审批。 |
| `tests/game-tools-hooks.test.cjs` | 验证重复读取、Claude 资产范围、Stop 重试、角色条件、批准的 JS 入口、回执复用、证据校验与回环服务。 |
| `tests/game-tools-browser.test.cjs` | 用 Chrome 验证独立验收的输入重放、外部构建配置或上层游戏依赖变更和重建、延时自动触发、跨域、无扩展名数据、重定向和响应超时。 |
| `tests/game-tools-sdk-packaging.test.cjs` | 检查 SDK 打包结果中的知识和工具文件，执行已打包的 CLI 工具入口，核对发行 ZIP 收集器对 macOS 和 Windows 的文件选择。 |
| `tests/game-tools-agent-update.test.cjs` | 覆盖开工提醒去重、无 PATH 确认、本地定制、版本变化、共享运行时和试玩客户端冲突。 |
| `scripts/test_engine_node.cjs` | 验证旧状态格式、Git 无关的本地引擎学习、能力探针、场景声明读取及 Worker/RHI 的按需路由。 |
| `web-playtest/client.test.cjs` | 验证已有客户端迁移、中断后的续跑、宿主租约、双向引擎路由与环境变量冲突、隔离构建及回执复用和失效。 |
| `web-playtest/mounts.test.cjs` | 验证扩展挂载、开关、路径去重、构建副本、两种指纹及越界处理。 |
| `web-playtest/state.test.cjs` | 验证 Hook 和宿主初始化中断后的重试、写入回滚和已有数据库保护。 |
| `web-playtest/browser-controls.test.cjs` | 在配置 Playwright 和现成浏览器时验证真实输入、未绑定输入、无输入对照和 Profiler HUD。 |

CLI 回归在临时项目运行。另用同一 3D Effect 游戏的两份干净副本，对照原 Python 工具与新 Node CLI。两边均用 CLI `0.2.0-beta.3` 和显式选定的 Engine `4.0.0-alpha.36` 实际构建，并在 macOS Chrome 验证移动、射击和自定义 Effect 挂载。新入口的重复试玩验证了当前通过回执的复用。PinK 图形界面、Windows 普通权限和新专题的目标设备验收需要独立执行。
