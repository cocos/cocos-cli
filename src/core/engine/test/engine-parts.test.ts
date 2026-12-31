jest.mock('globby', () => ({ globby: jest.fn(async () => []) }));

import { spawn, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { hostname, tmpdir } from 'os';
import { basename, dirname, isAbsolute, join, relative } from 'path';
import { threadId } from 'worker_threads';
import { gzipSync } from 'zlib';

let mockSelection: { path: string } | undefined;
jest.mock('../../../global', () => ({
    GlobalPaths: { get workspace() { return process.env.ENGINE_PARTS_TEST_ROOT; }, get enginePath() { return join(process.env.ENGINE_PARTS_TEST_ROOT!, 'packages', 'engine'); } },
    getEngineSelection: () => mockSelection,
}));

import { describeEngineParts, enginePartsForPlatform, ensureEnginePlatform, ensureEngineParts, hasInstalledEnginePart, installEngine, prepareEngine } from '../parts';
import { registryFile } from '../parts/registry';

const REPO = join(__dirname, '../../../..');
const { packEngineParts: packEnginePartsImpl } = require('../../../../workflow/pack-engine-parts') as {
    packEngineParts(options: {
        root: string; source: string; output: string; parts?: string[]; makeDefault?: boolean; publishAny?: boolean; standalone?: boolean;
    }): Promise<{ revision: string }>;
};
/** Fixture registries need `any` on every CI OS; production defaults to macOS-only for portable parts. */
const packEngineParts = (options: Parameters<typeof packEnginePartsImpl>[0]) =>
    packEnginePartsImpl({ publishAny: true, ...options });
// Keep this list in sync with REQUIRED_ENGINE in workflow/pack-sdk.js without loading that module
// (pack-sdk pulls ESM-only deps that Jest does not transform).
const REQUIRED_ENGINE = [
    'cc.config.json',
    'cocos/core/platform/macro.ts',
    'editor/engine-features/render-config.json',
    'bin/.cache/dev-cli/editor/loader.js',
    'bin/.cache/dev-cli/web/loader.js',
    'bin/.editor/web-adapter.js',
    'bin/.editor/engine-adapter.js',
    'bin/.declarations/cc.d.ts',
    'bin/.declarations/cc.editor.d.ts',
];
const { resolveEngineSelection } = require('../../../../workflow/engine-path') as {
    resolveEngineSelection(root: string, options: object): { path: string; version: string; revision?: string; source: string };
};
const { hostKey, readLockOwners, dropLockOwners, withDirectoryLock } = require('../../../../workflow/engine-parts') as {
    hostKey(): string;
    readLockOwners(lock: string): Promise<Array<{ name: string; owner?: { pid: number; host: string; file: string } }> | undefined>;
    dropLockOwners(lock: string, names: string[]): Promise<void>;
    withDirectoryLock<T>(lock: string, action: () => Promise<T>, options?: { timeoutMs?: number; pollMs?: number; graceMs?: number }): Promise<T>;
};
// require 拿到的是模块自己的导出对象，替换它上面的函数才对被测代码生效
const components = require('../../../entry/components') as typeof import('../../../entry/components');

const VERSION = '4.0.0';
const environment = ['COCOS_ENGINE_REGISTRY', 'COCOS_ENGINE_STORE', 'COCOS_ENGINE_LOCK_TIMEOUT_MS', 'COCOS_ENGINE_LOCK_GRACE_MS', 'ENGINE_PARTS_TEST_ROOT'] as const;
const saved = Object.fromEntries(environment.map(name => [name, process.env[name]]));
let base: string;       // 所有临时文件
let root: string;       // 充当 CLI 根目录：有分包清单和兼容策略，没有自带引擎
let registry: string;   // 4.0.0（默认）和 4.0.1 两个引擎版本的下载源
let revision: string;
let sequence = 0;
let log: jest.SpyInstance;

function write(directory: string, file: string, value: unknown = file) {
    const target = join(directory, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof value === 'string' ? value : JSON.stringify(value));
}

/** 一个每个分包里都有文件的假引擎；没有模拟器 */
function fakeEngine(directory: string, version: string) {
    write(directory, 'package.json', { name: 'engine', version, dependencies: { dep: '*' } });
    for (const file of REQUIRED_ENGINE) write(directory, file, file.endsWith('.json') ? '{}' : file);
    write(directory, 'cocos/2d/sprite.ts');
    write(directory, 'templates/web-mobile/index.ejs');
    write(directory, 'node_modules/dep/package.json', { name: 'dep', version: '1.0.0' });
    write(directory, 'native/cocos/base.cpp');
    write(directory, 'native/external/android/arm64/libcocos.a');
    write(directory, 'templates/android/build.gradle');
    write(directory, 'native/external/mac/libcocos.a');
    write(directory, 'native/external/ios/libcocos.a');
    // planSdk includes these when present; engine-parts.json must own them or packing aborts
    write(directory, 'bin/dev/cc-min/cc.js');
    write(directory, 'scripts/native-pack-tool/xcode/package.json', { name: '@cocos/native-pack-tool-xcode', version: '1.0.0' });
    write(directory, 'scripts/native-pack-tool/xcode/index.js');
    return directory;
}

const fresh = (name = 'dir') => join(base, `${name}-${++sequence}`);
const state = (engine: string, file: string) => join(engine, '.engine-parts', file);
const installed = (engine: string) => existsSync(state(engine, 'parts')) ? readdirSync(state(engine, 'parts')).map(file => file.replace(/\.json$/, '')).sort() : [];
const logged = () => log.mock.calls.map(call => String(call[0]));

/** 复制一份下载源来改 */
function copyRegistry() {
    const copy = fresh('registry');
    cpSync(registry, copy, { recursive: true });
    return copy;
}

/** 下载源里某个分包的压缩包（压缩包按内容命名，要从索引里查） */
function archiveOf(directory: string, part: string): string {
    const index = JSON.parse(readFileSync(join(directory, VERSION, 'index.json'), 'utf8'));
    return join(directory, (Object.values(index.parts[part].artifacts)[0] as { file: string }).file);
}

/** 不经过文件系统，直接拼一个 tar.gz：用来造带链接的压缩包，Windows 上没有创建符号链接的权限也能跑 */
async function tarball(entries: Array<{ path: string; content?: string; link?: string }>): Promise<Buffer> {
    const { Header } = await import('tar');
    const blocks: Buffer[] = [];
    for (const entry of entries) {
        const body = Buffer.from(entry.content ?? '');
        const header = new Header({ path: entry.path, mode: 0o644, size: entry.link ? 0 : body.length, type: entry.link ? 'SymbolicLink' : 'File', linkpath: entry.link });
        header.encode();
        blocks.push(header.block as unknown as Buffer);
        if (!entry.link) blocks.push(body, Buffer.alloc((512 - body.length % 512) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
}

/** 把索引里某个分包的大小和摘要改成压缩包现在的样子 */
function reindex(directory: string, part: string, change: (artifact: { file: string; files: number }) => void = () => undefined) {
    const file = join(directory, VERSION, 'index.json');
    const index = JSON.parse(readFileSync(file, 'utf8'));
    const artifact = Object.values(index.parts[part].artifacts)[0] as { file: string; files: number; bytes: number; sha256: string };
    change(artifact);
    const archive = readFileSync(join(directory, artifact.file));
    artifact.bytes = archive.length;
    artifact.sha256 = createHash('sha256').update(archive).digest('hex');
    writeFileSync(file, JSON.stringify(index));
}

/** 从下载源装出一个只有基础分包的引擎目录；之后的下载也走这个下载源 */
async function managedEngine(parts: string[] = [], from = registry) {
    const engine = fresh('engine');
    process.env.COCOS_ENGINE_REGISTRY = from;
    await installEngine(engine, VERSION, from);
    if (parts.length) await ensureEngineParts(parts, { enginePath: engine });
    return engine;
}

beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'cocos-engine-parts-'));
    root = join(base, 'cli');
    for (const file of ['engine-parts.json', 'engine-compatibility.json']) write(root, file, readFileSync(join(REPO, file), 'utf8'));
    process.env.ENGINE_PARTS_TEST_ROOT = root;
    registry = join(base, 'registry');
    ({ revision } = await packEngineParts({ root, source: fakeEngine(join(base, 'source-4.0.0'), VERSION), output: registry }));
    await packEngineParts({ root, source: fakeEngine(join(base, 'source-4.0.1'), '4.0.1'), output: registry });
});

