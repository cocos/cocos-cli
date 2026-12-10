import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
    BUILTIN_MANIFEST_RELATIVE_PATH,
    ENGINE_DEV_CACHE_RELATIVE_PATH,
    EXTRACTOR_VERSION,
    METADATA_RULES_RELATIVE_PATH,
    METADATA_SCHEMA_VERSION,
    PROBE_VERSION,
} from './constants';
import { sha256, stableJson } from './stable-json';
import { EngineIdentity } from './types';

export const CLI_ROOT = resolve(__dirname, '../../..');

export interface EngineSelectionInput {
    enginePath?: string;
    projectPath?: string;
    toolRoot?: string;
}

export interface ResolvedEngine {
    enginePath: string;
    engineVersion: string;
    revision?: string;
    identity: EngineIdentity;
    identityKey: string;
}

interface DigestMemo {
    signature: string;
    digest: string;
}

const devCacheDigestMemo = new Map<string, DigestMemo>();

export function engineBuiltinManifestPath(enginePath: string): string {
    return join(enginePath, BUILTIN_MANIFEST_RELATIVE_PATH);
}

export function metadataRulesPath(toolRoot = CLI_ROOT): string {
    return join(toolRoot, METADATA_RULES_RELATIVE_PATH);
}

const IGNORED_DEV_CACHE_ENTRIES = new Set([
    '.incremental.json',
    'transform-cache',
    'web',
]);

function collectStatEntries(rootDir: string, relPrefix = ''): { rel: string; size: number; mtimeMs: number }[] {
    if (!existsSync(rootDir)) return [];
    const results: { rel: string; size: number; mtimeMs: number }[] = [];
    const stack: { dir: string; prefix: string }[] = [{ dir: rootDir, prefix: relPrefix }];
    while (stack.length > 0) {
        const current = stack.pop()!;
        let entries;
        try {
            entries = readdirSync(current.dir, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.name.endsWith('-record.json') || IGNORED_DEV_CACHE_ENTRIES.has(entry.name)) continue;
            const fullPath = join(current.dir, entry.name);
            const rel = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                stack.push({ dir: fullPath, prefix: rel });
            } else if (entry.isFile()) {
                try {
                    const stat = statSync(fullPath);
                    results.push({ rel, size: stat.size, mtimeMs: stat.mtimeMs });
                } catch {
                    continue;
                }
            }
        }
    }
    results.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    return results;
}

function readNodeBuildArtifactsDigest(devCacheDir: string): string | undefined {
    const nodeBuildPath = join(devCacheDir, 'node-build.json');
    if (!existsSync(nodeBuildPath)) return undefined;
    try {
        const parsed = JSON.parse(readFileSync(nodeBuildPath, 'utf8')) as { artifacts?: unknown };
        if (typeof parsed?.artifacts === 'string' && parsed.artifacts.trim().length > 0) {
            return sha256(`node-build:${parsed.artifacts.trim()}`);
        }
    } catch {
        // Fall through to directory digest when node-build.json is unreadable.
    }
    return undefined;
}

function computeDevCliDigest(enginePath: string, hashFileContents: boolean): string | undefined {
    const devCacheDir = join(enginePath, ENGINE_DEV_CACHE_RELATIVE_PATH);
    if (!existsSync(devCacheDir)) return undefined;

    const nodeBuildDigest = readNodeBuildArtifactsDigest(devCacheDir);
    if (nodeBuildDigest) {
        return nodeBuildDigest;
    }

    const scanRoot = existsSync(join(devCacheDir, 'editor', 'bundled'))
        ? join(devCacheDir, 'editor', 'bundled')
        : devCacheDir;
    const statEntries = collectStatEntries(scanRoot);
    if (statEntries.length === 0) return undefined;

    const statSignature = sha256(stableJson(statEntries));
    const memo = devCacheDigestMemo.get(scanRoot);
    if (memo && memo.signature === statSignature) {
        return memo.digest;
    }

    if (!hashFileContents) {
        return statSignature;
    }

    const fileDigests = statEntries.map(entry => ({
        rel: entry.rel,
        hash: sha256(readFileSync(join(scanRoot, entry.rel))),
    }));
    const digest = sha256(stableJson(fileDigests));
    devCacheDigestMemo.set(scanRoot, { signature: statSignature, digest });
    return digest;
}

function readEngineVersion(enginePath: string): string {
    const pkgPath = join(enginePath, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    if (typeof pkg.version !== 'string' || !pkg.version.trim()) {
        throw new Error(`Missing version in ${pkgPath}`);
    }
    return pkg.version.trim();
}

function readEngineSdkRevision(enginePath: string): string | undefined {
    const sdkFile = join(enginePath, 'engine-sdk.json');
    if (!existsSync(sdkFile)) return undefined;
    try {
        const meta = JSON.parse(readFileSync(sdkFile, 'utf8')) as { revision?: string };
        return typeof meta.revision === 'string' && meta.revision.trim() ? meta.revision.trim() : undefined;
    } catch {
        return undefined;
    }
}

export function resolveEngineRootPath(input: EngineSelectionInput = {}): string {
    const root = input.toolRoot ?? CLI_ROOT;
    if (input.enginePath) {
        return resolve(input.enginePath);
    }
    try {
        const { resolveEngineSelection } = require(join(root, 'workflow', 'engine-path')) as {
            resolveEngineSelection: (cliRoot: string, opts: { explicitPath?: string; projectRoot?: string }) => { path: string };
        };
        return resolveEngineSelection(root, {
            explicitPath: input.enginePath,
            projectRoot: input.projectPath,
        }).path;
    } catch {
        return resolve(root, 'packages', 'engine');
    }
}

export function resolveEngineIdentity(
    input: EngineSelectionInput = {},
    options: { hashArtifacts?: boolean } = {},
): ResolvedEngine {
    const toolRoot = input.toolRoot ?? CLI_ROOT;
    const enginePath = resolveEngineRootPath({ ...input, toolRoot });
    const engineVersion = readEngineVersion(enginePath);
    const revision = readEngineSdkRevision(enginePath);

    const buildDigest = computeDevCliDigest(enginePath, options.hashArtifacts ?? false);
    if (!buildDigest) {
        throw new Error(
            `Engine build artifacts not found under ${join(enginePath, ENGINE_DEV_CACHE_RELATIVE_PATH)}. Run "npm run compiler:engine" first.`,
        );
    }

    const rulesContent = readFileSync(metadataRulesPath(toolRoot));
    const identity: EngineIdentity = {
        schemaVersion: METADATA_SCHEMA_VERSION,
        engineVersion,
        engineBuild: revision ? sha256(`${revision}:${buildDigest}`) : buildDigest,
        extractor: sha256(`metadata-extractor:${EXTRACTOR_VERSION}`),
        rules: sha256(rulesContent),
        probeVersion: PROBE_VERSION,
    };

    return {
        enginePath,
        engineVersion,
        revision,
        identity,
        identityKey: sha256(stableJson(identity)),
    };
}

export function identitiesMatch(a: EngineIdentity, b: EngineIdentity): boolean {
    return (
        a.schemaVersion === b.schemaVersion &&
        a.engineVersion === b.engineVersion &&
        a.engineBuild === b.engineBuild &&
        a.extractor === b.extractor &&
        a.rules === b.rules &&
        a.probeVersion === b.probeVersion
    );
}
