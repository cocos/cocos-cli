import { _decorator, Component, EventKeyboard, game, Game, input, Input, KeyCode, Vec3 } from 'cc';

const { ccclass, property } = _decorator;
const arrows = new Map<KeyCode, [number, number]>([
    [KeyCode.ARROW_LEFT, [-1, 0]], [KeyCode.ARROW_RIGHT, [1, 0]],
    [KeyCode.ARROW_DOWN, [0, -1]], [KeyCode.ARROW_UP, [0, 1]],
]);

// 挂在可见角色上。默认每次按下走 32 单位，勾选 continuous 后按住以 160 单位/秒移动。
@ccclass('KeyboardMovement2D')
export default class KeyboardMovement2D extends Component {
    @property continuous = false;
    steps = 0;
    private origin = new Vec3();
    private held = new Set<KeyCode>();

    onLoad() { this.origin.set(this.node.position); }
    onEnable() {
        input.on(Input.EventType.KEY_DOWN, this.down, this);
        input.on(Input.EventType.KEY_UP, this.up, this);
        game.on(Game.EVENT_HIDE, this.release, this);
    }
    onDisable() {
        input.off(Input.EventType.KEY_DOWN, this.down, this);
        input.off(Input.EventType.KEY_UP, this.up, this);
        game.off(Game.EVENT_HIDE, this.release, this);
        this.release();
    }
    private release() { this.held.clear(); }
    private up(e: EventKeyboard) { this.held.delete(e.keyCode); }
    private down(e: EventKeyboard) {
        if (e.keyCode === KeyCode.KEY_R) { this.release(); this.steps = 0; this.node.setPosition(this.origin); return; }
        const dir = arrows.get(e.keyCode);
        if (!dir || this.held.has(e.keyCode)) return;
        this.held.add(e.keyCode);
        if (!this.continuous && this.move(dir[0] * 32, dir[1] * 32)) this.steps++;
    }
    update(dt: number) {
        if (!this.continuous || !this.held.size) return;
        let x = 0, y = 0;
        for (const key of this.held) { const [dx, dy] = arrows.get(key)!; x += dx; y += dy; }
        const distance = 160 * dt / (Math.hypot(x, y) || 1);
        this.move(x * distance, y * distance);
    }
    private move(dx: number, dy: number): boolean {
        const p = this.node.position, o = this.origin;
        // 示例边界是出生点的 ±64。网格游戏可在提交位置前检查墙、箱子等规则。
        const x = Math.max(o.x - 64, Math.min(o.x + 64, p.x + dx));
        const y = Math.max(o.y - 64, Math.min(o.y + 64, p.y + dy));
        if (p.x === x && p.y === y) return false;
        this.node.setPosition(x, y, p.z);
        return true;
    }
}
