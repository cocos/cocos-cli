# 文本场景、预制体与内置后处理

## 编辑与验证

1. 直接读写 `assets/` 下的 YAML 文件。保存文件即可，无需在编辑器中打开或保存场景。
2. 项目资源先写 `db://assets/...`，等导入完成后调用 `tscene-validate`，传 `{"files":["assets/Main.tscene"],"fix":true}`。工具在资源的 `.meta` 中分配别名，并把引用改为 `asset://<alias>`。子资源保留 `@spriteFrame` 等后缀。
3. 内置资源直接写 `db://internal/...`，不追加 UUID。保留已有别名和工具生成的 `id`。
4. 文本项目只用 `.tscene` 和 `.tprefab`。不要混入旧格式的 JSON 场景或预制体。

每轮改动后检查 `diagnostics` 的文件、行号与字段路径，核对 `writtenFiles` 和 `touchedMetas`。
处理导入失败后再验证，直到 `status` 为 `valid`。最后在[运行测试](web-playtest.md)中确认画面与交互。

## 场景与脚本引用

先把脚本放到 `assets/TrackBox.ts`，等导入成功。组件键用 `@ccclass` 注册名。

```ts
import { _decorator, Component, Label, Node } from 'cc';
const { ccclass, property } = _decorator;
@ccclass('TrackBox')
export class TrackBox extends Component {
    @property(Node) target: Node | null = null;
    @property(Label) caption: Label | null = null;
    start() {
        if (this.target && this.caption) this.caption.string = this.target.name;
    }
}
```

在 `assets/Main.tscene` 中，`.` 是根，`Parent/Child` 和 `Parent` 都是顶层键。
`$ref` 用节点路径定位，给组件字段赋值时加 `component`。旋转的欧拉角单位为度。

```yaml
format: tscene
.: {name: Main}
View:
  position: [0, 0, 5]
  Camera: {projection: PERSPECTIVE, visibility: [DEFAULT]}
Sun:
  rotation: {euler: [-35, 25, 0]}
  DirectionalLight: {}
Parent:
  TrackBox:
    target: {$ref: {node: Parent/Child}}
    caption: {$ref: {node: Canvas/Title, component: Label}}
Parent/Child:
  rotation: {euler: [20, 30, 0]}
  MeshRenderer:
    mesh: db://internal/primitives.fbx@box.mesh
    materials: [db://internal/default_materials/standard-material.mtl]
Canvas:
  layer: UI_2D
  position: [640, 360, 0]
  UITransform: {contentSize: [1280, 720]}
  Canvas: {cameraComponent: {$ref: {node: Canvas/Camera, component: Camera}}}
Canvas/Camera:
  position: [0, 0, 1000]
  Camera:
    projection: ORTHO
    orthoHeight: 360
    near: 0
    far: 2000
    priority: 10
    clearFlags: DEPTH_ONLY
    visibility: [UI_2D]
Canvas/Title:
  layer: UI_2D
  position: [0, 200, 0]
  UITransform: {contentSize: [320, 60]}
  Label: {string: "Loading", fontSize: 36}
```

运行后应看到方块和文字 `Child`。按设计分辨率调整 Canvas 尺寸与相机高度。含 `#` 或冒号加空格的文本要加引号。

## 预制体与实例覆盖

先保存并导入 `assets/Box.tprefab`。这里的 `.` 是预制体根节点。

```yaml
format: tprefab
.: {name: Box}
Child:
  MeshRenderer:
    mesh: db://internal/primitives.fbx@box.mesh
    materials: [db://internal/default_materials/standard-material.mtl]
```

再写 `assets/Level.tscene`。实例根上改位置，`Inst/Child` 覆盖已有子节点。
在继承节点上用 `+组件名` 挂新组件，用 `+实例路径/新节点名` 添加子节点。源文件不变。

