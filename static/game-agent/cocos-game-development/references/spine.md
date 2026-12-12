# Spine 骨骼动画与玩法事件

## 资源和运行版本

在当前游戏消费的 SDK 中确认 Spine 功能模块已进入目标构建。使用一套匹配导出版本的骨骼 JSON 或二进制、atlas 与纹理，保持 atlas 中页面名（含扩展名、大小写）和图片一致。导入后核对骨骼资产的导入类型及纹理引用。游戏可在场景里引用资产，或让 `resources.load` 从 resources 目录按实际资源名加载 `sp.SkeletonData`。为 `sp.Skeleton` 赋值后，用 `findAnimation(name)` 验证所需剪辑；首次赋值之前不应播放。浏览器中检查真实骨骼节点可见、所需动画有骨骼位姿变化。

## 时间线事件、抢断和重开

交互需要自定义事件、指定轨道或 TrackEntry 监听时，先从本版 `sp.Skeleton.AnimationCacheMode` 确认并使用 `REALTIME`。`cocos/spine/skeleton.ts` 的 `setAnimation` 在实时分支返回本次 TrackEntry，缓存分支可能返回 null，找不到动画名也返回 null。对空返回值直接报出动画名、资源名和模式，便于区分问题。

在拥有该角色的组件中注册一次 `setEventListener((entry, event) => …)`，从 `event.data.name` 读取导出的时间线事件。若只关心一次动作，可用刚取得的非空 entry 调用 `setTrackEventListener`。为每次播放选择一种分发方式，以免同一事件被两套业务监听重复消费。`setCompleteListener` 表示播放完成，帧事件发生时刻由动画数据决定。攻击、节拍、脚步这类计分应由相应事件驱动。

本版 Web/WASM 在进入全局回调时可能为同一个原生 TrackEntry 创建另一个 JS 包装对象。实际按键触发时，三方 `setAnimation` 返回值、回调的 entry、`getCurrent(0)` 可指向同一原生播放条目，但两两 `===` 都为 false。把 JS 引用相等当作记分条件会丢掉真实事件。先确认回调是否进入，观察事件名、轨道、播放名和业务分数的前后值。

有抢断或连续重播同名动作时，可以为每次播放分配一个递增序号，在这次 entry 上设置监听，并在闭包里核对序号、事件名和本次是否已经处理。抢断、离场或重新开始时先让上次序号失效，再切回待机。组件级监听适合统一分发；同轨同名动作会重播时，动画名本身不能区分两次播放。关卡重开后核对同一事件仍只消费一次。换装后若要恢复插槽的 setup attachment，核对本版 `setSkin` 和 `setSlotsToSetupPose` 的顺序，并在实际画面验证。

真实试玩时观察一次完整动作、关键帧之前中断、重开后再次完成、动画结束后静置。在命中前、事件触发时和反馈结束后分别截帧，核对摆臂、目标与计分能否同时看清。命中闪光铺满整屏时，优先把闪光缩到受击区域，或降低遮盖 HUD 的不透明度。读取实际轨道、导出事件及屏幕变化，并核对每次事件对可见分数的影响。可把事件时间在测试副本中移开验证验收是否能分辨硬编码定时器。公开引擎入口见 `cocos/spine/skeleton.ts`、`skeleton-data.ts` 和 `track-entry-listeners.ts`。
