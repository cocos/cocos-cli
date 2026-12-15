jest.mock('globby', () => ({ globby: jest.fn(async () => []) }));

import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { cpSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { hostname, tmpdir } from 'os';
import { dirname, isAbsolute, join, relative } from 'path';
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
        root: string; source: string; output: string; parts?: string[]; makeDefault?: boolean; publishAny?: boolean;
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
const { hostKey, lockInstance, reclaimLock } = require('../../../../workflow/engine-parts') as {
    hostKey(): string;
    lockInstance(stat: ReturnType<typeof statSync>): string;
    reclaimLock(lock: string, seen: string): Promise<boolean>;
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
    it('installs only the base part into an empty directory that was asked for', async () => {
        const engine = fresh('engine');
        mkdirSync(engine);
        await prepareEngine({ explicitPath: engine });

        expect(installed(engine)).toEqual(['core']);
        expect(JSON.parse(readFileSync(state(engine, 'engine.json'), 'utf8'))).toEqual({ schemaVersion: 1, engineVersion: VERSION, revision, registry });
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
        await prepareEngine({ projectConfig: { version: '4.0.1' } });
        expect(readdirSync(store).sort()).toEqual([VERSION, '4.0.1']);
        expect(resolveEngineSelection(root, { projectConfig: { version: '4.0.1' } })).toMatchObject({ version: '4.0.1', source: 'default' });
        expect(resolveEngineSelection(root, { projectConfig: { version: VERSION } })).toMatchObject({ version: VERSION });

        // 已经装好的不再访问下载源
        process.env.COCOS_ENGINE_REGISTRY = join(base, 'gone');
        log.mockClear();
        await prepareEngine({ projectConfig: { version: VERSION } });
        expect(logged()).toEqual([]);
    });

    it('installs into the project-configured directory when it does not exist yet', async () => {
        const project = fresh('project');
        await prepareEngine({ projectRoot: project, projectConfig: { path: 'engine' } });
        expect(installed(join(project, 'engine'))).toEqual(['core']);
        expect(existsSync(process.env.COCOS_ENGINE_STORE!)).toBe(false);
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
        write(engine, '.engine-parts/lock/owner.json', { pid: dead, host: hostname(), since: Date.now() });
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
        const install = jest.spyOn(components, 'cliInstall').mockReturnValue({ managed: true, root: base, cliVersion: '1.0.0', command: 'cocos', engineRegistry: registry });
        try {
            expect(describeEngineParts(engine).registry).toBe(registry);
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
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
        write(engine, '.engine-parts/lock/owner.json', { pid: dead, host: hostname(), since: Date.now() });
        expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
        expect(existsSync(state(engine, 'lock'))).toBe(false);
    });

    it('treats an empty or cut-short owner file as an owner nobody can read, and takes the lock after the grace period', async () => {
        process.env.COCOS_ENGINE_LOCK_GRACE_MS = '100';
        for (const content of ['', '{"pid": 12', 'null', '{"pid":"x"}']) {
            const engine = await managedEngine();
            write(engine, '.engine-parts/lock/owner.json', content);
            expect(await ensureEngineParts(['browser-engine'], { enginePath: engine })).toEqual(['browser-engine']);
            expect(existsSync(state(engine, 'lock'))).toBe(false);
        }
    });

    it('takes over only the lock instance it inspected, never one created since', async () => {
        const engine = await managedEngine();
        const lock = state(engine, 'lock');
        const dead = spawnSync(process.execPath, ['-e', '']).pid;
        write(engine, '.engine-parts/lock/owner.json', { pid: dead, host: hostname(), since: Date.now() });
        const seen = lockInstance(statSync(lock));

        // 另一个等待者先接手了：旧的锁被删掉，新的锁由活着的进程持有
        rmSync(lock, { recursive: true });
        write(engine, '.engine-parts/lock/owner.json', { pid: process.pid, host: hostname(), since: Date.now() });
        expect(await reclaimLock(lock, seen)).toBe(false);
        expect(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).pid).toBe(process.pid);
        expect(readdirSync(state(engine, '.')).filter(name => name.startsWith('lock.reclaim') || name.startsWith('lock.stale'))).toEqual([]);

        // 没人动过的废弃锁照常回收
        const abandoned = fresh('lock');
        write(abandoned, 'owner.json', { pid: dead, host: hostname(), since: Date.now() });
        expect(await reclaimLock(abandoned, lockInstance(statSync(abandoned)))).toBe(true);
        expect(existsSync(abandoned)).toBe(false);
        expect(await reclaimLock(abandoned, 'gone')).toBe(false);
    });

    it('does not remove a lock somebody else holds when it finishes', async () => {
        const engine = await managedEngine();
        const taken = { pid: process.pid, host: hostname(), since: Date.now(), token: 'someone-else' };
        // 持锁期间锁被换成了别人的（比如这个进程停顿太久被接手）
        const original = log.getMockImplementation();
        log.mockImplementation((message?: unknown) => {
            if (String(message).startsWith('[Engine] Installed part')) { rmSync(state(engine, 'lock'), { recursive: true }); write(engine, '.engine-parts/lock/owner.json', taken); }
            return original?.(message);
        });
        await ensureEngineParts(['browser-engine'], { enginePath: engine });
        expect(JSON.parse(readFileSync(state(engine, 'lock/owner.json'), 'utf8'))).toEqual(taken);
    });

    it('waits for a live owner, and gives up after the timeout', async () => {
        const engine = await managedEngine();
        write(engine, '.engine-parts/lock/owner.json', { pid: process.pid, host: hostname(), since: Date.now() });

        // Waiting goes to stderr so stdout stays clean for --json; spy that stream.
        const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const waitingMessage = `[Engine] Waiting for another process to finish installing engine parts into ${engine}`;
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

        write(engine, '.engine-parts/lock/owner.json', { pid: process.pid, host: hostname(), since: Date.now() });
        process.env.COCOS_ENGINE_LOCK_TIMEOUT_MS = '1';
        await expect(ensureEngineParts(['source'], { enginePath: engine }))
            .rejects.toThrow(`Timed out waiting for another process (pid ${process.pid}) to finish installing engine parts into ${engine}`);
        expect(existsSync(state(engine, 'lock/owner.json'))).toBe(true);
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
