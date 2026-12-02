import { randomBytes } from 'node:crypto';
import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
    CACHE_LRU_MAX_ENTRIES,
    CACHE_SUBDIR,
    METADATA_SCHEMA_VERSION,
} from './constants';
import {
    CLI_ROOT,
    engineBuiltinManifestPath,
    EngineSelectionInput,
    identitiesMatch,
    ResolvedEngine,
    resolveEngineIdentity,
} from './identity';
import { runIsolatedRuntimeExtraction } from './runtime/host';
import { EXPECTED_SEMANTICS_DIGEST } from './runtime/probe';
import { sha256, stableJson } from './stable-json';
import { BuiltinManifest, EngineIdentity, validateBuiltinManifest } from './types';

export interface LoadedBuiltinManifest {
    manifest: BuiltinManifest;
    source: 'bundled' | 'user-cache' | 'memory';
    filePath?: string;
    hash: string;
    semanticsMatched: boolean;
}

const inMemoryBuiltins = new Map<string, LoadedBuiltinManifest>();
const inFlightPrepares = new Map<string, Promise<LoadedBuiltinManifest>>();
const failedPrepareByIdentity = new Map<string, string>();

function computePayloadHash(manifest: Omit<BuiltinManifest, 'payloadHash'>): string {
    return sha256(stableJson({
        schemaVersion: manifest.schemaVersion,
        identity: manifest.identity,
        semanticsDigest: manifest.semanticsDigest,
        classes: manifest.classes,
    }));
}

function parseAndVerifyManifestFile(filePath: string, expectedIdentity: EngineIdentity): LoadedBuiltinManifest | undefined {
    if (!existsSync(filePath)) return undefined;
    try {
        const rawBytes = readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(rawBytes) as BuiltinManifest;
        if (!parsed || parsed.schemaVersion !== METADATA_SCHEMA_VERSION || !parsed.identity) {
            return undefined;
        }
        if (!identitiesMatch(parsed.identity, expectedIdentity)) {
            return undefined;
        }
        if (parsed.payloadHash) {
            const expectedHash = computePayloadHash({
                schemaVersion: parsed.schemaVersion,
                identity: parsed.identity,
                semanticsDigest: parsed.semanticsDigest,
                classes: parsed.classes,
            });
            if (parsed.payloadHash !== expectedHash) {
                return undefined;
            }
        }
        const manifest = validateBuiltinManifest(parsed);
        return {
            manifest,
            source: 'bundled',
            filePath,
            hash: sha256(rawBytes),
            semanticsMatched: manifest.semanticsDigest === EXPECTED_SEMANTICS_DIGEST,
        };
    } catch {
        return undefined;
    }
}

function candidateCacheDirs(): string[] {
    const dirs: string[] = [];
    if (process.env.COCOS_CACHE_DIR?.trim()) {
        dirs.push(join(process.env.COCOS_CACHE_DIR.trim(), CACHE_SUBDIR));
    }
    if (process.env.XDG_CACHE_HOME?.trim()) {
        dirs.push(join(process.env.XDG_CACHE_HOME.trim(), 'cocos', CACHE_SUBDIR));
    }
    const home = homedir();
    if (home) {
        dirs.push(join(home, '.cocos', 'cache', CACHE_SUBDIR));
    }
    dirs.push(join(tmpdir(), 'cocos-cache', CACHE_SUBDIR));
    return dirs;
}

function cacheFilenameFor(identityKey: string): string {
    return `builtin-s${METADATA_SCHEMA_VERSION}-${identityKey.slice(0, 24)}.json`;
}

function atomicWriteVerified(filePath: string, content: string, expectedIdentity: EngineIdentity): boolean {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    let fd: number | undefined;
    try {
        fd = openSync(tempPath, 'wx', 0o644);
        writeSync(fd, content, 0, 'utf8');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        try {
            renameSync(tempPath, filePath);
            return true;
        } catch (error: any) {
            if ((error?.code === 'EPERM' || error?.code === 'EEXIST') && parseAndVerifyManifestFile(filePath, expectedIdentity)) {
                return true;
            }
            throw error;
        }
    } catch {
        return false;
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd); } catch { /* ignore */ }
        }
        if (existsSync(tempPath)) {
            try { unlinkSync(tempPath); } catch { /* ignore */ }
        }
    }
}

