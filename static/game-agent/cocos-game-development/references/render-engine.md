# 用 AI 开发渲染功能和定位性能问题

在游戏项目的 `assets/` 内完成材质、shader、组件和项目管线脚本。只有需要改变引擎公共行为、设备能力或平台命令实现时才进入引擎源码。下文未加前缀的源码路径相对 cocos4 根目录，`CLI/` 相对 cocos-cli 根目录。两者可以不在同一个工作区。

## 开工时确认测试对象

1. 记录游戏项目、目标场景、相机、预期画面、目标平台和后端。优先找能重现需求的一个 Mesh、两个材质或一个全屏 Pass，再扩展到整场景。
2. 记录实际运行的 CLI 和 Engine SDK 身份。先在游戏根运行 `cocos tools engine-update sources`，核对项目绑定和声明来源。支持拆分 SDK 的 CLI 可按显式 `--engine-path`、项目 `package.json` 的 `cocos.toolchain.engine` 或本机全局配置选引擎；老版一体式 CLI 取自身的 `packages/engine`。试玩回执带 `sdk_initialization` 时，用其中的 CLI、Engine 路径和版本复核本次构建。源码版再对实际引擎目录核对 Git 提交和本地补丁。
3. 确认编译进产物的模块和实际运行时选中的设备。模块声明见 `cc.config.json`，项目图形配置归一化见 `CLI/src/core/engine/graphics-config.ts`，设备创建见 `cocos/gfx/device-manager.ts` 和原生 `native/cocos/renderer/GFXDeviceManager.h`。游戏启动完成后可以记录 `director.root?.device.gfxAPI`，按当前版本的 `gfx.API` 枚举解释；配置页勾选 WebGPU 或 Vulkan 只说明请求。

## 材质与 shader

**给同一共享材质的两个对象分别着色。** 在游戏组件中获取目标 `MeshRenderer`，确认 slot 0 的材质来自 `builtin-unlit` 或确实声明了 `mainColor` 的项目 effect。仅对需要变色的 renderer 取实例：

```ts
import { Color, MeshRenderer } from 'cc';

export function tintHitTarget(renderer: MeshRenderer): void {
    const material = renderer.getMaterialInstance(0);
    if (material) material.setProperty('mainColor', new Color(255, 64, 64, 255));
}
```

`cocos/misc/renderer.ts` 的 `getMaterialInstance` 在 slot 有共享材质时按需创建实例；`setSharedMaterial` 会处理旧实例。`cocos/asset/assets/material.ts` 的 `setProperty` 将值上传到匹配的 Pass，无匹配会告警。材质实例和宏变化会影响合批/变体数量，不要在每次 update 新建材质。验收时放两份使用相同初始材质的对象，仅命中对象变红；重新载入场景检查序列化资源没有被运行时效果改写。

编写 .effect、移植 GLSL、导入材质及核对像素的完整步骤见 [Effect 工作流](effect.md)。

发布包出现非法材质属性告警或 `passes[0].localSetLayout` 异常时，先确认相同浏览器实例内的 Effect 已注册，并在绑定 Renderer 前读取 `material.passes.length`。通过序列化或显式加载建立依赖，再复验目标构建。对应的正反样例见 [Effect 工作流](effect.md)。

## 运行时更新网格

在游戏组件中为需要形变的物体创建一次 `utils.MeshUtils.createDynamicMesh(0, geometry, undefined, options)`，并赋给 `MeshRenderer.mesh`。`geometry.positions` 用 `Float32Array`，索引按需要使用 `indices16` 或 `indices32`。`options` 指定 `maxSubMeshes`、`maxSubMeshVertices` 和 `maxSubMeshIndices`。容量取游戏状态的上限，初次创建会上传第一份几何体。

在玩家动作或状态改变时修改顶点，再调用 `mesh.updateSubMesh(0, geometry)`。保留初始化时使用的属性流与索引位宽。即使索引值未变，已索引的子网格仍需传入索引数组。若更新后的顶点超出原有边界，重新提供局部空间的 `minPos` / `maxPos`，并调用 `renderer.onGeometryChanged()` 更新模型包围盒。也可在创建时提供覆盖所有状态的保守边界。

在目标预览触发几何变化，用同一 Mesh 的 `readAttribute(0, gfx.AttributeName.ATTR_POSITION)` 和 `readIndices(0)` 核对形状，再比较实际出画和玩家通过变形区域的结果。用到了碰撞体时，按实际物理组件另验碰撞几何。创建和更新实现位于 `cocos/3d/misc/create-mesh.ts`、`cocos/3d/assets/mesh.ts` 和 `cocos/3d/framework/mesh-renderer.ts`。

