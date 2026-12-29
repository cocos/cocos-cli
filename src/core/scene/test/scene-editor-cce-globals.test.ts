import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';

const ENV_KEY = 'COCOS_PERF_SCENE_EDITOR_CCE_GLOBALS_FIX';

function loadStubInSandbox(webEnvOverrides: Record<string, unknown> = {}) {
    const filePath = path.resolve(__dirname, '../runtime/browser-assets/editor-stub-preload.js');
    const code = fs.readFileSync(filePath, 'utf8');
    const warnings: unknown[][] = [];
    const sandbox: Record<string, unknown> = {
        console: {
            log: () => {},
            info: () => {},
            error: () => {},
            warn: (...args: unknown[]) => warnings.push(args),
        },
        WebEnv: {
            serverURL: 'http://127.0.0.1:9527',
            projectPath: 'C:/proj',
            sceneEditorStubFix: true,
            sceneEditorCceGlobalsFix: true,
            ...webEnvOverrides,
        },
        fetch: async () => ({ ok: false, status: 404 }),
        XMLHttpRequest: function () { throw new Error('XHR not expected in this test'); },
        TextDecoder,
        Uint8Array,
        ArrayBuffer,
        encodeURIComponent,
        decodeURIComponent,
    };
    sandbox.window = sandbox;
    vm.runInNewContext(code, sandbox, { filename: filePath });
    return { window: sandbox as unknown as Record<string, any>, warnings };
}

describe('sceneEditorCceGlobalsFix (editor-stub-preload cce globals)', () => {
    const savedEnv = process.env[ENV_KEY];

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[ENV_KEY];
        else process.env[ENV_KEY] = savedEnv;
        refreshPerfSwitchCache();
    });

    test('central switch defaults to true and honors falsy/truthy env values with cache', () => {
        delete process.env[ENV_KEY];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('sceneEditorCceGlobalsFix')).toBe(true);
        for (const falsy of ['0', 'false', 'OFF', 'no']) {
            process.env[ENV_KEY] = falsy;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('sceneEditorCceGlobalsFix')).toBe(false);
        }
        process.env[ENV_KEY] = '1';
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('sceneEditorCceGlobalsFix')).toBe(true);
    });

    test('disabled switch does not install cce.Camera or cce.Node', () => {
        const { window } = loadStubInSandbox({ sceneEditorCceGlobalsFix: false });
        expect(window.cce === undefined || window.cce.Camera === undefined).toBe(true);
        expect(window.cce === undefined || window.cce.Node === undefined).toBe(true);
    });

    test('enabled installs live Camera getter resolving real camera component and Node EventEmitter', () => {
        const { window, warnings } = loadStubInSandbox();
        expect(window.cce).toBeDefined();
        expect(window.cce.Camera).toBeDefined();
        expect(typeof window.cce.Node.emit).toBe('function');

        // Before runtime sets cli.Scene, reading _camera returns undefined without throwing
        expect(window.cce.Camera._camera).toBeUndefined();

        const fakeCam = { node: { name: 'EditorCameraNode' }, camera: { uuid: 'render-cam' }, visibility: 12345 };
        const fakeService = {
            getCamera: jest.fn((): Record<string, unknown> | undefined => fakeCam),
            camera: fakeCam as Record<string, unknown> | undefined,
            _camera: fakeCam as Record<string, unknown> | undefined,
        };
        window.cli = { Scene: { Camera: fakeService } };
        expect(window.cce.Camera._camera).toBe(fakeCam);
        expect(window.cce.Camera._camera.node.name).toBe('EditorCameraNode');

        // Fallback to .camera / ._camera when getCamera returns undefined
        const fakeCam2 = { node: { name: 'Cam2' } };
        fakeService.getCamera.mockReturnValue(undefined);
        fakeService.camera = undefined;
        fakeService._camera = fakeCam2;
        expect(window.cce.Camera._camera).toBe(fakeCam2);

        // Getter returns undefined safely (and warns once, not every frame) when proxy getter throws
        const throwingGetter = {};
        Object.defineProperty(throwingGetter, 'Camera', { get() { throw new Error('service not ready'); } });
        window.cli.Scene = throwingGetter;
        expect(window.cce.Camera._camera).toBeUndefined();
        expect(window.cce.Camera._camera).toBeUndefined();
        const cceWarns = warnings.filter(w => String(w[0]).includes('cce.Camera._camera resolve failed'));
        expect(cceWarns.length).toBe(1);

        // Node EventEmitter on / once / off / emit / listenerCount
        const n = window.cce.Node;
        const calls: unknown[][] = [];
        const listener = (...args: unknown[]) => calls.push(args);
        n.on('change', listener);
        n.once('change', (v: unknown) => calls.push(['once', v]));
        expect(n.listenerCount('change')).toBe(2);
        expect(n.emit('change', { id: 1 })).toBe(true);
        expect(n.emit('change', { id: 2 })).toBe(true);
        expect(calls).toEqual([[{ id: 1 }], ['once', { id: 1 }], [{ id: 2 }]]);
        n.off('change', listener);
        expect(n.listenerCount('change')).toBe(0);
        expect(n.emit('change', { id: 3 })).toBe(false);
        expect(n.emit('nonexistent')).toBe(false);
    });

    test('preserves pre-existing cce.Script and cce.Engine and pre-existing cce.Node emitter', () => {
        const { window } = loadStubInSandbox();
        const stubWindow = window;
        // Re-run stub with pre-existing cce
        const filePath = path.resolve(__dirname, '../runtime/browser-assets/editor-stub-preload.js');
        const code = fs.readFileSync(filePath, 'utf8');
        const existingNode = { emit: jest.fn(() => true), customProp: 42 };
        const cce = { Script: { tag: 'S' }, Engine: { tag: 'E' }, Node: existingNode };
        const s: Record<string, unknown> = {
            console: { warn: () => {}, error: () => {}, log: () => {} },
            WebEnv: { serverURL: 'http://x', projectPath: 'C:/p', sceneEditorCceGlobalsFix: true },
            fetch: async () => ({}),
            XMLHttpRequest: function () {},
            TextDecoder,
            Uint8Array,
            ArrayBuffer,
            encodeURIComponent,
            cce,
        };
        s.window = s;
        vm.runInNewContext(code, s);
        expect((s.cce as any).Script).toEqual({ tag: 'S' });
        expect((s.cce as any).Engine).toEqual({ tag: 'E' });
        expect((s.cce as any).Node).toBe(existingNode);
        expect((s.cce as any).Camera).toBeDefined();
        void stubWindow;
    });
});
