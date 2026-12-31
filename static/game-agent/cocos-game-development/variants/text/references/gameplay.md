# 从游戏需求到可玩的工程

## 从一个回合开始

把需求转成玩家能执行的动作和观察到的结果。例如「点三次目标获胜，胜利后不再加分，重开恢复 0/3」。用一个场景先打通输入、状态变化、画面反馈和重开，再增加关卡与资源。已有项目优先沿用它的场景入口、输入方式、资源组织和状态所有者。

从空白 3D 工程起步时，先[挂载一个可操作的控制器并打开预览](first-playable-3d.md)。确认玩家和至少一个交互目标实际出现在画面上，能接受输入并重开，再增加美术、敌人和特效。

| 游戏内容 | 放在哪里，如何改 | 如何确认 |
| --- | --- | --- |
| 关卡布局、相机、HUD、设计师可调参数 | 直接编辑 `.tscene` 和 `.tprefab` 中的 YAML 与序列化字段。实例化敌人、子弹、掉落物时复用绑定的 Prefab。 | 从磁盘回读布局，在 Preview 核对实例数量，移除实例后源 Prefab 仍可使用。 |
| 计分、回合和胜负 | 玩法脚本管理模型状态，UI 反映状态。结算只允许从进行中进入一次。重开时统一重置模型、可交互状态、计时器和当前回合实体。 | 输入一次只加一分；连点结算不重复；离开再进没有残余订阅或旧实体。 |
| 输入、表现、存档 | 优先使用工程已采用的输入事件、音频管理和存档服务。将同一个玩家意图映射到回合方法；音效、动画不承担唯一的规则判断。 | 目标输入设备实际操作；音效关闭时游戏规则仍然成立；存档缺失/过期时有可恢复的初始状态。 |

## 可照做的例子：三次命中小游戏

示例 `tools/cocos-game-development/examples/TapRound.ts` 只依赖游戏侧的 `cc`。`target`、`restart` 需要两个不同的 Button 组件，`scoreLabel` 需要一个 Label 组件。