## 项目自定义管线

先确认实际 builder。此版引擎同时包含 `Builtin` 和可选的 `Forward/Custom` 后处理实现，扩展点不同。CLI 的图形配置以 `custom-pipeline`、`legacy-pipeline` 和 `CUSTOM_PIPELINE_NAME` 选择；还要确认相关脚本/feature 确实进入构建。`exports/custom-pipeline.ts` 导出游戏脚本使用的 `rendering` 名称空间。

| 需求 | 最小改动和对应样本 |
|---|---|
| 在已有后处理链中加滤镜 | 使用 `PostProcessBuilder` 的项目可参考 `cocos/rendering/post-process/passes/blit-screen-pass.ts` 与 `editor/assets/effects/pipeline/post-process/blit-screen.effect`。在项目 effect 的 `post-process` Pass 读取 `inputTexture` 并输出处理结果，把材质加入启用的 BlitScreen 设置，确认相机启用该后处理链。该实现跨材质交替写目标，避免读写同一纹理。 |
| 扩展 Builtin 管线中的一个 Pass | 参照 `editor/assets/default_renderpipeline/builtin-dof-pass.ts` 和同目录 `builtin-pipeline-pass.ts`。项目脚本使用实际导入的模板依赖。按样本设置配置/渲染顺序，在 `configCamera` 判断相机和设备能力，在 `windowResize` 声明带窗口 ID 的目标，在 `setup` 读取前一输出并传递新的输出；沿用该 builder 对 `remainingPasses` 的配对计数。禁用时返回上一 Pass。 |
| 整套替换管线 | 从 `editor/assets/default_renderpipeline/builtin-pipeline.ts` 的可运行 builder 提取项目版本，使用独有名字，如 `rendering.setCustomPipeline('GameForward', builder)`。将同名值配置到 `CUSTOM_PIPELINE_NAME`，构建前确保项目实际加载这个注册脚本。接口见 `cocos/rendering/custom/pipeline.ts` 的 `PipelineBuilder`。 |

调试时从 `cocos/game/director.ts` 的 `buildRenderPipeline` 跟进 `beginSetup → dispatchResizeEvents → builder.setup → endSetup`。在项目 builder 里加入一次性标记，确认目标包实际命中它；`cocos/rendering/custom/index.ts` 在名字不存在时尝试回退到 `Forward`。若 Pass 已执行但画面为空，依次核对相机和窗口、输入输出名、尺寸与格式、pass/phase 名与 effect 布局、load/store、视口、最终输出及 UI 叠加。Web 图执行路径在 `cocos/rendering/custom/web-pipeline.ts` 和 `executor.ts`，原生路径在 `native/cocos/renderer/pipeline/custom/`。

验收至少覆盖实际目标后端上的效果开关、两个相机或一次窗口尺寸变化、场景卸载与重进；检查中间目标是否随尺寸变化，关闭 Pass 后画面和资源占用是否恢复。

## 定制引擎与 GFX 后端

按需用 [Cocos RHI、GFX 与实际后端](gfx-rhi.md) 分别核对拆分 SDK、构建图形模块和运行时设备。该专题包含能力查询、Compute 与格式检查、WebGPU 读回和目标后端的最小验收方法。

先在公用抽象确定接口、资源所有者和销毁时机，再找目标实现及构建开关。

| 层 | 查阅入口 | 实施时要证明什么 |
|---|---|---|
| 游戏公开 API / 裁剪 | `exports/`、`cc.config.json`、`editor/engine-features/render-config.json` | 在启用该功能的游戏工程能从 `cc` 导入，新类型进入声明；如功能可裁剪，关闭后仍能启动。检查同一文件在 native 是否被 `.jsb.ts` 替换。 |
| TS 设备 / Web 后端 | `cocos/gfx/base/device.ts`、`cocos/gfx/base/define.ts`、`cocos/gfx/device-manager.ts`、`exports/gfx-webgpu.ts`、`cocos/gfx/webgpu/`、`cocos/gfx/webgl2/`、`cocos/gfx/webgl/` | 用运行时 `hasFeature`、`getFormatFeatures` 等检查所需能力，明确缺失时的行为；记录实际 `gfxAPI`。此 checkout 的显式 WebGPU 初始化可能 reject，不要假定所有失败都自动切到 GL。 |
| 原生设备 / 后端 | `native/CMakeLists.txt`、`native/cocos/renderer/GFXDeviceManager.h`、`gfx-base/`、`gfx-agent/`、`gfx-validator/`（后三者均在 `native/cocos/renderer/`） | 对公共接口变更对照命令代理、验证层、原生绑定与使用该接口的后端，再编译目标平台。仅改 Metal 内部实现时聚焦目标后端。 |
| Shader / PSO | `cocos/rendering/pipeline-state-manager.ts`、`cocos/gfx/webgpu/webgpu-pipeline-state.ts`、`native/cocos/renderer/gfx-metal/MTLShader.mm` 与 `MTLPipelineState.mm`、`native/cocos/renderer/gfx-vulkan/VKPipelineState.cpp` | 图形 PSO 的缓存涉及 pass、render pass、顶点输入布局和 shader；新状态维度要证明不同状态不会误复用，同状态不会持续重建。 |

