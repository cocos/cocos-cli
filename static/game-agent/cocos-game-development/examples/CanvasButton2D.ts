import { _decorator, Button, Canvas, Color, Component, Graphics, Label, Node, UITransform } from 'cc';

const { ccclass, requireComponent } = _decorator;

// 挂在模板已有的 Canvas。迁移后的 settings/cocos.config.json 设置 engine.designResolution
// 为 {"width":960,"height":540,"fitHeight":true,"fitWidth":false}。旧模板首次迁移读取
// settings/v2/packages/project.json 的 general.designResolution。构建后核对 src/settings.json 的 screen.designResolution。
@ccclass('CanvasButton2D')
@requireComponent(Canvas)
export default class CanvasButton2D extends Component {
    hits = 0;
    private buttonNode!: Node;
    private label!: Label;

    onLoad() {
        const button = this.buttonNode = new Node('接收');
        button.layer = this.node.layer;
        this.node.addChild(button);
        button.addComponent(UITransform).setContentSize(160, 72);
        const face = button.addComponent(Graphics);
        face.fillColor = new Color(28, 112, 90);
        face.roundRect(-80, -36, 160, 72, 10);
        face.fill();
        button.addComponent(Button);
        const text = new Node('文字');
        text.layer = button.layer;
        button.addChild(text);
        this.label = text.addComponent(Label);
        this.label.fontSize = 24;
        this.label.string = '接收 0';
    }
    onEnable() {
        this.layout();
        this.node.on(Node.EventType.SIZE_CHANGED, this.layout, this);
        this.buttonNode.on(Button.EventType.CLICK, this.hit, this);
    }
    onDisable() {
        this.node.off(Node.EventType.SIZE_CHANGED, this.layout, this);
        this.buttonNode.off(Button.EventType.CLICK, this.hit, this);
    }
    private layout() {
        const { width, height } = this.node.getComponent(UITransform)!;
        // 画布中心为局部原点、y 向上。全屏 960×540 时，左上 CSS (320,230) 对应局部 (-160,40)。
        this.buttonNode.setPosition(width * (320 / 960 - 0.5), height * (0.5 - 230 / 540), 0);
    }
    private hit() { this.label.string = `接收 ${++this.hits}`; }
    onDestroy() { this.buttonNode?.destroy(); }
}
