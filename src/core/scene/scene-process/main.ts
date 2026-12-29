import { EventEmitter } from 'node:events';
import { installSceneHttpAgent } from './scene-http-agent';
import { createEditorRequire } from './editor-modules';
import { SceneReadyChannel } from '../common';
import { Rpc } from './rpc';
import { parseCommandLineArgs, resolveSceneAssetBase } from './utils';
import { Engine } from '../../engine';
import { join } from 'path';
import { serviceManager } from './service/service-manager';
import { installSceneEditorShim } from './editor-shim';
import { initLocalI18n } from './i18n';
import { runPrewarmGateWithPreload, waitForPrewarmGate } from '../common/prewarm-gate';
import { isPerfSwitchEnabled } from '../../base/perf-switches';

async function startup() {
    // 监听进程退出事件
    process.on('message', (msg) => {
        if (msg === 'scene-process:exit') {
            Rpc.dispose();
            process.disconnect?.(); // 关闭 IPC
            process.exit(0);// 退出进程
        }
    });

    // 父进程死亡时 IPC 通道断开，立即退出避免被 launchd 收养成为孤儿进程
    process.on('disconnect', () => {
        console.log('[Scene] Parent disconnected, exiting');
        process.exit(0);
    });

    console.log(`[Scene] startup worker pid: ${process.pid}`);

    console.log(`[Scene] parse args ${process.argv}`);
    const { enginePath, projectPath, serverURL } = parseCommandLineArgs(process.argv);
    if (!enginePath || !projectPath) {
        throw new Error('enginePath or projectPath is not set');
    }

    // 初始化 service-manager
    installSceneEditorShim(projectPath);
    serviceManager.initialize(serverURL ?? '');

    await Engine.init(enginePath);
    const libraryPath = join(projectPath, 'library');
    const assetBase = resolveSceneAssetBase(serverURL, libraryPath);
    await Engine.initEngine({
        serverURL: serverURL,
        importBase: assetBase,
        nativeBase: assetBase,
        writablePath: join(projectPath, 'temp'),
        enableCustomPipeline: false,
        enableOffscreenRendering: true,
        editorMode: true,
        beforeAssetsGate: process.env.COCOS_SCENE_PREWARM_GATE === '1'
            ? () => runPrewarmGateWithPreload(
                waitForPrewarmGate(process),
                () => import('./service'),
                isPerfSwitchEnabled('scenePrewarmPreloadServices'),
            )
            : undefined,
        beforeGameRunGate: process.env.COCOS_SCENE_TWO_STAGE_GATE === '1'
            ? () => {
                const gatePromise = waitForPrewarmGate(process, 10000, 'scene-process:resume-game-run');
                process.send?.('scene-process:game-run-gate-waiting');
                return gatePromise;
            }
            : undefined,
        // Keep existing CLI component execution/setter behavior while enabling
        // editor-only probe generation and cubemap rendering inside the engine.
        previewMode: true,
    }, async () => {
        if (serverURL?.startsWith('http://')) {
            process.once('exit', installSceneHttpAgent(globalThis.XMLHttpRequest));
        }
        // 导入 service，处理装饰器，捕获开发的 api
        await import('./service');
        console.log('[Scene] import service');
        await Rpc.startup();
        console.log('[Scene] startup Rpc');
        await initLocalI18n();

        const { Service, queryRegisteredService } = await import('./service/core/decorator');
        const cce = { Script: Service.Script };
        if (isPerfSwitchEnabled('sceneEditorCceGlobalsFix')) {
            Object.assign(cce, {
                Engine: { repaintInEditMode: () => Service.Engine.repaintInEditMode() },
                Node: new EventEmitter(),
                Camera: {
                    get _camera() {
                        // A non-interactive worker may have no editor camera.
                        return queryRegisteredService<{ getCamera(): unknown }>('Camera')?.getCamera() ?? null;
                    },
                },
            });
        }
        Object.assign(globalThis, { cce });
        if (isPerfSwitchEnabled('sceneEditorStubFix')) {
            const editorRequire = createEditorRequire(projectPath);
            const targets = typeof window === 'undefined' ? [globalThis] : [globalThis, window];
            for (const target of targets) {
                if (Reflect.get(target, 'require') === undefined) {
                    Reflect.set(target, 'require', editorRequire);
                }
                if (target !== globalThis) {
                    Reflect.set(target, 'Editor', Reflect.get(globalThis, 'Editor'));
                    Reflect.set(target, 'cce', cce);
                }
            }
        }
    }, async () => {
        await cc.game.run();
        // 初始化 engine 服务
        const { Service } = await import('./service/core/decorator');
        await Service.Engine.init();
        await serviceManager.initAllServices();
    });

    console.log('[Scene] initEngine success');
    const { gfx } = await import('cc');
    console.log(`[Scene] Rendering backend: ${gfx.deviceManager.gfxDevice.constructor.name}`);

    // 发送消息给父进程
    process.send?.(SceneReadyChannel);
    console.log(`[Scene] startup worker success, cocos version: ${cc.ENGINE_VERSION}`);
}

startup().catch(err => {
    console.error('[Scene] Startup fatal error:', err);
    process.exit(1);
});
