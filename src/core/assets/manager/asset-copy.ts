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
import { allocateFreshCopyAlias, isValidAlias, parseAssetAliasRef, readMetaAlias } from '../../tscene/alias';
import {
    hashImportFile, importRoots, ImportTargetChangedError, installImport, inventory, validImportPath, within, type ImportInventory,
} from './import-transaction';
import { assetFragment, fragmentUuid, isAssetReference, splitAssetFragment } from '../../tscene/common';
import { parseYamlSubset, scalarText, type Range, type YValue } from '../../tscene/yaml-subset';
import { editTsceneAssets, normalizeTsceneText, remapTsceneClassIds, remapTsceneUuidValues, spliceText, textYamlAssetOccurrences } from '../../tscene/asset-paths';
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

interface JsonAssetReference {
    uuid?: string;
    path?: string;
}

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectJsonAssetReferences(value: unknown, out: JsonAssetReference[] = []): JsonAssetReference[] {
    if (Array.isArray(value)) {
        for (const item of value) collectJsonAssetReferences(item, out);
        return out;
    }
    if (!isRecord(value)) return out;
    if (isAssetReference(value)) {
        out.push({
            uuid: typeof value.__uuid__ === 'string' ? value.__uuid__ : undefined,
            path: typeof value.__path__ === 'string' ? value.__path__ : undefined,
        });
        return out;
    }
    for (const child of Object.values(value)) {
        collectJsonAssetReferences(child, out);
    }
    return out;
}

function sniffJsonPayload(bytes: Buffer): { bom: boolean; content: string; parsed: unknown } | undefined {
    // Sniff a UTF-8 BOM, ASCII whitespace, then '{' or '[' before decoding the entire payload.
    const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const start = bom ? 3 : 0;
    let i = start;
    while (bytes[i] === 32 || (bytes[i] >= 9 && bytes[i] <= 13)) ++i;
    if ((bytes[i] !== 0x7b && bytes[i] !== 0x5b) || !isUtf8(bytes)) return undefined;
    const content = bytes.toString('utf8', start);
    try {
        return { bom, content, parsed: JSON.parse(content) };
    } catch {
        return undefined;
    }
}

function remapJsonAssetPath(
    value: string,
    uuidMap: Map<string, string>,
    aliasMap: ReadonlyMap<string, string>,
    paths?: ReadonlyMap<string, string>,
    knownFiles?: ReadonlySet<string>,
): string | undefined {
    if (paths && value.startsWith('db://assets/')) {
        const { path, fragment } = splitAssetFragment(value);
        const ref = selectedPath(path, paths, knownFiles);
        if (!ref) return undefined;
        const nextPath = 'db://assets/' + ref.target + ref.suffix;
        if (fragment !== undefined) {
            const oldUuid = fragmentUuid(path, fragment);
            const nextUuid = oldUuid ? mappedUuid(oldUuid, uuidMap) : undefined;
            const nextFrag = nextUuid ? assetFragment(nextPath, nextUuid) : undefined;
            return nextFrag ? `${nextPath}#${nextFrag}` : nextPath;
        }
        return nextPath !== value ? nextPath : undefined;
    }
    if (value.startsWith('asset://')) {
        const parsed = parseAssetAliasRef(value);
        if (!parsed?.valid) return undefined;
        const mapped = aliasMap.get(parsed.alias);
        if (!mapped || mapped === parsed.alias) return undefined;
        return parsed.hasAt ? `asset://${mapped}@${parsed.subSuffix}` : `asset://${mapped}`;
    }
    if (value.startsWith('uuid://')) {
        const mapped = mappedUuid(value.slice('uuid://'.length), uuidMap);
        return mapped ? `uuid://${mapped}` : undefined;
    }
    return undefined;
}

