# cc APIs for code-only 2D games

Everything comes from `'cc'`: `import { _decorator, Component, Node, Graphics, Label, Color, Vec2, Vec3, UITransform, input, Input, EventKeyboard, EventTouch, KeyCode, math, sys, tween } from 'cc';`

The engine's own type file is `bin/.declarations/cc.d.ts` inside the engine directory (`npx cocos doctor -j <project> --json` → `engine.path`). Search it when unsure of a name.

## Component

```ts
const { ccclass, property } = _decorator;

@ccclass('GameRoot')
export class GameRoot extends Component {
    onLoad() {}          // once, before start; build nodes and register input here
    start() {}           // once, before the first update
    update(dt: number) {} // every frame; dt in seconds
    onDestroy() {}       // unregister input here
}
```

`this.node` is the node the component is on (Canvas for the root). `this.scheduleOnce(cb, seconds)` and `this.schedule(cb, interval)` run delayed or repeating callbacks; `this.unscheduleAllCallbacks()` cancels them.

## Nodes

```ts
const node = new Node('Board');
node.layer = this.node.layer;          // same render layer as Canvas
node.addComponent(UITransform);
node.setPosition(x, y, 0);
this.node.addChild(node);
node.active = false;                   // hide (and pause its components)
node.destroy();                        // remove; or parent.removeAllChildren()
node.setScale(2, 2, 1); node.angle = 45;   // degrees, counter-clockwise
```

## Graphics (vector drawing)

```ts
const g = node.addComponent(Graphics);
g.clear();                                   // start a new frame of drawing
g.fillColor = new Color(255, 220, 0, 255);   // r, g, b, a in 0..255
g.strokeColor = Color.WHITE; g.lineWidth = 4;
g.rect(x, y, w, h);                          // x, y = bottom-left corner
g.roundRect(x, y, w, h, radius);
g.circle(cx, cy, r);
g.ellipse(cx, cy, rx, ry);
g.moveTo(x, y); g.lineTo(x2, y2); g.close();
g.arc(cx, cy, r, startRadians, endRadians, counterclockwise);
g.fill();      // fills every path added since the last fill/stroke
g.stroke();
g.fillRect(x, y, w, h);                      // rect + fill in one call
```

Set the color, add the shapes of that color, then `fill()`; change the color and repeat. A pie slice: `g.moveTo(cx, cy); g.arc(cx, cy, r, a0, a1, true); g.close(); g.fill();`. Angles are radians measured counter-clockwise from +x; `math.toRadian(deg)` converts.

## Label (text)

```ts
const label = node.addComponent(Label);
label.string = 'Score 0';
label.fontSize = 28; label.lineHeight = 32;
label.color = new Color(255, 255, 255, 255);
label.horizontalAlign = Label.HorizontalAlign.CENTER;
label.isBold = true;
```

## Input

```ts
input.on(Input.EventType.KEY_DOWN, this.onKeyDown, this);   // also KEY_UP, KEY_PRESSING
input.on(Input.EventType.TOUCH_START, this.onTouchStart, this); // also TOUCH_MOVE, TOUCH_END; mouse clicks arrive as touches
input.off(Input.EventType.KEY_DOWN, this.onKeyDown, this);

onKeyDown(e: EventKeyboard) {
    if (e.keyCode === KeyCode.ARROW_LEFT || e.keyCode === KeyCode.KEY_A) { /* ... */ }
    // KeyCode.ARROW_UP / ARROW_DOWN / ARROW_RIGHT, KEY_W / KEY_S / KEY_D, SPACE, ENTER, ESCAPE, KEY_P
}
onTouchStart(e: EventTouch) { const p = e.getUILocation(); /* p.x, p.y; +y up */ }
```

In a browser page, keyboard events reach the game after the canvas has focus (click or tap it once). Mention that in the HUD ("click, then use arrow keys").

## Math and helpers

```ts
const v = new Vec2(1, 0); v.add(other); v.set(x, y); v.equals(other); Vec2.distance(a, b);
math.clamp(x, lo, hi); math.randomRangeInt(lo, hiExclusive); math.lerp(a, b, t);
sys.isMobile;      // true on phones; show touch hints
view.getVisibleSize();   // Size {width, height} of the visible part of Canvas (import { view } from 'cc')
tween(node).to(0.2, { scale: new Vec3(1.2, 1.2, 1) }).to(0.2, { scale: new Vec3(1, 1, 1) }).start();
```

## Pitfalls

- `strict` is off and `strictPropertyInitialization` is off, so `private g: Graphics = null;` is fine.
- Do not use `import cc from 'cc'` or the global `cc`; import names.
- Do not call `addComponent(UITransform)` twice on a node; `Graphics`, `Label` and `Sprite` add it if missing.
- `Color` constructor takes 0..255 values; `Color.WHITE`, `Color.BLACK`, `Color.RED`... exist but are shared; copy before changing (`Color.RED.clone()`).
- Store grid positions as integers and convert to pixels only when drawing.
