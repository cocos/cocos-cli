import { randomUUID } from 'node:crypto';
import { existsSync, readdir, readFileSync, stat } from 'fs-extra';
import { isUtf8 } from 'node:buffer';
import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'path';
import { findAssetsRoot, inspectTargetTree } from './asset-tree';
export { assertTargetTreeFormat } from './asset-tree';
import type {
    AssetOperationOption, AssetImportSelection, AssetImportRemapOptions, AssetImportConflictCode,
    AssetImportConflict, AssetImportPlannedFile, AssetImportExternalRef, AssetImportApplyOptions,
    AssetImportRefreshFailure, AssetImportApplyResult, AssetImportPlanSnapshot,
} from '../@types/public';
import utils from '../../base/utils';
import { allocateFreshCopyAlias, isValidAlias, parseAssetAliasRef, readMetaAlias, readRawMetaAlias } from '../../tscene/alias';
import {
    hashImportFile, importRoots, ImportTargetChangedError, installImport, inventory, validImportPath, within, type ImportInventory,
} from './import-transaction';
import { fragmentUuid, splitAssetFragment } from '../../tscene/common';
import { parseYamlSubset } from '../../tscene/yaml-subset';
import { editTsceneAssets, normalizeTsceneText, remapTsceneClassIds, remapTsceneUuidValues, textYamlAssetOccurrences } from '../../tscene/asset-paths';
import { findConflictingSibling, isTextSceneFile, resolveFreshProjectFormatMode, sceneKindOfAny } from '../../tscene/format-registry';
import { getReservedLiveAliases } from '../asset-handler/utils/resolve-asset-references';
import assetDBManager from './asset-db';
import { copyPath, deletePath, readPath, renamePath, writePath } from './filesystem';

type JsonRecord = Record<string, unknown>;

interface MetaCopyEntry {
    relativePath: string | null;
    meta: JsonRecord;
}

interface AssetContentCopyEntry {
    relativePath: string | null;
    content: string;
}

export interface AssetCopyTransaction {
    finalize(): Promise<void>;
    rollback(): Promise<void>;
}

const JSON_ASSET_EXTENSIONS = new Set([
    '.json',
    '.scene',
    '.fire',
    '.prefab',
    '.mtl',
    '.pmtl',
    '.anim',
    '.animgraph',
    '.animgraphvari',
    '.animask',
    '.texture',
    '.cubemap',
    '.rt',
    '.gltf',
    '.pac',
    '.labelatlas',
    '.rpp',
    '.stg',
    '.flow',
]);

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectMetaUuidMap(
    meta: JsonRecord,
    nextUuid: string,
    uuidMap: Map<string, string>,
    preserved?: Map<string, string>,
    chain = '',
): void {
    if (typeof meta.uuid !== 'string' || !meta.uuid) {
        throw new Error('Asset meta is missing a valid uuid');
    }

    uuidMap.set(meta.uuid, nextUuid);

    if (!isRecord(meta.subMetas)) {
        return;
    }

    for (const [key, value] of Object.entries(meta.subMetas)) {
        if (!isRecord(value)) {
            continue;
        }
        const subId = typeof value.id === 'string' && value.id ? value.id : key;
        const child = chain + '@' + subId;
        collectMetaUuidMap(value, preserved?.get(child) ?? nextUuid + '@' + subId, uuidMap, preserved, child);
    }
}

function replaceMappedUuids(value: unknown, uuidMap: Map<string, string>): unknown {
    if (typeof value === 'string') {
        return uuidMap.get(value) ?? value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => replaceMappedUuids(item, uuidMap));
    }
    if (!isRecord(value)) {
        return value;
    }

    const result: JsonRecord = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
        const mappedKey = uuidMap.get(key) ?? key;
        result[mappedKey] = replaceMappedUuids(item, uuidMap);
    }
    return result;
}

/** Return undefined only for invalid JSON, so unchanged JSON is never scanned as opaque data. */
function replaceMappedJsonStrings(content: string, uuidMap: Map<string, string>): string | undefined {
    try {
        JSON.parse(content);
    } catch {
        return;
    }

    // One pass prevents an overwrite mapping A -> B -> C from cascading.
    return content.replace(/"(?:[^"\\]|\\.)*"/g, token => {
        const mapped = mappedUuid(JSON.parse(token), uuidMap);
        return mapped === undefined ? token : JSON.stringify(mapped);
    });
}

async function collectNestedMetaPaths(directory: string, paths: string[], skip?: string): Promise<void> {
    if (directory === skip) return;
    for (const name of await readdir(directory)) {
        const path = join(directory, name);
        const pathStat = await stat(path);
        if (pathStat.isDirectory()) {
            await collectNestedMetaPaths(path, paths, skip);
        } else if (name.endsWith('.meta')) {
            paths.push(path);
        }
    }
}

async function collectMetaCopyEntries(source: string, target: string): Promise<{ entries: MetaCopyEntry[]; paths: string[] }> {
    const metaPaths: string[] = [];
    const sourceMeta = `${source}.meta`;
    if (!existsSync(sourceMeta)) {
        await inspectTargetTree(source, target);
        throw new Error(`Cannot copy asset because its meta file does not exist: ${sourceMeta}`);
    }
    metaPaths.push(sourceMeta);

    await inspectTargetTree(source, target, metaPaths);

    const entries = await Promise.all(metaPaths.map(async (metaPath) => {
        const content = await readPath(metaPath, 'utf8');
        let meta: unknown;
        try {
            meta = JSON.parse(typeof content === 'string' ? content : content.toString('utf8'));
        } catch (error) {
            throw new Error(`Cannot copy asset because meta file is invalid: ${metaPath}`, { cause: error });
        }
        if (!isRecord(meta)) {
            throw new Error(`Cannot copy asset because meta file is invalid: ${metaPath}`);
        }

        return {
            relativePath: metaPath === sourceMeta ? null : relative(source, metaPath),
            meta,
        };
    }));
    return { entries, paths: metaPaths };
}

function stripMetaAlias(meta: JsonRecord): void {
    if ('alias' in meta) {
        delete meta.alias;
    }
    if (isRecord(meta.userData) && 'alias' in meta.userData) {
        delete meta.userData.alias;
    }
}

