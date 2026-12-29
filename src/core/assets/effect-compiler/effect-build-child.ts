import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { BuildRequest, BuildResponse, ChunkState, ShaderCompiler, WireRequest, WireResponse } from './effect-build-process';
import { cloneState, mergeState } from './effect-build-state';

async function boot({ enginePath, projectPath }: BuildRequest): Promise<ShaderCompiler> {
    // offline-mappings uses the selected SDK's cc/editor proxy. Use the same read-only
    // initialization order as the distributed import workers, without mounting an AssetDB.
    (globalThis as unknown as { Build: boolean }).Build = true;
    const { configurationManager } = await import('../../configuration');
    await configurationManager.initialize(projectPath, { readOnly: true });
    const { selectEnginePath } = await import('../../engine/selection');
    selectEnginePath(enginePath);
    const { default: project } = await import('../../project');
    await project.open(projectPath, { readOnly: true });
    const { initEngine } = await import('../../engine');
    await initEngine(enginePath, projectPath, undefined, { readOnly: true });
    return require('./shdc-lib');
}

function replaceTable(target: ChunkState['chunks'], entries: ChunkState['chunks']): void {
    for (const key of Object.keys(target)) {
        delete target[key];
    }
    Object.assign(target, entries);
}

function installState(compiler: ShaderCompiler, state: ChunkState): void {
    replaceTable(compiler.chunkState.chunks, state.chunks);
    replaceTable(compiler.chunkState.deprecations.chunks, state.deprecations.chunks);
    replaceTable(compiler.chunkState.deprecations.identifiers, state.deprecations.identifiers);
}

// The caller on the parent must collect synchronously. Never leave request-local
// options or tables installed across an await (including a pending GL link).
export function withBuildSnapshot<T>(
    compiler: ShaderCompiler,
    request: BuildRequest,
    additions: BuildResponse['additions'],
    lookups: Set<string>,
    collect: () => T,
    predecessors?: BuildResponse['additions'],
): T {
    const { state, root, dir, searchRoots, flags } = request;
    const saved = predecessors && cloneState(compiler.chunkState);
    installState(compiler, state);
    const previous = {
        ...compiler.options,
        getAlternativeChunkPaths: compiler.options.getAlternativeChunkPaths,
        chunkSearchFn: compiler.options.chunkSearchFn,
    };
    Object.assign(compiler.options, flags);
    compiler.options.getAlternativeChunkPaths = path => {
        const alternative = relative(root, resolve(dir, path)).replace(/\\/g, '/');
        // Called on every primary miss, including hits on an in-memory alias.
        lookups.add(path);
        lookups.add(alternative);
        return [alternative];
    };
    compiler.options.chunkSearchFn = names => {
        for (const key of names) lookups.add(key);
        for (const target of searchRoots) {
            for (const key of names) {
                const file = resolve(target, 'chunks', key + '.chunk');
                if (existsSync(file)) {
                    const found = { name: key, content: readFileSync(file, 'utf8') };
                    additions.push(found);
                    return found;
                }
            }
        }
        return { name: undefined, content: undefined };
    };
    try {
        for (const chunk of predecessors ?? []) {
            if (compiler.chunkState.chunks[chunk.name] === undefined) compiler.addChunk(chunk.name, chunk.content);
        }
        return collect();
    } finally {
        Object.assign(compiler.options, previous);
        if (saved) installState(compiler, saved);
    }
}

export function compileRequest(compiler: ShaderCompiler, request: BuildRequest): BuildResponse {
    const additions: BuildResponse['additions'] = [];
    const lookups = new Set<string>();
    try {
        const build = withBuildSnapshot(compiler, request, additions, lookups,
            () => compiler.collectEffectBuild(request.name, request.content));
        return { ok: true, additions, lookups: [...lookups], build };
    } catch (error) {
        return { ok: false, additions, lookups: [...lookups], error };
    }
}

export function createSession() {
    let base: ChunkState | undefined;
    let version = 0;
    return (compiler: ShaderCompiler, request: WireRequest): WireResponse => {
        const { sequence, baseVersion } = request;
        if (baseVersion !== undefined && (!base || baseVersion !== version)) return { sequence, resync: true };
        const state = baseVersion === undefined ? request.state : mergeState(base!, request.state);
        // Do not let lazy includes added inside the compiler mutate the acknowledged baseline.
        base = state;
        version = sequence;
        return { sequence, ...compileRequest(compiler, { ...request, state }) };
    };
}

if (require.main === module && process.send) {
    let compiler: Promise<ShaderCompiler> | undefined;
    const compile = createSession();
    const diagnostic = process.env.COCOS_EFFECT_BUILD_DIAGNOSTICS === '1';
    process.on('disconnect', () => process.exit(0));
    process.on('message', async (request: WireRequest) => {
        try {
            const first = !compiler;
            const start = diagnostic ? performance.now() : 0;
            compiler ??= boot(request);
            const instance = await compiler;
            const ready = diagnostic ? performance.now() : 0;
            const response = compile(instance, request);
            if (diagnostic) {
                console.log('[effect-build-timing] ' + JSON.stringify({
                    backend: 'child-js', sequence: request.sequence,
                    bootMs: first ? ready - start : 0, compileMs: performance.now() - ready,
                    rss: process.memoryUsage().rss,
                }));
            }
            process.send!(response);
        } catch (error) {
            console.error('[effect-build-child] startup or transport error:', error);
            process.exit(1);
        }
    });
}
