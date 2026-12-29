import { deltaState, mergeState, type ChunkState } from '../effect-compiler/effect-build-state';
import { EventEmitter } from 'node:events';
import { fork } from 'node:child_process';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { compileRequest, createSession } from '../effect-compiler/effect-build-child';
import { WireRequest, buildInChild, disposeEffectBuildChild, ShaderCompiler } from '../effect-compiler/effect-build-process';

jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), fork: jest.fn() }));
jest.mock('../effect-compiler/shdc-lib', () => ({
    options: { throwOnWarning: true },
    chunkState: { chunks: {}, deprecations: { chunks: {}, identifiers: {} } },
    addChunk: jest.fn(),
    collectEffectBuild: jest.fn(),
    finishEffectBuild: jest.fn((_name, build) => Promise.resolve(build.effect)),
}));

const compiler: ShaderCompiler = require('../effect-compiler/shdc-lib');
const input = { projectPath: '/p', enginePath: '/e', name: 'simple', content: 'source', dir: '/p/effects', root: '/p/chunks', searchRoots: [] };
const key = 'COCOS_PERF_EFFECT_BUILD_CHILD';
const prev = process.env[key];

afterEach(() => {
    disposeEffectBuildChild();
    jest.clearAllMocks();
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    refreshPerfSwitchCache();
});

it('uses the original compiler by default', () => {
    delete process.env[key];
    refreshPerfSwitchCache();
    expect(isPerfSwitchEnabled('effectBuildChild')).toBe(false);
    process.env[key] = '1';
    refreshPerfSwitchCache();
    expect(isPerfSwitchEnabled('effectBuildChild')).toBe(true);
});

it('replaces chunk and deprecation state, resolves relative includes and preserves a thrown diagnostic', () => {
    const mock = {
        ...compiler,
        options: { ...compiler.options },
        chunkState: { chunks: { old: 'old' }, deprecations: { chunks: { obsolete: 'old' }, identifiers: {} } },
        collectEffectBuild: () => {
            expect(mock.options.getAlternativeChunkPaths('../chunks/abc')).toEqual(['abc']);
            throw 'EFX2001';
        },
    };
    const state = { chunks: { new: 'new' }, deprecations: { chunks: {}, identifiers: { item: 'deprecated' } } };
    const result = compileRequest(mock, { ...input, state, flags: compiler.options });
    expect(result).toEqual({ ok: false, additions: [], lookups: ['../chunks/abc', 'abc'], error: 'EFX2001' });
    expect(mock.chunkState).toEqual(state);
    expect(mock.options.getAlternativeChunkPaths).toBeUndefined();
});

it('serializes child requests, rejects diagnostics without fallback and links the subsequent result', async () => {
    const child = Object.assign(new EventEmitter(), {
        connected: true, kill: jest.fn(),
        send: jest.fn((request: WireRequest) => {
            queueMicrotask(() => child.emit('message', request.name === 'bad'
                ? { sequence: request.sequence, ok: false, additions: [], error: 'bad input' }
                : { sequence: request.sequence, ok: true, additions: [{ name: 'a', content: 'chunk' }], build: { effect: 'ok', jobs: [] } }));
        }),
    });
    (fork as jest.Mock).mockReturnValue(child);
    const fallback = jest.fn();
    const first = buildInChild({ ...input, name: 'bad' }, fallback);
    const next = buildInChild(input, fallback);
    await expect(first).rejects.toBe('bad input');
    await expect(next).resolves.toBe('ok');
    expect(compiler.addChunk).toHaveBeenCalledWith('a', 'chunk');
    expect(fork).toHaveBeenCalledTimes(1);
    expect(compiler.finishEffectBuild).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
});

it('retries an uncommitted job once on child exit', async () => {
    const child = Object.assign(new EventEmitter(), {
        connected: true, kill: jest.fn(),
        send: () => queueMicrotask(() => child.emit('exit', 1, null)),
    });
    (fork as jest.Mock).mockReturnValue(child);
    const fallback = jest.fn().mockResolvedValue('local');
    await expect(buildInChild(input, fallback)).resolves.toBe('local');
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(compiler.finishEffectBuild).not.toHaveBeenCalled();
});