function setMetaAlias(meta: JsonRecord, alias: string): void {
    if (!isRecord(meta.userData)) {
        meta.userData = {};
    }
    (meta.userData as JsonRecord).alias = alias;
    if ('alias' in meta) {
        delete meta.alias;
    }
}

function sameFsPath(a: string | undefined, b: string | undefined): boolean {
    if (!a || !b) return false;
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function collectReservedAliases(assetsRoot: string | undefined, scanned?: { source: string; entries: MetaCopyEntry[] }, disk?: Iterable<JsonRecord>): Promise<Set<string>> {
    const assetsDb = assetDBManager.assetDBMap?.assets;
    const mounted = assetsDb?.options?.target;
    const mountedRoot = disk && mounted
        ? await realpath(mounted).catch(() => resolve(mounted))
        : undefined;
    const live = assetsDb?.path2asset?.size && (!disk || sameFsPath(mountedRoot, assetsRoot));
    const reserved = live ? getReservedLiveAliases(assetsDb) : new Set<string>();
    if (disk) {
        for (const meta of disk) {
            const alias = readMetaAlias(meta);
            if (alias) reserved.add(alias);
        }
        return reserved;
    }
    if (live) return reserved;
    if (!assetsRoot || !existsSync(assetsRoot)) {
        return reserved;
    }
    const metaPaths: string[] = [];
    await collectNestedMetaPaths(assetsRoot, metaPaths, scanned?.source);
    if (scanned && utils.Path.contains(assetsRoot, scanned.source)) {
        for (const entry of scanned.entries) {
            const alias = readMetaAlias(entry.meta);
            if (alias) reserved.add(alias);
        }
    }
    for (const metaPath of metaPaths) {
        try {
            const parsed = JSON.parse(readFileSync(metaPath, 'utf8'));
            const alias = readMetaAlias(parsed);
            if (alias) {
                reserved.add(alias);
            }
        } catch {
            // Ignore unreadable meta files while scanning reserved aliases.
        }
    }
    return reserved;
}

function toDbAssetsUrl(filePath: string, assetsRoot: string | undefined): string {
    if (assetsRoot) {
        const rel = relative(assetsRoot, filePath).replace(/\\/g, '/');
        if (rel && !rel.startsWith('..')) {
            return `db://assets/${rel}`;
        }
    }
    return `db://assets/${basename(filePath)}`;
}

function replaceMappedTsceneContent(
    content: string,
    uuidMap: Map<string, string>,
    aliasMap: Map<string, string>,
    paths?: Map<string, string>,
): string | null {
    let working = content;
    let changed = false;

    if (aliasMap.size > 0 || paths) {
        const edited = editTsceneAssets(working, (assetPath, uuid) => {
            if (paths && assetPath.startsWith('db://assets/')) {
                const ref = selectedPath(assetPath, paths);
                if (!ref) return;
                return { path: 'db://assets/' + ref.target + ref.suffix, uuid: uuid && mappedUuid(uuid, uuidMap) };
            }
            if (!assetPath.startsWith('asset://')) return undefined;
            const parsed = parseAssetAliasRef(assetPath);
            if (!parsed || !parsed.valid) return undefined;
            const mapped = aliasMap.get(parsed.alias);
            if (!mapped || mapped === parsed.alias) return undefined;
            return { path: parsed.hasAt ? `asset://${mapped}@${parsed.subSuffix}` : `asset://${mapped}` };
        });
        if (edited && edited.edits.length > 0) {
            working = edited.text;
            changed = true;
        }
    }

    if (uuidMap.size > 0) {
        const remapped = remapTsceneUuidValues(working, uuid => paths ? mappedUuid(uuid, uuidMap) : uuidMap.get(uuid));
        if (remapped && remapped.count > 0) {
            working = remapped.text;
            changed = true;
        }
    }

    return changed ? working : null;
}

async function collectAssetContentCopyEntries(
    source: string,
    metaPaths: string[],
    uuidMap: Map<string, string>,
    aliasMap: Map<string, string>,
): Promise<AssetContentCopyEntry[]> {
    const entries: AssetContentCopyEntry[] = [];
    for (const metaPath of metaPaths) {
        const assetPath = metaPath.slice(0, -'.meta'.length);
        if (!existsSync(assetPath) || (await stat(assetPath)).isDirectory()) {
            continue;
        }
        const isText = isTextSceneFile(assetPath);
        if (!isText && !JSON_ASSET_EXTENSIONS.has(extname(assetPath).toLowerCase())) {
            continue;
        }

        const content = await readPath(assetPath, 'utf8');
        const text = typeof content === 'string' ? content : content.toString('utf8');
        const rewritten = isText
            ? replaceMappedTsceneContent(text, uuidMap, aliasMap)
            : replaceMappedJsonStrings(text, uuidMap);
        if (rewritten == null || rewritten === text) {
            continue;
        }
        entries.push({
            relativePath: assetPath === source ? null : relative(source, assetPath),
            content: rewritten,
        });
    }
    return entries;
}

function resolveMetaTarget(root: string, relativePath: string | null): string {
    return relativePath === null ? `${root}.meta` : join(root, relativePath);
}

function resolveAssetTarget(root: string, relativePath: string | null): string {
    return relativePath === null ? root : join(root, relativePath);
}

async function removePathIfExists(path: string): Promise<void> {
    if (existsSync(path)) {
        await deletePath(path, { useTrash: false });
    }
}

async function runCleanupSteps(steps: Array<() => Promise<void>>, message: string): Promise<void> {
    const errors: unknown[] = [];
    for (const step of steps) {
        try {
            await step();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length) {
        const details = errors.map((error) => error instanceof Error ? error.message : String(error)).join('; ');
        throw new Error(`${message}: ${details}`, { cause: errors[0] });
    }
}

/**
 * Copy an asset source into a hidden staging path, install it as one transaction,
 * and rebuild UUIDs in both metadata and supported serialized asset files.
 */
export async function copyAssetSource(
    source: string,
    target: string,
    options?: AssetOperationOption,
): Promise<AssetCopyTransaction> {
    const conflictingSibling = findConflictingSibling(target);
    if (conflictingSibling && (isTextSceneFile(target) || isTextSceneFile(conflictingSibling))) {
        throw new Error(
            `[ASSET_FORMAT_COLLISION] Cannot copy to ${basename(target)} because conflicting sibling ${basename(conflictingSibling)} exists in the same directory.`,
        );
    }

    const { entries: metaEntries, paths: metaPaths } = await collectMetaCopyEntries(source, target);
    const uuidMap = new Map<string, string>();
    const hasCopiedTextScenes = metaPaths.some((metaPath) => isTextSceneFile(metaPath.slice(0, -'.meta'.length)));
    const assetsRoot = hasCopiedTextScenes ? findAssetsRoot(target) : undefined;
    const reservedAliases = hasCopiedTextScenes ? await collectReservedAliases(assetsRoot, { source, entries: metaEntries }) : new Set<string>();
    const aliasMap = new Map<string, string>();

    for (const entry of metaEntries) {
        collectMetaUuidMap(entry.meta, utils.UUID.generate(false), uuidMap);
    }

    const rewrittenMetas = metaEntries.map((entry) => {
        const cloned = replaceMappedUuids(entry.meta, uuidMap) as JsonRecord;
        const oldAlias = readMetaAlias(entry.meta);
        stripMetaAlias(cloned);
        if (hasCopiedTextScenes && oldAlias && isValidAlias(oldAlias) && typeof cloned.uuid === 'string') {
            const targetAssetPath = entry.relativePath === null
                ? target
                : join(target, entry.relativePath.slice(0, -'.meta'.length));
            const targetUrl = toDbAssetsUrl(targetAssetPath, assetsRoot);
            const importer = typeof cloned.importer === 'string' ? cloned.importer : '';
            if (importer !== 'directory' && importer !== 'typescript' && importer !== 'javascript') {
                const freshAlias = allocateFreshCopyAlias(targetUrl, cloned.uuid, reservedAliases);
                setMetaAlias(cloned, freshAlias);
                aliasMap.set(oldAlias, freshAlias);
            }
        }
        return {
            relativePath: entry.relativePath,
            content: `${JSON.stringify(cloned, null, 2)}\n`,
        };
    });
    const rewrittenAssets = await collectAssetContentCopyEntries(source, metaPaths, uuidMap, aliasMap);

    const transactionId = utils.UUID.generate(false);
    const targetDirectory = dirname(target);
    const targetName = basename(target);
    const staging = join(targetDirectory, `.${targetName}.copy-asset-${transactionId}`);
    const backup = join(targetDirectory, `.${targetName}.copy-backup-${transactionId}`);
    const targetMeta = `${target}.meta`;
    const stagingMeta = `${staging}.meta`;
    const backupMeta = `${backup}.meta`;
    const targetExists = existsSync(target);
    const targetMetaExists = existsSync(targetMeta);

    if ((targetExists || targetMetaExists) && !options?.overwrite) {
        throw new Error(`file ${target} already exists, please use overwrite option to overwrite it.`);
    }

    try {
        await copyPath(source, staging, { overwrite: false });
        for (const entry of rewrittenMetas) {
            await writePath(resolveMetaTarget(staging, entry.relativePath), entry.content);
        }
        for (const entry of rewrittenAssets) {
            await writePath(resolveAssetTarget(staging, entry.relativePath), entry.content);
        }
    } catch (error) {
        try {
            await runCleanupSteps([
                () => removePathIfExists(staging),
                () => removePathIfExists(stagingMeta),
            ], `Failed to clean staging copy ${staging} for ${target}`);
        } catch (cleanupError) {
            const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            throw new Error(`Copy asset to ${target} failed and staging cleanup also failed: ${cleanupMessage}`, { cause: error });
        }
        throw error;
    }

    let backupMoved = false;
    let backupMetaMoved = false;
    let targetInstalled = false;
    let targetMetaInstalled = false;

    const restoreFailedCommit = async (): Promise<void> => {
        await runCleanupSteps([
            async () => {
                if (targetInstalled) {
                    await removePathIfExists(target);
                }
            },
            async () => {
                if (targetMetaInstalled) {
                    await removePathIfExists(targetMeta);
                }
            },
            async () => {
                if (backupMetaMoved && existsSync(backupMeta)) {
                    await renamePath(backupMeta, targetMeta, { overwrite: true });
                }
            },
            async () => {
                if (backupMoved && existsSync(backup)) {
                    await renamePath(backup, target, { overwrite: true });
                }
            },
            () => removePathIfExists(staging),
            () => removePathIfExists(stagingMeta),
        ], `Failed to roll back copy to ${target}`);
    };

    try {
        if (targetMetaExists) {
            await renamePath(targetMeta, backupMeta, { overwrite: false });
            backupMetaMoved = true;
        }
        if (targetExists) {
            await renamePath(target, backup, { overwrite: false });
            backupMoved = true;
        }
        await renamePath(stagingMeta, targetMeta, { overwrite: false });
        targetMetaInstalled = true;
        await renamePath(staging, target, { overwrite: false });
        targetInstalled = true;
    } catch (error) {
        try {
            await restoreFailedCommit();
        } catch (rollbackError) {
            const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            throw new Error(`Copy asset to ${target} failed and rollback also failed: ${rollbackMessage}`, { cause: error });
        }
        throw error;
    }

    let active = true;
    return {
        async finalize(): Promise<void> {
            if (!active) {
                return;
            }
            await runCleanupSteps([
                () => removePathIfExists(backup),
                () => removePathIfExists(backupMeta),
            ], `Failed to clean copy backup ${backup} for ${target}`);
            active = false;
        },
        async rollback(): Promise<void> {
            if (!active) {
                return;
            }
            await runCleanupSteps([
                () => removePathIfExists(target),
                () => removePathIfExists(targetMeta),
                async () => {
                    if (backupMetaMoved && existsSync(backupMeta)) {
                        await renamePath(backupMeta, targetMeta, { overwrite: true });
                    }
                },
                async () => {
                    if (backupMoved && existsSync(backup)) {
                        await renamePath(backup, target, { overwrite: true });
                    }
                },
                () => removePathIfExists(staging),
                () => removePathIfExists(stagingMeta),
            ], `Failed to roll back copy to ${target}`);
            active = false;
        },
    };
}

export type {
    AssetImportSelection,
    AssetImportRemapOptions,
    AssetImportConflictCode,
    AssetImportConflict,
    AssetImportPlannedFile,
    AssetImportExternalRef,
    AssetImportApplyOptions,
    AssetImportRefreshFailure,
    AssetImportApplyResult,
    AssetImportPlanSnapshot,
    AssetImportPlanResult,
} from '../@types/public';

export interface AssetImportRemapPlan extends AssetImportPlanSnapshot {
    /** Rechecks plan freshness, installs remapped files + sidecars into `assetsRoot` with reverse rollback on I/O failure, and optionally refreshes AssetDB. Single-use. */
    apply(options?: AssetImportApplyOptions): Promise<AssetImportApplyResult>;
}

export type AssetImportPreflight =
    | { ok: true; plan: AssetImportRemapPlan }
    | { ok: false; conflicts: AssetImportConflict[] };

const MAX_IMPORT_PLANS = 32;
const IMPORT_PLAN_TTL_MS = 10 * 60_000;
let planEpoch = 0;
const importPlans = new Map<string, {
    apply: AssetImportRemapPlan['apply'];
    timer: ReturnType<typeof setTimeout>;
    expires: number;
}>();

function takeImportPlan(token: string) {
    const entry = importPlans.get(token);
    if (entry) {
        importPlans.delete(token);
        clearTimeout(entry.timer);
    }
    return entry;
}

export function resetAssetImportPlans(): void {
    planEpoch++;
    for (const token of importPlans.keys()) takeImportPlan(token);
}

function staleToken(): { ok: false; conflicts: AssetImportConflict[] } {
    return { ok: false, conflicts: [{
        code: 'STALE_PLAN', path: '', message: 'Import plan token is invalid, expired, or already applied',
    }] };
}

export async function applyAssetImportRemap(planToken: string, options?: AssetImportApplyOptions): Promise<AssetImportApplyResult> {
    // Consume before any asynchronous work, even when validation or installation fails.
    const entry = takeImportPlan(planToken);
    if (!entry || Date.now() >= entry.expires) return staleToken();
    return entry.apply(options);
}

function registerImportPlan(apply: AssetImportRemapPlan['apply']): string {
    if (importPlans.size >= MAX_IMPORT_PLANS) takeImportPlan(importPlans.keys().next().value!);
    const token = randomUUID();
    const timer = setTimeout(() => takeImportPlan(token), IMPORT_PLAN_TTL_MS);
    timer.unref?.();
    importPlans.set(token, { apply, timer, expires: Date.now() + IMPORT_PLAN_TTL_MS });
    return token;
}

function selectedPath<T>(url: string, paths: ReadonlyMap<string, T>) {
    const path = url.slice('db://assets/'.length);
    // A filename may itself contain '@'. Try the longest actual path first.
    let source = path;
    while (source) {
        const target = paths.get(source);
        if (target) return { source, target, suffix: path.slice(source.length) };
        const at = source.lastIndexOf('@');
        if (at < 0) break;
        source = source.slice(0, at);
    }
}

function mappedUuid(uuid: string, map: Map<string, string>): string | undefined {
    const exact = map.get(uuid);
    if (exact) return exact;
    const at = uuid.indexOf('@');
    if (at < 0) return;
    const mapped = map.get(uuid.slice(0, at));
    return mapped && mapped + uuid.slice(at);
}

function compressAssetUuid(uuid: string, min: boolean): string {
    const [main] = uuid.split('@', 1);
    return utils.UUID.compressUUID(main, min) + uuid.slice(main.length);
}

function importProjectPath(assetsRoot: string, dst: string) {
    const logical = resolve(assetsRoot);
    const parent = dirname(logical);
    const project = basename(logical).toLowerCase() === 'assets'
        && ['settings', 'package.json', 'cocos.config.json'].some(name => existsSync(join(parent, name)));
    return project ? parent : dirname(dst);
}

type ImportMeta = JsonRecord & { uuid: string };
type ReportConflict = (code: AssetImportConflictCode, path: string, message: string, relatedPath?: string) => void;

function readImportMetas(tree: ImportInventory, required: Set<string>, report: ReportConflict) {
    const metas = new Map<string, ImportMeta>();
    for (const [path, data] of tree.payloads) {
        if (!path.endsWith('.meta')) continue;
        const asset = path.slice(0, -5);
        try {
            const meta = JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
            if (!isRecord(meta) || typeof meta.uuid !== 'string' || !meta.uuid.trim() || /[\s@]/.test(meta.uuid)) {
                throw new Error('Expected a main asset UUID');
            }
            metas.set(asset, meta as ImportMeta);
        } catch (error) {
            if (required.has(asset)) report('INVALID_META', path, String(error));
        }
    }
    return metas;
}

/** Match sub-assets by importer id chain, even if the serialized UUID uses another suffix. */
function identities(meta: JsonRecord, path: string, report?: ReportConflict) {
    const result = new Map<string, string>();
    function visit(node: unknown, chain: string) {
        if (!isRecord(node) || typeof node.uuid !== 'string' || !node.uuid.trim() || result.has(chain)) {
            report?.('INVALID_META', path, 'Invalid or repeated sub-asset chain ' + chain);
            return;
        }
        result.set(chain, node.uuid);
        if (node.subMetas === undefined) return;
        if (!isRecord(node.subMetas)) {
            report?.('INVALID_META', path, 'Expected a subMetas object');
            return;
        }
        for (const [key, child] of Object.entries(node.subMetas)) {
            const id = isRecord(child) && typeof child.id === 'string' && child.id || key;
            visit(child, chain + '@' + id);
        }
    }
    visit(meta, '');
    return result;
}

function category(path: string, meta?: JsonRecord) {
    if (/\.[jt]s$/i.test(path) || meta?.importer === 'typescript' || meta?.importer === 'javascript') return 'script';
    return sceneKindOfAny(path) ?? 'asset';
}

function assetAlias(path: string, meta: ImportMeta, tree: ImportInventory) {
    if (tree.entries.get(path) !== 'file' || meta.importer === 'directory' || category(path, meta) === 'script') return;
    return readMetaAlias(meta);
}

function sceneStem(path: string) {
    const kind = sceneKindOfAny(path);
    return kind && kind + ':' + path.slice(0, -extname(path).length).toLowerCase();
}

function checkImportTargets(
    selected: Map<string, string>, source: ImportInventory, target: ImportInventory,
    overwrite: boolean, report: ReportConflict,
): Set<string> {
    const directories = new Map<string, string>();
    const occupied = new Map<string, string>();
    const stems = new Map<string, string>();
    for (const [path, kind] of target.entries) {
        occupied.set(path.toLowerCase(), path);
        const stem = sceneStem(path);
        if (stem && kind === 'file') stems.set(stem, path);
    }
    const planned = new Map<string, string>();
    for (const [from, to] of selected) {
        const directory = source.entries.get(from) === 'directory';
        for (let parent = directory ? to : dirname(to); parent !== '.'; parent = dirname(parent)) {
            const folded = parent.toLowerCase();
            const previous = directories.get(folded);
            if (previous && previous !== parent) {
                report('TARGET_COLLISION', parent, 'Case-folded directory collision', previous);
            } else if (!previous) {
                if (planned.has(folded)) report('TARGET_COLLISION', parent, 'Directory conflicts with a planned file', planned.get(folded));
                directories.set(folded, parent);
            }
            if (parent === to) continue;
            const existing = occupied.get(folded);
            if (existing && (existing !== parent || target.entries.get(existing) !== 'directory')) {
                report(target.entries.get(existing) === 'link' ? 'INVALID_PATH' : 'TARGET_COLLISION', to, 'Invalid parent directory', existing);
            }
        }
        const key = to.toLowerCase();
        const existing = occupied.get(key);
        const sidecar = occupied.get(key + '.meta');
        const kind = existing && target.entries.get(existing);
        if (kind === 'link' || (sidecar && target.entries.get(sidecar) !== 'file')) {
            report('INVALID_PATH', to, 'Cannot install over a link or invalid sidecar');
        } else if ((existing || sidecar) && !overwrite) {
            report('TARGET_EXISTS', to, 'Destination or sidecar already exists');
        } else if ((existing && (existing !== to || (kind === 'directory') !== directory))
            || (sidecar && (!existing || sidecar !== to + '.meta'))) {
            report('TARGET_COLLISION', to, 'Incompatible destination');
        } else if (existing && !directory && !sidecar) {
            report('INVALID_META', to, 'Overwrite requires a destination sidecar');
        }
        if (planned.has(key)) report('TARGET_COLLISION', to, 'Case-folded destination collision', planned.get(key));
        else if (!directory && directories.has(key)) report('TARGET_COLLISION', to, 'File conflicts with a planned directory', directories.get(key));
        planned.set(key, to);
        const stem = !directory && sceneStem(to);
        if (stem) {
            const sibling = stems.get(stem);
            if (sibling && sibling !== to) report('TARGET_COLLISION', to, 'Conflicting scene or prefab format', sibling);
            stems.set(stem, to);
        }
    }
    return new Set(directories.values());
}

// Ancestors provide directory identity only. Adding them to selections would also import siblings.
function parentSidecars(
    selections: AssetImportSelection[], source: ImportInventory, target: ImportInventory,
    metas: Map<string, ImportMeta>, targetMetas: Map<string, ImportMeta>, reserved: Set<string>, report: ReportConflict,
) {
    const writes = new Map<string, string>();
    const parents = new Map<string, string>();
    const occupied = new Map([...target.entries.keys()].map(path => [path.toLowerCase(), path]));
    const uuids = new Map<string, Set<string>>();
    const aliases = new Map<string, Set<string>>();
    function recordOwner(index: Map<string, Set<string>>, identity: string, path: string) {
        const owners = index.get(identity);
        if (owners) owners.add(path);
        else index.set(identity, new Set([path]));
    }
    for (const [path, meta] of targetMetas) {
        for (const uuid of identities(meta, path).values()) recordOwner(uuids, uuid, path);
        const alias = readMetaAlias(meta);
        if (alias) recordOwner(aliases, alias, path);
    }
    for (const item of selections) {
        let from = item.source;
        let to = item.target;
        while (from.includes('/') && to.includes('/')) {
            from = dirname(from);
            to = dirname(to);
            const sidecar = to + '.meta';
            const existing = occupied.get(sidecar.toLowerCase());
            const old = targetMetas.get(to);
            if (existing && (existing !== sidecar || target.entries.get(to) !== 'directory' || !old
                || old.importer !== 'directory' || identities(old, sidecar, report).size !== 1)) {
                report('INVALID_META', sidecar, 'Expected a directory with a valid directory importer', existing);
                continue;
            }
            const input = from + '.meta';
            if (!source.entries.has(input)) continue;
            const previous = parents.get(to);
            if (previous && previous !== from) {
                report('TARGET_COLLISION', sidecar, 'Different source parents map to one directory', previous);
            }
            if (previous) continue;
            parents.set(to, from);
            const meta = metas.get(from);
            if (!meta || meta.importer !== 'directory' || identities(meta, input, report).size !== 1) {
                report('INVALID_META', input, 'Expected directory importer without sub-assets');
                continue;
            }
            if (old && old.uuid !== meta.uuid) {
                report('DUPLICATE_UUID', sidecar, 'Incompatible directory UUID ' + meta.uuid, input);
            }
            for (const owner of uuids.get(meta.uuid) ?? []) {
                if (owner !== to) report('DUPLICATE_UUID', sidecar, 'Repeated directory UUID ' + meta.uuid, owner);
            }
            recordOwner(uuids, meta.uuid, to);
            const alias = readMetaAlias(meta);
            if ((readRawMetaAlias(meta).present && !alias) || (alias && reserved.has(alias) && !aliases.has(alias))
                || (old && (readMetaAlias(old) !== alias || (readRawMetaAlias(old).present && !alias)))) {
                report('DUPLICATE_ALIAS', sidecar, 'Invalid or conflicting directory alias', input);
            }
            if (alias) {
                for (const owner of aliases.get(alias) ?? []) {
                    if (owner !== to) report('DUPLICATE_ALIAS', sidecar, 'Repeated directory alias ' + alias, owner);
                }
                recordOwner(aliases, alias, to);
                reserved.add(alias);
            }
            if (!existing) writes.set(input, sidecar);
        }
    }
    return writes;
}

export async function planAssetImportRemap(options: AssetImportRemapOptions): Promise<AssetImportPreflight> {
    const epoch = planEpoch;
    const conflicts: AssetImportConflict[] = [];
    const report: ReportConflict = (code, path, message, relatedPath) => {
        conflicts.push({ code, path, message, ...(relatedPath ? { relatedPath } : {}) });
    };
    const { sourceRoot, assetsRoot, overwrite = false, checkProjectFormat = false } = options;
    const selections: AssetImportSelection[] = [];
    for (const { source, target } of options.selections) {
        if (!validImportPath(source) || !validImportPath(target)) {
            report('INVALID_PATH', validImportPath(source) ? target : source, 'Expected a normalized relative asset path');
            continue;
        }
        const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
        const previous = selections.find(s => overlaps(s.source, source) || overlaps(s.target.toLowerCase(), target.toLowerCase()));
        if (previous) report('OVERLAPPING_SELECTION', source, 'Selections overlap', previous.source);
        else selections.push({ source, target });
    }
    if (!options.selections.length) report('INVALID_PATH', '', 'Select at least one asset');

    async function snapshot() {
        const [src, dst] = await importRoots(sourceRoot, assetsRoot);
        const source = await inventory(src, selections.map(s => s.source));
        // Occupancy and sidecars determine target identity. Do not load existing project payloads on a merge.
        const target = await inventory(dst, []);
        const targetMetas = readImportMetas(target, new Set(), report);
        const reserved = await collectReservedAliases(dst, undefined, targetMetas.values());
        const formatMode = checkProjectFormat === true ? resolveFreshProjectFormatMode(importProjectPath(assetsRoot, dst)) : undefined;
        const stamp = JSON.stringify([src, dst, source.digest, target.digest, [...reserved].sort(), formatMode]);
        return { source, target, dst, reserved, stamp, targetMetas, formatMode };
    }
    let initial;
    try {
        initial = await snapshot();
    } catch (error) {
        report('INVALID_PATH', sourceRoot, String(error));
        return { ok: false, conflicts };
    }
    const { source, target, dst, targetMetas, reserved, stamp, formatMode } = initial;
    const selected = new Map<string, string>();
    for (const item of selections) {
        if (!source.entries.has(item.source)) report('INVALID_PATH', item.source, 'Missing source');
        for (const [path, kind] of source.entries) {
            if (!within(path, item.source) && path !== item.source + '.meta') continue;
            if (kind === 'link') report('INVALID_PATH', path, 'Links and special files cannot be imported');
            else if (path.endsWith('.meta')) {
                if (kind !== 'file' || !source.entries.has(path.slice(0, -5))) report('INVALID_META', path, 'Orphan or invalid sidecar');
            } else {
                const to = item.target + path.slice(item.source.length);
                if (!validImportPath(to)) report('INVALID_PATH', path, 'Invalid member path');
                else selected.set(path, to);
            }
        }
    }
    const directories = checkImportTargets(selected, source, target, overwrite, report);
    const metas = readImportMetas(source, new Set(selected.keys()), report);
    const parents = options.includeParentDirectoryMeta === true
        ? parentSidecars(selections, source, target, metas, targetMetas, reserved, report)
        : new Map<string, string>();
    const uuidMap = new Map<string, string>();
    const aliasMap = new Map<string, string>();
    const aliases = new Map<string, string>();
    const used = new Set<string>();
    const owners = new Map<string, string>();
    const aliasOwners = new Map<string, string>();
    const ambiguous = new Set<string>();
    const ambiguousAliases = new Set<string>();
    const targetAliasUuids = new Map<string, string>();
    const targetPathUuids = new Map<string, string>();
    for (const [path, meta] of targetMetas) {
        for (const uuid of identities(meta, path).values()) used.add(uuid);
        if (target.entries.get(path) === 'file') targetPathUuids.set(path.toLowerCase(), meta.uuid);
        const alias = assetAlias(path, meta, target);
        if (alias) targetAliasUuids.set(alias, meta.uuid);
    }
    for (const [path, meta] of metas) {
        const alias = assetAlias(path, meta, source);
        if (alias) {
            const old = aliasOwners.get(alias);
            if (old) {
                ambiguousAliases.add(alias);
                if (selected.has(path) && selected.has(old)) report('DUPLICATE_ALIAS', path, 'Repeated alias ' + alias, old);
            }
            if (!old || selected.has(path)) aliasOwners.set(alias, path);
        }
        for (const uuid of identities(meta, path, selected.has(path) ? report : undefined).values()) {
            used.add(uuid);
            const old = owners.get(uuid);
            if (old) {
                ambiguous.add(uuid);
                if (selected.has(path) && selected.has(old)) report('DUPLICATE_UUID', path, 'Repeated UUID ' + uuid, old);
            }
            if (!old || selected.has(path)) owners.set(uuid, path);
        }
    }

    // Allocate every identity before interpreting any payload, including cyclic references.
    for (const [from, to] of selected) {
        const meta = metas.get(from);
        const previous = overwrite ? targetMetas.get(to) : undefined;
        const directory = source.entries.get(from) === 'directory';
        const fromSceneKind = !directory ? sceneKindOfAny(from) : undefined;
        const toSceneKind = !directory ? sceneKindOfAny(to) : undefined;
        const formatMismatch = !directory && Boolean(fromSceneKind || toSceneKind)
            && (fromSceneKind !== toSceneKind || isTextSceneFile(from) !== isTextSceneFile(to));
        if (formatMismatch) {
            report('TARGET_COLLISION', to, 'Incompatible scene or prefab format', from);
        }
        if (formatMode && toSceneKind && isTextSceneFile(to) !== (formatMode === 'text')) {
            report('FORMAT_MISMATCH', to, `${to} is incompatible with project sceneFormat=${formatMode}`, from);
        }
        if (overwrite && target.entries.has(to)) {
            if (!directory && !meta) report('INVALID_META', from + '.meta', 'Overwrite of an existing asset requires source metadata');
            if (target.entries.has(to + '.meta') && !previous) report('INVALID_META', to + '.meta', 'Invalid destination metadata');
            if (!directory && !formatMismatch) {
                const kind = category(to, previous);
                const srcImp = meta?.importer;
                const dstImp = previous?.importer;
                if (category(from, meta) !== kind) {
                    report('TARGET_COLLISION', to, 'Incompatible asset category');
                } else if (kind === 'asset' && typeof srcImp === 'string' && srcImp && srcImp !== '*'
                    && typeof dstImp === 'string' && dstImp && dstImp !== '*' && srcImp !== dstImp) {
                    report('TARGET_COLLISION', to, `Incompatible asset importer (${dstImp} -> ${srcImp})`, from);
                }
            }
        }
        if (!meta) continue;
        const oldIds = previous && identities(previous, to, report);
        if (oldIds) {
            const incoming = identities(meta, from);
            for (const chain of oldIds.keys()) {
                if (!incoming.has(chain)) report('TARGET_COLLISION', to, 'Overwrite would drop sub-asset ' + chain);
            }
        }
        let uuid = previous?.uuid;
        if (!uuid) {
            do { uuid = utils.UUID.generate(false); } while (used.has(uuid));
            used.add(uuid);
        }
        try {
            collectMetaUuidMap(meta, uuid, uuidMap, oldIds);
        } catch (error) {
            report('INVALID_META', from + '.meta', String(error));
        }
        if (directory || meta.importer === 'directory' || category(from, meta) === 'script') continue;
        const sourceAlias = readMetaAlias(meta);
        const alias = readMetaAlias(previous) ?? (sourceAlias && !reserved.has(sourceAlias)
            ? sourceAlias : allocateFreshCopyAlias('db://assets/' + to, uuid, reserved));
        reserved.add(alias);
        aliases.set(from, alias);
        if (sourceAlias) aliasMap.set(sourceAlias, alias);
    }

    const cidMap = new Map<string, string>();
    const jsonMap = new Map(uuidMap);
    for (const [from, to] of uuidMap) {
        if (from === to) continue;
        const root = !from.includes('@') && !to.includes('@');
        if (root) cidMap.set(from, to);
        for (const min of [false, true]) {
            const compressed = compressAssetUuid(from, min);
            const replacement = compressAssetUuid(to, min);
            if (compressed === from || compressed === replacement) continue;
            jsonMap.set(compressed, replacement);
            if (root) cidMap.set(compressed, replacement);
        }
    }
    const externalRefs: AssetImportExternalRef[] = [];
    const unremappedRefs: { target: string; ref: string }[] = [];
    const files: AssetImportPlannedFile[] = [];
    const writes = new Map<string, Buffer>();
    function add(from: string, to: string, body?: string | null) {
        const input = source.payloads.get(from)!;
        const bytes = body == null ? input : Buffer.from(body);
        const operation = target.entries.has(to) ? 'overwrite' : 'create';
        files.push({ source: from, target: to, operation, rewritten: !bytes.equals(input) });
        writes.set(to, bytes);
    }
    for (const [from, to] of parents) add(from, to);
    async function rewriteText(text: string, to: string) {
        const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
        const body = text.slice(bom.length);
        const parsed = parseYamlSubset(body);
        if (!parsed.ok || parsed.value.kind !== 'map') {
            report('INVALID_TEXT', to, 'Expected a parseable text scene or prefab');
            return;
        }
        for (const { value, scheme } of textYamlAssetOccurrences(body) ?? []) {
            let internal = false;
            let uncertain = false;
            let sourceOwner: string | undefined;
            let sourceUuid: string | undefined;
            let targetUuid: string | undefined;
            if (scheme === 'asset') {
                const alias = parseAssetAliasRef(value)!.alias;
                internal = aliasMap.has(alias);
                uncertain = ambiguousAliases.has(alias);
                if (!internal && !uncertain) {
                    sourceOwner = aliasOwners.get(alias);
                    targetUuid = targetAliasUuids.get(alias);
                }
            } else if (scheme === 'uuid') {
                const uuid = value.slice('uuid://'.length);
                const [main] = uuid.split('@', 1);
                internal = !!mappedUuid(uuid, uuidMap);
                const ambiguousUuid = ambiguous.has(uuid) || ambiguous.has(main);
                uncertain = internal && ambiguousUuid;
                if (!internal) {
                    sourceUuid = main;
                    if (!ambiguousUuid) sourceOwner = owners.get(uuid) ?? owners.get(main);
                }
            } else if (value.startsWith('db://assets/')) {
                const { path, fragment } = splitAssetFragment(value);
                const ref = selectedPath(path, selected);
                internal = !!ref;
                if (fragment) {
                    const uuid = fragmentUuid(path, fragment);
                    sourceUuid = uuid?.split('@', 1)[0];
                    const owner = uuid && (owners.get(uuid) ?? owners.get(uuid.split('@')[0]));
                    uncertain = internal ? owner !== ref!.source || !uuid || ambiguous.has(uuid) : !!owner && selected.has(owner);
                }
                if (!internal) {
                    const asset = selectedPath(path, source.entries);
                    if (asset?.target === 'file') sourceOwner = asset.source;
                    targetUuid = sourceOwner ? targetPathUuids.get(sourceOwner.toLowerCase())
                        : selectedPath(path.toLowerCase(), targetPathUuids)?.target;
                }
            }
            if (uncertain) report('AMBIGUOUS_REFERENCE', to, 'Conflicting reference ' + value);
            else if (!internal) {
                const external: AssetImportExternalRef = { target: to, ref: value };
                if (sourceOwner && !selected.has(sourceOwner) && source.entries.get(sourceOwner) === 'file') {
                    external.sourceOwner = sourceOwner;
                    sourceUuid ??= metas.get(sourceOwner)?.uuid;
                }
                if (sourceUuid) external.sourceUuid = sourceUuid;
                if (targetUuid && sourceUuid && targetUuid !== sourceUuid) external.conflictingTargetUuid = targetUuid;
                externalRefs.push(external);
            }
        }
        const expanded = parsed.anchored ? normalizeTsceneText(body)!.text : body;
        const rewritten = replaceMappedTsceneContent(expanded, uuidMap, aliasMap, selected);
        let afterAssets = rewritten ?? body;
        if (rewritten !== null && parsed.anchored) {
            // Project changed asset scalars before editing class identifiers at the original YAML sites.
            const { projectAnchoredAssetScalarEdits } = await import('../../tscene/validation/surgical-fix');
            const projected = projectAnchoredAssetScalarEdits(body, expanded, rewritten);
            if (projected === undefined) {
                report('INVALID_TEXT', to, 'Cannot preserve anchored references');
                return;
            }
            afterAssets = projected;
        }
        const cidRewritten = remapTsceneClassIds(afterAssets, cidMap);
        if (cidRewritten === undefined) {
            report('INVALID_TEXT', to, 'Cannot remap class identifiers');
            return;
        }
        return afterAssets !== body || cidRewritten.count > 0 ? bom + cidRewritten.text : null;
    }

    function rewritePayload(bytes: Buffer, to: string) {
        // Sniff a UTF-8 BOM, ASCII whitespace, then '{' or '[' before decoding the entire payload.
        const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
        const start = bom ? 3 : 0;
        let i = start;
        while (bytes[i] === 32 || (bytes[i] >= 9 && bytes[i] <= 13)) ++i;
        if ((bytes[i] === 0x7b || bytes[i] === 0x5b) && isUtf8(bytes)) {
            const content = bytes.toString('utf8', start);
            const rewritten = replaceMappedJsonStrings(content, jsonMap);
            if (rewritten !== undefined) return rewritten === content ? null : (bom ? '\uFEFF' : '') + rewritten;
        }
        const uuidPattern = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:@[\w.-]+)*/gi;
        for (const [ref] of bytes.toString('latin1').matchAll(uuidPattern)) {
            if (mappedUuid(ref, uuidMap)) unremappedRefs.push({ target: to, ref });
        }
        return null;
    }

    for (const [from, to] of selected) {
        const meta = metas.get(from);
        if (meta) {
            const output = replaceMappedUuids(meta, uuidMap) as JsonRecord;
            stripMetaAlias(output);
            const alias = aliases.get(from);
            if (alias) setMetaAlias(output, alias);
            add(from + '.meta', to + '.meta', JSON.stringify(output, null, 2) + '\n');
        }
        if (source.entries.get(from) === 'file') {
            const bytes = source.payloads.get(from)!;
            const body = isTextSceneFile(from) ? await rewriteText(bytes.toString('utf8'), to) : rewritePayload(bytes, to);
            add(from, to, body);
        }
    }
    if (conflicts.length) return { ok: false, conflicts };

    // Only stream files this plan will replace, including their destination sidecars.
    const overwrittenFiles = [...writes.keys()].filter(path => target.entries.get(path) === 'file').sort();
    const expectedDigests = new Map<string, string>();
    for (const path of overwrittenFiles) {
        try {
            expectedDigests.set(path, await hashImportFile(join(dst, path)));
        } catch (error) {
            return { ok: false, conflicts: [{ code: 'INVALID_PATH', path, message: 'Cannot read destination: ' + String(error) }] };
        }
    }

    if (epoch !== planEpoch) return staleToken();
    const stale = (): AssetImportApplyResult => ({
        ok: false, conflicts: [{ code: 'STALE_PLAN', path: assetsRoot, message: 'Import plan expired or already applied' }],
    });
    async function isMountedTarget(): Promise<string | undefined> {
        if (!assetDBManager.ready) return;
        const mounted = assetDBManager.assetDBInfo?.assets?.target;
        if (mounted && sameFsPath(await realpath(mounted).catch(() => resolve(mounted)), dst)) return mounted;
    }

    const verifyAndInstall = async (): Promise<AssetImportApplyResult | null> => {
        try {
            if ((await snapshot()).stamp !== stamp) return stale();
            for (const [path, digest] of expectedDigests) {
                if ((await hashImportFile(join(dst, path))) !== digest) return stale();
            }
        } catch {
            return stale();
        }
        if (epoch !== planEpoch) return staleToken();
        try {
            await installImport(dst, directories, writes, target.entries, expectedDigests);
        } catch (error) {
            if (error instanceof ImportTargetChangedError) return stale();
            throw error;
        }
        return null;
    };
    const planToken = registerImportPlan(async applyOptions => {
        const aborted = await isMountedTarget()
            ? await assetDBManager.runExclusive(verifyAndInstall)
            : await verifyAndInstall();
        if (aborted) return aborted;

        // Files are committed. Even a failure loading AssetDB must preserve the receipt.
        const writtenFiles = [...writes.keys()];
        if (!applyOptions?.refresh) return { ok: true, writtenFiles, refreshed: false };
        const refreshFailures: AssetImportRefreshFailure[] = [];
        let attempted = false;
        try {
            const mounted = await isMountedTarget();
            if (mounted) {
                attempted = true;
                const { default: assetManager } = await import('./asset');
                for (const { target } of selections) {
                    const path = join(resolve(mounted), target);
                    try {
                        await assetManager.refreshAsset(path);
                    } catch (error) {
                        refreshFailures.push({ target, path, message: error instanceof Error ? error.message : String(error) });
                    }
                }
            }
        } catch (error) {
            attempted = true;
            const message = error instanceof Error ? error.message : String(error);
            for (const { target } of selections) {
                if (!refreshFailures.some(failure => failure.target === target)) {
                    refreshFailures.push({ target, path: join(dst, target), message });
                }
            }
        }
        return refreshFailures.length
            ? { ok: true, writtenFiles, refreshed: false, refreshFailures }
            : { ok: true, writtenFiles, refreshed: attempted };
    });
    return { ok: true, plan: {
        uuidMap: Object.freeze(Object.fromEntries(uuidMap)),
        aliasMap: Object.freeze(Object.fromEntries(aliasMap)),
        files, externalRefs, unremappedRefs,
        planToken,
        // A retained snapshot must never keep staged buffers alive after eviction or consumption.
        apply: applyAssetImportRemap.bind(null, planToken),
    } };
}
