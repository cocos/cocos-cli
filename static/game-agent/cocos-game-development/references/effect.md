# 为游戏对象编写和验证 Cocos Effect

以“敌人受击变白，附近使用同一材质的敌人保持原色”为例。先确定对象的 renderer、材质槽、渲染管线、目标平台和验收画面。若原材质已经有受击强度这样的属性，直接更新实例属性即可。需要增加混色、采样或 Pass 时，按下列入口选择起点。

| 需求 | 当前引擎中的起点 | 保留的行为 |
| --- | --- | --- |
| 给静态 3D 模型加一个无光照受击颜色 | [hit-flash.effect](../examples/hit-flash.effect) | 单个不透明 Forward Pass，适合普通静态网格；仅使用顶点位置 |
| 原模型已有纹理、顶点色、骨骼、Morph 或实例化 | `editor/assets/effects/builtin-unlit.effect` | 从原有的 `CCVertInput`、`CCGetWorldMatrix` 和颜色采样路径插入混色，保留该项目使用的宏和技术 |
| 原模型需保留光照、阴影、金属度或粗糙度 | `editor/assets/default_file_content/effect/effect-surface.effect` | 在 Surface 的表面参数上修改，检查主 Pass、附加光照、投影以及实际使用的渲染路径 |
| 给 Sprite 或全屏后处理着色 | `editor/assets/effects/for2d/builtin-sprite.effect`、`editor/assets/effects/pipeline/post-process/blit-screen.effect` | 前者使用 Sprite 顶点、纹理和颜色；后者从管线传入的纹理读取画面。全屏 Pass 接线见[渲染与引擎](render-engine.md) |

## 从现有 GLSL 移植到 Effect

先找齐原 GLSL 的顶点、片元、纹理和宿主侧绘制代码。WebGL 的顶点布局、uniform 上传、深度及混合设置经常在 JavaScript 中；这些状态会直接改变同一对 shader 的画面。

| 原 GLSL 或宿主代码 | 在 Effect 中怎么写 | 移植时核对 |
| --- | --- | --- |
| `void main()` 写 `gl_Position` 和片元颜色 | 方式一：Pass 写 `vert: flash-vs:vert`、`frag: flash-fs:frag`，两个 `CCProgram` 各实现返回 `vec4` 的 `vert()`、`frag()`。编译器生成 `main()` 并连接输出。方式二：保留原 `void main()`，Pass 只写程序名，如 `blit-screen.effect` 的 `vert: vs`、`frag: fs`，片元显式写 `layout(location = 0) out vec4 fragColor;` | 顶点输出裁剪空间位置。全屏采样可沿用模板的全屏几何、UV 和翻转处理 |
| WebGL 1 顶点 `attribute` 和两阶段的 `varying` | 顶点输入用 `in vec3 a_position`、`in vec2 a_texCoord` 等引擎几何实际提供的字段；顶点 `out vec2 uv0` 与片元 `in vec2 uv0` 配对 | 两侧名称、类型和条件宏一致。Sprite 额外处理顶点色、SpriteFrame 提供的 UV，以及渲染纹理翻转 |
| `uniform float amount`、`uniform vec4 tint` 和 `uniform1f/4f` | 数值声明进命名 uniform block，例如 `uniform Flash { vec4 tint; vec4 params; };`。在 Pass 的 `properties` 声明 `amount: { value: 0, target: params.x }`，脚本调用 `material.setProperty('amount', value)` | 公开属性名可以映射到 block 成员或分量；按编译器的 UBO 对齐要求排布，三个标量颜色分量可以装入 `vec4`。引擎已有的矩阵用内置 chunk 提供 |
| `uniform sampler2D tex`、纹理单元和 `texture2D(tex, uv)` | sampler 独立于数值 block，在 shader 中用 `texture(tex, uv)`。材质纹理用 Pass 属性映射至 sampler，例如 Surface 的 `mainTexture → albedoMap`；Sprite 用引擎绑定的 `cc_spriteTexture`；全屏输入用 `#pragma rate inputTexture pass`，由管线 `setPassInput(input0, 'inputTexture')` 绑定 | 确认谁提供纹理、何时更新，以及是否需要 Sprite 的分离透明通道采样。Pass 输入名必须和管线代码一致 |
| `#if`、`#define` 与宿主选择着色器版本 | 沿用模板的 `#if USE_TEXTURE` 等开关；选项型宏可用 `#pragma define-meta` 指定范围或枚举。需要改变结构时，以材质实例的 `recompileShaders` 切换该宏；连续滑动的强度放进 uniform | 分别测试实际启用和关闭的宏组合，确保两阶段的 varying 和 sampler 在对应组合下可用 |
| `gl.enable(BLEND)`、`depthMask`、`cullFace`、先后两次 draw | 在 `CCEffect.techniques[].passes[]` 中声明 `blendState`、`depthStencilState`、`rasterizerState` 等。需要多阶段时为相应 Pass 填管线约定的 `pass` 或 `phase`，例如 Surface 的 `shadow-caster` | 用有遮挡和重叠的两个对象比对深度、混合和背面。自定义管线还要确认当前相机实际提交对应 Pass |

