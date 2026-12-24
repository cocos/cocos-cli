# Cocos RHI、GFX 与实际后端

从本轮目标选择入口。写玩法或 Effect 时从项目组件、材质和现有管线入手。改变 Pass 的输入输出调度时，从 [项目自定义管线](render-engine.md#项目自定义管线) 入手。需要诊断设备能力、资源使用、提交、同步或某个后端实现时，沿 Cocos 的 `gfx` 接口进入 RHI。

## 拆分 SDK 先确认三项

| 要确认 | 如何查 |
| --- | --- |
| 构建实际使用的 CLI 和 Engine | 从游戏根运行 `cocos tools engine-update sources`，核对项目声明的引擎。实际构建后核对回执 `sdk_initialization` 或构建工程的 `temp/engine-sdk.json`，记录引擎路径、版本及已有 revision。切换 SDK 后重新检查当前游戏的生成声明。 |
| 构建包含的图形模块 | 查实际 Engine 的 `cc.config.json`，核对 `gfx-webgl`、`gfx-webgl2`、`gfx-webgpu` 和管线 feature。Web Desktop/Mobile 的构建 Hook 按 `packages[platform].useWebGPU` 设置 `WEBGPU` 并加入或移除 `gfx-webgpu`，启用时为 Effect 打开 `glsl4` 序列化。入口在 CLI 的 `src/core/builder/platforms/web-desktop/src/hooks.ts` 与 `src/core/builder/platforms/web-mobile/src/hooks.ts`。 |
| 产物运行时使用的设备 | 运行当前构建，在场景初始化后读取 `director.root?.device.gfxAPI` 并记录设备能力。用实际 `gfxAPI` 解释表现。原生侧若需加诊断，从已初始化设备的 `getGfxAPI()` 取值。 |

## 从公开 API 查能力

`exports/base.ts` 把 `gfx` 暴露给 `cc`。公用签名在 `cocos/gfx/base/device.ts`、`define.ts`、`command-buffer.ts`，实际使用时优先核对项目声明。按当前需求只查相关的符号。

```sh
cocos tools capabilities gfx.Device.gfxAPI --project . --kind api --exact --limit 3
cocos tools capabilities gfx.Device.getFormatFeatures --project . --kind api --exact --limit 3
cocos tools capabilities gfx-webgpu --project . --kind feature --exact --limit 3
```

例如需用 Compute Pass 写入 RGBA8，再由后续 Pass 采样，可在开发场景启动成功后查看所需能力。

```ts
import { director, gfx } from 'cc';

const device = director.root?.device;
if (device) {
    const format = gfx.Format.RGBA8;
    const features = device.getFormatFeatures(format);
    const required = gfx.FormatFeatureBit.STORAGE_TEXTURE | gfx.FormatFeatureBit.SAMPLED_TEXTURE;
    const supportsCompute = device.hasFeature(gfx.Feature.COMPUTE_SHADER);
    console.info('[gfx-capabilities]', {
        api: gfx.API[device.gfxAPI],
        supportsCompute,
        supportsStorageAndSampling: (features & required) === required,
    });
}
```

将对应格式和 feature 改为本轮确实用到的条件。颜色附件需要检查 `RENDER_TARGET`，滤波还看 `LINEAR_FILTER`。同时核对尺寸、对齐和设备限制。此版本的 WebGL2 实现也可能为个别格式设置 `STORAGE_TEXTURE` 位。Compute 路径应同时检查 `COMPUTE_SHADER`，并按项目需求选择替代实现或保留能力缺口。

## 沿实际运行路径定位

| 路径 | 搜索入口和证据 |
| --- | --- |
| Web 后端选择 | 查 `cocos/gfx/device-manager.ts` 的 `_determineRenderType` 和 `init`，再进入 `cocos/gfx/webgpu/`、`webgl2/` 或 `webgl/`。在此版，WebGPU 分支可将初始化的 rejection 向上传递。区分浏览器暴露 `navigator.gpu`、包内注册设备、成功创建设备和 `gfxAPI` 选中四步。 |
| Native / JSB 后端 | `cocos/gfx/index.jsb.ts` 提供 JSB 对应类型。`native/CMakeLists.txt` 决定各后端编译开关，`native/cocos/renderer/GFXDeviceManager.h` 按启用条件尝试创建设备。此版 Apple 构建默认配置 Metal，Android、Windows 和 OHOS 默认配置 GLES3。实际产物以构建选项及设备初始化为准。`getGFXName()` 依赖编译宏，运行时确认用设备的 `getGfxAPI()`。 |
| Cocos 渲染管线 | `exports/custom-pipeline.ts` 导出 `rendering`。核对 `rendering.PipelineBuilder`、`rendering.setCustomPipeline` 和 `CUSTOM_PIPELINE_NAME` 后，在 builder 的 `setup` 记录一次标记。Web 查 `cocos/rendering/custom/web-pipeline.ts`、`executor.ts`，JSB 查 `index.jsb.ts` 及 `native/cocos/renderer/pipeline/custom/`。 |
| 资源和命令 | 从实际 `Pass`、布局和 PSO 查到 `DescriptorSet`、`CommandBuffer` 与 `Queue`，再打开目标后端实现。改公用接口时查 native `gfx-base`、`gfx-agent`、`gfx-validator` 和绑定，确认代理层和验证层是否需要同改。 |

## 用最小画面或数值验收

1. 固定实际目标平台、场景、相机、分辨率和输入，保存后端与当前构建的身份。先确认触发一次真实绘制或 Dispatch，并检查传入资源的格式、usage、绑定和尺寸。
2. 让一个 Pass 输出固定颜色或一小组已知值，后一 Pass 消费该输出。对照功能关闭时的同位置像素，或读回后比较期望值。检查首次执行、尺寸变化、退出重进和本次创建资源的释放。
3. 要用 WebGPU 读回时按当前实现核对 `TextureUsageBit.TRANSFER_SRC`、行布局和完成时机。此版基类 `Device.copyTextureToBuffers` 声明 `void`，WebGPU 实现异步等待 `mapAsync`，而 `RenderTexture.readPixels()` 在返回前未等待。可在已核对的后端路径直接等待 `copyTextureToBuffers` 结束后再比对数据，或用 [浏览器试玩](web-playtest.md) 记录实际出画像素。返回全零时先核对提交、拷贝和等待。

记录公开接口和构建模块的检查结果，以及目标设备的独立验收状态。查看具体帧、Draw 或 GPU 耗时时按 [Profiler](profiler.md) 保留对应采样。
