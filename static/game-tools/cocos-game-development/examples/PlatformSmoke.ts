import { _decorator, Component, Game, game, screen, sys } from 'cc';

const { ccclass } = _decorator;

/** Mount on an active node in a development scene and play on the target host. */
@ccclass('PlatformSmoke')
export class PlatformSmoke extends Component {
    protected onEnable (): void {
        game.on(Game.EVENT_HIDE, this.onHide, this);
        game.on(Game.EVENT_SHOW, this.onShow, this);
    }

    protected start (): void {
        console.info('[platform-capabilities]', JSON.stringify({
            'host.platform': sys.platform,
            'host.os': sys.os,
            'host.mobile': sys.isMobile,
            'input.touch': sys.hasFeature(sys.Feature.INPUT_TOUCH),
            'input.gamepad': sys.hasFeature(sys.Feature.EVENT_GAMEPAD),
            'display.safeArea': sys.hasFeature(sys.Feature.SAFE_AREA),
            'runtime.wasm': sys.hasFeature(sys.Feature.WASM),
        }));
        this.logLayout('start');
    }

    protected onDisable (): void {
        game.off(Game.EVENT_HIDE, this.onHide, this);
        game.off(Game.EVENT_SHOW, this.onShow, this);
    }

    private onHide (): void {
        console.info('[platform-lifecycle] hide');
    }

    private onShow (): void {
        console.info('[platform-lifecycle] show');
        this.logLayout('show');
    }

    private logLayout (stage: string): void {
        const { width, height } = screen.windowSize;
        const { x, y, width: safeWidth, height: safeHeight } = sys.getSafeAreaRect(false);
        console.info('[platform-layout]', JSON.stringify({
            stage, window: [width, height], safeArea: [x, y, safeWidth, safeHeight],
        }));
    }
}
