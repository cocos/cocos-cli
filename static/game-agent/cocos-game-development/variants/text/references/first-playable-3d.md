# 从空 3D 场景到第一次可玩预览

当任务从空 3D 场景开始时，先让玩家能看见一个对象、操作它、触发一次反馈。下面是一段完整的拾取玩法，可作为新工程的第一次运行检查。已有游戏直接复用现有玩家、控制器和相机。

## 挂载游戏入口

1. 新工程用 `cocos create --scene-format text --project "$PROJECT" --type 3d`。打开生成的 `assets/Main.tscene`，保留模板里的 `Main Camera` 和 `Main Light`。已有工程先确认实际启动场景和 3D 相机。
2. 将下方脚本写入 `assets/scripts/FirstPlayable.ts`。等导入和编译完成，必要时用 `assets-refresh` 刷新脚本目录，再用 `assets-query-asset-info` 核对脚本。参见[后端连接方式](cli.md#连接正在编辑的项目)。
3. 直接编辑启动场景的 YAML，在顶层加入以下节点，保持单位变换。若已有 `Game`，把组件合入已有节点。组件名与脚本的 `@ccclass('FirstPlayable')` 一致。

```yaml
Game:
  FirstPlayable: {}
```

调用 `assets-refresh` 等待导入后，运行 `tscene-validate`，参数为 `{"files":["assets/Main.tscene"],"fix":true}`，文件名换成实际入口。处理诊断后回读[文本场景](tscene.md)，确认 `Game` 和 `FirstPlayable` 均启用，且只挂载一次。玩家和拾取物由组件在启动时创建，进入游戏后再核对。

## 可运行的拾取玩法

在只有一个 3D Camera 的新场景中，玩家是蓝色方块，右侧的小黄块可以拾取。A/D 在一条线上移动，碰到黄块后黄块消失，R 重置。这里用 Cocos 自带的几何体和 unlit 材质，拾取距离由玩法组件计算。

```ts
import {
    _decorator, Camera, Color, Component, EventKeyboard, input, Input,
    KeyCode, Material, Mesh, MeshRenderer, Node, primitives, utils, Vec3,
} from 'cc';

const { ccclass } = _decorator;

@ccclass('FirstPlayable')
export class FirstPlayable extends Component {
    public collected = false;
    private keys = new Set<KeyCode>();
    private mesh!: Mesh;
    private materials: Material[] = [];
    private player!: Node;
    private pickup!: Node;

    onLoad() {
        const { scene } = this.node;
        const camera = scene.getComponentInChildren(Camera);
        if (!camera) throw new Error('FirstPlayable requires a 3D Camera');
        camera.node.setWorldPosition(0, 0, 9);
        camera.node.lookAt(Vec3.ZERO);
        this.mesh = utils.MeshUtils.createMesh(primitives.box());
        this.player = this.makeBox('Player', new Color(55, 168, 255), 1);
        this.pickup = this.makeBox('Pickup', new Color(255, 202, 48), 0.55);
        this.resetRound();
    }

    private makeBox(name: string, color: Color, size: number) {
        const box = new Node(name);
        box.parent = this.node;
        box.setScale(size, size, size);
        const material = new Material();
        material.initialize({ effectName: 'builtin-unlit' });
        material.setProperty('mainColor', color);
        this.materials.push(material);
        const renderer = box.addComponent(MeshRenderer);
        renderer.mesh = this.mesh;
        renderer.setSharedMaterial(material, 0);
        return box;
    }

    private resetRound() {
        this.player.setPosition(-1.5, 0, 0);
        this.pickup.setPosition(1.5, 0, 0);
        this.pickup.active = true;
        this.collected = false;
    }

    onEnable() {
        input.on(Input.EventType.KEY_DOWN, this.keyDown, this);
        input.on(Input.EventType.KEY_UP, this.keyUp, this);
    }
    onDisable() {
        input.off(Input.EventType.KEY_DOWN, this.keyDown, this);
        input.off(Input.EventType.KEY_UP, this.keyUp, this);
        this.keys.clear();
    }
    private keyDown(event: EventKeyboard) {
        this.keys.add(event.keyCode);
        if (event.keyCode === KeyCode.KEY_R) this.resetRound();
    }
    private keyUp(event: EventKeyboard) {
        this.keys.delete(event.keyCode);
    }
    update(dt: number) {
        const axis = Number(this.keys.has(KeyCode.KEY_D)) - Number(this.keys.has(KeyCode.KEY_A));
        const x = Math.max(-3, Math.min(3, this.player.position.x + axis * 3 * dt));
        this.player.setPosition(x, 0, 0);
        if (!this.collected && Math.abs(x - this.pickup.position.x) <= 0.775) {
            this.collected = true;
            this.pickup.active = false;
        }
    }
    onDestroy() {
        if (this.player?.isValid) this.player.destroy();
        if (this.pickup?.isValid) this.pickup.destroy();
        this.mesh?.destroy();
        for (const material of this.materials) material.destroy();
    }
}
```

## 在游戏预览中验收

显式选中保存的场景作为预览场景或 Web 构建的启动场景。在 Preview 或已构建游戏中等待画布就绪，点击画布取得键盘焦点。保留首帧、触发拾取和复位三张截图。可用调试器只读查询 `Game/Player` 的位置、`Game/Pickup.active` 和 `FirstPlayable.collected`，通过真实键盘输入驱动变化。

| 操作 | 画面与运行时证据 |
|---|---|
| 启动 | 左蓝右黄，`Player.position.x === -1.5`，`Pickup.active` 为 true。若只有背景，检查实际启动场景、Game 的脚本、第一条运行错误、相机朝向和可见层。 |
| 按住 D 大约 1 秒再松开 | 蓝块向右，接近黄块时黄块消失，`collected` 从 false 变 true。松开后位置保持。实际按住时间受帧率影响。 |
| 按 R，再按住 A | 黄块重现，`collected` 恢复 false，蓝块回到初始位置后能继续向左移动。 |

若当前工具只能截编辑视口，记录已验证的场景挂载并单独打开玩家预览。`pink_builder_preview_url` 解析已有构建的 URL。构建日志报成功、取到 URL、场景中出现 Profiler 都不能验证拾取动作。按项目目标继续加入下一次可见交互并复测，例如碰撞体挡住角色、弹体命中使目标血量下降、重开恢复可操作状态。[运行时验收](delivery-playtest.md) · [PinK 接入与试玩验收](pink-playtest.md)

**动态创建材质时，核对构建包内已加载的 Effect。** 将材质绑定 Renderer 前检查 `material.passes.length`。出现 `illegal property name` 或 `localSetLayout` 异常时，按[Effect 工作流](effect.md)核对资源依赖。实测可通过启动场景的序列化材质引用保留所需 Effect。

本例所用 API 可从项目绑定的 `cc.d.ts` 核对，包括 `utils.MeshUtils.createMesh`、`MeshRenderer.setSharedMaterial`、`Node.lookAt` 和 `input`。内置材质参数来自 `editor/assets/effects/builtin-unlit.effect`。Creator 3.8 的官方入门也给出了 Cube、脚本挂载、相机和玩家预览的完整操作，可用于理解这套工作流。[Hello World](https://docs.cocos.com/creator/3.8/manual/en/getting-started/helloworld/) · [制作第一个 3D 游戏](https://docs.cocos.com/creator/3.8/manual/en/getting-started/first-game/index)