小练习：先原样运行下方受击样例的像素回归，再把线性混色中的 `flashParams.x` 临时改成 `flashParams.x * flashParams.x`。两份源码都能编译，像素回归应在强度 0.5 的样本发现差异。恢复原式，再接入游戏材质。

## 从材质参数写到着色器

1. 在游戏工程中将样例复制到 `assets/effects/hit-flash.effect`。technique `opaque` 的一个 Pass 连接 `flash-vs:vert` 和 `flash-fs:frag`。`vert` 将局部顶点位置按世界、视图、投影矩阵变换。替换已有角色材质时，先保留原 effect 的顶点变形路径。
2. `properties` 声明编辑器和脚本能设置的名字。`baseColor`、`hitColor` 对应 `Flash` uniform block 中的两个 `vec4`。`flashAmount` 通过 `target: flashParams.x` 暴露第三个 `vec4` 的一个标量。它在同一个 shader 中以 0 到 1 混色；每次受击只更新数值。
3. 片元着色器将线性空间的混色结果交给 `CCFragOutput`。该函数会按实际管线的输出宏处理 HDR、色调映射或转到 sRGB。直接对照最终像素时同时记录输入颜色、输出模式和显示色彩空间。

## 运行时创建材质，先确认 Effect 已加载

`new Material().initialize({ effectName: 'builtin-standard' })` 会同步调用 `EffectAsset.get`。Effect 资产加载后才注册。若 `EffectAsset.get('builtin-standard')` 返回 `null`，初始化可以正常返回，此时新材质的 `passes.length` 为 0。要使用降级材质时，检查 Effect 是否已注册及 Pass 数，再选择已验证可加载的材质。此时直接调用 `setProperty` 会对 `mainColor`、`roughness`、`metallic` 全部报 `illegal property name`，绑定到网格还可能在读取 `passes[0].localSetLayout` 时抛错。这三个属性均在该 Effect 的主 Pass 中声明。

1. 在游戏项目中创建使用 `builtin-standard` 的材质资产。将它绑定到启动场景的 MeshRenderer 材质槽，或绑定到已随场景加载的组件字段 `@property(Material) baseMaterial: Material | null = null`，保存场景。若通过可选 Bundle 加载，等待材质加载完成后再创建使用它的网格。
2. 动态创建网格时，先确认 `baseMaterial?.effectAsset` 存在且 `baseMaterial.passes.length > 0`，再调用 `renderer.setSharedMaterial(baseMaterial, 0)`。单个对象的颜色或粗糙度通过 `renderer.getMaterialInstance(0)` 修改。确实需要独立创建材质时，可将已加载的 `baseMaterial.effectAsset` 传给 `initialize({ effectAsset })`。
3. 重新构建并在浏览器启动目标场景。在调试包中，按本次 SDK 的 Effect 资产 UUID 检查各 Bundle 的 `config.json`，再检查运行时的 `effectAsset`、Pass 数和实际网格。构建器会从场景和 Bundle 的根资产递归收集依赖。仅在脚本中出现 Effect 名称，或仅将未引用的材质放在普通 `assets/` 目录，均不足以建立这条依赖。

