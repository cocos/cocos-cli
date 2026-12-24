import { _decorator, Button, Component, Label } from 'cc';

const { ccclass, property } = _decorator;

@ccclass('TapRound')
export class TapRound extends Component {
    @property(Button)
    public target: Button | null = null;

    @property(Button)
    public restart: Button | null = null;

    @property(Label)
    public scoreLabel: Label | null = null;

    private score = 0;

    protected onEnable(): void {
        if (!this.target || !this.restart || !this.scoreLabel || this.target === this.restart) {
            throw new Error('TapRound requires two distinct Buttons and a score Label');
        }
        this.target.node.on(Button.EventType.CLICK, this.onHit, this);
        this.restart.node.on(Button.EventType.CLICK, this.resetRound, this);
        this.resetRound();
    }

    protected onDisable(): void {
        this.target?.node.off(Button.EventType.CLICK, this.onHit, this);
        this.restart?.node.off(Button.EventType.CLICK, this.resetRound, this);
    }

    private onHit(): void {
        if (this.score >= 3) return;
        this.score++;
        this.refresh();
    }

    private resetRound(): void {
        this.score = 0;
        this.refresh();
    }

    private refresh(): void {
        if (!this.target || !this.scoreLabel) return;
        this.target.interactable = this.score < 3;
        this.scoreLabel.string = this.score === 3 ? '3/3 胜利' : this.score + '/3';
    }
}