afterAll(() => {
    for (const name of environment) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
    rmSync(base, { recursive: true, force: true });
});

beforeEach(() => {
    mockSelection = undefined;
    process.env.COCOS_ENGINE_REGISTRY = registry;
    process.env.COCOS_ENGINE_STORE = fresh('store');
    delete process.env.COCOS_ENGINE_LOCK_TIMEOUT_MS;
    delete process.env.COCOS_ENGINE_LOCK_GRACE_MS;
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => { log.mockRestore(); });

describe('starting an engine from parts', () => {
    it('invalidates a previous host simulator when adding standalone parts on a different host', async () => {
        const output = fresh('standalone');
        const source = fakeEngine(fresh('checkout'), VERSION);
        await packEngineParts({ root, source, output, standalone: true });
        const engine = await managedEngine([], output);
        const marker = '.engine-parts/parts/simulator.json';
        write(engine, marker, { name: 'simulator', artifact: 'other-host', sha256: 'a'.repeat(64) });
        write(engine, 'bin/simulator/old.js');
        await ensureEngineParts(['simulator'], { enginePath: engine, ifAvailable: true });
        expect(existsSync(join(engine, marker))).toBe(true);
        expect(existsSync(join(engine, 'bin/simulator/old.js'))).toBe(true);
        await ensureEngineParts(['source'], { enginePath: engine });
        expect(installed(engine)).toEqual(['build-tools', 'core', 'source']);
        expect(existsSync(join(engine, 'bin/simulator/old.js'))).toBe(false);
    });

    it('installs a standalone release without a revision and checks installed archives before adding parts', async () => {
        const output = fresh('standalone');
        const source = fakeEngine(fresh('checkout'), VERSION);
        const result = await packEngineParts({ root, source, output, standalone: true });
        expect(result).not.toHaveProperty('revision');
        const engine = await managedEngine(['build-tools'], output);
        expect(installed(engine)).toEqual(['build-tools', 'core']);
        expect(JSON.parse(readFileSync(state(engine, 'engine.json'), 'utf8'))).not.toHaveProperty('revision');
        expect(resolveEngineSelection(root, { explicitPath: engine }).revision).toBeUndefined();
        const file = join(output, VERSION, 'index.json');
        const index = JSON.parse(readFileSync(file, 'utf8'));
        index.parts.core.artifacts.any.sha256 = '0'.repeat(64);
        writeFileSync(file, JSON.stringify(index));
        await expect(ensureEngineParts(['source'], { enginePath: engine })).rejects.toThrow(/part core differs/);
        await expect(packEngineParts({ root, source, output })).rejects.toThrow(/fresh output/);
        write(source, 'native/gulpfile.js');
        await expect(packEngineParts({ root, source, output: fresh(), standalone: true })).rejects.toThrow(/Missing simulator build dependencies/);
        write(source, 'engine-sdk.json', {});
        await expect(packEngineParts({ root, source, output: fresh(), standalone: true })).rejects.toThrow(/source checkout/);
    });

    it('installs only the base part into an empty directory that was asked for', async () => {
        const engine = fresh('engine');
        mkdirSync(engine);
        await prepareEngine({ explicitPath: engine });

        expect(installed(engine)).toEqual(['core']);
        expect(JSON.parse(readFileSync(state(engine, 'engine.json'), 'utf8'))).toEqual({ schemaVersion: 1, engineVersion: VERSION, revision, registry, catalog: expect.stringMatching(/^sha256:/) });
        expect(existsSync(join(engine, 'bin/.cache/dev-cli/editor/loader.js'))).toBe(true);
        expect(existsSync(join(engine, 'bin/.cache/dev-cli/web'))).toBe(false);
        expect(existsSync(join(engine, 'cocos/2d'))).toBe(false);
        expect(existsSync(join(engine, 'node_modules'))).toBe(false);
        expect(existsSync(state(engine, 'lock'))).toBe(false);
        expect(readdirSync(state(engine, 'tmp'))).toEqual([]);
        expect(resolveEngineSelection(root, { explicitPath: engine })).toMatchObject({ version: VERSION, revision, source: 'explicit' });
    });

    it('installs into the engine store when nobody named an engine, one directory per version', async () => {
        const store = process.env.COCOS_ENGINE_STORE!;
        await prepareEngine();
        expect(readdirSync(store)).toEqual([VERSION]);
        expect(resolveEngineSelection(root, {})).toMatchObject({ version: VERSION, revision, source: 'default' });

        // 工程钉住了另一个版本：另装一份，两个版本互不影响
        await prepareEngine({ projectConfig: { type: 'official', version: '4.0.1' } });
        expect(readdirSync(store).sort()).toEqual([VERSION, '4.0.1']);
        expect(resolveEngineSelection(root, { projectConfig: { type: 'official', version: '4.0.1' } })).toMatchObject({ version: '4.0.1', source: 'project' });
        expect(resolveEngineSelection(root, { projectConfig: { type: 'official', version: VERSION } })).toMatchObject({ version: VERSION });

        // 已经装好的不再访问下载源
        process.env.COCOS_ENGINE_REGISTRY = join(base, 'gone');
        log.mockClear();
        await prepareEngine({ projectConfig: { type: 'official', version: VERSION } });
        expect(logged()).toEqual([]);
    });

    it('installs the exact global version under officialLocation and never populates a custom directory', async () => {
        const store = process.env.COCOS_ENGINE_STORE!;
        const officialLocation = fresh('official');
        const customFolder = fresh('custom');
        write(store, 'config.json', { engineSdk: { officialLocation, customEngines: [customFolder], selection: { type: 'official', version: '4.0.1' } } });
        await prepareEngine();
        expect(installed(join(officialLocation, 'engines', '4.0.1'))).toEqual(['core']);
        expect(resolveEngineSelection(root, {})).toMatchObject({ version: '4.0.1', source: 'global' });
        const projectRoot = fresh('project');
        write(projectRoot, 'package.json', { engineSdk: { selection: { type: 'custom', dirName: basename(customFolder), version: VERSION } } });
        await prepareEngine({ projectRoot });
        expect(existsSync(customFolder)).toBe(false);
        expect(() => resolveEngineSelection(root, { projectRoot })).toThrow(/no fallback/);
        write(store, 'config.json', { engineSdk: { officialLocation } });
        expect(resolveEngineSelection(root, {})).toMatchObject({ version: '4.0.1', source: 'default' });
    });

    it('does not install an official project version into the global custom directory', async () => {
        const store = process.env.COCOS_ENGINE_STORE!;
        const projectRoot = fresh('project');
        write(projectRoot, 'package.json', { engineSdk: { selection: { type: 'official', version: VERSION } } });
        write(store, 'config.json', { engineSdk: { customEngines: [join(store, VERSION)], selection: { type: 'custom', version: VERSION, dirName: VERSION } } });
        await expect(prepareEngine({ projectRoot })).rejects.toThrow(/official.*custom.*same directory/i);
        expect(existsSync(join(store, VERSION))).toBe(false);
    });

    it('keeps an explicit path to the configured custom directory out of the official installer', async () => {
        const store = process.env.COCOS_ENGINE_STORE!;
        const customFolder = fresh('custom');
        const projectRoot = fresh('project');
        const target = join(customFolder, 'game-a', 'engine');
        const custom = { type: 'custom', dirName: basename(target), version: VERSION };
        write(projectRoot, 'package.json', { engineSdk: { selection: custom } });
        write(store, 'config.json', { engineSdk: { customEngines: [target] } });
        await prepareEngine({ projectRoot, explicitPath: target });
        expect(existsSync(target)).toBe(false);

        write(store, 'config.json', { engineSdk: { customEngines: [target], selection: custom } });
        await prepareEngine({ explicitPath: target });
        expect(existsSync(target)).toBe(false);

        const alias = fresh('alias');
        mkdirSync(customFolder);
        symlinkSync(customFolder, alias, 'junction');
        await prepareEngine({ projectRoot, explicitPath: join(alias, 'game-a', 'engine') });
        expect(existsSync(target)).toBe(false);

        const other = fresh('explicit');
        await prepareEngine({ projectRoot, explicitPath: other });
        expect(installed(other)).toEqual(['core']);
        expect(resolveEngineSelection(root, { projectRoot, explicitPath: other })).toMatchObject({ source: 'explicit', version: VERSION });
    });

    it('refuses direct installation into a registered custom directory before creating files', async () => {
        const target = fresh('custom');
        write(process.env.COCOS_ENGINE_STORE!, 'config.json', { engineSdk: { customEngines: [target] } });
        await expect(installEngine(target, VERSION, registry)).rejects.toMatchObject({ code: 'ENGINE_TYPE_MISMATCH', path: target });
        expect(existsSync(target)).toBe(false);
    });

    it('checks custom registrations again before replacing files after a download', async () => {
        const target = await managedEngine();
        const loader = 'bin/.cache/dev-cli/web/loader.js';
        write(target, loader, 'custom');
        const client = require('../parts/registry') as typeof import('../parts/registry');
        const download = client.downloadRegistryFile;
        const request = jest.spyOn(client, 'downloadRegistryFile').mockImplementationOnce(async (...args) => {
            const result = await download(...args);
            write(process.env.COCOS_ENGINE_STORE!, 'config.json', { engineSdk: { customEngines: [target] } });
            return result;
        });
        try {
            await expect(ensureEngineParts(['browser-engine'], { enginePath: target })).rejects.toMatchObject({ code: 'ENGINE_TYPE_MISMATCH', path: target });
        } finally {
            request.mockRestore();
        }
        expect(readFileSync(join(target, loader), 'utf8')).toBe('custom');
        expect(installed(target)).toEqual(['core']);
    });

    it('never treats a copied managed install as a writable custom engine', async () => {
        const store = process.env.COCOS_ENGINE_STORE!;
        const target = join(store, 'team');
        await installEngine(target, VERSION, registry);
        const loader = 'bin/.cache/dev-cli/web/loader.js';
        write(target, loader, 'custom');
        const custom = { type: 'custom', dirName: basename(target), version: VERSION };
        const projectRoot = fresh('project');
        write(projectRoot, 'package.json', { engineSdk: { selection: custom } });
        write(store, 'config.json', { engineSdk: { customEngines: [target], selection: custom } });
        for (const options of [{ projectRoot }, {}, { projectRoot, explicitPath: target }, { explicitPath: target }]) {
            await prepareEngine(options);
            expect(() => resolveEngineSelection(root, options)).toThrow(/custom.*\.engine-parts/i);
        }
        await expect(ensureEngineParts(['browser-engine'], { enginePath: target })).rejects.toMatchObject({ code: 'ENGINE_TYPE_MISMATCH', path: target });
        expect(readFileSync(join(target, loader), 'utf8')).toBe('custom');
        expect(installed(target)).toEqual(['core']);
    });

    it('rejects an interrupted install for a different version before resuming it', async () => {
        const target = join(process.env.COCOS_ENGINE_STORE!, '4.0.1');
        write(target, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: VERSION, revision, registry });
        await expect(prepareEngine({ projectConfig: { type: 'official', version: '4.0.1' } })).rejects.toThrow('requires 4.0.1');
        expect(existsSync(join(target, 'package.json'))).toBe(false);
    });

    it('finishes an install that stopped before the base part was written', async () => {
        const engine = fresh('engine');
        write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: VERSION, revision, registry });
        await prepareEngine({ explicitPath: engine });
        expect(installed(engine)).toEqual(['core']);
    });

    it('finishes a first install that stopped after creating the state directory but before writing engine.json', async () => {
        const engine = fresh('engine');
        mkdirSync(state(engine, 'tmp'), { recursive: true });
        // 上一次装到一半的进程已经不在了，它的锁还留着
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(engine, '.engine-parts/lock/another-process.json', { pid: dead, host: hostname(), since: Date.now() });
        // 状态目录里不管还留着什么都不挡重装：拿锁到一半留下的目录、写到一半的记录、旧版本留下的回收标记
        write(engine, '.engine-parts/lock.0d0c7a1e-0000-4000-8000-000000000000/0d0c7a1e-0000-4000-8000-000000000000.json', { pid: dead, host: hostname(), since: Date.now() });
        mkdirSync(state(engine, 'lock.reclaim'));
        write(engine, '.engine-parts/.write-interrupted/engine.json', '{');
        write(engine, '.engine-parts/something-a-later-version-writes');
        await prepareEngine({ explicitPath: engine });
        expect(installed(engine)).toEqual(['core']);
        expect(JSON.parse(readFileSync(state(engine, 'engine.json'), 'utf8'))).toMatchObject({ engineVersion: VERSION, revision });
        expect(existsSync(state(engine, 'lock'))).toBe(false);

        // 状态目录之外还有别的内容的，仍然不是我们的目录
        const stray = fresh('stray');
        write(stray, 'notes.txt');
        mkdirSync(state(stray, 'tmp'), { recursive: true });
        await prepareEngine({ explicitPath: stray });
        expect(existsSync(state(stray, 'engine.json'))).toBe(false);
    });

    it('keeps a relative registry as an absolute path in engine.json, so other working directories find it again', async () => {
        const engine = fresh('engine');
        const cwd = process.cwd();
        // path.relative returns an absolute path when cwd and the registry are on
        // different drives (Windows CI: repo on D:, temp registry on C:). Resolve
        // the relative form from a directory that shares the registry's drive.
        process.chdir(base);
        try {
            const location = relative(process.cwd(), registry);
            expect(isAbsolute(location)).toBe(false);
            expect(location).not.toBe(registry);
            process.env.COCOS_ENGINE_REGISTRY = location;
            await prepareEngine({ explicitPath: engine });
            expect(JSON.parse(readFileSync(state(engine, 'engine.json'), 'utf8')).registry).toBe(registry);

            delete process.env.COCOS_ENGINE_REGISTRY;
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
        } finally { process.chdir(cwd); }
    });

    it('leaves engines it did not assemble alone', async () => {
        const full = fakeEngine(fresh('full'), VERSION);
        const stray = fresh('stray');
        write(stray, 'notes.txt');
        process.env.COCOS_ENGINE_REGISTRY = join(base, 'gone');

        await prepareEngine({ explicitPath: full });
        await prepareEngine({ explicitPath: stray });   // 不是空目录也没有引擎：留给选引擎那一步报错
        expect(await ensureEngineParts(['native-android', 'simulator'], { enginePath: full })).toEqual([]);
        expect(await ensureEnginePlatform('ios', { enginePath: full })).toEqual([]);
        expect(existsSync(join(full, '.engine-parts'))).toBe(false);
        expect(readdirSync(stray)).toEqual(['notes.txt']);
        expect(hasInstalledEnginePart('core', full)).toBe(false);
        expect(describeEngineParts(full)).toMatchObject({ managed: false, parts: expect.arrayContaining([{ name: 'core', deps: [], installed: null }]) });
        expect(logged()).toEqual([]);
    });

    it('does nothing without a registry, and refuses engines this CLI does not support or directories with other content', async () => {
        delete process.env.COCOS_ENGINE_REGISTRY;
        const engine = fresh('engine');
        await prepareEngine({ explicitPath: engine });
        expect(existsSync(engine)).toBe(false);

        await expect(installEngine(engine, '9.0.0', registry)).rejects.toThrow(/Engine 9\.0\.0 from .* is not supported by this CLI/);
        await expect(installEngine(engine, '4.0.2', registry)).rejects.toThrow(/has no engine 4\.0\.2\. Available: 4\.0\.0, 4\.0\.1/);
        const stray = fresh('stray');
        write(stray, 'notes.txt');
        await expect(installEngine(stray, VERSION, registry)).rejects.toThrow(/is not empty and was not created by cocos-cli/);
        const other = await managedEngine();
        await expect(installEngine(other, '4.0.1', registry)).rejects.toThrow(/already holds engine 4\.0\.0/);
    });
});

