# 在项目中增量学习

下文的 `agent` 代指从游戏根执行的 CLI 引擎学习工具。例如先在当前 shell 定义：

```sh
agent() { cocos tools engine-update "$@"; }
```

CLI 工具的来源路径参数放在学习子命令前。平时只执行 `agent check`，看首行引擎状态和可选的 `AGENT_UPDATE`。相同内容、相同日期的任务无需重读资料。仅时间戳变化会核实内容并更新观察日期。

## 工具包更新

1. 收到 `AGENT_UPDATE` 时，用一句话告诉开发者本机 CLI 有新版技能和工具、会保留本地定制，询问是否更新。暂缓或未答复时沿用项目当前版本，继续游戏任务。同一候选无需再问。日常无需单独调用升级命令。
2. 只接受开发者对这次更新的明确同意。由你在游戏根执行回执中的 `cocos agent update --confirm <id>`。若终端找不到 CLI，用回执给出的 Node 命令，或以 `.cocos-agent/hook-node-path` 登记的 Node 运行 `tools/cocos-game-development/scripts/agent-update.cjs --confirm <id>`。无需开发者手动执行。
3. 只在返回 `AGENT_UPDATED` 后报告写入和保留数量。若版本已变，重新查询并征求新版本的同意。发生冲突时保留本地文件，说明冲突位置，禁止强制覆盖或改用安装命令绕过。需要找回提示时运行 `cocos agent update`。

此确认只适用于当前工程的工具包。它不授权引擎学习、Git 同步、浏览器安装或变更自有试玩脚本。

普通升级保留旧工具和依赖。只有维护者确认 npm、工作流、本地 Action、Hook 和动态调用都已迁移并明确同意清理，才使用 `cocos agent install --upgrade --cleanup-legacy`。存在引用或本地改动时保留相关文件。旧试玩入口共用启动校验文件时先迁移调用方，不要强行覆盖。

## 定位来源

模块裁剪按工程根和 `settings` 中的 `cocos.config.json` 合并后的 `engine` 配置检查，沿用 CLI 迁移规则。只有生效的模块变化才触发对应学习。配置原样迁移、被覆盖的字段或仅设计分辨率变化不会触发重复学习。

SDK 源码扫描跳过内嵌游戏目录。当前游戏的模块配置、引擎声明和 Profiler 扩展仍单独检查。未安装工具包的项目单独指定 `--engine` 后，学习绑定会记录当时的 CLI。显式切换 `--cli` 时会重新解析引擎，需沿用原引擎可同时指定两个路径。

学习库 `.cocos-agent/engine-state-v1.sqlite3` 可能含本机路径和源码快照。安装和首次检查会补齐本地忽略规则，保留已有内容。已经受 Git 跟踪的文件仍需由项目维护者核对。

- 若检查首行返回 `SOURCES_LIMITED`，本次扫描遇到访问限制，上次完整观察和学习基线保留。可继续使用列出的工程文件、只读 `task` 查询和试玩。需要核验 SDK 版本时，按下述方法绑定已确认且有权读取的实际来源。
- `agent sources` 显示本次观察时间、来源路径、包版本、Git 提交及日期、采集到的最新文件修改日期、上次完成学习的版本。检查目标是本地实际使用的版本。团队可选[跟踪 Git 上游](upstream.md)，查询远端变化；同步后新版本才进入本地学习基线。
- 已安装的游戏优先使用 `cocos agent install --sdk "$CLI_ROOT"` 显式登记的 CLI，其次使用 `COCOS_AGENT_SDK` 或 `COCOS_CLI_ROOT`，再自动定位。检查和内置试玩沿用这一选择。直接运行拆分 CLI 时可从当前 CLI 目录定位。CLI 优先读取项目 `package.json` 的 `cocos.toolchain.engine`，其次读取 `~/.cocos/engines/config.json` 的全局默认引擎。切换实际构建 SDK 时重新安装并指定目标。临时检查可传 `agent --engine "$ENGINE_ROOT" --cli "$CLI_ROOT" check`。未安装工具的项目会沿用这类学习绑定，可用 `agent --auto check` 恢复自动定位。结合启动日志和声明确认运行来源和类型来源。
- 只有游戏声明时仍可学习类型变化。刚创建且没有引擎和声明的游戏先登记可见的宿主版本和项目设置。对联网 MCP 或设备实际可用的功能，使用[运行观察](runtime-probes.md)登记当前宿主返回的数据。缺少引擎实现、实际设备、宿主 SDK 或实时 MCP 时，在相应主题标明待验范围。检查器读取 Git 中的引擎与 CLI 文件、本地源码修改、已知分发声明、编辑器引擎产物和缓存、CLI dist、平台插件、游戏声明及其引用、项目模块裁剪配置和已安装 Profiler 扩展清单。外部 SDK、驱动、远端 MCP 及无源码发行包裁去的模块，需要在实际任务中另取证据。

## 从发现变化到学会用法