```yaml
format: tscene
.: {name: Level}
View: {position: [0, 0, 5], Camera: {}}
Sun: {DirectionalLight: {}}
Inst:
  instance: db://assets/Box.tprefab
  position: [1, 0, 0]
Inst/Child:
  scale: [1, 2, 1]
  +BoxCollider: {}
+Inst/NewChild:
  position: [0, 1, 0]
```

调用 `tscene-validate`，传 `{"files":["assets/Box.tprefab","assets/Level.tscene"],"fix":true}`。检查实例引用和覆盖目标，再改预制体结构。

## 相机内置后处理

要验证 HDR 和 Bloom，在 `settings/cocos.config.json` 中将 `engine.macroConfig.ENABLE_FLOAT_OUTPUT` 设为 `true`。重新构建，并确认设备支持 RGBA16F。
把 `BuiltinPipelineSettings` 和 `Camera` 放在同一个能看到 `DEFAULT` 层的节点上。将各组直接写在组件下。
禁用旧写法 `cc.PostProcess`、`cc.Bloom`、`cc.FXAA` 和 `_settings:` 包装层。

以下 `assets/Glow.tscene` 只含相机。要看效果，将 `BuiltinPipelineSettings` 和 `BuiltinDepthOfFieldPass` 添加到上例的 `View` 节点。

```yaml
format: tscene
.: {name: Glow}
View:
  position: [0, 0, 5]
  Camera: {visibility: [DEFAULT]}
  BuiltinPipelineSettings:
    editorPreview: true
    bloom:
      enabled: true
      type: KawaseDualFilter
      kawaseFilterMaterial: db://internal/default_renderpipeline/builtin-kawase-bloom.mtl
      threshold: 0.8
      intensity: 1
    toneMapping: {material: db://internal/default_renderpipeline/builtin-tone-mapping.mtl}
    fxaa: {enabled: true, material: db://internal/default_renderpipeline/builtin-fxaa.mtl}
    colorGrading: {enabled: false, material: db://internal/default_renderpipeline/builtin-color-grading.mtl}
    fsr: {enabled: true, material: db://internal/default_renderpipeline/builtin-fsr.mtl}
    msaa: {enabled: false, sampleCount: 4}
    enableShadingScale: true
    shadingScale: 0.75
  BuiltinDepthOfFieldPass:
    _enableDof: true
    _material: db://internal/default_renderpipeline/builtin-depth-of-field.mtl
    _focusPos: [0, 0, 0]
```

- 切换 Bloom 到 `MipmapFilter` 时改绑 `mipmapFilterMaterial`，用 `db://internal/default_renderpipeline/builtin-mipmap-bloom.mtl`。
- 开启调色前给 `colorGrading.colorGradingMap` 绑定 LUT 的 Texture2D 子资源。FSR 需要开启缩放且比例小于 1。
- `editorPreview` 控制编辑器预览。用相同机位和曝光对比启用前后的运行截图，检查高亮边缘与焦点。

## 需要引擎计算的 14 个 MCP 工具

按 `tools/list` 的参数结构传 `scenePath`，例如 `db://assets/Main.tscene`。工具自行读取文件。LOD 和多边形工具也接受 `.tprefab`，另传组件 `path`。

| 目标 | 工具 |
| --- | --- |
| LOD 边界和层级 | `scene-recalculate-lod-group-bounds`、`scene-insert-lod`、`scene-erase-lod` |
| 重算 2D 多边形碰撞点 | `scene-regenerate-polygon-2d-points` |
| LightFX 光照探针 | `scene-query-light-probe-settings`、`scene-bake-light-probes`、`scene-clear-light-probes` |
| LightFX 光照贴图 | `scene-query-lightmap-bake-info`、`scene-bake-lightmap`、`scene-clear-lightmap` |
| ReflectionProbe 反射探针 | `scene-start-reflection-probe-bake`、`scene-bake-reflection-probe`、`scene-bake-reflection-probes`、`scene-clear-reflection-probes` |

异步烘焙期间等待任务结束再编辑场景。收到 `SAVE_CONFLICT` 表示文件在计算期间被改动，本次结果未写入场景。重读文件并核对目标后重试。