describe('adding parts to an engine', () => {
    it('installs missing parts with the parts they need first, and nothing twice', async () => {
        const engine = await managedEngine();
        log.mockClear();
        expect(await ensureEnginePlatform('android', { enginePath: engine })).toEqual(['build-tools', 'source', 'native-common', 'native-android']);
        expect(installed(engine)).toEqual(['build-tools', 'core', 'native-android', 'native-common', 'source']);
        expect(readFileSync(join(engine, 'native/external/android/arm64/libcocos.a'), 'utf8')).toBe('native/external/android/arm64/libcocos.a');
        expect(existsSync(join(engine, 'native/external/mac'))).toBe(false);
        expect(JSON.parse(readFileSync(state(engine, 'parts/build-tools.json'), 'utf8'))).toMatchObject({ name: 'build-tools', artifact: hostKey(), files: 1 });
        expect(logged().filter(line => line.startsWith('[Engine] Installed part'))).toHaveLength(4);

        // 已经齐了：不下载，也不访问下载源
        process.env.COCOS_ENGINE_REGISTRY = join(base, 'gone');
        log.mockClear();
        expect(await ensureEnginePlatform('android', { enginePath: engine })).toEqual([]);
        expect(await ensureEngineParts(['source', 'core'], { enginePath: engine })).toEqual([]);
        expect(logged()).toEqual([]);
        expect(hasInstalledEnginePart('native-android', engine)).toBe(true);
        expect(hasInstalledEnginePart('native-mac', engine)).toBe(false);
    });

    it('gives both Apple platforms the Xcode pack tool', async () => {
        const engine = await managedEngine();
        expect(await ensureEnginePlatform('ios', { enginePath: engine })).toEqual(['build-tools', 'source', 'native-common', 'native-apple', 'native-ios']);
        expect(existsSync(join(engine, 'scripts/native-pack-tool/xcode/index.js'))).toBe(true);
        expect(existsSync(join(engine, 'native/external/mac'))).toBe(false);
        expect(await ensureEnginePlatform('mac', { enginePath: engine })).toEqual(['native-mac']);
    });

    it('installs a part of this machine again when its marker records the build for another machine', async () => {
        const engine = await managedEngine(['build-tools']);
        const marker = state(engine, 'parts/build-tools.json');
        expect(hasInstalledEnginePart('build-tools', engine)).toBe(true);
        const recorded = JSON.parse(readFileSync(marker, 'utf8'));

        // 同一台 Mac 上 Node 在 Rosetta 和原生之间切换，或者引擎目录是在别的机器上装的
        write(engine, '.engine-parts/parts/build-tools.json', { ...recorded, artifact: 'darwin-x64-elsewhere' });
        expect(hasInstalledEnginePart('build-tools', engine)).toBe(false);
        expect(describeEngineParts(engine).parts.find(part => part.name === 'build-tools')).toMatchObject({ installed: false });
        log.mockClear();
        expect(await ensureEngineParts(['build-tools'], { enginePath: engine })).toEqual(['build-tools']);
        expect(logged()).toContain(`[Engine] Part build-tools in ${engine} was installed for darwin-x64-elsewhere; installing it again for ${hostKey()}`);
        expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ artifact: hostKey() });
        expect(hasInstalledEnginePart('build-tools', engine)).toBe(true);
        expect(await ensureEngineParts(['build-tools'], { enginePath: engine })).toEqual([]);
    });

    it('removes the files of the build it replaces, and leaves the files other parts own in the same directories', async () => {
        const engine = await managedEngine(['build-tools', 'native-android']);
        // 上一份（别的机器架构的）build-tools 里有、这一份里没有的包和文件
        write(engine, 'node_modules/only-for-x64/package.json', { name: 'only-for-x64', version: '1.0.0' });
        write(engine, 'node_modules/dep/only-for-x64.js');
        const marker = state(engine, 'parts/build-tools.json');
        write(engine, '.engine-parts/parts/build-tools.json', { ...JSON.parse(readFileSync(marker, 'utf8')), artifact: 'darwin-x64-elsewhere' });
        expect(await ensureEngineParts(['build-tools'], { enginePath: engine })).toEqual(['build-tools']);
        expect(readdirSync(join(engine, 'node_modules'))).toEqual(['dep']);
        expect(readdirSync(join(engine, 'node_modules/dep'))).toEqual(['package.json']);

        // 上一次装到一半（记录已经删了）也一样。native-common 认领 native，native-android 认领它下面的子目录：
        // 重装 native-common 只动它自己的文件
        write(engine, 'native/cocos/removed-in-this-build.cpp');
        rmSync(state(engine, 'parts/native-common.json'));
        expect(await ensureEngineParts(['native-common'], { enginePath: engine })).toEqual(['native-common']);
        expect(readdirSync(join(engine, 'native/cocos'))).toEqual(['base.cpp']);
        expect(existsSync(join(engine, 'native/external/android/arm64/libcocos.a'))).toBe(true);
        expect(await ensureEngineParts(['build-tools', 'native-android'], { enginePath: engine })).toEqual([]);
    });

    it('uses the selected engine when no directory is given', async () => {
        const engine = await managedEngine();
        mockSelection = { path: engine };
        expect(await ensureEngineParts(['browser-engine'])).toEqual(['browser-engine']);
        expect(existsSync(join(engine, 'bin/.cache/dev-cli/web/loader.js'))).toBe(true);
        expect(describeEngineParts()).toMatchObject({ enginePath: engine, managed: true, engineVersion: VERSION, revision, registry });
        expect(describeEngineParts().parts.filter(part => part.installed).map(part => part.name)).toEqual(['core', 'browser-engine']);
    });

    it('installs each part once when several callers ask at the same time', async () => {
        const engine = await managedEngine();
        log.mockClear();
        const results = await Promise.all([
            ensureEngineParts(['source'], { enginePath: engine }),
            ensureEnginePlatform('mac', { enginePath: engine }),
            ensureEngineParts(['source', 'browser-engine'], { enginePath: engine }),
        ]);
        expect(results).toEqual([['build-tools', 'source'], ['native-common', 'native-apple', 'native-mac'], ['browser-engine']]);
        expect(logged().filter(line => line.startsWith('[Engine] Installed part'))).toHaveLength(6);
    });

    it('maps build platforms to parts, and platforms it does not know to engine source', () => {
        expect(enginePartsForPlatform('web-mobile')).toEqual(['source']);
        expect(enginePartsForPlatform('google-play')).toEqual(['native-android']);
        expect(enginePartsForPlatform('harmonyos-next')).toEqual(['native-harmonyos-next']);
        expect(enginePartsForPlatform('wechatgame')).toEqual(['source']);
        expect(enginePartsForPlatform('constructor')).toEqual(['source']);
    });

    it('falls back to the registry the engine was installed from', async () => {
        const engine = await managedEngine();
        delete process.env.COCOS_ENGINE_REGISTRY;
        expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
    });

    it('uses the engine registry the CLI was installed with when none is configured', async () => {
        const engine = await managedEngine();
        write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: VERSION, revision });
        delete process.env.COCOS_ENGINE_REGISTRY;
        const install = jest.spyOn(components, 'cliInstall').mockReturnValue({ managed: true, root: base, cliVersion: '1.0.0', command: 'cocos', partner: 'cocos-cli', engineRegistry: registry });
        try {
            expect(describeEngineParts(engine).registry).toBe(registry);
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
        } finally {
            install.mockRestore();
        }
    });

    it('adds parts from the registry the engine was installed from, not from the default the CLI entry carries', async () => {
        const engine = await managedEngine();
        delete process.env.COCOS_ENGINE_REGISTRY;
        // 入口带的默认下载源是另一个地方（这里是个不存在的目录）：从镜像装的引擎接着从镜像补
        const elsewhere = join(base, 'entry-default-registry');
        const install = jest.spyOn(components, 'cliInstall').mockReturnValue({ managed: true, root: base, cliVersion: '1.0.0', command: 'cocos', partner: 'cocos-cli', engineRegistry: elsewhere });
        try {
            expect(describeEngineParts(engine).registry).toBe(registry);
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
            // 环境变量里写的仍然排在最前
            process.env.COCOS_ENGINE_REGISTRY = elsewhere;
            expect(describeEngineParts(engine).registry).toBe(elsewhere);
        } finally {
            install.mockRestore();
        }
    });

});