1. **确认入口，导入脚本。** 新工程用 `cocos create --scene-format text --project "$GAME_ROOT" --type 2d`，沿用 `assets/Main.tscene`。已有工程先查实际启动场景、Canvas 和同名组件。将示例复制到 `assets/scripts/TapRound.ts`，等待导入、编译和类注册完成。
2. **布置 UI。** 直接编辑[文本场景](tscene.md#场景与脚本引用)的 YAML。在 Canvas 下放 Target、Restart 两个 Button 和 Score 标签，局部 y 依次为 0、−100、100。两个按钮各设 180 × 64 的 UITransform、可见背景和“命中”“重开”文字。保留 Canvas 的相机，确认相机能看到控件的 UI 层。
3. **绑定组件。** 在 `Canvas/Game` 下写入 `TapRound`，按 `{$ref: {node: Canvas/Target, component: Button}}` 设置 `target`。同样将 `restart` 指向 `Canvas/Restart` 的 Button，`scoreLabel` 指向 `Canvas/Score` 的 Label。按[实际节点路径](cli.md#把游戏脚本绑定到真实场景对象)填写组件引用。
4. **校验并回读。** 调用 `assets-refresh` 等待导入，再对改动文件运行 `tscene-validate`（`fix: true`）。处理诊断，未解析项用 `strict: true` 复查。从磁盘回读三个 `$ref` 的路径和组件类型。核对[构建入口](cli.md#构建与运行)，重新加载并启动 Preview。已有游戏保留原入口和其他关卡，通过原有导航进入目标关卡。
5. **按玩家路径验收。** 首屏 0/3，点一次显示 1/3，第三次显示“3/3 胜利”，再点不增加；点击重开后为 0/3 且可以再次命中。中途重开、场景退出重进后再点一次也只增加一分。对小游戏构建再用目标宿主触控重复这个流程。记录相应的截图/状态断言、运行日志和产物目录。

## 扩展成多关卡游戏

- **切场景和读资源。** 从 `cocos/game/director.ts` 的 `preloadScene/loadScene` 核对构建场景的名称与注册。从 Asset Bundle 读取独立关卡时，沿 `assetManager.loadBundle → bundle.loadScene → director.runScene` 使用返回的 SceneAsset。先处理加载失败及回调过期，再切场景。预制体用 Bundle 内相对路径、匹配的类型加载，成功后实例化、挂到目标父节点。SpriteFrame 先在资产数据库确认子资产路径。不要用文件系统的绝对路径当成 Bundle 路径。
- **资源所有权。** 将加载、取消使用和释放绑定到同一关卡/系统；有晚到的回调时检查关卡代次和对象是否仍有效。单独持有的动态 Asset 可配对 `addRef/decRef`，清理临时实例/事件。回读父关卡仍在使用的共享材质/音频之后再决定是否释放整个 Bundle 的资源。参考 `cocos/asset/asset-manager/{asset-manager,bundle,release-manager}.ts`、`cocos/asset/assets/asset.ts`。
- **输入和生命周期。** 单个 UI 控件处理 Button 的 CLICK，游戏级键鼠/触控从 `cocos/input/input.ts` 的 `input` 和 `Input.EventType` 查。事件在 `onEnable` 绑定，在 `onDisable` 用相同回调和 target 解绑。持续移动使用每秒速度与 dt；物理步进沿项目原有物理系统。参考 `cocos/scene-graph/component.ts`、`cocos/ui/button.ts`。验证按钮遮挡、取消触摸、后台恢复及重复进场。
- **2D/3D 碰撞。** 2D 从 `cocos/physics-2d/framework/` 查 Collider2D、RigidBody2D 和 Contact2DType，确认所选物理后端、接触监听开关和分组掩码。3D 从 `cocos/physics/framework/components/` 查 Collider/RigidBody，触发事件可比对 `tests/physics/event.ts`。命中事件只让对应状态修改一次；物理世界锁定时需要推迟的销毁/改刚体操作放到安全阶段。验证命中、擦过和重复触发。
- **动画、音频、屏幕适配。** 动画片段和声音用序列化资源引用或 Bundle 获取。从 `cocos/animation/animation-component.ts` 查 `play`，从 `cocos/audio/audio-source.ts` 查 `play/playOneShot/stop`。在目标宿主测试首次触摸后能发声、暂停恢复后无叠音。Canvas、Widget、UITransform 配合设计分辨率、安全区和方向变化；校验窄屏、宽屏及重开后的命中区域。

HUD 贴边元素按实际可见区域布局。用 `view.getVisibleSize()` 和 `view.getVisibleOrigin()` 读当前逻辑尺寸与原点，或把 `Widget` 绑定到随可见区域更新的容器。需要当帧读回对齐结果时调用 `Widget.updateAlignment()`。比如设计尺寸 960 × 640、采用 `ResolutionPolicy.FIXED_WIDTH` 的项目，在 960 × 540 游戏窗口中只有约 540 个逻辑单位的可见高度。居中画布下固定在 (y = 300) 的波次标签会被裁切。实际预览应检查生命条、按键提示、结算和重开入口在目标比例下完整出现在画面内。使用 Canvas 对齐屏幕时，运行时相机还会随屏幕和设计分辨率变化更新。对应实现见 `cocos/ui/view.ts`、`cocos/ui/widget.ts` 和 `cocos/2d/framework/canvas.ts`。
- **存档、恢复和异常。** 小型本地进度可通过项目的存档模块访问 `sys.localStorage`，引擎入口在 `cocos/core/platform/sys.ts`。保存版本号和玩家进度，加载时校验字段并为旧版本迁移；不把 Node、组件、函数或会话对象序列化成存档。用空存档、已有存档、损坏数据和后台恢复验证。联网玩法把权威结算留在服务端，客户端对超时、重复回调和离线给出明确反馈。

用目标窗口的实际截图读一遍操作说明。调试构建打开引擎统计面板时，特别检查左下角的提示文字和按钮。需要同时展示性能数据的游戏，给面板预留空间。PinK 的 Cocos 4.0.0-beta.2 声明支持在 `Label` 上设置 `enableOutline`、`outlineColor` 和 `outlineWidth`。控制台出现 `LabelOutline.color` 或 `LabelOutline.width` 弃用提示时，核对项目声明再切换到这些属性。

嵌套 HUD 的子节点使用父节点的局部坐标。例如在 960×540、中心为原点的 Canvas 中，顶栏已放在 `y = 228` 时，栏内计数器要与顶栏同高应设局部 `y = 0`。再设一次 `y = 228` 会把文字移出画面。验收时在开局和一次操作后的截图里实际读出计数及操作提示，图标计数也可逐个核对点亮状态。`Label.string` 的变化可以帮助定位节点，画面可见性要从截图核实。

## 把同一计分规则接到 3D 目标

将一次命中抽成回合方法，让 UI、射线或碰撞事件驱动它。游戏需要精确选择 3D 对象时，使用实际渲染该物体的 Camera，把触摸的屏幕坐标转成射线，在已启用的物理模块中查询，再从命中 Collider 的节点定位玩法组件。可以从下面的函数起步：

```ts
import { Camera, EventTouch, Node, PhysicsSystem } from 'cc';

export function pickTarget(camera: Camera, event: EventTouch, targetMask: number): Node | null {
    const screen = event.getLocation();
    const ray = camera.screenPointToRay(screen.x, screen.y);
    const physics = PhysicsSystem.instance;
    if (!physics.raycastClosest(ray, targetMask)) return null;
    return physics.raycastClosestResult.collider.node;
}
```

为目标 Prefab 加 Collider，并正确设置参与查询的碰撞组。相机可见层决定能否看见，物理掩码决定能否命中。若玩法要求墙能挡住点击，墙和目标都要被射线查到，然后检查最近的 collider 是否属于目标。不同相机视口或 UI 遮挡要走游戏已有的输入分发逻辑。命中反馈需要改颜色时使用目标 renderer 的材质实例，避免所有共享材质的实体一起变色。可从 `cocos/misc/camera-component.ts`、`cocos/physics/framework/physics-system.ts` 和 `tests/physics/raycast.ts` 对照实现；验收选取前景、遮挡后方和空白处三个位置。

## 可交给 Agent 的开发任务

> 在当前游戏实现三次命中回合。先找到启动场景和现有 UI Prefab，复用项目样式。完成目标与重开按钮、计分和胜利状态；刷新资产并校验 YAML，从磁盘回读三个组件引用。重新加载后在 Preview 和当前 Web 构建中实测命中三次、胜利后再点、重开再点。报告实际值和未验证平台。

若同一个玩法移植到小游戏，在上述任务末尾加上指定渠道、宿主功能、构建产物和设备条件。[平台手册](platform-api.md) 说明从哪个注册名、构建 hook 和运行时适配开始。若玩法已经正确但掉帧，再按[渲染手册](render-engine.md) 固定重现位置和设备，逐层缩小到对象、Pass 或后端。