在 Cocos SDK 4.0.0-beta.2 的两个 Web Mobile 调试包中，同一段脚本都按名称创建材质。场景字段为空时，Chrome 实测 0 个 Pass、三个属性警告和 `localSetLayout` 异常。只为该字段绑定已有的材质后，Effect UUID 出现在 `assets/main/config.json` 的 `uuids` 中，Chrome 实测 6 个 Pass、三项属性均可写回并读出，网格绑定成功。两次构建的 `assets/internal/config.json` 都没有该 Effect 的路径。

## 网格材质的 Pass 就绪与回退

当浏览器首错是在 `SubModel` 中读取 `localSetLayout` 时，先在赋值给渲染器之前观察材质槽索引、`material.effectAsset`、`material.technique` 和 `material.passes[0]`。引擎的 `MeshRenderer._onRebuildPSO` 把材质交给 `Model.setSubModelMaterial`，后者将 `mat.passes` 交给子模型。`SubModel.initialize` 和更新描述符集的 `passes` setter 都会读取首个 Pass 的局部布局。报错中的 `undefined` 若指向这个 Pass，应回查材质生成与绑定时机。

1. 查实际 SDK 的 `cocos/asset/assets/material.ts` 中 `_createPasses`。确认所选 technique 存在，至少有一个 pass 满足其可选的 `switch` 宏；检查更早的资产加载或 Effect 编译诊断。按上节核对当前 Web 包对 Effect 或材质的实际依赖。
2. 等候项目所需的 Effect 或材质加载，确认 `candidate.passes[0]` 存在后再绑定。若需回退，保留已经绘制成功、首个 Pass 可用的原材质，或选一个已加载且已通过同样检查的回退材质。若两者均未就绪，推迟激活该网格并保留首错。给定一个非空但没有 Pass 的材质时，`MeshRenderer._onMaterialModified` 不会自动替换它。
3. 重新构建后实际触发该材质的使用场景。取回渲染器材质槽、Pass 数以及该网格的画面。需求指定自定义材质时，报告是否真的绘制了目标材质。

核对当前引擎的 `cocos/3d/framework/mesh-renderer.ts`、`cocos/render-scene/scene/model.ts` 与 `cocos/render-scene/scene/submodel.ts`，定位以上方法。

## 离线运行 CLI 的 Effect 编译器

从 Skill 目录执行下列命令。`COCOS_CLI` 指向已安装依赖并有 `dist/core/engine/editor-extends` 的 cocos-cli 源码检出，`COCOS_ENGINE` 指向目标引擎检出。该引擎须有 `bin/.editor/web-adapter.js` 和 `bin/.cache/dev-cli/editor/loader.js`。缺少原生 Node 模块 `gl` 或上述加载器时，用项目已配好的 CLI 做资产导入，保留具体错误。

```sh
node scripts/check-effect.cjs "$COCOS_CLI" "$COCOS_ENGINE" examples/hit-flash.effect
# 项目以 assets/chunks/fx/pulse.chunk 提供 #include <fx/pulse> 时
node scripts/check-effect.cjs "$COCOS_CLI" "$COCOS_ENGINE" "$GAME/assets/effects/hit-flash.effect" "$GAME/assets/chunks"
```

[检查脚本](../scripts/check-effect.cjs)调用 `CLI/src/core/assets/effect-compiler/index.js` 的 `buildEffect`，使用所选引擎的 `cc/editor/offline-mappings` 和内置 chunks。它列出每项 technique、Pass、program、生成的 GLSL 阶段及编译器报告的依赖。项目 chunks 可通过第四项路径注册。涉及别的 AssetDB 挂载点、包内 chunk 或项目导入顺序时，以实际项目导入结果为准。

本次用样例生成 1 个 technique、1 个 Pass、1 个 program，`glsl1`、`glsl3`、`glsl4` 各含顶点、片元源码。该版本的 `shdc-lib.js` 对 graphics Pass 调用 `finalTypeCheck`，通过 Node 的 `gl` 模块实际编译并链接一组 GLSL 100 宏配置；另外两份源码的生成并不覆盖对应后端的设备编译。内置 `default.effect` 和 `builtin-unlit.effect` 也通过了此检查。