function pruneCacheDirectory(cacheDir: string): void {
    try {
        const entries = readdirSync(cacheDir)
            .filter(name => name.startsWith('builtin-') && name.endsWith('.json'))
            .map(name => {
                const full = join(cacheDir, name);
                return { full, mtimeMs: statSync(full).mtimeMs };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const stale of entries.slice(CACHE_LRU_MAX_ENTRIES)) {
            try { unlinkSync(stale.full); } catch { /* ignore */ }
        }
    } catch {
        // Best-effort LRU cleanup.
    }
}

function serializeBuiltinManifest(manifest: Omit<BuiltinManifest, 'payloadHash'>): { json: string; withHash: BuiltinManifest } {
    const payloadHash = computePayloadHash(manifest);
    const withHash: BuiltinManifest = { ...manifest, payloadHash };
    return { json: stableJson(withHash), withHash };
}

export function loadBuiltinManifestSync(resolved: ResolvedEngine): LoadedBuiltinManifest | undefined {
    const memHit = inMemoryBuiltins.get(resolved.identityKey);
    if (memHit) return memHit;

    const bundledPath = engineBuiltinManifestPath(resolved.enginePath);
    const bundled = parseAndVerifyManifestFile(bundledPath, resolved.identity);
    if (bundled) {
        const entry: LoadedBuiltinManifest = { ...bundled, source: 'bundled' };
        inMemoryBuiltins.set(resolved.identityKey, entry);
        return entry;
    }

    const fileName = cacheFilenameFor(resolved.identityKey);
    for (const cacheDir of candidateCacheDirs()) {
        const candidatePath = join(cacheDir, fileName);
        const cached = parseAndVerifyManifestFile(candidatePath, resolved.identity);
        if (cached) {
            const entry: LoadedBuiltinManifest = { ...cached, source: 'user-cache' };
            inMemoryBuiltins.set(resolved.identityKey, entry);
            return entry;
        }
    }

    return undefined;
}

export function clearBuiltinCaches(): void {
    inMemoryBuiltins.clear();
    failedPrepareByIdentity.clear();
}

export async function prepareBuiltinManifest(
    input: EngineSelectionInput = {},
    options: { retryFailed?: boolean } = {},
): Promise<LoadedBuiltinManifest> {
    const resolved = resolveEngineIdentity(input, { hashArtifacts: true });
    const existing = loadBuiltinManifestSync(resolved);
    if (existing) return existing;

    if (!options.retryFailed && failedPrepareByIdentity.has(resolved.identityKey)) {
        throw new Error(failedPrepareByIdentity.get(resolved.identityKey)!);
    }

    const active = inFlightPrepares.get(resolved.identityKey);
    if (active) return active;

    const promise = (async (): Promise<LoadedBuiltinManifest> => {
        try {
            const extracted = await runIsolatedRuntimeExtraction(
                {
                    enginePath: resolved.enginePath,
                    toolRoot: input.toolRoot ?? CLI_ROOT,
                    builtinOnly: true,
                },
                { bypassNegativeCache: options.retryFailed },
            );

            const { json, withHash } = serializeBuiltinManifest({
                schemaVersion: METADATA_SCHEMA_VERSION,
                identity: resolved.identity,
                semanticsDigest: extracted.semanticsDigest,
                classes: extracted.builtinClasses,
            });
            validateBuiltinManifest(withHash);

            let writtenPath: string | undefined;
            const fileName = cacheFilenameFor(resolved.identityKey);
            for (const cacheDir of candidateCacheDirs()) {
                const target = join(cacheDir, fileName);
                if (atomicWriteVerified(target, json, resolved.identity)) {
                    writtenPath = target;
                    pruneCacheDirectory(cacheDir);
                    break;
                }
            }

            if (!writtenPath) {
                console.warn('[Metadata] All cache directories are unwritable; keeping builtin manifest in memory.');
            }

            const loaded: LoadedBuiltinManifest = {
                manifest: withHash,
                source: writtenPath ? 'user-cache' : 'memory',
                filePath: writtenPath,
                hash: sha256(json),
                semanticsMatched: withHash.semanticsDigest === EXPECTED_SEMANTICS_DIGEST,
            };
            inMemoryBuiltins.set(resolved.identityKey, loaded);
            failedPrepareByIdentity.delete(resolved.identityKey);
            return loaded;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failedPrepareByIdentity.set(resolved.identityKey, message);
            throw error;
        } finally {
            inFlightPrepares.delete(resolved.identityKey);
        }
    })();

    inFlightPrepares.set(resolved.identityKey, promise);
    return promise;
}

export async function generateBundledBuiltinManifest(
    input: EngineSelectionInput = {},
): Promise<{ manifest: BuiltinManifest; outputPath: string; semanticsMatched: boolean }> {
    const resolved = resolveEngineIdentity(input, { hashArtifacts: true });
    const extracted = await runIsolatedRuntimeExtraction({
        enginePath: resolved.enginePath,
        toolRoot: input.toolRoot ?? CLI_ROOT,
        builtinOnly: true,
    });

    const { json, withHash } = serializeBuiltinManifest({
        schemaVersion: METADATA_SCHEMA_VERSION,
        identity: resolved.identity,
        semanticsDigest: extracted.semanticsDigest,
        classes: extracted.builtinClasses,
    });
    validateBuiltinManifest(withHash);

    const outputPath = engineBuiltinManifestPath(resolved.enginePath);
    if (!atomicWriteVerified(outputPath, json, resolved.identity)) {
        throw new Error(`Failed to write bundled builtin manifest to ${outputPath}`);
    }

    const loaded: LoadedBuiltinManifest = {
        manifest: withHash,
        source: 'bundled',
        filePath: outputPath,
        hash: sha256(json),
        semanticsMatched: withHash.semanticsDigest === EXPECTED_SEMANTICS_DIGEST,
    };
    inMemoryBuiltins.set(resolved.identityKey, loaded);
    return { manifest: withHash, outputPath, semanticsMatched: loaded.semanticsMatched };
}