it('selects the child while AssetDB is both started and starting; later reimports stay local', async () => {
    const assets = { Asset: class {}, forEach: jest.fn() };
    const local = jest.fn().mockRejectedValue('local error');
    const remote = jest.fn().mockRejectedValue('child error');
    jest.doMock('@cocos/asset-db', () => assets);
    jest.doMock('cc', () => ({}), { virtual: true });
    jest.doMock('cc/editor/custom-pipeline', () => ({}), { virtual: true });
    jest.doMock('../effect-compiler', () => ({ options: {}, buildEffectWithLinkPool: local }));
    jest.doMock('../effect-compiler/effect-build-process', () => ({ buildInChild: remote }));
    jest.doMock('../asset-handler/utils', () => ({}));
    jest.doMock('../asset-config', () => ({ data: { tempRoot: '/test' } }));
    jest.doMock('../../project', () => ({ path: '/project' }));
    jest.doMock('../../../global', () => ({ GlobalPaths: { enginePath: '/engine' } }));
    const asset = {
        _assetDB: { options: { target: __dirname }, flag: { starting: true, started: true } },
        parent: { source: __filename, getFilePath: () => __filename },
    };
    process.env[key] = '1';
    refreshPerfSwitchCache();
    const { EffectHandler } = require('../asset-handler/assets/effect');
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
        await expect(EffectHandler.importer.import(asset)).resolves.toBe(false);
        expect(remote).toHaveBeenCalledTimes(1);
        expect(errors).toHaveBeenCalledWith('child error');
        asset._assetDB.flag.starting = false;
        await expect(EffectHandler.importer.import(asset)).resolves.toBe(false);
        expect(local).toHaveBeenCalledTimes(1);
        expect(errors).toHaveBeenCalledWith('local error');
    } finally {
        errors.mockRestore();
    }
});

function snapshot(chunks: ChunkState['chunks']): ChunkState {
    return { chunks, deprecations: { chunks: {}, identifiers: {} } };
}

it('sends only changed keys and falls back to snapshots when keys disappear or reorder', () => {
    const base = snapshot({ a: 'A', b: 'B' });
    const next = snapshot({ a: 'new', b: 'B', c: undefined });
    next.deprecations.identifiers.x = 'deprecated';
    const patch = deltaState(base, next)!;
    expect(patch.chunks).toStrictEqual({ a: 'new', c: undefined });
    expect(mergeState(base, patch)).toStrictEqual(next);
    expect(deltaState(base, snapshot({ a: 'A' }))).toBeUndefined();
    expect(deltaState(base, snapshot({ b: 'B', a: 'A' }))).toBeUndefined();
});

it('requires a full baseline after a gap and isolates lazy chunk edits', () => {
    const session = createSession();
    const state = snapshot({ a: 'original' });
    const request = { ...input, state, flags: compiler.options, sequence: 1 };
    const mock = {
        ...compiler, options: { ...compiler.options }, chunkState: snapshot({}),
        collectEffectBuild: jest.fn(() => {
            expect(mock.chunkState.chunks.a).toBe('original');
            mock.chunkState.chunks.a = 'modified';
            throw 'bad macro';
        }),
    };
    expect(session(mock, request)).toMatchObject({ sequence: 1, error: 'bad macro' });
    expect(session(mock, { ...request, sequence: 3, baseVersion: 2 })).toEqual({ sequence: 3, resync: true });
    expect(session(mock, { ...request, sequence: 3 })).toMatchObject({ sequence: 3, error: 'bad macro' });
    expect(session(mock, { ...request, state: snapshot({}), sequence: 4, baseVersion: 3 })).toMatchObject({ error: 'bad macro' });
    expect(mock.collectEffectBuild).toHaveBeenCalledTimes(3);
    expect(state.chunks.a).toBe('original');
});

it('resends a missed snapshot, snapshots flags at enqueue and commits in sequence despite overlapping GL', async () => {
    const calls: WireRequest[] = [];
    const child = Object.assign(new EventEmitter(), {
        connected: true, kill: jest.fn(),
        send: (packet: WireRequest) => {
            calls.push(packet);
            const { sequence } = packet;
            queueMicrotask(() => child.emit('message', packet.baseVersion !== undefined
                ? { sequence, resync: true }
                : { sequence, ok: true, additions: [], build: { effect: packet.name, jobs: [] } }));
        },
    });
    (fork as jest.Mock).mockReturnValue(child);
    let release!: () => void;
    const firstLink = new Promise<string>(resolve => { release = () => resolve('first'); });
    const finish = compiler.finishEffectBuild as jest.Mock;
    finish.mockImplementationOnce(() => firstLink);
    const seen: string[] = [];
    const fallback = jest.fn();
    const first = buildInChild({ ...input, name: 'first' }, fallback).then(() => seen.push('first'));
    compiler.options.throwOnWarning = false;
    const second = buildInChild({ ...input, name: 'second' }, fallback).then(() => seen.push('second'));
    compiler.options.throwOnWarning = true;
    await new Promise(resolve => setImmediate(resolve));
    expect(finish).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([]);
    expect(calls).toHaveLength(3);
    expect(calls[1].baseVersion).toBe(calls[0].sequence);
    expect(calls[2].sequence).toBe(calls[1].sequence);
    expect(calls[2].baseVersion).toBeUndefined();
    expect(calls.map(x => x.flags.throwOnWarning)).toEqual([true, false, false]);
    release();
    await Promise.all([first, second]);
    expect(seen).toEqual(['first', 'second']);
    expect(fallback).not.toHaveBeenCalled();
});