将命令中的样例路径替换为 `"$COCOS_ENGINE/<下表路径>"` 可复跑。以下四项在本次检出均退出 0，每个独立 program 均生成三套 GLSL 的顶点和片元源码。同一对程序可供多个 Pass 使用，所以 Pass 数与 program 数可不同。

| 引擎内的 Effect 路径 | technique / Pass / 独立 program | 实际覆盖 |
| --- | --- | --- |
| `editor/assets/effects/for2d/builtin-sprite.effect` | 1 / 1 / 1 | Sprite 的顶点色、UV 与片元采样程序 |
| `editor/assets/default_file_content/effect/effect-surface.effect` | 2 / 6 / 2 | opaque、transparent 各含 3 个 Pass，复用主着色器和投影着色器 |
| `editor/assets/effects/builtin-standard.effect` | 2 / 11 / 4 | opaque 6 个、transparent 5 个 Pass，包括反射与投影程序 |
| `editor/assets/effects/pipeline/post-process/blit-screen.effect` | 1 / 1 / 1 | 片元取样 `inputTexture`；顶点相对引用 `./chunks/vs`。复跑时保留同级 `chunks/vs.chunk`，单独复制 effect 曾得到 `EFX2001` |

可将样例复制到临时目录，每次仅引入下表的一项变化，并重新运行同一命令。三项均已实测返回退出码 1。

| 修改点 | 编译器报告 | 排查对象 |
| --- | --- | --- |
| 把片元 include 改为 `#include <not/a/chunk>` | `EFX2001: can not resolve 'not/a/chunk'` | 规范路径、大小写、提供 chunk 的目录 |
| 只把属性的 `target` 改为 `unknownUniform.x` | `EFX3305: no matching uniform target 'unknownUniform.x'` | 属性与 block 成员之间的映射 |
| 只把片元函数中的 `flashParams.x` 改为 `missingAmount.x` | `EFX2406: compilation failed` | 展开后的片元 GLSL 和编译器指示的第一条错误 |

## 接入游戏并验收

1. 用项目的资产工具刷新 `assets/effects`。通过 `assets-query-asset-info` 读取真实 effect UUID 和 `cc.EffectAsset` 类型。CLI 的 `src/core/assets/asset-handler/assets/effect.ts` 在 `generateEffectAsset` 中编译、记录头文件依赖、序列化结果，并在需要时重建管线布局。修改已有 effect 时保留其 `.meta`。
2. 用当前引擎的 `editor/assets/default_file_content/material/default.mtl` 创建游戏材质，在编辑器里选择刚导入的 effect、选择 technique 0。通过 CLI 制作时将模板的 `_effectAsset.__uuid__` 替换为第 1 步返回的 UUID，刷新并取回新材质 UUID。把**材质**绑定到两份静态网格的 `MeshRenderer` 槽 0，保存并重开场景，核对两份绑定。[场景与资产工具](cli.md)
3. 在受击逻辑中获取命中对象的材质实例，进入受击时设为 1，效果结束或对象池回收时恢复 0。槽 0 没有共享材质时 `getMaterialInstance` 返回 `null`，先检查绑定。实现见引擎 `cocos/misc/renderer.ts` 和 `cocos/asset/assets/material.ts`。

```ts
import { MeshRenderer } from 'cc';

export function setHitFlash(renderer: MeshRenderer, amount: number): void {
    const material = renderer.getMaterialInstance(0);
    if (material) material.setProperty('flashAmount', amount);
}
```

4. 在目标游戏中让两个模型同时入镜，只打击其中一个，验证原色 → 白色 → 原色，邻居颜色保持稳定。检查运行日志中的 shader 编译、材质属性和管线 phase。若项目使用蒙皮、透明、多 Pass 或小游戏后端，分别用对应资源和目标设备执行相同用例。

[像素回归脚本](../scripts/test-effect-pixels.cjs)在 headless GL 中分别绘制独立手写的 GLSL 100 与样例编译生成的 GLSL 100，使用同一组顶点、颜色、单位矩阵及线性输出。它读取 8 × 4 缓冲区左右两侧的像素并逐阶段比对。