function toAssetsRelativePath(filePath: string, assetsRoot: string): string | undefined {
    const rel = relative(assetsRoot, resolve(filePath)).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel.startsWith('..')) return undefined;
    return rel;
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
function replaceMappedJsonStrings(
    content: string,
    uuidMap: Map<string, string>,
    remapPath?: (value: string) => string | undefined,
): string | undefined {
    try {
        JSON.parse(content);
    } catch {
        return;
    }

    let lastPathKeyEnd = -1;
    // One pass prevents an overwrite mapping A -> B -> C from cascading.
    return content.replace(/"(?:[^"\\]|\\.)*"/g, (token, offset: number) => {
        const end = offset + token.length;
        const decoded = JSON.parse(token) as string;
        let next = end;
        while (next < content.length && (content[next] === ' ' || content[next] === '\t' || content[next] === '\r' || content[next] === '\n')) {
            next++;
        }
        if (content[next] === ':') {
            lastPathKeyEnd = decoded === '__path__' ? end : -1;
            const mappedKey = mappedUuid(decoded, uuidMap);
            return mappedKey === undefined ? token : JSON.stringify(mappedKey);
        }
        const isPathValue = lastPathKeyEnd >= 0 && /^\s*:\s*$/.test(content.slice(lastPathKeyEnd, offset));
        lastPathKeyEnd = -1;
        if (isPathValue && remapPath) {
            const remapped = remapPath(decoded);
            if (remapped !== undefined) return JSON.stringify(remapped);
        }
        const mapped = mappedUuid(decoded, uuidMap);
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

const FULL_HEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPRESSED_UUID_RE = /^[0-9a-zA-Z+/]{22,23}$/;

const ASSET_MAPPING_ROLES: Record<string, 'path' | 'uuid' | 'type'> = {
    __path__: 'path', url: 'path', path: 'path',
    __uuid__: 'uuid', uuid: 'uuid',
    __expectedType__: 'type', type: 'type',
};

interface TextYamlMappingUuidOccurrence {
    range: Range;
    value: string;
    flow: boolean;
    hasPath: boolean;
}

function canonicalUuid(uuid: string): string {
    const at = uuid.indexOf('@');
    const main = at < 0 ? uuid : uuid.slice(0, at);
    const suffix = at < 0 ? '' : uuid.slice(at);
    if (FULL_HEX_UUID_RE.test(main)) {
        return main.toLowerCase() + suffix;
    }
    if (COMPRESSED_UUID_RE.test(main)) {
        const expanded = utils.UUID.decompressUUID(main);
        if (FULL_HEX_UUID_RE.test(expanded)) {
            return expanded.toLowerCase() + suffix;
        }
    }
    return uuid;
}

function isValidUuidRefString(raw: string): boolean {
    const at = raw.indexOf('@');
    const main = at < 0 ? raw : raw.slice(0, at);
    if (FULL_HEX_UUID_RE.test(main)) return true;
    if (COMPRESSED_UUID_RE.test(main)) {
        return FULL_HEX_UUID_RE.test(utils.UUID.decompressUUID(main));
    }
    return false;
}

