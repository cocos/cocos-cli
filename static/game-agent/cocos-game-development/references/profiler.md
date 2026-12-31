# 用 Cocos Profiler 定位游戏性能问题

“第三次命中后结算界面卡一下”是可复测的采集目标。记下场景、设备、实际渲染后端、分辨率、帧率目标和操作步骤。先用普通游戏包复现，记录多轮帧时间，再用同版本诊断包定位。

## 选择入口

- **Creator 3.x**。商店插件名为「cocos性能全面剖析」，作者 llsansun。2026-12-01 查到版本 0.0.3，商店标为 Creator 3X、HTML5。本机 3.x 包的标识为 `cocos-profiler-p0`，具体编辑器补丁版本由包内 `package.json` 的 `editor` 字段列出。Creator 2.x 使用独立包，按该包的兼容表选择。 [Cocos Store 9683](https://store.cocos.com/app/detail/9683)
- **Cocos 4.x / PinK / cocos-cli**。先确认编辑器、实际构建器和游戏加载的引擎。此插件有一份历史 Web Desktop 验证，组合为 Creator 3.8.8 加定制引擎 4.0.0-alpha.32。若使用 PinK 或独立 CLI，先验证当前宿主是否加载该扩展、是否生成诊断副本、是否能从游戏导出有效录制；该历史组合只覆盖其特定构建。可从当前引擎的 `profiler.showStats()` 开始，前提是构建含 profiler 模块。它提供帧、Draw、Dispatch、三角形和引擎记录的纹理/缓冲大小，Render/Present 毫秒值由 CPU 侧事件计时。 [引擎工作流](render-engine.md#profiler-与性能验收)

## 从一次卡顿得到可查询的录制

1. 在 Creator 扩展管理器导入对应 ZIP，或解压到游戏的 `extensions/cocos-profiler-p0/`，使 `package.json` 直接位于该目录。更新后重启 Creator。从 **扩展 → 性能诊断 · P0** 打开面板。
2. 本地迭代可从面板的 **实时预览与节点 → 浏览器实时预览** 启动，确认实例的场景名。测构建包时，在插件的 **构建设置** 开启 **Profiler**；需看场景状态、事件和 API 时再开 **Trace**。启用调试模式和 Source Map，关闭 MD5 Cache，用普通输出名执行构建。打开插件报告的同级 `-profiler` 诊断目录。Web 用本地 HTTP 服务打开；微信用开发者工具导入诊断目录，再在目标手机重复操作。
3. 先录「业务与引擎阶段」。在操作前开始，命中三次、打开结算、重开，停止后等到“已停止 · 可导出”。导出性能文件 `.cprof`；独立 Trace 文件为 `.cctrace`。在面板导入性能文件，核对 buildId、场景、捕获覆盖范围和实际帧数。用帧时间轴选中打开结算的帧，比较方法自身耗时、包含子调用的耗时、调用次数及源码位置。若需要逐次 Draw，另开一次短录制，抓取下一帧并等它执行完。
4. 一次改变一个候选因素，例如临时禁用结算特效，记录相同操作下的慢帧、Draw 数或资源增长差异。最终用普通包在目标设备复测帧时间 P50/P95、样本数和可见效果。逐次读像素、调用栈和深层插桩会影响被测帧，记录它们用于定位的那次采集。

## 读懂证据

| 问题 | 到哪里看 | 能据此判断什么 |
|---|---|---|
| 哪个脚本造成卡顿 | 选中具体帧的 CPU 热点，沿 Source Map 回到该构建的脚本 | 插桩覆盖的执行段有可观测的墙钟耗时。相邻帧间隔还可能包含调度、等待和未覆盖的执行。 |
| 重开后内存持续增长 | 比较进场、退出、重复进场的资源数量与大小。完整 JS 堆对照使用插件的本机 Chrome 堆分析预览 | 用强引用链、注册位置以及修复后回收的对照确认泄漏。纹理和缓冲的 API 逻辑大小、引擎账面和驱动驻留各有口径。 |
| WebGL1 / WebGL2 中哪次绘制造成画面差异 | 抓取可疑帧，按 Draw 查看 Program、几何、绑定与可用预览 | 默认画布图片是截至该调用的累计画面；离屏附件读回受格式、宿主和预算约束。GPU 时间需计时扩展、异步结果已就绪且未 disjoint。 |
| 浏览器 WebGPU 是否走了目标 Pass | 先确认捕获标为 WebGPU，再查 render/compute pass、draw/dispatch、pipeline、bind group 与 submit 的关联 | 本地 0.0.3 Creator 3 包提供 WebGPU 探针。可读取已观察管线的 WGSL；颜色图来自提交结束后具备 `COPY_SRC` 的可读附件。此版逐调用 GPU 耗时为 `unsupported`，`cpuSubmitMs` 只量 API 的 CPU 调用时间。 |
| 哪个节点最贵 | 在同一帧记录节点或组件、材质、Pass 与批次；有映射时再对应 API 调用，单独关闭候选对象重测 | 合批、实例化或共享材质可能对应多个对象。证据只有共享 Draw 时报告批次及涵盖对象；对象独占耗时还需要独立测量。 |
| 原生应用或特定小游戏真机掉帧 | 原生包从引擎统计进入匹配图形后端的设备工具。小游戏先确认诊断按钮、实际后端、导出文件和帧数据 | 此插件的诊断构建覆盖由包内 `lib/platforms.cjs` 与构建日志决定。原生 JSB/GLES/Metal/Vulkan 等应用需要原生采集路径；小游戏的模拟器和手机分别记录。 |

## Agent 的离线查询

Profiler 提供本地 **stdio MCP**。使用 Node.js 22+ 执行已安装插件的 `scripts/mcp.cjs`，将该脚本作为 MCP 客户端的启动参数。插件面板和 MCP 指向同一插件目录才能共享录制库。先握手并调用 `tools/list`，按当前版本的 `inputSchema` 传参。

1. `profiler_import_capture` 传 `{"filePath":"<录制文件的绝对路径>.cprof"}`，保存返回的 `captureId`。已导入的录制由 `profiler_list_captures` 查找；独立 `.cctrace` 先用插件 Trace 页导入，再用 `profiler_query_trace` 查询。
2. `profiler_query_frames` 传 `{"captureId":"<采集 ID>","limit":20}` 分页查帧。对目标 `frameId` 调 `profiler_query_cpu`，需要渲染细节时查 `profiler_query_draw_calls`。只有当时抓取到的 Draw 才能用 `profiler_get_draw_call` 取得详情。记录数据缺失、丢弃和时间覆盖范围。
3. 交付时附录制文件或其可复查位置、buildId、帧号、触发动作及前后值。将源码映射到文件/行、对象归属到哪个批次、修复后普通包的实际表现分别写清楚。

随包手册位于插件根目录的 `USER-GUIDE.md`、`PLATFORMS.md`。核对手头版本实现时，从 `extension/build-hooks.js` 查诊断构建入口，从 `runtime/draw-capture.js`、`runtime/webgpu-draw.js`、`runtime/webgpu-memory.js` 查本包的图形探针，从 `lib/mcp.cjs` 查查询字段。运行时显隐、材质等临时修改如需交付给游戏，按当前工程场景格式保存并回读变更。