例如为 Compute Pass 增加一种资源用法，沿 `Pass → PipelineState/DescriptorSet → CommandBuffer → 后端命令` 确认使用标志、绑定类型、读写顺序与释放。最小场景让 compute 写一小组已知值，再由后续 pass 消费，按目标平台能力读回数值或验证固定画面。在含 `demos/neural-light/` 的分支，其 README 提供独立 WebGPU 的 `?verify` 参考；只有 WebGPU 工具链、设备和该 demo 可用时才作为对应后端的验收。

**让游戏真正使用定制后的引擎。** 先选与 CLI 匹配的引擎基线，将改动应用在可追踪的引擎 checkout，再按当前 SDK 的工作流构建实际消费的路径。一体式源码 CLI 的 `npm run compiler:engine` 调 `workflow/compiler-engine.js --force`，对 `packages/engine` 生成编辑器和 Web 编译产物。构建后核对日志、产物更新和功能标记。改变公开 API 时在相应引擎根执行 `npm run build:declaration` 并核对消费端声明。改变原生 C++/Metal 还需要重编目标应用或模拟器，使用匹配的 native external 版本。最后走游戏正常构建入口并启动产物，分别记录场景服务、Web 预览和目标设备的实测结果。

## Profiler 与性能验收

需要录制、查看某帧对象和 Draw、用 MCP 查询热点时，使用 [Profiler 工作流](profiler.md)。

`exports/profiler.ts` 导出 `profiler`。在包含 profiler 模块的开发包里，游戏启动完成后使用 `profiler.showStats()` / `profiler.hideStats()`，或通过项目 profiling 的 `showFPS` 配置启用。实际统计见 `cocos/profiler/profiler.ts` 的 `beforeUpdate`、`beforeDraw`、`afterRender`、`afterPresent` 和 `perf-counter.ts`。

- **掉帧**：先固定设备、后端、分辨率、场景、相机路径与输入，分别记录冷启动和预热后的多轮样本。保存帧数、帧时间 P50/P95、Draw/Dispatch 和卡顿位置。内置 Render/Present 用 CPU 侧 `performance.now()` 划分事件区间；归因到具体 GPU Pass 需要相应后端的 GPU 计时或平台抓帧。JSB 缺少 dispatch 统计时此版面板显示 0。
- **内存增长**：记录进场前、峰值、退出后和再次进场的 Buffer/Texture MiB，追踪资源由哪个组件/Pass 创建、resize、destroy。此处 `device.memoryStatus` 是引擎记账，真实驱动驻留需另取平台数据。WebGPU 账本更新可以从 `cocos/gfx/webgpu/webgpu-buffer.ts` 和 `webgpu-texture.ts` 追踪。
- **某个物体很慢**：先固定帧，按相机、Pass、批次定位，记录 Mesh、节点、材质和 shader 变体标识。禁用该批次或替换材质，保持相机、分辨率及其他设置一致重测。共享 Draw 的多个对象记录共享耗时。内置面板提供整帧指标；没有对象与 GPU 命令的关联时，将结果标作待验证假设。

引擎侧有两个可复用的窄范围检查。依赖已安装时从引擎根运行：

```sh
./node_modules/.bin/jest --runInBand --watchman=false --runTestsByPath \
  tests/rendering/per-pass-ubo-upload.test.ts \
  tests/assets/shader-test/flatten-shader-location.test.ts
```

前者检查跨帧 UBO 值、布局隔离和销毁，后者检查 shader location 处理。记录结果时分别写明自动测试、游戏项目 effect 导入与重载、实际后端画面/性能数据；任一层未执行就记录其状态。