describe('failures leave the engine without the part', () => {
    it('reports that no registry is configured', async () => {
        const engine = await managedEngine();
        write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: VERSION, revision });
        delete process.env.COCOS_ENGINE_REGISTRY;
        await expect(ensureEngineParts(['source'], { enginePath: engine }))
            .rejects.toThrow(/does not have the parts build-tools, source yet, and no engine registry is configured/);
        await expect(ensureEngineParts(['missing'], { enginePath: engine })).rejects.toThrow('Unknown engine part: missing');
    });

    it('refuses parts of another build of the same engine version', async () => {
        const engine = await managedEngine();
        const source = fakeEngine(fresh('source'), VERSION);
        write(source, 'cocos/2d/sprite.ts', 'changed');
        const rebuilt = fresh('registry');
        await packEngineParts({ root, source, output: rebuilt });
        process.env.COCOS_ENGINE_REGISTRY = rebuilt;
        await expect(ensureEngineParts(['source'], { enginePath: engine })).rejects.toThrow(/Parts of different revisions cannot be mixed/);
        expect(installed(engine)).toEqual(['core']);
        expect(existsSync(join(engine, 'cocos/2d'))).toBe(false);
    });

    it('refuses a registry, and an installed engine, cut into parts by another engine-parts.json than this CLI has', async () => {
        const engine = await managedEngine();
        const recorded = JSON.parse(readFileSync(state(engine, 'engine.json'), 'utf8'));
        expect(recorded.catalog).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(recorded.catalog).toBe(JSON.parse(readFileSync(join(registry, VERSION, 'index.json'), 'utf8')).builtFrom.catalog);

        // 下载源是按另一份切法发布的：已有的引擎不从它补装，新的引擎不从它开始装
        const other = copyRegistry();
        const indexFile = join(other, VERSION, 'index.json');
        const index = JSON.parse(readFileSync(indexFile, 'utf8'));
        writeFileSync(indexFile, JSON.stringify({ ...index, builtFrom: { ...index.builtFrom, catalog: 'sha256:another-cut' } }));
        process.env.COCOS_ENGINE_REGISTRY = other;
        await expect(ensureEngineParts(['source'], { enginePath: engine }))
            .rejects.toThrow(`Engine ${VERSION} in ${other} was cut into parts by another engine-parts.json than the one this CLI has`);
        expect(installed(engine)).toEqual(['core']);
        const target = fresh('engine');
        await expect(installEngine(target, VERSION, other)).rejects.toThrow(/publish the engine again with this one/);
        expect(existsSync(target)).toBe(false);

        // 引擎目录是切法不同的 CLI 装的：分包记录齐全也不用，因为记录说“装好了”的分包里可能没有这个 CLI 要的文件
        process.env.COCOS_ENGINE_REGISTRY = registry;
        const complete = await managedEngine(['source']);
        write(complete, '.engine-parts/engine.json', { ...recorded, catalog: 'sha256:another-cut' });
        await expect(ensureEngineParts(['source'], { enginePath: complete }))
            .rejects.toThrow(`The engine in ${complete} was cut into parts by another engine-parts.json than the one this CLI has`);
        await expect(prepareEngine({ explicitPath: complete })).rejects.toThrow(`Delete ${complete} to install the engine again with this CLI`);
    });

    it('rejects an archive whose content does not match the index', async () => {
        const broken = copyRegistry();
        const archive = archiveOf(broken, 'source');
        writeFileSync(archive, Buffer.concat([readFileSync(archive), Buffer.from('x')]));
        const engine = await managedEngine([], broken);
        await expect(ensureEngineParts(['source'], { enginePath: engine })).rejects.toThrow(/Cannot download .*source-[0-9a-f]{16}\.tgz: expected \d+ bytes with SHA-256/);
        // 排在它前面的分包已经装好，留着；它自己没有装上，临时文件和锁都清掉了
        expect(installed(engine)).toEqual(['build-tools', 'core']);
        expect(existsSync(join(engine, 'cocos/2d'))).toBe(false);
        expect(readdirSync(state(engine, 'tmp'))).toEqual([]);
        expect(existsSync(state(engine, 'lock'))).toBe(false);

        // 下载源修好之后接着装
        process.env.COCOS_ENGINE_REGISTRY = registry;
        expect(await ensureEngineParts(['source'], { enginePath: engine })).toEqual(['source']);
    });

    it('rejects an archive with links', async () => {
        const tampered = copyRegistry();
        writeFileSync(archiveOf(tampered, 'source'), await tarball([
            { path: 'cocos/2d/sprite.ts', content: 'cocos/2d/sprite.ts' },
            { path: 'cocos/2d/link.ts', link: '/etc/hosts' },
        ]));
        reindex(tampered, 'source');

        const engine = await managedEngine([], tampered);
        await expect(ensureEngineParts(['source'], { enginePath: engine })).rejects.toThrow(/Engine part source contains entries that are not plain files: .*link\.ts \(SymbolicLink\)/);
        expect(existsSync(join(engine, 'cocos/2d/link.ts'))).toBe(false);
        expect(installed(engine)).toEqual(['build-tools', 'core']);
    });

    it('rejects an archive with another number of files than the index lists', async () => {
        const tampered = copyRegistry();
        reindex(tampered, 'browser-engine', artifact => { artifact.files += 1; });
        const engine = await managedEngine([], tampered);
        await expect(ensureEngineParts(['browser-engine'], { enginePath: engine })).rejects.toThrow('Engine part browser-engine unpacked 1 files; its index entry lists 2');
        expect(installed(engine)).toEqual(['core']);
    });

    it('refuses index entries that point outside the registry', async () => {
        const tampered = copyRegistry();
        const index = JSON.parse(readFileSync(join(tampered, VERSION, 'index.json'), 'utf8'));
        index.parts.source.artifacts.any.file = '../outside.tgz';
        writeFileSync(join(tampered, VERSION, 'index.json'), JSON.stringify(index));
        const engine = await managedEngine([], tampered);
        await expect(ensureEngineParts(['source'], { enginePath: engine })).rejects.toThrow(/names a file outside itself: \.\.\/outside\.tgz/);

        for (const file of ['/etc/hosts', 'a//b', './a', 'https://example.com/a.tgz', '']) {
            expect(() => registryFile('https://cdn.example.com/engines', file)).toThrow(/names a file outside itself/);
        }
        expect(registryFile('https://cdn.example.com/engines', '4.0.0/a b.tgz')).toBe('https://cdn.example.com/engines/4.0.0/a%20b.tgz');
        expect(registryFile('https://cdn.example.com/engines/', 'index.json')).toBe('https://cdn.example.com/engines/index.json');
    });

    it('reports a part the registry does not offer for this machine, or skips it when asked to', async () => {
        const engine = await managedEngine();
        await expect(ensureEngineParts(['simulator'], { enginePath: engine }))
            .rejects.toThrow(`has no part simulator for ${hostKey()} of engine ${VERSION}`);
        expect(await ensureEngineParts(['simulator', 'browser-engine'], { enginePath: engine, ifAvailable: true })).toEqual(['browser-engine']);
        expect(hasInstalledEnginePart('simulator', engine)).toBe(false);

        // 依赖的分包装不上时，依赖它的也跳过
        const partial = copyRegistry();
        const index = JSON.parse(readFileSync(join(partial, VERSION, 'index.json'), 'utf8'));
        delete index.parts['native-common'];
        writeFileSync(join(partial, VERSION, 'index.json'), JSON.stringify(index));
        process.env.COCOS_ENGINE_REGISTRY = partial;
        expect(await ensureEngineParts(['native-android'], { enginePath: engine, ifAvailable: true })).toEqual(['build-tools', 'source']);
        await expect(ensureEngineParts(['native-android'], { enginePath: engine })).rejects.toThrow('has no part native-common of engine 4.0.0');
    });
});