```sh
node scripts/test-effect-pixels.cjs "$COCOS_CLI" "$COCOS_ENGINE"
```

成功标准为退出 0 并打印 `PASS`。本次强度按 0 → 0.5 → 1 → 0 变化时，左侧 RGB 依次为 `[51,102,204]`、`[153,179,230]`、`[255,255,255]`、`[51,102,204]`，右侧一直是原色，透明度全程为 255，且两套程序采样逐字节相同。项目材质绑定、Cocos 相机输出、完整 PBR 成像和目标设备表现仍在对应游戏中验收。

## 从 RGBA 像素数组创建 SpriteFrame

在 Cocos 4.0.0-beta.2 中，程序生成的 RGBA8 像素可直接上传到纹理。让这个帧使用自己的纹理，然后赋给 Sprite。

```ts
import { SpriteFrame, Texture2D } from 'cc';

// pixels 为长度等于 width * height * 4 的 Uint8Array
const texture = new Texture2D();
texture.reset({ width, height, format: Texture2D.PixelFormat.RGBA8888 });
texture.uploadData(pixels);
const frame = new SpriteFrame();
frame.texture = texture;
frame.packable = false;
sprite.spriteFrame = frame;
```

若已有内存型 `ImageAsset`，可保留 `texture.image = image`，同样在设置 `frame.texture` 后关闭该帧的 `packable`。本版 WebGL 动态图集按浏览器图片源重新上传可打包帧；此时传入像素数组会触发 `texSubImage2D` 重载错误，使 Sprite 的 draw 中断。可用[独立 Sprite 像素验收](../scripts/test-effect-sprite.cjs)核对自定义材质实际出画。

## 在 Cocos 游戏里验证 Sprite 的 UV、透明混合和宏

[Sprite 像素回归](../scripts/test-effect-sprite.cjs)将当前源码编译出的 `builtin-sprite.effect` 装入一个已构建游戏的临时浏览器页面。它把编译结果注册成 `EffectAsset`，创建两个材质来切换 `IS_GRAY`，经 `Texture2D → SpriteFrame → Sprite → Canvas 相机` 出图，并从浏览器截图取值。期望值由 CPU 按输入的 RGBA 纹理、灰度系数和 alpha 混合公式计算。这比只比较两段 GLSL 多覆盖了 Cocos 的材质绑定、纹理采样、Pass 的实际混合状态和最终屏幕像素。

选用带 `cc` 和 SystemJS 导出的 Web debug 构建，启动场景需有已启用的 Canvas 和 UI Camera，画面中心留出测试位置，使用常规 LDR 输出。脚本需要 Node 可加载的 `playwright` 和 Chromium；CLI 提供 `sharp`。可以通过 `PLAYWRIGHT_MODULE` 指定 Playwright 包路径，或用 `CHROME_BIN` 指定 Chromium/Chrome 可执行文件。以下命令在两个终端中运行。

```sh
python3 -m http.server 8080 --bind 127.0.0.1 --directory "$GAME/build/web-mobile"
# 在 Skill 目录运行
node scripts/test-effect-sprite.cjs "$COCOS_CLI" "$COCOS_ENGINE" http://127.0.0.1:8080
```

使用 2 × 2 RGBA 纹理、最近邻采样、白色顶点和背景 RGB `[20,40,80]`。按纹理左上、右上、左下、右下取四个截图像素。每通道允许 2 个 8 位色阶的舍入差异。全部八个采样点与 CPU 计算一致时打印 `PASS`，并输出游戏版本、场景、实际 GFX 后端和设备字符串。

| 纹理位置与输入 RGBA | 彩色 RGB，实测 | 灰度 RGB，实测 | 可定位的问题 |
| --- | --- | --- | --- |
| 左上 `[220,20,20,255]` | `[220,20,20]` | `[63,63,63]` | UV 上下方向，灰度系数 |
| 右上 `[20,220,20,128]` | `[20,130,50]` | `[92,102,122]` | 半透明源色与背景的混合因子 |
| 左下 `[20,20,220,0]` | `[20,40,80]` | `[20,40,80]` | 完全透明像素保留背景 |
| 右下 `[220,200,40,255]` | `[220,200,40]` | `[193,193,193]` | 另一组不透明颜色和采样位置 |

