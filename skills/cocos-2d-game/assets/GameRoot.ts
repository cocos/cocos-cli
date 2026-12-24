// Starting point for a 2D grid game drawn entirely in code (no images needed).
// Copy to <project>/assets/scripts/GameRoot.ts, attach it to the Canvas node, then
// replace the placeholder rules (a square you steer around a walled board).
import {
    _decorator, Color, Component, EventKeyboard, EventTouch, Graphics, input, Input,
    KeyCode, Label, Node, UITransform, Vec2, view,
} from 'cc';

const { ccclass } = _decorator;

type State = 'ready' | 'playing' | 'over';

const COLS = 19;
const ROWS = 15;
const STEP_SECONDS = 0.15;

const DIRS: Record<string, Vec2> = {
    up: new Vec2(0, -1),
    down: new Vec2(0, 1),
    left: new Vec2(-1, 0),
    right: new Vec2(1, 0),
};

@ccclass('GameRoot')
export class GameRoot extends Component {
    private cell = 32;
    private wallLayer: Graphics = null;
    private actorLayer: Graphics = null;
    private hud: Label = null;
    private state: State = 'ready';
    private elapsed = 0;
    private score = 0;
    private walls: boolean[][] = [];
    private player = new Vec2(1, 1);
    private dir = new Vec2(0, 0);
    private nextDir = new Vec2(0, 0);
    private touchStart: Vec2 = null;

    onLoad() {
        // Only the width of the 960x640 design is guaranteed; fit the board into what is actually visible.
        const size = view.getVisibleSize();
        this.cell = Math.floor(Math.min((size.width - 40) / COLS, (size.height - 120) / ROWS));
        // One Graphics per layer: each one must stay well under the engine's vertex limit between clear() calls.
        this.wallLayer = this.makeChild('Walls', 0, -20).addComponent(Graphics);
        this.actorLayer = this.makeChild('Actors', 0, -20).addComponent(Graphics);
        this.hud = this.makeChild('Hud', 0, size.height / 2 - 40).addComponent(Label);
        this.hud.fontSize = 28;
        this.hud.lineHeight = 32;
        this.hud.color = new Color(255, 255, 255, 255);

        input.on(Input.EventType.KEY_DOWN, this.onKeyDown, this);
        input.on(Input.EventType.TOUCH_START, this.onTouchStart, this);
        input.on(Input.EventType.TOUCH_END, this.onTouchEnd, this);
    }

    start() {
        this.reset();
    }

    onDestroy() {
        input.off(Input.EventType.KEY_DOWN, this.onKeyDown, this);
        input.off(Input.EventType.TOUCH_START, this.onTouchStart, this);
        input.off(Input.EventType.TOUCH_END, this.onTouchEnd, this);
    }

    update(dt: number) {
        if (this.state !== 'playing') return;
        this.elapsed += dt;
        while (this.elapsed >= STEP_SECONDS) {
            this.elapsed -= STEP_SECONDS;
            this.step();
        }
    }

    // ---- rules (replace with your game) ----

    private reset() {
        this.walls = [];
        for (let y = 0; y < ROWS; y++) {
            const row: boolean[] = [];
            for (let x = 0; x < COLS; x++) {
                row.push(x === 0 || y === 0 || x === COLS - 1 || y === ROWS - 1 || (x % 4 === 0 && y % 4 === 0));
            }
            this.walls.push(row);
        }
        this.player.set(1, 1);
        this.dir.set(0, 0);
        this.nextDir.set(0, 0);
        this.score = 0;
        this.elapsed = 0;
        this.state = 'ready';
        this.drawWalls();
        this.render();
    }

    private step() {
        if (this.canMove(this.player, this.nextDir)) this.dir.set(this.nextDir);
        if (this.canMove(this.player, this.dir)) {
            this.player.add(this.dir);
            this.score += 1;
        }
        this.render();
    }

    private canMove(from: Vec2, dir: Vec2): boolean {
        if (dir.x === 0 && dir.y === 0) return false;
        const x = from.x + dir.x;
        const y = from.y + dir.y;
        return x >= 0 && y >= 0 && x < COLS && y < ROWS && !this.walls[y][x];
    }

    private steer(name: string) {
        if (this.state === 'over') {
            this.reset();
            return;
        }
        this.nextDir.set(DIRS[name]);
        this.state = 'playing';
    }

    // ---- drawing ----

    // The walls do not change during a level, so they are drawn once per reset().
    private drawWalls() {
        const g = this.wallLayer;
        g.clear();
        g.fillColor = new Color(30, 60, 200, 255);
        for (let y = 0; y < ROWS; y++) {
            for (let x = 0; x < COLS; x++) {
                if (!this.walls[y][x]) continue;
                const p = this.cellCenter(x, y);
                g.rect(p.x - this.cell / 2, p.y - this.cell / 2, this.cell, this.cell);
            }
        }
        g.fill();
    }

    // Everything that moves or changes, redrawn every step.
    private render() {
        const g = this.actorLayer;
        g.clear();

        const p = this.cellCenter(this.player.x, this.player.y);
        g.fillColor = new Color(255, 220, 0, 255);
        g.circle(p.x, p.y, this.cell * 0.4);
        g.fill();

        const status = this.state === 'ready' ? '  Arrow keys / swipe to start' : this.state === 'over' ? '  Game over - any key' : '';
        this.hud.string = `Score ${this.score}${status}`;
    }

    // Grid (0,0) is the top-left cell; node space has +y up and (0,0) at the board centre.
    private cellCenter(x: number, y: number): Vec2 {
        return new Vec2((x - (COLS - 1) / 2) * this.cell, ((ROWS - 1) / 2 - y) * this.cell);
    }

    // ---- input ----

    private onKeyDown(event: EventKeyboard) {
        switch (event.keyCode) {
            case KeyCode.ARROW_UP: case KeyCode.KEY_W: this.steer('up'); break;
            case KeyCode.ARROW_DOWN: case KeyCode.KEY_S: this.steer('down'); break;
            case KeyCode.ARROW_LEFT: case KeyCode.KEY_A: this.steer('left'); break;
            case KeyCode.ARROW_RIGHT: case KeyCode.KEY_D: this.steer('right'); break;
            default: if (this.state === 'over') this.reset();
        }
    }

    private onTouchStart(event: EventTouch) {
        this.touchStart = event.getUILocation();
    }

    private onTouchEnd(event: EventTouch) {
        if (!this.touchStart) return;
        const end = event.getUILocation();
        const dx = end.x - this.touchStart.x;
        const dy = end.y - this.touchStart.y;
        this.touchStart = null;
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 20) {
            if (this.state === 'over') this.reset();
            return;
        }
        // UI coordinates have +y up, so a swipe with dy > 0 means "up".
        if (Math.abs(dx) > Math.abs(dy)) this.steer(dx > 0 ? 'right' : 'left');
        else this.steer(dy > 0 ? 'up' : 'down');
    }

    // ---- helpers ----

    private makeChild(name: string, x: number, y: number): Node {
        const node = new Node(name);
        node.layer = this.node.layer;
        node.addComponent(UITransform);
        node.setPosition(x, y, 0);
        this.node.addChild(node);
        return node;
    }
}