function textYamlMappingUuidOccurrences(text: string): TextYamlMappingUuidOccurrence[] | undefined {
    const parsed = parseYamlSubset(text);
    if (!parsed.ok) return undefined;
    const out: TextYamlMappingUuidOccurrence[] = [];

    const visit = (node: YValue, flow: boolean, containerAliasRange?: Range) => {
        if (node.kind === 'scalar') return;
        const isContainerAlias = text[node.range.start] === '*';
        const nextAliasRange = containerAliasRange ?? (isContainerAlias ? node.range : undefined);
        const inner = flow || text[node.range.start] === '{' || text[node.range.start] === '[';
        if (node.kind === 'seq') {
            for (const item of node.items) visit(item, inner, nextAliasRange);
            return;
        }
        if (
            node.entries.length > 0
            && node.entries.every(
                entry => Object.prototype.hasOwnProperty.call(ASSET_MAPPING_ROLES, entry.key)
                    && entry.value.kind === 'scalar'
                    && typeof entry.value.value === 'string',
            )
        ) {
            const seenRoles = new Set<string>();
            let uniqueRoles = true;
            for (const entry of node.entries) {
                const role = ASSET_MAPPING_ROLES[entry.key];
                if (seenRoles.has(role)) {
                    uniqueRoles = false;
                    break;
                }
                seenRoles.add(role);
            }
            if (uniqueRoles) {
                const uuidEntry = node.entries.find(entry => ASSET_MAPPING_ROLES[entry.key] === 'uuid');
                const pathEntry = node.entries.find(entry => ASSET_MAPPING_ROLES[entry.key] === 'path');
                const pathOk = !pathEntry || (
                    pathEntry.value.kind === 'scalar'
                    && typeof pathEntry.value.value === 'string'
                    && (pathEntry.value.value.startsWith('db://') || pathEntry.value.value.startsWith('asset://'))
                );
                if (
                    pathOk
                    && uuidEntry
                    && uuidEntry.value.kind === 'scalar'
                    && typeof uuidEntry.value.value === 'string'
                    && isValidUuidRefString(uuidEntry.value.value)
                ) {
                    const r = uuidEntry.value.range;
                    const insideAlias = nextAliasRange
                        && r.start === nextAliasRange.start
                        && r.end === nextAliasRange.end;
                    if (!insideAlias) {
                        out.push({
                            range: r,
                            value: uuidEntry.value.value,
                            flow: inner,
                            hasPath: Boolean(pathEntry),
                        });
                    }
                    return;
                }
            }
        }
        for (const entry of node.entries) {
            if (entry.key === '$raw' || entry.key === '$types') continue;
            visit(entry.value, inner, nextAliasRange);
        }
    };

    visit(parsed.value, false);
    return out;
}