要复验故障，将 `editor/assets/effects/for2d/builtin-sprite.effect` 复制到临时目录。每次从原件重新复制，只引入下表的一项变化，先用 `check-effect.cjs` 编译，再把副本路径作为 `test-effect-sprite.cjs` 的第四个参数。本次三个副本均编译成功，屏幕像素检查均退出 1。

| 临时副本改动 | 首个失败样本 |
| --- | --- |
| 将 `uv0 = a_texCoord;` 改为 `uv0 = vec2(a_texCoord.x, 1.0 - a_texCoord.y);` | 彩色左上应为 `[220,20,20]`，实得背景 `[20,40,80]` |
| 将 Pass 的 `blendSrc: src_alpha` 改为 `blendSrc: one` | 彩色右上应为 `[20,130,50]`，实得 `[30,240,60]` |
| 将灰度分支的加权和改为 `float gray = o.r;` | 彩色阶段通过，灰度左上应为 `[63,63,63]`，实得 `[220,220,220]` |

本次实际目标是桌面 Chrome、Cocos 4.0.0 的 Arena Web 构建、WebGL 1，驱动报告 ANGLE Metal / Apple M5。此次从编译结果直接注册临时材质，未经过该测试 effect 的项目 AssetDB 序列化。切换到 WebGL 2、WebGPU、原生 Metal 或小游戏时，需要记录对应包和设备，并重新采样。

## EFX2205 与 uniform block 的对齐

本版 Cocos Effect 编译器会拒绝在 uniform block 的两个成员之间隐式补齐字节。例如按 `vec4 bodyColor, vec4 rimColor, float strength, vec4 lightDir` 的顺序声明时，前两项用 32 字节，标量结束于偏移 36，接下来的 vec4 要从 48 开始，中间有 12 字节空隙，出现 `EFX2205 ... implicit padding: 12 bytes`。把 `lightDir` 移到标量前面，三项 vec4 分别从 0、16、32 开始，标量从 48 开始。对同一份真实失败的 Effect，仅交换这两个声明，本版编译器即可生成 shader 程序。保留对外暴露的属性映射，并核对共用此 block 的着色阶段。

将诊断中的文件名、program 和 stage 与项目实际加载的资产对应。多个 Effect 作为一组加载时，其中一个导入失败，业务代码有可能把已经有效的另一个材质也切成内置回退。画面的颜色仍可能正确。构建之后确认目标 Renderer 绑定的实际 Effect 资源及渲染 Pass，再检查玩家操作后的像素。

## 多个 Renderer 共用 Effect 时的独立属性

维修已有游戏时，若输入、计分、关卡均正确，先沿失败 Renderer 的材质绑定查到写入属性的那一行。核对两个 Renderer 实际持有的对象；确认串用时只调整取材质实例的位置。用原输入再次验证两侧颜色、结算锁定与重开。若仍失败，再查下一处证据。

需要两个 MeshRenderer 使用同一 Effect 并能分别改色时，可以共享材质资产，在为每个 Renderer 绑定好槽位 0 后调用该 Renderer 的 `getMaterialInstance(0)`。当前 SDK 的 `cocos/misc/renderer.ts` 会在首次获取时创建并绑定该槽位的实例。分别保留两个实例，在收到输入时仅对目标实例 `setProperty`。直接修改两者共用的 Material 会使其他使用者也看到变化。若随后更换 shared material，需要重新从槽位取实例，旧实例可能已销毁。

试玩在两物体都能看清的视角固定采样区域，依次改左、改右、重开。在同一帧中记录目标与邻居的像素、实际渲染节点绑定的 Effect 和两个实例身份；检查每个物体多次更新后仍出画。已启用普通 Web 试玩的项目可在验收方案中登记 `meshEffect` 的资产和真实节点，选 `independent: true` 检查实例身份；字段见项目 `.cocos-agent/web-playtest.md`。遇到颜色错误时也应核对相机、遮挡、光照与 Effect 输出空间。