describe('two processes installing into one engine directory', () => {
    it('takes over a lock whose owner is gone', async () => {
        const engine = await managedEngine();
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(engine, '.engine-parts/lock/another-process.json', { pid: dead, host: hostname(), since: Date.now() });
        expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
        expect(existsSync(state(engine, 'lock'))).toBe(false);
    });

    it('treats an empty or cut-short owner file as an owner nobody can read, and takes the lock after the grace period', async () => {
        process.env.COCOS_ENGINE_LOCK_GRACE_MS = '100';
        for (const content of ['', '{"pid": 12', 'null', '{"pid":"x"}']) {
            const engine = await managedEngine();
            write(engine, '.engine-parts/lock/another-process.json', content);
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
            expect(existsSync(state(engine, 'lock'))).toBe(false);
        }
    });

    it('a waiter stalled since it saw an abandoned lock cannot remove the lock taken after it', async () => {
        const lock = join(fresh('locks'), 'lock');
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(lock, 'abandoned.json', { pid: dead, host: hostname(), since: Date.now() });
        // 第一个等待者看到了这把废弃的锁，然后停住。停多久都一样
        const seen = (await readLockOwners(lock))!.map(entry => entry.name);
        expect(seen).toEqual(['abandoned.json']);

        // 第二个等待者接手了，正在锁里干活
        let entered!: () => void;
        let finish!: () => void;
        const inside = new Promise<void>(resolve => { entered = resolve; });
        const holder = withDirectoryLock(lock, () => { entered(); return new Promise<void>(resolve => { finish = resolve; }); });
        await inside;
        const held = readdirSync(lock);
        expect(held).toHaveLength(1);
        expect(held).not.toContain('abandoned.json');

        // 第一个等待者恢复，照它当时看到的去回收：删的是那把废弃锁的名字，现在这把锁不受影响
        await dropLockOwners(lock, seen);
        expect(readdirSync(lock)).toEqual(held);
        await expect(withDirectoryLock(lock, async () => 'entered', { timeoutMs: 300, pollMs: 20 })).rejects.toThrow('Timed out waiting for the lock');
        expect(readdirSync(lock)).toEqual(held);

        finish();
        await holder;
        expect(readdirSync(dirname(lock))).toEqual([]);
    });

    it('keeps waiting when the lock cannot be listed because it is being deleted, as Windows answers for a moment', async () => {
        const lock = join(fresh('leaving'), 'lock');
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(lock, 'abandoned.json', { pid: dead, host: hostname(), since: Date.now() });
        const fsp = require('node:fs/promises') as typeof import('fs/promises');
        const readdir = fsp.readdir.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
        const refuse = (code: string) => Object.assign(new Error(`${code}: operation not permitted, scandir '${lock}'`), { code });
        let refusals = 2;
        const listing = jest.spyOn(fsp, 'readdir') as unknown as jest.SpyInstance<Promise<unknown>, unknown[]>;
        listing.mockImplementation(async (...args) => {
            if (args[0] === lock && refusals-- > 0) throw refuse('EPERM');
            return readdir(...args);
        });
        try {
            expect(await withDirectoryLock(lock, async () => 'entered', { pollMs: 5 })).toBe('entered');
            expect(refusals).toBeLessThanOrEqual(0);
            expect(existsSync(lock)).toBe(false);

            // 换成别的错误就不是“正在删除”，照原样报出来
            write(lock, 'abandoned.json', { pid: dead, host: hostname(), since: Date.now() });
            listing.mockImplementation(async (...args) => {
                if (args[0] === lock) throw refuse('EIO');
                return readdir(...args);
            });
            await expect(withDirectoryLock(lock, async () => 'entered', { pollMs: 5 })).rejects.toThrow('EIO');
        } finally {
            listing.mockRestore();
        }
    });

    it('keeps taking over when the owner file of an abandoned lock cannot be deleted because another waiter is deleting it, as Windows answers for a moment', async () => {
        const lock = join(fresh('owner-leaving'), 'lock');
        const abandoned = join(lock, 'abandoned.json');
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(lock, 'abandoned.json', { pid: dead, host: hostname(), since: Date.now() });
        const fsp = require('node:fs/promises') as typeof import('fs/promises');
        const rm = fsp.rm.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
        const refuse = (code: string) => Object.assign(new Error(`${code}: operation not permitted, lstat '${abandoned}'`), { code });
        let refusals = 2;
        const removing = jest.spyOn(fsp, 'rm') as unknown as jest.SpyInstance<Promise<unknown>, unknown[]>;
        removing.mockImplementation(async (...args) => {
            if (args[0] === abandoned && refusals-- > 0) throw refuse('EPERM');
            return rm(...args);
        });
        try {
            expect(await withDirectoryLock(lock, async () => 'entered', { pollMs: 5 })).toBe('entered');
            expect(refusals).toBeLessThanOrEqual(0);
            expect(existsSync(lock)).toBe(false);

            // 一直删不掉、或者换成别的错误，就不是“别人正在删”，照原样报出来
            for (const code of ['EPERM', 'EIO']) {
                write(lock, 'abandoned.json', { pid: dead, host: hostname(), since: Date.now() });
                removing.mockImplementation(async (...args) => {
                    if (args[0] === abandoned) throw refuse(code);
                    return rm(...args);
                });
                await expect(withDirectoryLock(lock, async () => 'entered', { pollMs: 5 })).rejects.toThrow(`${code}: operation not permitted, lstat`);
                expect(readdirSync(lock)).toEqual(['abandoned.json']);
            }
        } finally {
            removing.mockRestore();
        }
    });

    it('lets one process in at a time, also while processes die holding the lock', async () => {
        const directory = fresh('contended');
        mkdirSync(directory, { recursive: true });
        // 每个进程在锁里：记下自己进来了，读计数，停一下，写回加一，再确认这期间没有别人进来过
        const script = `
            const fs = require('fs');
            const path = require('path');
            const { withDirectoryLock } = require(${JSON.stringify(join(REPO, 'workflow/engine-parts'))});
            const [directory, rounds, dieAt] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])];
            (async () => {
                for (let round = 0; round < rounds; round++) {
                    await withDirectoryLock(path.join(directory, 'lock'), async () => {
                        const inside = path.join(directory, 'inside');
                        const counter = path.join(directory, 'counter');
                        fs.writeFileSync(inside, String(process.pid));
                        const value = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) : 0;
                        await new Promise(resolve => setTimeout(resolve, Math.random() * 3));
                        if (fs.readFileSync(inside, 'utf8') !== String(process.pid)) throw new Error('another process entered the lock');
                        fs.writeFileSync(counter, String(value + 1));
                        if (round === dieAt) {
                            setInterval(() => undefined, 1000);
                            process.kill(process.pid, 'SIGKILL');
                            await new Promise(() => undefined);
                        }
                    }, { pollMs: 5, timeoutMs: 100000 });
                }
            })().catch(error => { console.error(error); process.exit(3); });`;
        const run = (rounds: number, dieAt: number) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
            const child = spawn(process.execPath, ['-e', script, directory, String(rounds), String(dieAt)], { stdio: ['ignore', 'ignore', 'pipe'] });
            let stderr = '';
            child.stderr.on('data', chunk => { stderr += chunk; });
            child.on('error', reject);
            child.on('exit', code => resolve({ code, stderr }));
        });
        // 四个进程各进 25 次；另外两个在第 6 次进去之后拿着锁被杀掉
        const results = await Promise.all([run(25, -1), run(25, -1), run(25, -1), run(25, -1), run(25, 5), run(25, 5)]);
        expect(results.map(result => result.stderr).join('')).toBe('');
        expect(results.slice(0, 4).map(result => result.code)).toEqual([0, 0, 0, 0]);
        expect(results.slice(4).map(result => result.code)).not.toContain(0);
        expect(Number(readFileSync(join(directory, 'counter'), 'utf8'))).toBe(4 * 25 + 2 * 6);
        expect(readdirSync(directory).sort()).toEqual(['counter', 'inside']);
    }, 120_000);

    it('takes over a lock left by an earlier process that had this process number, as a container started again gives it', async () => {
        const engine = await managedEngine();
        write(engine, '.engine-parts/lock/earlier.json', { pid: process.pid, thread: threadId, host: hostname(), since: Date.now(), token: 'earlier' });
        expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
        expect(existsSync(state(engine, 'lock'))).toBe(false);

        // 这个进程自己正拿着的锁不算丢下的：同一个进程里另一处要等它放开
        const lock = join(fresh('own'), 'lock');
        const entered: string[] = [];
        let leave!: () => void;
        const first = withDirectoryLock(lock, () => new Promise<void>(resolve => { entered.push('first'); leave = resolve; }));
        while (!entered.length) await new Promise(resolve => setTimeout(resolve, 5));
        const second = withDirectoryLock(lock, async () => { entered.push('second'); }, { pollMs: 5 });
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(entered).toEqual(['first']);
        leave();
        await Promise.all([first, second]);
        expect(entered).toEqual(['first', 'second']);
    });

    it('keeps waiting when the directory it prepared for a refused attempt could not be removed', async () => {
        const lock = join(fresh('candidate'), 'lock');
        write(lock, 'holder.json', { pid: process.pid, host: hostname(), since: Date.now() });
        const fsp = require('node:fs/promises') as typeof import('fs/promises');
        const rm = fsp.rm.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
        let refusals = 1;
        const removing = jest.spyOn(fsp, 'rm') as unknown as jest.SpyInstance<Promise<unknown>, unknown[]>;
        removing.mockImplementation(async (...args) => {
            if (String(args[0]).startsWith(`${lock}.`) && refusals-- > 0) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
            return rm(...args);
        });
        try {
            const waiting = withDirectoryLock(lock, async () => 'entered', { pollMs: 5 });
            await new Promise(resolve => setTimeout(resolve, 100));
            expect(refusals).toBeLessThanOrEqual(0);
            rmSync(lock, { recursive: true });
            expect(await waiting).toBe('entered');
            // 当时没删掉的那个目录，等锁结束时再删一次，不留在锁旁边
            expect(readdirSync(dirname(lock))).toEqual([]);
        } finally {
            removing.mockRestore();
        }
    });

    it('reports a lock it could not release without failing the work that was done, and takes that lock over itself the next time', async () => {
        const lock = join(fresh('release'), 'lock');
        const fsp = require('node:fs/promises') as typeof import('fs/promises');
        const rm = fsp.rm.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
        const removing = jest.spyOn(fsp, 'rm') as unknown as jest.SpyInstance<Promise<unknown>, unknown[]>;
        removing.mockImplementation(async (...args) => {
            if (dirname(String(args[0])) === lock) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
            return rm(...args);
        });
        const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            expect(await withDirectoryLock(lock, async () => 'done')).toBe('done');
            const [left] = readdirSync(lock);
            expect(err.mock.calls.map(call => String(call[0]))).toEqual([expect.stringContaining(`Could not release the lock ${lock}: EPERM: operation not permitted.`)]);
            expect(String(err.mock.calls[0][0])).toContain(`delete ${join(lock, left)} if others keep waiting for it`);
            removing.mockRestore();
            expect(await withDirectoryLock(lock, async () => 'again', { timeoutMs: 5000, pollMs: 5 })).toBe('again');
            expect(existsSync(lock)).toBe(false);
        } finally {
            removing.mockRestore();
            err.mockRestore();
        }
    });

    it('never takes over a lock held from another machine, and names the file to delete once that process is known to be gone', async () => {
        const engine = await managedEngine();
        // 本机上没有这个进程号也不算数：它是另一台机器上的进程
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(engine, '.engine-parts/lock/remote.json', { pid: dead, host: 'retired-build-host', since: Date.now() });
        const file = state(engine, join('lock', 'remote.json'));
        process.env.COCOS_ENGINE_LOCK_TIMEOUT_MS = '200';
        process.env.COCOS_ENGINE_LOCK_GRACE_MS = '10';
        const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await expect(ensureEngineParts(['browser-engine'], { enginePath: engine })).rejects.toThrow(
                `Timed out waiting for another process (pid ${dead}) to finish installing engine parts into ${engine}. `
                + `It was started on retired-build-host, which cannot be checked from this machine. If it is no longer running, delete ${file} and try again.`);
            expect(existsSync(file)).toBe(true);
            expect(installed(engine)).toEqual(['core']);

            rmSync(file);
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
            expect(existsSync(state(engine, 'lock'))).toBe(false);
        } finally {
            err.mockRestore();
        }
    });

    it('joins a first install that claimed the directory after it was looked at, whatever that install had written by then', async () => {
        const lib = require('../../../../workflow/engine-parts') as { readManagedEngine(directory: string): unknown };
        const readManagedEngine = lib.readManagedEngine;
        // 另一个进程的第一次安装走到了哪一步：只写了 engine.json；还是已经开始解压，package.json 刚落地、内容还不全
        for (const extracting of [false, true]) {
            const engine = fresh('engine');
            const waitingMessage = `[Engine] Waiting for another process (pid ${process.pid}) to finish installing engine parts into ${engine}`;
            const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
            let looked = false;
            // 这个进程第一次看目录时还什么都没有；它一看完，另一个进程就占了目录、拿着锁开始装
            const look = jest.spyOn(lib, 'readManagedEngine').mockImplementation((directory: string) => {
                const seen = readManagedEngine(directory);
                if (directory === engine && !looked) {
                    looked = true;
                    write(engine, '.engine-parts/engine.json', { schemaVersion: 1, engineVersion: VERSION, revision, registry });
                    write(engine, '.engine-parts/lock/first-installer.json', { pid: process.pid, host: hostname(), since: Date.now() });
                    if (extracting) write(engine, 'package.json', '{ "name": "engine", "vers');
                }
                return seen;
            });
            let returned = false;
            const preparing = prepareEngine({ explicitPath: engine });
            void preparing.then(() => { returned = true; }, () => { returned = true; });
            try {
                // 不能把装到一半的目录当成完整的引擎返回：要去等那把锁
                const deadline = Date.now() + 10_000;
                while (!err.mock.calls.some(call => String(call[0]) === waitingMessage)) {
                    expect(returned).toBe(false);
                    expect(Date.now()).toBeLessThan(deadline);
                    await new Promise(resolve => setTimeout(resolve, 20));
                }
                expect(installed(engine)).toEqual([]);
                // 那个进程没装完就停了：放开锁之后由这个进程接着装完，返回时基础分包已经在了
                rmSync(state(engine, 'lock'), { recursive: true });
                await preparing;
                expect(installed(engine)).toEqual(['core']);
                expect(JSON.parse(readFileSync(join(engine, 'package.json'), 'utf8')).version).toBe(VERSION);
                expect(existsSync(state(engine, 'lock'))).toBe(false);
            } finally {
                look.mockRestore();
                err.mockRestore();
                rmSync(state(engine, 'lock'), { recursive: true, force: true });
                await preparing.catch(() => undefined);
            }
        }
    });

    it('does not remove a lock somebody else holds when it finishes', async () => {
        const engine = await managedEngine();
        const taken = { pid: process.pid, host: hostname(), since: Date.now(), token: 'someone-else' };
        // 持锁期间锁被换成了别人的（比如这个进程停顿太久被接手）
        const original = log.getMockImplementation();
        log.mockImplementation((message?: unknown) => {
            if (String(message).startsWith('[Engine] Installed part')) { rmSync(state(engine, 'lock'), { recursive: true }); write(engine, '.engine-parts/lock/another-process.json', taken); }
            return original?.(message);
        });
        await ensureEngineParts(['browser-engine'], { enginePath: engine });
        expect(JSON.parse(readFileSync(state(engine, 'lock/another-process.json'), 'utf8'))).toEqual(taken);
    });

    it('waits for a live owner, and gives up after the timeout', async () => {
        const engine = await managedEngine();
        write(engine, '.engine-parts/lock/another-process.json', { pid: process.pid, host: hostname(), since: Date.now() });

        // Waiting goes to stderr so stdout stays clean for --json; spy that stream.
        const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const waitingMessage = `[Engine] Waiting for another process (pid ${process.pid}) to finish installing engine parts into ${engine}`;
        // 另一个进程在等待期间装完并放开了锁（先读 index 再进锁，CI 上可能超过固定 400ms）
        const waiting = ensureEngineParts(['browser-engine'], { enginePath: engine });
        try {
            const deadline = Date.now() + 10_000;
            while (!err.mock.calls.some(call => String(call[0]) === waitingMessage)) {
                if (Date.now() > deadline) {
                    expect(err.mock.calls.map(call => String(call[0]))).toContain(waitingMessage);
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            write(engine, '.engine-parts/parts/browser-engine.json', { schemaVersion: 1, name: 'browser-engine' });
            rmSync(state(engine, 'lock'), { recursive: true });
            expect(await waiting).toEqual([]);
            expect(existsSync(join(engine, 'bin/.cache/dev-cli/web'))).toBe(false);
        } finally {
            err.mockRestore();
            rmSync(state(engine, 'lock'), { recursive: true, force: true });
            await waiting.catch(() => undefined);
        }

        write(engine, '.engine-parts/lock/another-process.json', { pid: process.pid, host: hostname(), since: Date.now() });
        process.env.COCOS_ENGINE_LOCK_TIMEOUT_MS = '1';
        // 进程号在本机有进程在用，可能已经不是拿锁的那个了（重启后进程号会重用）：不接手，但要说清楚删哪个文件
        await expect(ensureEngineParts(['source'], { enginePath: engine }))
            .rejects.toThrow(`Timed out waiting for another process (pid ${process.pid}) to finish installing engine parts into ${engine}. `
                + `Process ${process.pid} is running on this machine. If it is not the one that took the lock (a process number is used again after a restart), `
                + `delete ${state(engine, join('lock', 'another-process.json'))} and try again.`);
        expect(existsSync(state(engine, 'lock/another-process.json'))).toBe(true);
    });
});