function remapTsceneMappingUuids(
    text: string,
    map: (uuid: string) => string | undefined,
): { text: string; count: number } | undefined {
    const occs = textYamlMappingUuidOccurrences(text);
    if (!occs) return undefined;
    const changes: { start: number; end: number; text: string }[] = [];
    for (const occ of occs) {
        if (text[occ.range.start] === '*') continue;
        const next = map(occ.value);
        if (next === undefined || next === occ.value) continue;
        let end = occ.range.end;
        while (end > occ.range.start && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
        const formatted = scalarText(next, occ.flow);
        if (text.slice(occ.range.start, end) === formatted) continue;
        changes.push({ start: occ.range.start, end, text: formatted });
    }
    if (!changes.length) return { text, count: 0 };
    return { text: spliceText(text, changes), count: changes.length };
}

function buildCidMap(uuidMap: ReadonlyMap<string, string>): Map<string, string> {
    const cidMap = new Map<string, string>();
    for (const [from, to] of uuidMap) {
        if (from === to) continue;
        const root = !from.includes('@') && !to.includes('@');
        if (!root) continue;
        cidMap.set(from, to);
        for (const min of [false, true]) {
            const compressed = compressAssetUuid(from, min);
            const replacement = compressAssetUuid(to, min);
            if (compressed === from || compressed === replacement) continue;
            cidMap.set(compressed, replacement);
        }
    }
    return cidMap;
}

function buildJsonUuidMap(uuidMap: ReadonlyMap<string, string>): Map<string, string> {
    const jsonMap = new Map(uuidMap);
    for (const [from, to] of uuidMap) {
        if (from === to) continue;
        for (const min of [false, true]) {
            const compressed = compressAssetUuid(from, min);
            const replacement = compressAssetUuid(to, min);
            if (compressed === from || compressed === replacement) continue;
            jsonMap.set(compressed, replacement);
        }
    }
    return jsonMap;
}

function readExistingMetaAlias(assetPath: string): string | undefined {
    const metaPath = `${assetPath}.meta`;
    if (!existsSync(metaPath)) return undefined;
    try {
        return readMetaAlias(JSON.parse(readFileSync(metaPath, 'utf8')));
    } catch {
        return undefined;
    }
}

function replaceMappedTsceneContent(
    content: string,
    uuidMap: Map<string, string>,
    aliasMap: Map<string, string>,
    paths?: ReadonlyMap<string, string>,
    knownFiles?: ReadonlySet<string>,
): string | null {
    let working = content;
    let changed = false;

    if (aliasMap.size > 0 || paths) {
        const edited = editTsceneAssets(working, (assetPath, uuid) => {
            if (paths && assetPath.startsWith('db://assets/')) {
                const ref = selectedPath(assetPath, paths, knownFiles);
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
        const remapped = remapTsceneUuidValues(working, uuid => mappedUuid(uuid, uuidMap));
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
    jsonMap: Map<string, string>,
    aliasMap: Map<string, string>,
    cidMap: ReadonlyMap<string, string>,
    copyPaths?: ReadonlyMap<string, string>,
    copyKnownFiles?: ReadonlySet<string>,
    cachedTextContent?: ReadonlyMap<string, string>,
): Promise<AssetContentCopyEntry[]> {
    const entries: AssetContentCopyEntry[] = [];
    const remapCopyPath = (value: string) => remapJsonAssetPath(value, uuidMap, aliasMap, copyPaths, copyKnownFiles);
    for (const metaPath of metaPaths) {
        const assetPath = metaPath.slice(0, -'.meta'.length);
        if (!existsSync(assetPath) || (await stat(assetPath)).isDirectory()) {
            continue;
        }
        const isText = isTextSceneFile(assetPath);
        if (!isText && !JSON_ASSET_EXTENSIONS.has(extname(assetPath).toLowerCase())) {
            continue;
        }

        const cached = cachedTextContent?.get(assetPath);
        let text: string;
        if (cached !== undefined) {
            text = cached;
        } else {
            const content = await readPath(assetPath, 'utf8');
            text = typeof content === 'string' ? content : content.toString('utf8');
        }
        let rewritten: string | null | undefined;
        if (isText) {
            const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
            const body = text.slice(bom.length);
            let working = replaceMappedTsceneContent(body, uuidMap, aliasMap, copyPaths, copyKnownFiles) ?? body;
            if (uuidMap.size > 0) {
                const mappingRewritten = remapTsceneMappingUuids(working, uuid => mappedUuid(uuid, uuidMap));
                if (mappingRewritten && mappingRewritten.count > 0) {
                    working = mappingRewritten.text;
                }
            }
            if (cidMap.size > 0) {
                const cidRewritten = remapTsceneClassIds(working, cidMap);
                if (cidRewritten && cidRewritten.count > 0) {
                    working = cidRewritten.text;
                }
            }
            rewritten = working !== body ? bom + working : null;
        } else {
            rewritten = replaceMappedJsonStrings(text, jsonMap, remapCopyPath);
        }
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
    const hasCopiedAliases = metaEntries.some((entry) => {
        const a = readMetaAlias(entry.meta);
        return Boolean(a && isValidAlias(a));
    });
    const needsAliases = hasCopiedTextScenes || hasCopiedAliases;
    const assetsRoot = findAssetsRoot(target);
    const reservedAliases = needsAliases ? await collectReservedAliases(assetsRoot, { source, entries: metaEntries }) : new Set<string>();
    const reservedLower = new Set([...reservedAliases].map(alias => alias.toLowerCase()));
    const aliasMap = new Map<string, string>();

    const copyPaths = assetsRoot ? new Map<string, string>() : undefined;
    const copyKnownFiles = assetsRoot ? new Set<string>() : undefined;
    if (assetsRoot && copyPaths && copyKnownFiles) {
        for (let i = 0; i < metaPaths.length; i++) {
            const sourceAssetPath = metaPaths[i].slice(0, -'.meta'.length);
            const entryRel = metaEntries[i].relativePath;
            const rel = entryRel === null
                ? null
                : entryRel.slice(0, -'.meta'.length);
            const targetAssetPath = resolveAssetTarget(target, rel);
            const sourceRel = toAssetsRelativePath(sourceAssetPath, assetsRoot);
            const targetRel = toAssetsRelativePath(targetAssetPath, assetsRoot);
            if (!sourceRel || !targetRel) continue;
            copyPaths.set(sourceRel, targetRel);
            if (existsSync(sourceAssetPath) && !(await stat(sourceAssetPath)).isDirectory()) {
                copyKnownFiles.add(sourceRel);
            }
        }
    }

    const cachedTextContent = new Map<string, string>();
    if (needsAliases) {
        const copiedMetaAliasesLower = new Set<string>();
        for (const entry of metaEntries) {
            const alias = readMetaAlias(entry.meta);
            if (alias) copiedMetaAliasesLower.add(alias.toLowerCase());
        }
        const reserveIfExternal = (rawRef: string) => {
            if (!rawRef.startsWith('asset://')) return;
            const parsed = parseAssetAliasRef(rawRef);
            if (!parsed?.valid) return;
            const lower = parsed.alias.toLowerCase();
            if (!copiedMetaAliasesLower.has(lower)) {
                reservedLower.add(lower);
            }
        };
        for (const metaPath of metaPaths) {
            const assetPath = metaPath.slice(0, -'.meta'.length);
            if (!existsSync(assetPath) || (await stat(assetPath)).isDirectory()) continue;
            const isText = isTextSceneFile(assetPath);
            if (!isText && !JSON_ASSET_EXTENSIONS.has(extname(assetPath).toLowerCase())) continue;
            const content = await readPath(assetPath, 'utf8');
            const text = typeof content === 'string' ? content : content.toString('utf8');
            cachedTextContent.set(assetPath, text);
            const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
            if (isText) {
                for (const { value, scheme } of textYamlAssetOccurrences(body) ?? []) {
                    if (scheme === 'asset') reserveIfExternal(value);
                }
            } else {
                try {
                    const parsed = JSON.parse(body);
                    for (const ref of collectJsonAssetReferences(parsed)) {
                        if (ref.path) reserveIfExternal(ref.path);
                    }
                } catch {
                    // Ignore invalid JSON during alias pre-reservation.
                }
            }
        }
    }

    for (const entry of metaEntries) {
        collectMetaUuidMap(entry.meta, utils.UUID.generate(false), uuidMap);
    }

    const rewrittenMetas = metaEntries.map((entry) => {
        const cloned = replaceMappedUuids(entry.meta, uuidMap) as JsonRecord;
        const oldAlias = readMetaAlias(entry.meta);
        stripMetaAlias(cloned);
        const targetAssetPath = entry.relativePath === null
            ? target
            : join(target, entry.relativePath.slice(0, -'.meta'.length));
        const importer = typeof cloned.importer === 'string' ? cloned.importer : '';
        const eligibleAlias = importer !== 'directory' && importer !== 'typescript' && importer !== 'javascript';
        const existingTargetAlias = options?.overwrite && eligibleAlias ? readExistingMetaAlias(targetAssetPath) : undefined;
        if (eligibleAlias && typeof cloned.uuid === 'string') {
            if (existingTargetAlias) {
                reservedLower.add(existingTargetAlias.toLowerCase());
                setMetaAlias(cloned, existingTargetAlias);
                if (oldAlias && isValidAlias(oldAlias)) {
                    aliasMap.set(oldAlias, existingTargetAlias);
                }
            } else if (needsAliases && oldAlias && isValidAlias(oldAlias)) {
                const targetUrl = toDbAssetsUrl(targetAssetPath, assetsRoot);
                const freshAlias = allocateFreshCopyAlias(targetUrl, cloned.uuid, cand => reservedLower.has(cand.toLowerCase()));
                reservedLower.add(freshAlias.toLowerCase());
                setMetaAlias(cloned, freshAlias);
                aliasMap.set(oldAlias, freshAlias);
            }
        }
        return {
            relativePath: entry.relativePath,
            content: `${JSON.stringify(cloned, null, 2)}\n`,
        };
    });
    const jsonMap = buildJsonUuidMap(uuidMap);
    const cidMap = hasCopiedTextScenes ? buildCidMap(uuidMap) : new Map<string, string>();
    const rewrittenAssets = await collectAssetContentCopyEntries(
        source,
        metaPaths,
        uuidMap,
        jsonMap,
        aliasMap,
        cidMap,
        copyPaths,
        copyKnownFiles,
        cachedTextContent,
    );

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

function selectedPath<T>(url: string, paths: ReadonlyMap<string, T>, knownFiles?: ReadonlySet<string>) {
    const path = url.slice('db://assets/'.length);
    // A filename may itself contain '@', and sub-assets may use '@' or '/'.
    // Try the longest actual path first, stopping if an unselected known file matches.
    let source = path;
    while (source) {
        const target = paths.get(source);
        if (target !== undefined && (source === path || !knownFiles || knownFiles.has(source))) {
            return { source, target, suffix: path.slice(source.length) };
        }
        if (knownFiles?.has(source)) return undefined;
        const sep = Math.max(source.lastIndexOf('@'), source.lastIndexOf('/'));
        if (sep <= 0) break;
        source = source.slice(0, sep);
    }
}

function mappedUuid(uuid: string, map: Map<string, string>): string | undefined {
    const exact = map.get(uuid);
    if (exact) return exact;
    const rawAt = uuid.indexOf('@');
    if (rawAt > 0) {
        const rawMapped = map.get(uuid.slice(0, rawAt));
        if (rawMapped) return rawMapped + uuid.slice(rawAt);
    }
    const norm = canonicalUuid(uuid);
    if (norm !== uuid) {
        const normExact = map.get(norm);
        if (normExact) return normExact;
        const at = norm.indexOf('@');
        if (at > 0) {
            const mapped = map.get(norm.slice(0, at));
            if (mapped) return mapped + norm.slice(at);
        }
    }
    return undefined;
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
    const reservedLower = new Set([...reserved].map(alias => alias.toLowerCase()));
    const isReserved = (alias: string) => reservedLower.has(alias.toLowerCase());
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

    const sourceFiles = new Set<string>();
    for (const [path, kind] of source.entries) {
        if (kind === 'file') sourceFiles.add(path);
    }

    const selectedSourceAliasesLower = new Set<string>();
    for (const from of selected.keys()) {
        const meta = metas.get(from);
        const alias = meta ? assetAlias(from, meta, source) : undefined;
        if (alias) selectedSourceAliasesLower.add(alias.toLowerCase());
    }

    // Reserve aliases referenced by selected text scenes/prefabs and JSON asset reference objects
    // that are owned by unselected source assets (or external to the selection),
    // so fresh replacement aliases never hijack external references.
    const reserveExternalAlias = (rawRef: string) => {
        if (!rawRef.startsWith('asset://')) return;
        const parsedAlias = parseAssetAliasRef(rawRef);
        if (!parsedAlias?.valid) return;
        const owner = aliasOwners.get(parsedAlias.alias);
        if (owner && selected.has(owner)) return;
        if (!owner && selectedSourceAliasesLower.has(parsedAlias.alias.toLowerCase())) return;
        reservedLower.add(parsedAlias.alias.toLowerCase());
    };
    for (const from of selected.keys()) {
        if (source.entries.get(from) !== 'file') continue;
        const bytes = source.payloads.get(from);
        if (!bytes) continue;
        if (isTextSceneFile(from)) {
            const text = bytes.toString('utf8');
            const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
            for (const { value, scheme } of textYamlAssetOccurrences(body) ?? []) {
                if (scheme === 'asset') reserveExternalAlias(value);
            }
        } else {
            const sniffed = sniffJsonPayload(bytes);
            if (!sniffed) continue;
            for (const ref of collectJsonAssetReferences(sniffed.parsed)) {
                if (ref.path) reserveExternalAlias(ref.path);
            }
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
        const alias = readMetaAlias(previous) ?? (sourceAlias && !isReserved(sourceAlias)
            ? sourceAlias : allocateFreshCopyAlias('db://assets/' + to, uuid, isReserved));
        reservedLower.add(alias.toLowerCase());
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
        files.push({ source: from, target: to, rewritten: !bytes.equals(input) });
        writes.set(to, bytes);
    }
    function classifyPathRef(value: string, to: string, pairedUuid?: string) {
        let internal = false;
        let uncertain = false;
        let sourceOwner: string | undefined;
        let sourceUuid: string | undefined;
        let targetUuid: string | undefined;
        if (value.startsWith('asset://')) {
            const parsedAlias = parseAssetAliasRef(value);
            if (!parsedAlias?.valid) return;
            const alias = parsedAlias.alias;
            internal = aliasMap.has(alias);
            uncertain = internal && ambiguousAliases.has(alias);
            if (!internal && !ambiguousAliases.has(alias)) {
                sourceOwner = aliasOwners.get(alias);
                targetUuid = targetAliasUuids.get(alias);
            }
        } else if (value.startsWith('uuid://')) {
            const rawUuid = value.slice('uuid://'.length);
            const [rawMain] = rawUuid.split('@', 1);
            const uuid = canonicalUuid(rawUuid);
            const [main] = uuid.split('@', 1);
            internal = !!mappedUuid(rawUuid, uuidMap);
            const ambiguousUuid = ambiguous.has(rawUuid) || ambiguous.has(rawMain) || ambiguous.has(uuid) || ambiguous.has(main);
            uncertain = internal && ambiguousUuid;
            if (!internal) {
                sourceUuid = main;
                if (!ambiguousUuid) sourceOwner = owners.get(rawUuid) ?? owners.get(rawMain) ?? owners.get(uuid) ?? owners.get(main);
            }
        } else if (value.startsWith('db://assets/')) {
            const { path, fragment } = splitAssetFragment(value);
            const ref = selectedPath(path, selected, sourceFiles);
            internal = !!ref;
            if (fragment) {
                const uuid = fragmentUuid(path, fragment);
                sourceUuid = uuid?.split('@', 1)[0];
                const owner = uuid && (owners.get(uuid) ?? owners.get(uuid.split('@')[0]));
                uncertain = internal ? owner !== ref!.source || !uuid || ambiguous.has(uuid) : !!owner && selected.has(owner);
            }
            if (!internal) {
                const asset = selectedPath(path, source.entries, sourceFiles);
                if (asset?.target === 'file') sourceOwner = asset.source;
                targetUuid = sourceOwner ? targetPathUuids.get(sourceOwner.toLowerCase())
                    : selectedPath(path.toLowerCase(), targetPathUuids)?.target;
            }
        } else if (!value.startsWith('db://')) {
            return;
        }
        if (uncertain) report('AMBIGUOUS_REFERENCE', to, 'Conflicting reference ' + value);
        else if (!internal) {
            const external: AssetImportExternalRef = { target: to, ref: value };
            if (sourceOwner && !selected.has(sourceOwner) && source.entries.get(sourceOwner) === 'file') {
                external.sourceOwner = sourceOwner;
                sourceUuid ??= metas.get(sourceOwner)?.uuid;
            }
            if (!sourceUuid && pairedUuid) {
                sourceUuid = canonicalUuid(pairedUuid).split('@', 1)[0];
            }
            if (sourceUuid) external.sourceUuid = sourceUuid;
            if (targetUuid && sourceUuid && targetUuid !== sourceUuid) external.conflictingTargetUuid = targetUuid;
            externalRefs.push(external);
        }
    }

    function classifyUuidRef(rawUuid: string, to: string, hasPath: boolean) {
        if (!rawUuid || !isValidUuidRefString(rawUuid)) return;
        const [rawMain] = rawUuid.split('@', 1);
        const uuid = canonicalUuid(rawUuid);
        const [main] = uuid.split('@', 1);
        const internal = !!mappedUuid(rawUuid, uuidMap);
        const ambiguousUuid = ambiguous.has(rawUuid) || ambiguous.has(rawMain) || ambiguous.has(uuid) || ambiguous.has(main);
        if (internal && ambiguousUuid) {
            report('AMBIGUOUS_REFERENCE', to, 'Conflicting reference uuid://' + rawUuid);
        } else if (!internal && !hasPath) {
            const external: AssetImportExternalRef = { target: to, ref: 'uuid://' + rawUuid };
            const sourceOwner = !ambiguousUuid
                ? (owners.get(rawUuid) ?? owners.get(rawMain) ?? owners.get(uuid) ?? owners.get(main))
                : undefined;
            if (sourceOwner && !selected.has(sourceOwner) && source.entries.get(sourceOwner) === 'file') {
                external.sourceOwner = sourceOwner;
            }
            external.sourceUuid = main;
            externalRefs.push(external);
        }
    }

    async function rewriteText(text: string, to: string) {
        const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
        const body = text.slice(bom.length);
        const parsed = parseYamlSubset(body);
        if (!parsed.ok || parsed.value.kind !== 'map') {
            report('INVALID_TEXT', to, 'Expected a parseable text scene or prefab');
            return;
        }
        for (const { value } of textYamlAssetOccurrences(body) ?? []) {
            classifyPathRef(value, to);
        }
        for (const { value: rawUuid, hasPath } of textYamlMappingUuidOccurrences(body) ?? []) {
            classifyUuidRef(rawUuid, to, hasPath);
        }
        const expanded = parsed.anchored ? normalizeTsceneText(body)!.text : body;
        const rewritten = replaceMappedTsceneContent(expanded, uuidMap, aliasMap, selected, sourceFiles);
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
        const mappingRewritten = remapTsceneMappingUuids(afterAssets, uuid => mappedUuid(uuid, uuidMap));
        if (mappingRewritten === undefined) {
            report('INVALID_TEXT', to, 'Cannot remap asset mapping references');
            return;
        }
        const afterMapping = mappingRewritten.text;
        const cidRewritten = remapTsceneClassIds(afterMapping, cidMap);
        if (cidRewritten === undefined) {
            report('INVALID_TEXT', to, 'Cannot remap class identifiers');
            return;
        }
        return cidRewritten.text !== body ? bom + cidRewritten.text : null;
    }

    const remapJsonPath = (value: string) => remapJsonAssetPath(value, uuidMap, aliasMap, selected, sourceFiles);

    function rewritePayload(bytes: Buffer, to: string) {
        const sniffed = sniffJsonPayload(bytes);
        if (sniffed) {
            for (const ref of collectJsonAssetReferences(sniffed.parsed)) {
                const hasAssetPath = typeof ref.path === 'string'
                    && (ref.path.startsWith('asset://') || ref.path.startsWith('uuid://') || ref.path.startsWith('db://'));
                if (hasAssetPath) {
                    classifyPathRef(ref.path!, to, ref.uuid);
                }
                if (ref.uuid) {
                    classifyUuidRef(ref.uuid, to, hasAssetPath);
                }
            }
            const rewritten = replaceMappedJsonStrings(sniffed.content, jsonMap, remapJsonPath);
            if (rewritten !== undefined) return rewritten === sniffed.content ? null : (sniffed.bom ? '\uFEFF' : '') + rewritten;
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

    // Validate final alias-to-UUID ownership so no unselected external alias reference is silently hijacked.
    const plannedAliasOwners = new Map<string, { target: string; uuid: string }>();
    for (const [from, alias] of aliases) {
        const meta = metas.get(from);
        const finalUuid = meta ? uuidMap.get(meta.uuid) : undefined;
        plannedAliasOwners.set(alias, { target: selected.get(from)!, uuid: finalUuid ?? '' });
    }
    for (const ext of externalRefs) {
        if (!ext.ref.startsWith('asset://')) continue;
        const parsedAlias = parseAssetAliasRef(ext.ref);
        if (!parsedAlias?.valid) continue;
        const hijacker = plannedAliasOwners.get(parsedAlias.alias);
        if (hijacker && (!ext.sourceUuid || hijacker.uuid !== ext.sourceUuid)) {
            report(
                'AMBIGUOUS_REFERENCE',
                ext.target,
                `External alias reference ${ext.ref} would be hijacked by imported asset ${hijacker.target}`,
                hijacker.target,
            );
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
