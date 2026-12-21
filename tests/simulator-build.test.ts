import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { mkdtemp, outputFile, outputJSON, remove } from 'fs-extra';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
const spawn = jest.fn();
jest.mock('child_process', () => ({ spawn: (...args: any[]) => spawn(...args) }));
const ensureEngineParts = jest.fn(async (_names: string[], _options?: object) => [] as string[]);
const ensureEnginePlatform = jest.fn(async (_platform: string, _options?: object) => [] as string[]);
const hasInstalledEnginePart = jest.fn((_name: string, _enginePath?: string) => false);
jest.mock('../src/core/engine/parts', () => ({
    ensureEngineParts: (...args: [string[], object?]) => ensureEngineParts(...args),
    ensureEnginePlatform: (...args: [string, object?]) => ensureEnginePlatform(...args),
    hasInstalledEnginePart: (...args: [string, string?]) => hasInstalledEnginePart(...args),
}));
import { simulatorBuilder } from '../src/core/simulator';

function child() {
    return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: jest.fn() });
}
it('deduplicates builds, serializes steps for one engine, and recovers after a failure', async () => {
    const children: ReturnType<typeof child>[] = [];
    spawn.mockImplementation(() => { const process = child(); children.push(process); return process; });
    const states: string[] = [];
    const dispose = simulatorBuilder.onDidChangeBuildState(event => states.push(`${event.step}:${event.state}`));
    try {
        const first = simulatorBuilder.buildNative('/engine-test');
        expect(simulatorBuilder.buildNative('/engine-test')).toBe(first);
        const outcome = first.catch(e => e);
        const next = simulatorBuilder.buildRuntime('/engine-test');
        await new Promise(setImmediate);
        expect(children).toHaveLength(1);
        children[0].emit('close', 1);
        expect(await outcome).toBeInstanceOf(Error);
        await new Promise(setImmediate);
        expect(children).toHaveLength(2);
        children[1].emit('close', 0);
        await next;
        expect(states).toEqual(['native:start', 'native:failed', 'runtime:start', 'runtime:success']);
        expect(spawn.mock.calls[0][1][0]).toMatch(/build-simulator\.js$/);
        expect(spawn.mock.calls[1][1][0]).toMatch(/build-simulator-runtime\.js$/);
        // 编译之前先装齐要读的引擎分包：模拟器本体是本机平台的原生构建，运行时从引擎源码编译
        // enqueue() 会对 enginePath 做 path.resolve，Windows 上 '/engine-test' 会变成盘符绝对路径
        const host = ({ darwin: 'mac', win32: 'windows' } as Record<string, string>)[process.platform];
        const enginePath = resolve('/engine-test');
        expect(ensureEnginePlatform.mock.calls).toEqual(host ? [[host, { enginePath }]] : []);
        expect(ensureEngineParts.mock.calls).toEqual([[['source'], { enginePath }]]);
        expect(simulatorBuilder).not.toHaveProperty('launchPreview');
        expect(simulatorBuilder).not.toHaveProperty('prepareResources');
    } finally { dispose(); }
});

it('discovers artifacts and rejects recorded engine version mismatches', async () => {
    if (!['win32', 'darwin'].includes(process.platform)) return;
    const engine = await mkdtemp(join(tmpdir(), 'simulator-build-manifest-'));
    try {
        await outputJSON(join(engine, 'package.json'), { version: '4.0.0' });
        const manifest = (await simulatorBuilder.getManifest(engine))!;
        expect(manifest).toMatchObject({ formatVersion: 1, platform: process.platform, arch: process.arch, engineVersion: '4.0.0' });
        expect(await simulatorBuilder.isBuilt(engine)).toBe(false);
        await outputFile(join(manifest.artifactRoot, manifest.entry), 'test artifact');
        expect(await simulatorBuilder.getExecutablePath(engine)).toBe(join(manifest.artifactRoot, manifest.entry));
        const builtAt = '2026-01-01T00:00:00.000Z';
        await outputJSON(join(manifest.artifactRoot, 'simulator-artifact.json'), {
            formatVersion: 1, kind: 'native', platform: process.platform, arch: process.arch, engineVersion: '4.0.0', builtAt,
        });
        expect((await simulatorBuilder.getManifest(engine))?.builtAt).toBe(builtAt);
        await outputJSON(join(manifest.artifactRoot, 'simulator-artifact.json'), {
            formatVersion: 1, kind: 'native', platform: process.platform, arch: process.arch, engineVersion: '3.0.0',
        });
        await expect(simulatorBuilder.getManifest(engine)).rejects.toThrow('incompatible');
    } finally { await remove(engine); }
});

it('uses a downloaded simulator instead of compiling one, when the engine has it', async () => {
    if (!['win32', 'darwin'].includes(process.platform)) return;
    const engine = await mkdtemp(join(tmpdir(), 'simulator-build-prebuilt-'));
    const children: ReturnType<typeof child>[] = [];
    spawn.mockReset();
    spawn.mockImplementation(() => { const process = child(); children.push(process); setImmediate(() => process.emit('close', 0)); return process; });
    try {
        await outputJSON(join(engine, 'package.json'), { version: '4.0.0' });
        const manifest = (await simulatorBuilder.getManifest(engine))!;
        await outputFile(join(manifest.artifactRoot, manifest.entry), 'test artifact');

        // 模拟器分包装上了，而且文件齐：不编译
        ensureEngineParts.mockClear();
        hasInstalledEnginePart.mockReturnValue(true);
        await simulatorBuilder.build(engine);
        expect(ensureEngineParts.mock.calls).toEqual([[['simulator'], { enginePath: engine, ifAvailable: true }]]);
        expect(children).toHaveLength(0);

        // 没有给这台机器的模拟器分包（或者引擎不是分包装出来的）：和以前一样两步都编译
        hasInstalledEnginePart.mockReturnValue(false);
        await simulatorBuilder.build(engine);
        expect(spawn.mock.calls.map(call => call[1][0])).toEqual([expect.stringMatching(/build-simulator\.js$/), expect.stringMatching(/build-simulator-runtime\.js$/)]);
    } finally { hasInstalledEnginePart.mockReturnValue(false); await remove(engine); }
});

it('compiles locally when the registry cannot be reached for the optional prebuilt simulator, if the build inputs are present', async () => {
    const engine = await mkdtemp(join(tmpdir(), 'simulator-build-offline-'));
    spawn.mockReset();
    spawn.mockImplementation(() => { const process = child(); setImmediate(() => process.emit('close', 0)); return process; });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
        await outputJSON(join(engine, 'package.json'), { version: '4.0.0' });
        ensureEngineParts.mockClear();
        ensureEngineParts.mockImplementation(async (names: string[]) => { if (names[0] === 'simulator') throw new Error('Cannot read the engine registry'); return []; });

        // 本地编译要的东西不全：还是把下载源的错误报出来
        await expect(simulatorBuilder.build(engine)).rejects.toThrow('Cannot read the engine registry');
        expect(spawn).not.toHaveBeenCalled();

        await outputFile(join(engine, 'native/gulpfile.js'), '');
        await outputFile(join(engine, 'node_modules/gulp/package.json'), '{}');
        await outputFile(join(engine, 'cocos/index.ts'), '');
        await simulatorBuilder.build(engine);
        expect(spawn.mock.calls.map(call => call[1][0])).toEqual([expect.stringMatching(/build-simulator\.js$/), expect.stringMatching(/build-simulator-runtime\.js$/)]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('compiling it locally'));
    } finally {
        ensureEngineParts.mockImplementation(async () => []);
        warn.mockRestore();
        await remove(engine);
    }
});