describe('a registry served over HTTP', () => {
    let server: Server;
    let url: string;
    const requests: string[] = [];
    beforeAll(async () => {
        server = createServer((request, response) => {
            requests.push(request.url!);
            const file = join(registry, decodeURIComponent(request.url!.replace(/^\/engines\//, '')));
            if (!request.url!.startsWith('/engines/') || !existsSync(file) || !statSync(file).isFile()) { response.writeHead(404).end(); return; }
            response.writeHead(200);
            createReadStream(file).pipe(response);
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/engines`;
    });
    afterAll(async () => { await new Promise(resolve => server.close(resolve)); });

    it('installs the engine and further parts', async () => {
        process.env.COCOS_ENGINE_REGISTRY = url;
        const engine = fresh('engine');
        await prepareEngine({ explicitPath: engine });
        expect(await ensureEngineParts(['source'], { enginePath: engine })).toEqual(['build-tools', 'source']);
        expect(installed(engine)).toEqual(['build-tools', 'core', 'source']);
        expect(requests).toEqual(expect.arrayContaining(['/engines/index.json', '/engines/4.0.0/index.json', expect.stringMatching(/^\/engines\/4\.0\.0\/core-[0-9a-f]{16}\.tgz$/), expect.stringContaining(`/engines/4.0.0/build-tools-${hostKey()}-`)]));
        expect(resolveEngineSelection(root, { explicitPath: engine })).toMatchObject({ version: VERSION, revision });
    });

    it('reports what could not be fetched', async () => {
        process.env.COCOS_ENGINE_REGISTRY = `${url}-missing`;
        await expect(prepareEngine({ explicitPath: fresh('engine') })).rejects.toThrow(/Cannot read http:\/\/127\.0\.0\.1:\d+\/engines-missing\/index\.json from the engine registry: HTTP 404/);
    });
});