1. **向开发者说明变化。** `agent sources` 对比已学习与实际来源，`agent plan` 取变更主题数。首次登记说明这是当前项目的第一份基线。例：“引擎提交从 A 到 B，Effect 和渲染有变化。用当前本地版本学习、先同步指定 Git 上游再学习，还是这版暂缓？” 此时保留原学习结果。选择暂缓时执行 `agent defer <指纹>`，继续原开发任务。相同指纹下次直接返回 DEFERRED，开发者随时可以主动恢复。
2. **只在选择 Git 时同步。** 确认开发者指定的仓库、remote、跟踪分支、引擎锁定版本和实际消费路径。若开发者要同步当前跟踪分支，先读 `git status --short --branch` 和 `git branch -vv`。取得本次同步同意后执行 `agent sync <本地指纹> --source engine --upstream origin/main`（按实际来源、上游替换）；工具对干净且跟踪目标分支的仓库执行 `git pull --ff-only`；有本地改动、分叉、固定提交或消费端仍使用旧包时，沿用本地版本或与开发者确认新目标。成功后重新 `check`，把实际要学习的指纹传给 begin。只为查看某个发行标签时，可在独立工作树查阅，消费端的学习基线仍绑定真实加载版本。网络或构建失败时保留原基线。
3. **启动学习。** 收到学习同意后执行 `agent begin <指纹>`。第一次随后执行 `agent register <指纹>`，登记各来源和日期。本地有随包手册对应的 Git 历史时，从该版本比较，只学习其后发生变化的路径。无可比历史的发行物登记为首次观测，具体用法随任务取证。返回 CURRENT 即结束登记，返回 LEARNING 则继续处理可比的差异。用 `agent plan --area effect --limit 20 --offset 0` 查看该主题的新增、删除、修改路径，每页按需读取。用 `agent diff --file engine/cocos/... --limit 40` 查该文件相对上次学习的差异。支持 Git blob 与保留的文本，二进制、过大文件或缺失旧对象时复核当前实现并注明条件。
4. **更新用法。** 对每个变化主题用 `agent notes --area effect --previous` 取此前用法和具体项目经验。用 `paths` 登记跨主题依赖的实现、注册或测试路径，随后这些文件变化也会使该用法进入复核。保留仍成立的用法，替换已删除或变更接口。查修改处、调用者、声明/导出、测试/样例，记录谁能调用、参数或默认行为怎么变、一个最小使用动作及验证结果。用[能力查询](capabilities.md)定位陌生 API。依赖的后端或平台当前无法执行，就写明只验到哪一层。引擎学习过程中沉淀的结论都进入项目学习库。
5. **一次应用完整增量。** 在临时目录写 JSON，每个受影响主题一个键，已有主题写更新后的简短用法。示例仅展示键 `effect`：

   ```json
   {
     "effect": {
       "usage": "把片元入口写为 vec4 frag()，在 pass 中用片元程序名与 frag 绑定；从当前引擎的 unlit 模板确认 include。",
       "evidence": "填本次变动文件路径、符号或测试用例，以及实际引擎版本。",
       "paths": ["engine/editor/assets/default_file_content/effect/default.effect"],
       "verification": "填执行的编译/导入/目标画面结果和仍需验证的条件。"
     }
   }
   ```

   执行 `agent apply <指纹> --report /path/to/report.json`。工具重新核对源内容、同意状态和主题完整性，成功后一次写入用法、基线和日期。学习中磁盘内容又变了，要重新展示新变化并取得同意；中断后由 `LEARNING` 状态继续。其他主题保留原有内容。下次 `check` 返回 CURRENT，按需查询相关 `notes` 即可。

## 积累项目经验

游戏开发中复现并解决了一个值得复用的问题时，Agent 可直接记录一条带证据的经验。例如：

```sh
agent remember --area scene --key button-bindings --finding "保存场景变更后，从按钮组件回读 target 和 handler，再点击触发一次。" --evidence "填写本项目复现用例或验收日志及实际结果"
agent notes --area scene
```

相同键可以在重新验证后更新。证据中给出实际来源路径，或用可重复的 `--path engine/cocos/...` 显式绑定。精确绑定的经验只在所依赖文件变化时复核；只有文字证据时按整个主题判断。暂缓一个主题时，其他可验证的经验仍可积累。任务需要对照旧主题用法时显式使用 `--previous`。开发者不同意更新时按当前实际接口处理本次任务，保留原有学习成果。

来源绑定、文件指纹、可比较的文本和验证笔记位于本游戏 `.cocos-agent/engine-state-v1.sqlite3`，适合保留在本机，因为其中包含绝对路径与本地源码。目录缺少 `.gitignore` 时工具会创建数据库忽略项。CLI 工具和 Markdown 分发包升级后，仍从同一位置读取学习成果。日常学习写入项目状态库。若某条经验适合进入开发者自己的技能、手册、Hook 或规则，先展示具体文件和改动，获得开发者同意后再编辑。