it('cancels pending work on explicit disposal without local retries', async () => {
    const child = Object.assign(new EventEmitter(), {
        connected: true, kill: () => child.emit('exit', null, 'SIGTERM'),
        send: () => queueMicrotask(disposeEffectBuildChild),
    });
    (fork as jest.Mock).mockReturnValue(child);
    const fallback = jest.fn();
    const result = await Promise.allSettled([buildInChild(input, fallback), buildInChild(input, fallback)]);
    expect(result.map(v => v.status === 'rejected' && v.reason.message)).toEqual(['Effect build cancelled', 'Effect build cancelled']);
    expect(fallback).not.toHaveBeenCalled();
});

describe('parallel compiler lanes', () => {
    const previousWidth = process.env.COCOS_PERF_EFFECT_LANES;
    afterEach(() => {
        if (previousWidth === undefined) delete process.env.COCOS_PERF_EFFECT_LANES;
        else process.env.COCOS_PERF_EFFECT_LANES = previousWidth;
        delete compiler.chunkState.chunks.shared;
        delete compiler.chunkState.deprecations.identifiers.OLD;
        (compiler.collectEffectBuild as jest.Mock).mockReset();
        (compiler.addChunk as jest.Mock).mockReset();
    });

    function worker() {
        const emitter = new EventEmitter();
        const packets: WireRequest[] = [];
        const child = Object.assign(emitter, {
            connected: true,
            kill: () => emitter.emit('exit', null, 'SIGTERM'),
            send: (packet: WireRequest) => packets.push(packet),
            packets,
            respond: (index: number, error?: string) => {
                const { sequence, name } = packets[index];
                emitter.emit('message', {
                    sequence, ok: !error, error, additions: [{ name: 'shared', content: name }],
                    build: { effect: name, jobs: [] },
                });
            },
        });
        (fork as jest.Mock).mockReturnValueOnce(child);
        return child;
    }
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));

    it('uses distinct incremental baselines and publishes additions, GL jobs and diagnostics in submission order', async () => {
        process.env.COCOS_PERF_EFFECT_LANES = '2';
        const a = worker(), b = worker();
        const fallback = jest.fn();
        (compiler.addChunk as jest.Mock).mockImplementation((name: string, text: string) => { compiler.chunkState.chunks[name] = text; });
        const seen: unknown[] = [];
        const done = ['one', 'two', 'three', 'four'].map(name =>
            buildInChild({ ...input, name }, fallback).then(value => seen.push(value), error => seen.push(error)));
        await flush();
        expect(a.packets.map(p => p.name)).toEqual(['one']);
        expect(b.packets.map(p => p.name)).toEqual(['two']);
        b.respond(0);
        await flush();
        b.respond(1, 'EFX2001');
        await flush();
        expect(compiler.finishEffectBuild).not.toHaveBeenCalled();
        expect(compiler.addChunk).not.toHaveBeenCalled();
        a.respond(0);
        await flush();
        a.respond(1);
        await Promise.all(done);
        for (const lane of [a, b]) {
            expect(lane.packets[0].baseVersion).toBeUndefined();
            expect(lane.packets[1].baseVersion).toEqual(lane.packets[0].sequence);
        }
        expect(seen).toEqual(['one', 'two', 'three', 'EFX2001']);
        expect(compiler.chunkState.chunks.shared).toBe('one');
        expect(compiler.addChunk).toHaveBeenCalledTimes(1);
        expect((compiler.finishEffectBuild as jest.Mock).mock.calls.map(c => c[0])).toEqual(['one', 'two', 'three']);
        expect(fallback).not.toHaveBeenCalled();
    });

    it('replays a stale success when a rejected predecessor registered a deprecated identifier', async () => {
        process.env.COCOS_PERF_EFFECT_LANES = '2';
        const a = worker(), b = worker();
        (compiler.addChunk as jest.Mock).mockImplementation((name: string, text: string) => {
            compiler.chunkState.chunks[name] = text;
            compiler.chunkState.deprecations.identifiers.OLD = 'removed';
        });
        (compiler.collectEffectBuild as jest.Mock).mockImplementation(() => {
            expect(compiler.chunkState.deprecations.identifiers.OLD).toBe('removed');
            throw 'EFX2004';
        });
        const fallback = jest.fn();
        const done = Promise.allSettled([buildInChild(input, fallback), buildInChild(input, fallback)]);
        await flush();
        b.emit('message', {
            sequence: b.packets[0].sequence, ok: true, additions: [], lookups: [],
            build: { effect: 'stale', jobs: [] },
        });
        a.emit('message', {
            sequence: a.packets[0].sequence, ok: false, error: 'EFX2001', lookups: ['shared'],
            additions: [{ name: 'shared', content: '#pragma deprecate-identifier OLD removed' }],
        });
        expect(await done).toEqual([
            { status: 'rejected', reason: 'EFX2001' },
            { status: 'rejected', reason: 'EFX2004' },
        ]);
        expect(compiler.finishEffectBuild).not.toHaveBeenCalled();
        expect(compiler.collectEffectBuild).toHaveBeenCalledTimes(1);
        expect(fallback).not.toHaveBeenCalled();
    });

    it('replays an alias miss with the earlier include and discards stale additions', async () => {
        process.env.COCOS_PERF_EFFECT_LANES = '2';
        const a = worker(), b = worker();
        (compiler.addChunk as jest.Mock).mockImplementation((name: string, text: string) => {
            compiler.chunkState.chunks[name] = text;
        });
        (compiler.collectEffectBuild as jest.Mock).mockImplementation(() => {
            expect(compiler.chunkState.chunks.shared).toBe('first');
            return { effect: 'corrected', jobs: [] };
        });
        const fallback = jest.fn();
        const done = Promise.all([buildInChild({ ...input, name: 'first' }, fallback), buildInChild(input, fallback)]);
        await flush();
        b.emit('message', {
            sequence: b.packets[0].sequence, ok: false, error: 'EFX2001', lookups: ['../chunks/shared', 'shared'],
            additions: [{ name: 'stale', content: 'discard' }],
        });
        a.respond(0);
        expect(await done).toEqual(['first', 'corrected']);
        expect(compiler.chunkState.chunks.stale).toBeUndefined();
        expect(fallback).not.toHaveBeenCalled();
    });

    it('isolates transport fallback from live chunks and options changed after submission', async () => {
        process.env.COCOS_PERF_EFFECT_LANES = '2';
        const a = worker();
        const fallback = jest.fn().mockImplementation(() => {
            expect(compiler.options.throwOnWarning).toBe(true);
            expect(compiler.chunkState.chunks.shared).toBe('submitted');
            return Promise.resolve('local');
        });
        compiler.chunkState.chunks.shared = 'submitted';
        const done = buildInChild(input, fallback);
        await flush();
        compiler.options.throwOnWarning = false;
        compiler.chunkState.chunks.shared = 'external';
        try {
            a.emit('disconnect');
            expect(await done).toBe('local');
            expect(compiler.chunkState.chunks.shared).toBe('external');
            expect(compiler.options.throwOnWarning).toBe(false);
        } finally {
            compiler.options.throwOnWarning = true;
        }
    });

    it('restarts only the failed lane with a full snapshot and preserves external chunk changes', async () => {
        process.env.COCOS_PERF_EFFECT_LANES = '2';
        const a = worker(), b = worker(), restarted = worker();
        const fallback = jest.fn().mockResolvedValue('local');
        const done = ['one', 'two', 'three', 'four'].map(name => buildInChild({ ...input, name }, fallback));
        await flush();
        compiler.chunkState.chunks.shared = 'external';
        b.respond(0);
        a.emit('disconnect');
        await flush();
        expect(restarted.packets[0].baseVersion).toBeUndefined();
        expect(b.packets[1].baseVersion).toBe(b.packets[0].sequence);
        b.respond(1);
        restarted.respond(0);
        expect(await Promise.all(done)).toEqual(['local', 'two', 'three', 'four']);
        expect(fallback).toHaveBeenCalledTimes(1);
        expect(compiler.addChunk).not.toHaveBeenCalled();
    });

    it('cancels all busy and queued lanes and discards late output', async () => {
        process.env.COCOS_PERF_EFFECT_LANES = '4';
        const workers = Array.from({ length: 4 }, worker);
        const fallback = jest.fn();
        const results = Promise.allSettled(Array.from({ length: 7 }, () => buildInChild(input, fallback)));
        await flush();
        expect(fork).toHaveBeenCalledTimes(4);
        workers[3].respond(0);
        disposeEffectBuildChild();
        for (const result of await results) {
            expect(result).toMatchObject({ status: 'rejected', reason: new Error('Effect build cancelled') });
        }
        expect(compiler.addChunk).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
    });
});
