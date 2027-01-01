/**
 * 资源操作类，会调用 assetManager/assetDB/assetHandler 等模块
 */

import { refresh, reimport, queryUrl, Asset, type AssetDBRefreshOptions } from '@cocos/asset-db';
import { assertAssetOperationAllowed, runAssetHook } from '../extension-runtime';
import { copy as fsCopy, move, remove, existsSync, readFile } from 'fs-extra';
import { isAbsolute, basename, dirname, join, relative, extname, resolve } from 'path';
import { realpathSync, statSync } from 'fs';
import { IMoveOptions } from '../@types/private';
import { IAsset, CreateAssetOptions, IExportOptions, IExportData, CreateAssetByTypeOptions } from '../@types/protected';
import { AssetOperationOption, AssetMoveOptions, IAssetMovePreflightResult, AssetUserDataMap, DeleteAssetOptions, IAssetInfo, IAssetMeta, ISupportCreateType, SaveAssetOptions } from '../@types/public';
import assetConfig from '../asset-config';
import { url2path, ensureOutputData, url2uuid, pathToDbUrlIfAssetDBPath, dirnameForDbUrlOrPath } from '../utils';
import assetDBManager from './asset-db';
import assetHandlerManager from './asset-handler';
import { hasPathEntrySync, isCreateTargetOccupied } from './create-target';
import { assertTargetTreeFormat } from './asset-tree';
import { copyAssetSource } from './asset-copy';
import { AssetMovePreflights, type ResolvedAssetMove } from './asset-move/preflight';
import { copyPath, moveAssetSource, removeAssetSource, renamePath } from './filesystem';
import i18n from '../../base/i18n';
import assetQuery, { ASSET_TREE_INFO_DATA_KEYS } from './query';
import utils from '../../base/utils';
import { notifySceneCreatedFromTemplate } from '../scene-template';
import EventEmitter from 'events';
import { mergeMeta } from '../asset-handler/utils';
import { TsceneSaveConflictError } from '../../tscene/errors';
import { ALL_PREFAB_EXTS, ALL_SCENE_EXTS, assertProjectFormatAllowsPath, findConflictingSiblings, isTextSceneFile, sceneKindOfAny } from '../../tscene/format-registry';
import { computeSourceDigest, decodeSceneText, isTsceneSource, readExpectedSource, tsceneTextToSave, withoutTsceneExtras } from '../asset-handler/assets/scene/tscene';
import * as lodash from 'lodash';

const REIMPORT_BUSY_TIMEOUT_MS = 10_000;

export type AssetChangeOrigin = 'build-gate';

export interface ReimportAssetOptions {
    origin?: AssetChangeOrigin;
}

/** Resolve parent aliases while retaining the entry being moved or replaced. */
function resolveMoveEntryPath(path: string): string {
    return join(realpathSync(dirname(path)), basename(path));
}

function waitForAssetInit(asset: IAsset, timeoutMs: number, pathOrUrlOrUUID: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Reimport asset ${pathOrUrlOrUUID} timed out waiting for the current import to finish`));
        }, timeoutMs);

        asset.waitInit().then(() => {
            clearTimeout(timer);
            resolve();
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

/** Associated assets may still be importing when a targeted refresh returns. */
export async function waitForTextAssetImport(uuid: string): Promise<void> {
    const deadline = Date.now() + REIMPORT_BUSY_TIMEOUT_MS;
    let asset = assetQuery.queryAsset(uuid);
    while (asset?.source && isTsceneSource(asset.source) && !asset.init) {
        await waitForAssetInit(asset, Math.max(0, deadline - Date.now()), uuid);
        asset = assetQuery.queryAsset(uuid);
    }
}

function isScriptAsset(asset: IAsset) {
    const importer = asset.meta?.importer;
    return importer === 'typescript'
        || importer === 'javascript'
        || /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i.test(asset.source || '');
}

function getSceneOrPrefabAssetKind(asset: IAsset): 'scene' | 'prefab' | null {
    const importer = asset.meta?.importer;
    const source = asset.source || '';
    if (importer === 'scene' || /\.(?:scene|fire|tscene)$/i.test(source)) {
        return 'scene';
    }
    if (importer === 'prefab' || /\.(?:prefab|tprefab)$/i.test(source)) {
        return 'prefab';
    }
    return null;
}

function assertTargetFormat(file: string, url?: string): void {
    if (!sceneKindOfAny(file)) return;
    const target = assetDBManager.assetDBInfo?.assets?.target;
    const projectPath = target ? dirname(target) : assetConfig.data.root;
    assertProjectFormatAllowsPath(projectPath, file, url || pathToDbUrlIfAssetDBPath(file, assetDBManager.assetDBInfo));
}

function isSameFile(left: string, right: string): boolean {
    if (left === right) {
        return true;
    }
    try {
        const leftStat = statSync(left, { bigint: true });
        const rightStat = statSync(right, { bigint: true });
        return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
    } catch {
        return false;
    }
}

function assertNoConflictingSceneSibling(targetPath: string, sourcePath?: string): void {
    const source = sourcePath === undefined ? undefined : resolve(sourcePath);
    const changesCaseOnly = source !== undefined && source.toLowerCase() === resolve(targetPath).toLowerCase();
    const sibling = findConflictingSiblings(targetPath).find(file => !(changesCaseOnly && isSameFile(file, source)));
    if (sibling && (isTextSceneFile(targetPath) || isTextSceneFile(sibling))) {
        throw new Error(
            `[ASSET_FORMAT_COLLISION] Cannot write ${basename(targetPath)} because conflicting sibling ${basename(sibling)} exists in the same directory.`,
        );
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getTypeScriptSyntaxError(fileName: string, content: string): string | null {
    let ts: typeof import('typescript') | null = null;
    try {
        ts = require('typescript') as typeof import('typescript');
    } catch {
        return null;
    }

    const result = ts.transpileModule(content, {
        fileName,
        reportDiagnostics: true,
        compilerOptions: {
            target: ts.ScriptTarget.ESNext,
            experimentalDecorators: true,
        },
    });
    const diagnostic = result.diagnostics?.find((item) => item.category === ts.DiagnosticCategory.Error);
    if (!diagnostic) {
        return null;
    }

    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
    if (diagnostic.file && typeof diagnostic.start === 'number') {
        const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
        return `${message} (${position.line + 1}:${position.character + 1})`;
    }
    return message;
}

function getScriptStructureError(content: string): string | null {
    const stack: { char: string; line: number; column: number }[] = [];
    let line = 1;
    let column = 0;
    let state: 'normal' | 'singleQuote' | 'doubleQuote' | 'template' | 'lineComment' | 'blockComment' = 'normal';
    let escaped = false;
    const opening = new Set(['(', '[', '{']);
    const closing: Record<string, string> = {
        ')': '(',
        ']': '[',
        '}': '{',
    };

    for (let index = 0; index < content.length; index++) {
        const char = content[index];
        const next = content[index + 1];
        column++;

        if (state === 'lineComment') {
            if (char === '\n') {
                state = 'normal';
            }
        } else if (state === 'blockComment') {
            if (char === '*' && next === '/') {
                state = 'normal';
                index++;
                column++;
            }
        } else if (state === 'singleQuote' || state === 'doubleQuote' || state === 'template') {
            const quote = state === 'singleQuote' ? '\'' : state === 'doubleQuote' ? '"' : '`';
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === quote) {
                state = 'normal';
            }
        } else {
            if (char === '/' && next === '/') {
                state = 'lineComment';
                index++;
                column++;
            } else if (char === '/' && next === '*') {
                state = 'blockComment';
                index++;
                column++;
            } else if (char === '\'') {
                state = 'singleQuote';
            } else if (char === '"') {
                state = 'doubleQuote';
            } else if (char === '`') {
                state = 'template';
            } else if (opening.has(char)) {
                stack.push({ char, line, column });
            } else if (closing[char]) {
                const last = stack.pop();
                if (!last || last.char !== closing[char]) {
                    return `unexpected "${char}" at ${line}:${column}`;
                }
            }
        }

        if (char === '\n') {
            line++;
            column = 0;
            if (state === 'lineComment') {
                state = 'normal';
            }
        }
    }

    if (state === 'singleQuote' || state === 'doubleQuote' || state === 'template') {
        return `unterminated ${state === 'template' ? 'template string' : 'string literal'}`;
    }
    if (state === 'blockComment') {
        return 'unterminated block comment';
    }
    const last = stack.pop();
    if (last) {
        return `unclosed "${last.char}" at ${last.line}:${last.column}`;
    }
    return null;
}

function getSceneOrPrefabJsonError(asset: IAsset, content: string | Buffer): string | null {
    const kind = getSceneOrPrefabAssetKind(asset);
    if (!kind) {
        return null;
    }

    const text = typeof content === 'string'
        ? content
        : Buffer.isBuffer(content)
            ? content.toString('utf8')
            : null;
    if (text === null) {
        return 'content must be JSON text';
    }

    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch (error) {
        return `invalid JSON: ${error instanceof Error ? error.message : String(error)}`;
    }

    if (!Array.isArray(data)) {
        return `expected ${kind} JSON array`;
    }
    if (data.length < 2) {
        return `expected ${kind} JSON array with asset and root entries`;
    }

    const assetEntry = data[0];
    const rootEntry = data[1];
    if (!isRecord(assetEntry) || !isRecord(rootEntry)) {
        return `expected ${kind} asset and root entries to be objects`;
    }

    if (kind === 'scene') {
        if (assetEntry.__type__ !== 'cc.SceneAsset') {
            return 'expected first entry __type__ to be cc.SceneAsset';
        }
        if (rootEntry.__type__ !== 'cc.Scene') {
            return 'expected second entry __type__ to be cc.Scene';
        }
        return null;
    }

    if (assetEntry.__type__ !== 'cc.Prefab') {
        return 'expected first entry __type__ to be cc.Prefab';
    }
    if (rootEntry.__type__ !== 'cc.Node') {
        return 'expected second entry __type__ to be cc.Node';
    }
    return null;
}

class AssetOperation extends EventEmitter {

    private readonly _importTaskByTargetPath = new Map<string, Promise<void>>();
    private readonly _reservedImportTargetPaths = new Map<string, number>();
    private readonly _movePreflights = new AssetMovePreflights();
    private _moveQueue: Promise<void> = Promise.resolve();

    /** Invalidates both pending tokens and guards already waiting to write. */
    resetMovePreflights(): void {
        this._movePreflights.clear();
    }

    private _enqueueMove<T>(task: () => Promise<T>): Promise<T> {
        const result = this._moveQueue.then(task);
        this._moveQueue = result.then(() => undefined, () => undefined);
        return result;
    }

    /**
     * 检查一个资源文件夹是否为只读
     */
    _checkReadonly(asset: IAsset) {
        if (asset._assetDB.options.readonly) {
            throw new Error(`${i18n.t('assets.operation.readonly')} \n  url: ${asset.url}`);
        }
    }

    _checkExists(path: string) {
        if (!existsSync(path)) {
            throw new Error(`file ${path} not exists`);
        }
    }
    /**
     * 检查是否存在文件，如果存在则根据选项决定是否覆盖或重命名
     * @param path 
     * @param option 
     * @returns 返回新的文件路径
     */
    _checkOverwrite(path: string, option?: AssetOperationOption, isOccupied: (path: string) => boolean = existsSync) {
        if (isOccupied(path) && !option?.overwrite) {
            if (option?.rename) {
                return utils.File.getName(path, isOccupied);
            }
            throw new Error(`file ${path} already exists, please use overwrite option to overwrite it or use rename option to auto rename it first.`);
        }
        return path;
    }

    _checkRenameNewName(asset: IAsset, newName: string) {
        if (!newName || newName === '.' || newName === '..') {
            throw new Error('newName must be a single file or directory name');
        }

        if (
            newName.startsWith('db://')
            || isAbsolute(newName)
            || /[\\/]/.test(newName)
        ) {
            throw new Error('newName must be a single file or directory name');
        }

        if (!asset.isDirectory() && !extname(newName)) {
            throw new Error('newName must include file extension');
        }
    }

    async saveAssetMeta(uuid: string, meta: IAssetMeta, asset?: IAsset) {
        // 不能为数组
        if (
            typeof meta !== 'object'
            || Array.isArray(meta)
        ) {
            throw new Error(`Save meta failed(${uuid}): The meta must be an Object string`);
        }
        asset = asset || assetQuery.queryAsset(uuid)!;
        this._checkReadonly(asset);
        mergeMeta(asset.meta, meta);
        await asset.save(); // 这里才是将数据保存到 .meta 文件
        await asset._assetDB.reimport(asset.uuid);
    }

    async updateUserData<T extends keyof AssetUserDataMap = 'unknown'>(uuidOrURLOrPath: string, userData: AssetUserDataMap[T]): Promise<AssetUserDataMap[T] | undefined> {
        if (!isRecord(userData)) {
            throw new Error('userData must be an object');
        }

        const asset = assetQuery.queryAsset(uuidOrURLOrPath);
        if (!asset) {
            console.error(`can not find asset ${uuidOrURLOrPath}`);
            return;
        }

        if (!isRecord(asset.meta.userData)) {
            asset.meta.userData = {} as AssetUserDataMap[T];
        }
        const currentUserData = asset.meta.userData as Record<string, unknown>;
        for (const key of Object.keys(currentUserData)) {
            delete currentUserData[key];
        }
        Object.assign(currentUserData, lodash.cloneDeep(userData));
        asset.meta.userData = currentUserData as AssetUserDataMap[T];
        await asset.save();
        await asset._assetDB.reimport(asset.uuid);
        return asset?.meta.userData as AssetUserDataMap[T];
    }

    async updateUserDataByPath<T extends keyof AssetUserDataMap = 'unknown'>(uuidOrURLOrPath: string, path: string, value: any): Promise<AssetUserDataMap[T] | undefined> {
        if (!path) {
            throw new Error('path must not be empty. Use updateUserData to replace the complete userData object');
        }

        const asset = assetQuery.queryAsset(uuidOrURLOrPath);
        if (!asset) {
            console.error(`can not find asset ${uuidOrURLOrPath}`);
            return;
        }
        if (!isRecord(asset.meta.userData)) {
            asset.meta.userData = {} as AssetUserDataMap[T];
        }
        lodash.set(asset?.meta.userData, path, value);
        await asset.save();
        await asset._assetDB.reimport(asset.uuid);
        return asset?.meta.userData as AssetUserDataMap[T];
    }

    async saveAsset(uuidOrURLOrPath: string, content: string | Buffer, options?: SaveAssetOptions) {
        const asset = assetQuery.queryAsset(uuidOrURLOrPath);
        if (!asset?.source && options?.expectedDigest !== undefined) {
            // A refresh can remove the UUID from AssetDB between the editor preflight and this write.
            const target = asset?.url || uuidOrURLOrPath;
            if (isTextSceneFile(target) || !extname(target)) throw new TsceneSaveConflictError(target, 'missing');
        }
        if (!asset) {
            throw new Error(`${i18n.t('assets.save_asset.fail.asset', { asset: uuidOrURLOrPath })}`);
        }
        if (asset._assetDB.options.readonly) {
            throw new Error(`${i18n.t('assets.operation.readonly')} \n  url: ${asset.url}`);
        }
        if (content === undefined) {
            throw new Error(`${i18n.t('assets.save_asset.fail.content')}`);
        }
        if (!asset.source) {
            // 不存在源文件的资源无法保存
            throw new Error(`${i18n.t('assets.save_asset.fail.uuid')}`);
        }

        assertTargetFormat(asset.source, asset.url);
        return this._runAnimationGraphExternalWrite(asset, () => this._saveAssetContent(asset, content, options));
    }

    async saveAnimationGraphDocument(uuidOrURLOrPath: string, content: string | Buffer) {
        const asset = assetQuery.queryAsset(uuidOrURLOrPath);
        if (!asset) {
            throw new Error(`${i18n.t('assets.save_asset.fail.asset', { asset: uuidOrURLOrPath })}`);
        }
        if (asset._assetDB.options.readonly) {
            throw new Error(`${i18n.t('assets.operation.readonly')} \n  url: ${asset.url}`);
        }
        if (content === undefined) {
            throw new Error(`${i18n.t('assets.save_asset.fail.content')}`);
        }
        if (!asset.source) {
            throw new Error(`${i18n.t('assets.save_asset.fail.uuid')}`);
        }
        return this._saveAssetContent(asset, content);
    }

    private readonly _tsceneSaveQueues = new Map<string, Promise<unknown>>();

    private async _withTsceneSaveLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
        const absolute = resolve(filePath);
        const key = process.platform === 'win32' || process.platform === 'darwin' ? absolute.toLowerCase() : absolute;
        const prev = this._tsceneSaveQueues.get(key) ?? Promise.resolve();
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        const tail = prev.then(() => gate, () => gate);
        this._tsceneSaveQueues.set(key, tail);
        await prev.catch(() => undefined);
        try {
            return await fn();
        } finally {
            release();
            if (this._tsceneSaveQueues.get(key) === tail) {
                this._tsceneSaveQueues.delete(key);
            }
        }
    }

    private async _saveAssetContent(asset: IAsset, content: string | Buffer, options?: SaveAssetOptions) {
        const kind = getSceneOrPrefabAssetKind(asset);
        if (kind && isTsceneSource(asset.source)) {
            return this._withTsceneSaveLock(asset.source, async () => {
                let commit: (() => void) | undefined;
                const contentToWrite = tsceneTextToSave(
                    {
                        uuid: asset.uuid,
                        url: asset.url,
                        basename: basename(asset.source, extname(asset.source)),
                        source: asset.source,
                        getData: typeof (asset as any).getData === 'function' ? (key: any) => (asset as any).getData(key) : undefined,
                    },
                    kind,
                    content,
                    (jsonText) => getSceneOrPrefabJsonError(asset, jsonText),
                    options,
                    onSaved => { commit = onSaved; },
                );
                const res = await assetHandlerManager.saveAsset(asset, contentToWrite);
                if (!res) throw new Error(`Save asset ${asset.source} failed`);
                commit?.();
                await asset._assetDB.reimport(asset.uuid);
                if (asset && (!asset.imported || asset.invalid)) {
                    throw asset.importError || new Error(`Save asset ${asset.source} failed`);
                }
                const encoded = assetQuery.encodeAsset(asset);
                return { ...encoded, sourceDigest: computeSourceDigest(contentToWrite) };
            });
        }
        let contentToWrite = content;
        if (kind) {
            contentToWrite = withoutTsceneExtras(content);
        }
        this._validateAssetContentBeforeSave(asset, contentToWrite);
        const res = await assetHandlerManager.saveAsset(asset, contentToWrite);
        if (res) {
            await asset._assetDB.reimport(asset.uuid);
        }
        if (asset && (!asset.imported || asset.invalid)) {
            throw asset.importError || new Error(`Save asset ${asset.source} failed`);
        }
        return assetQuery.encodeAsset(asset);
    }

    private _validateAssetContentBeforeSave(asset: IAsset, content: string | Buffer) {
        this._validateScriptContentBeforeSave(asset, content);
        this._validateSceneOrPrefabContentBeforeSave(asset, content);
    }

    private _validateScriptContentBeforeSave(asset: IAsset, content: string | Buffer) {
        if (!isScriptAsset(asset) || typeof content !== 'string') {
            return;
        }
        const structureError = getScriptStructureError(content);
        const syntaxError = getTypeScriptSyntaxError(asset.source, content);
        const error = syntaxError || structureError;
        if (error) {
            throw new Error(`Invalid script content: ${error}`);
        }
    }

    private _validateSceneOrPrefabContentBeforeSave(asset: IAsset, content: string | Buffer) {
        const error = getSceneOrPrefabJsonError(asset, content);
        if (error) {
            throw new Error(`Invalid scene/prefab asset content: ${error}`);
        }
    }

    checkValidUrl(urlOrPath: string) {
        if (!urlOrPath.startsWith('db://')) {
            urlOrPath = assetQuery.queryUrl(urlOrPath);
            if (!urlOrPath) {
                throw new Error(`${i18n.t('assets.operation.invalid_url')} \n  url: ${urlOrPath}`);
            }
        }

        const dbName = urlOrPath.split('/').filter(Boolean)[1];
        const dbInfo = assetDBManager.assetDBInfo[dbName];

        if (!dbInfo || dbInfo.readonly) {
            throw new Error(`${i18n.t('assets.operation.readonly')} \n  url: ${urlOrPath}`);
        }

        return true;
    }

    async createAsset(options: CreateAssetOptions): Promise<IAssetInfo> {
        if (!options.target || typeof options.target !== 'string') {
            throw new Error(`Cannot create asset because options.target is required.`);
        }
        this.checkValidUrl(options.target);
        let target = url2path(options.target);
        if (!target) throw new Error(`Invalid asset target: ${options.target}`);
        const templateKind = options.content == null && options.template && sceneKindOfAny(options.template);
        const handlerKind = options.handler === 'scene' || options.handler === 'prefab' ? options.handler : undefined;
        const kind = sceneKindOfAny(target);
        if ((handlerKind && handlerKind !== kind) || (templateKind && templateKind !== kind) || (kind && !extname(target))) {
            throw new Error(`Invalid scene/prefab target extension: ${target}`);
        }

        // Release the old lock before queuing for a numbered path. Another caller
        // can request that path directly, so repeat every check under its own lock.
        for (;;) {
            const result = await this._withTsceneSaveLock(target, async (): Promise<IAssetInfo | string> => {
                const candidate = this._checkOverwrite(target, options, options.rename ? isCreateTargetOccupied : hasPathEntrySync);
                if (candidate !== target) return candidate;
                assertTargetFormat(target);
                assertNoConflictingSceneSibling(target);
                const affectedGraphs = this._queryAnimationGraphAssetsAt(target);
                return this._runAnimationGraphExternalWrites(affectedGraphs, () =>
                    this._createAtTarget({ ...options, target }));
            });
            if (typeof result !== 'string') return result;
            target = result;
        }
    }

    /** @internal */
    private async _createAtTarget(options: CreateAssetOptions): Promise<IAssetInfo | string> {
        const { target, template } = options;
        const kind = sceneKindOfAny(target);
        const expectedDigest = options.overwrite && isTsceneSource(target) ? options.expectedDigest : undefined;
        let sourceDigest: string | undefined;
        const fromTemplate = options.content == null && template !== undefined;
        if (kind && fromTemplate && (isTsceneSource(target) || isTsceneSource(template))) {
            const path = url2path(template);
            if (!path) throw new Error(`Cannot find template: ${template}`);
            const raw = await readFile(path, 'utf8');
            options.content = isTsceneSource(target) ? raw : JSON.stringify(decodeSceneText({
                uuid: '', url: this._pathToDbUrlIfInsideAssetDB(target), basename: basename(target, extname(target)),
            }, kind, raw), null, 2);
            options.template = undefined;
        }
        if (kind && isTsceneSource(target) && options.content != null) {
            const existing = assetQuery.queryAsset(target);
            const rawContent = typeof options.content === 'string' || Buffer.isBuffer(options.content)
                ? options.content : JSON.stringify(options.content);
            const contentToWrite = tsceneTextToSave(
                {
                    uuid: existing?.uuid ?? '',
                    source: expectedDigest !== undefined ? target : undefined,
                    url: this._pathToDbUrlIfInsideAssetDB(target),
                    basename: basename(target, extname(target)),
                },
                kind,
                rawContent,
                () => null,
                { expectedDigest, rekey: fromTemplate },
            );
            sourceDigest = computeSourceDigest(contentToWrite);
            options.content = contentToWrite;
        } else if (expectedDigest !== undefined) {
            readExpectedSource({ source: target, url: this._pathToDbUrlIfInsideAssetDB(target) }, expectedDigest);
        } else if (kind && (typeof options.content === 'string' || Buffer.isBuffer(options.content))) {
            options.content = withoutTsceneExtras(options.content);
        }
        let assetPath: string;
        try {
            assetPath = await assetHandlerManager.createAsset(options);
        } catch (error) {
            const err = error as NodeJS.ErrnoException & { dest?: string };
            const occupied = err.dest || err.path;
            if (options.overwrite || err.code !== 'EEXIST' || (occupied && resolve(occupied) !== resolve(target))) throw error;
            // The OS, or a provider, can observe a competing creator after preflight.
            return this._checkOverwrite(target, options, path => path === target || isCreateTargetOccupied(path));
        }
        await assetDBManager.addTask(this._refreshAsset.bind(this), [assetPath]);
        const asset = assetQuery.queryAsset(assetPath);
        if (!asset?.imported || asset.invalid) {
            throw asset?.importError || new Error(`Create asset in ${target} failed`);
        }
        const encoded = assetQuery.encodeAsset(asset);
        return sourceDigest ? { ...encoded, sourceDigest } : encoded;
    }

    /**
     * 根据类型创建资源
     * @param type 
     * @param dirOrUrl 目标目录
     * @param baseName 基础名称
     * @param options 
     * @returns 
     */
    async createAssetByType(type: ISupportCreateType, dirOrUrl: string, baseName: string, options?: CreateAssetByTypeOptions) {
        const createMenus = await assetHandlerManager.getCreateMenuByName(type);
        if (!createMenus.length) {
            throw new Error(`Can not support create type: ${type}`);
        }
        const dir = this._resolveCreateAssetDir(dirOrUrl);
        let createInfo = createMenus[0];
        const templateName = options?.templateName;
        if (templateName !== undefined) {
            const matches = createMenus.filter(menu => menu.name === templateName ||
                ((type === 'scene' || type === 'prefab') && basename(menu.name) === templateName));
            if (!templateName || !matches.length) throw new Error(`Can not find template: ${templateName}`);
            if (matches.length !== 1) throw new Error(`Ambiguous template: ${templateName}`);
            createInfo = matches[0];
        }
        const extName = extname(createInfo.fullFileName);
        if ((type === 'scene' || type === 'prefab') && (!extName || sceneKindOfAny(createInfo.fullFileName) !== type)) {
            throw new Error(`Invalid ${type} target extension: ${createInfo.fullFileName}`);
        }
        let normalizedBaseName = baseName;
        if (type === 'scene' || type === 'prefab') {
            if (options?.content == null && !createInfo.template) throw new Error(`Missing ${type} template: ${createInfo.name}`);
            const knownExts = type === 'scene' ? ALL_SCENE_EXTS : ALL_PREFAB_EXTS;
            const baseExt = extname(normalizedBaseName);
            if (baseExt && knownExts.includes(baseExt.toLowerCase())) {
                normalizedBaseName = normalizedBaseName.slice(0, -baseExt.length);
            }
        }
        const fileName = extName && normalizedBaseName.endsWith(extName) ? normalizedBaseName : normalizedBaseName + extName;
        const target = join(dir, fileName);
        const assetInfo = await this.createAsset({
            handler: createInfo.handler,
            target,
            overwrite: options?.overwrite ?? false,
            rename: options?.rename ?? false,
            template: createInfo.template,
            content: options?.content,
        });
        if (type === 'scene' && ['2d', '3d', 'quality'].includes(createInfo.name || '') && options?.content === undefined) {
            await notifySceneCreatedFromTemplate(assetInfo.uuid, createInfo.name!);
        }
        return assetInfo;
    }

    private _resolveCreateAssetDir(dirOrUrl: string) {
        const normalizedDirOrUrl = this._pathToDbUrlIfInsideAssetDB(dirOrUrl);
        if (normalizedDirOrUrl.startsWith('db://')) {
            return url2path(normalizedDirOrUrl);
        }
        return normalizedDirOrUrl;
    }

    /**
     * 从项目外拷贝导入资源进来
     * @param source 
     * @param target 
     * @param options 
     */
    async importAsset(source: string, target: string, options?: AssetOperationOption): Promise<IAssetInfo[]> {
        const targetUrl = this._pathToDbUrlIfInsideAssetDB(target);
        const targetPath = targetUrl.startsWith('db://') ? url2path(targetUrl) : target;
        return this._queueImportByTargetPath(targetPath, () => this._importAsset(source, targetPath, options));
    }

    private async _importAsset(source: string, targetPath: string, options?: AssetOperationOption): Promise<IAssetInfo[]> {
        const isSamePath = this._isSameFilesystemPath(source, targetPath);
        const reservation = isSamePath ? undefined : this._reserveImportTargetPath(targetPath, options);
        targetPath = reservation?.targetPath ?? targetPath;
        const affectedGraphs = this._queryAnimationGraphAssetsAt(targetPath);

        try {
            return await this._runAnimationGraphExternalWrites(affectedGraphs, async () => {
                if (!isSamePath) {
                    const copyOptions = options?.overwrite === undefined ? undefined : { overwrite: options.overwrite };
                    await copyPath(source, targetPath, copyOptions);
                }

                const assetTarget = this._pathToDbUrlIfInsideAssetDB(targetPath);
                await assetDBManager.addTask(this._refreshAsset.bind(this), [assetTarget]);
                const assetInfo = assetQuery.queryAssetInfo(assetTarget);
                if (!assetInfo) {
                    return [];
                }
                if (!assetInfo.isDirectory) {
                    return [assetInfo];
                }
                return assetQuery.queryAssetInfos({
                    pattern: `${assetInfo.url}/**/*`
                });
            });
        } finally {
            reservation?.release();
        }
    }

    private _queueImportByTargetPath<T = unknown>(targetPath: string, task: () => Promise<T>): Promise<T> {
        const targetKey = this._getImportTargetKey(targetPath);

        const previousTask = this._importTaskByTargetPath.get(targetKey) ?? Promise.resolve();
        const taskResult = previousTask.then(task);
        const taskTail = taskResult.then(() => undefined, () => undefined); // never reject
        this._importTaskByTargetPath.set(targetKey, taskTail);

        return taskResult.finally(() => {
            if (this._importTaskByTargetPath.get(targetKey) === taskTail) {
                this._importTaskByTargetPath.delete(targetKey);
            }
        });
    }

    private _isPathOccupied = (path: string) => {
        return hasPathEntrySync(path) || this._reservedImportTargetPaths.has(this._getImportTargetKey(path));
    };

    private _isMoveTargetOccupied = (path: string): boolean => {
        return this._isPathOccupied(path) || hasPathEntrySync(`${path}.meta`);
    };

    private _reserveImportTargetPath(targetPath: string, options?: AssetOperationOption) {
        const resolvedTargetPath = this._checkOverwrite(targetPath, options, this._isPathOccupied);
        const targetKey = this._getImportTargetKey(resolvedTargetPath);
        this._reservedImportTargetPaths.set(targetKey, (this._reservedImportTargetPaths.get(targetKey) ?? 0) + 1);

        return {
            targetPath: resolvedTargetPath,
            release: () => {
                const reservationCount = this._reservedImportTargetPaths.get(targetKey);
                if (reservationCount === undefined || reservationCount <= 1) {
                    this._reservedImportTargetPaths.delete(targetKey);
                } else {
                    this._reservedImportTargetPaths.set(targetKey, reservationCount - 1);
                }
            },
        };
    }

    private _getImportTargetKey(targetPath: string) {
        let targetKey = utils.Path.normalize(targetPath);
        if (process.platform === 'win32') {
            targetKey = targetKey.toLowerCase();
        }
        return targetKey;
    }

    /**
     * Copy an existing main asset together with its complete meta information.
     */
    async copyAsset(source: string, target: string, options?: AssetOperationOption): Promise<IAssetInfo> {
        return await assetDBManager.addTask(this._copyAsset.bind(this), [source, target, options]);
    }

    private async _copyAsset(source: string, target: string, options?: AssetOperationOption): Promise<IAssetInfo> {
        const asset = assetQuery.queryAsset(source);
        if (!asset) {
            throw new Error(`asset in source file ${source} not exists`);
        }
        if (asset._parent) {
            throw new Error('Sub-assets cannot be copied independently; copy their main asset instead.');
        }

        this.checkValidUrl(target);
        source = asset.source;
        this._checkExists(source);
        if (target.startsWith('db://')) {
            target = url2path(target);
        }
        if (sceneKindOfAny(target) && !asset.isDirectory()) assertTargetFormat(target);
        target = this._checkOverwrite(target, options);

        const targetIsAssetDBRoot = Object.values(assetDBManager.assetDBInfo).some((info) => (
            utils.Path.contains(info.target, target) && utils.Path.contains(target, info.target)
        ));
        if (targetIsAssetDBRoot) {
            throw new Error(`Cannot copy an asset over an AssetDB root.\ntarget: ${target}`);
        }
        if (utils.Path.contains(source, target) || utils.Path.contains(target, source)) {
            throw new Error(`Cannot copy an asset into or over itself.\nsource: ${source}\ntarget: ${target}`);
        }

        const affectedGraphs = this._queryAnimationGraphAssetsAt(target);
        return this._runAnimationGraphExternalWrites(affectedGraphs, () => this._copyAssetSource(source, target, options));
    }

    private async _copyAssetSource(source: string, target: string, options?: AssetOperationOption): Promise<IAssetInfo> {
        const transaction = await copyAssetSource(source, target, options);
        let copiedAsset: IAsset | null = null;
        try {
            await this._refreshAsset(target);
            copiedAsset = assetQuery.queryAsset(target);
            if (!copiedAsset || !copiedAsset.imported || copiedAsset.invalid) {
                throw copiedAsset?.importError || new Error(`Copy asset from ${source} to ${target} failed`);
            }
        } catch (error) {
            try {
                await transaction.rollback();
                await this._refreshAsset(dirname(target), false);
            } catch (rollbackError) {
                const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
                throw new Error(`Copy asset from ${source} to ${target} failed and rollback also failed: ${rollbackMessage}`, { cause: error });
            }
            throw error;
        }

        await transaction.finalize();
        return assetQuery.encodeAsset(copiedAsset);
    }

    /**
     * 生成导出数据接口，主要用于：预览、构建阶段
     * @param asset 
     * @param options 
     * @returns 
     */
    async generateExportData(asset: Asset, options?: IExportOptions): Promise<IExportData | null> {
        // 3.8.3 以上版本，资源导入后的数据将会记录在 asset.outputData 字段内部
        let outputData: IExportData = asset.getData('output');
        if (outputData && !options) {
            return outputData;
        }
        // 1.优先调用资源处理器内的导出逻辑
        // 需要注意，由于有类似的用法，因而 assetManager 只能在构建阶段使用，无法在给资源处理器内调用
        const data = await assetHandlerManager.generateExportData(asset, options);
        if (data) {
            return data;
        }

        // 2. 默认的导出流程
        // 2.1 无序列化数据的，视为引擎运行时无法支持的资源，不导出
        if (!asset.meta.files.includes('.json') && !asset.meta.files.includes('.cconb')) {
            return null;
        }
        outputData = ensureOutputData(asset);

        // 2.2 无具体的导出选项或者导出信息内不包含序列化数据，则使用默认的导出信息即可
        if (!options || !outputData.native) {
            return outputData;
        }

        // 2.3 TODO 根据不同的 options 条件生成不同的序列化结果
        // const cachePath = assetOutputPathCache.query(asset.uuid, options);
        // if (!cachePath) {
        //     const assetData = await serializeCompiled(asset, options);
        //     await outputFile(outputData.import.path, assetData);
        //     await assetOutputPathCache.add(asset, options, outputData.import.path);
        // } else {
        //     outputData.import.path = cachePath;
        // }

        // asset.setData('output', outputData);
        return outputData;
    }

    /**
     * 拷贝生成导入文件到最终目标地址，主要用于：构建阶段
     * @param handler
     * @param src
     * @param dest
     * @returns
     */
    async outputExportData(handler: string, src: IExportData, dest: IExportData) {
        const res = await assetHandlerManager.outputExportData(handler, src, dest);
        if (!res) {
            await fsCopy(src.import.path, dest.import.path);
            if (src.native && dest.native) {
                const nativeSrc: string[] = Object.values(src.native);
                const nativeDest: string[] = Object.values(dest.native);
                await Promise.all(nativeSrc.map((path, i) => fsCopy(path, nativeDest[i])));
            }
        }
    }

    /**
     * 刷新某个资源或是资源目录
     * @param pathOrUrlOrUUID 
     * @returns boolean
     */
    async refreshAsset(pathOrUrlOrUUID: string): Promise<number> {
        assertAssetOperationAllowed('refresh');
        return this._runAnimationGraphExternalWrites(this._queryAnimationGraphAssetsAt(pathOrUrlOrUUID), async () => {
            // 将实际的刷新任务塞到 db 管理器的队列内等待执行
            return await assetDBManager.addTask(this._refreshAssetWithHooks.bind(this), [pathOrUrlOrUUID]);
        });
    }

    private async _refreshAssetWithHooks(pathOrUrlOrUUID: string): Promise<number> {
        await runAssetHook('beforeRefresh');
        const result = await this._refreshAsset(pathOrUrlOrUUID);
        await runAssetHook('afterRefresh');
        return result;
    }

    /**
     * Refreshes only the requested target. This is intended for generated
     * assets whose importer writes sibling files while it is running; a
     * follow-up parent-directory refresh would recursively observe that work.
     */
    async refreshAssetOnly(pathOrUrlOrUUID: string): Promise<number> {
        assertAssetOperationAllowed('refresh');
        return await assetDBManager.addTask(this._refreshAsset.bind(this), [pathOrUrlOrUUID, false]);
    }

    private async _refreshAsset(pathOrUrlOrUUID: string, autoRefreshDir = true, options?: AssetDBRefreshOptions): Promise<number> {
        const refreshTarget = this._pathToDbUrlIfInsideAssetDB(pathOrUrlOrUUID);
        const refreshDir = this._dirnameForRefresh(refreshTarget);
        const result = await refresh(refreshTarget, options);
        if (result === undefined) {
            throw new Error(`can not find asset ${pathOrUrlOrUUID}`);
        }
        if (autoRefreshDir) {
            // HACK 某些情况下导入原始资源后，文件夹的 mtime 会发生变化，导致资源量大的情况下下次获得焦点自动刷新时会有第二次的文件夹大批量刷新
            // 用进入队列的方式才能保障 pause 等机制不会被影响
            await assetDBManager.addTask(assetDBManager.autoRefreshAssetLazy.bind(assetDBManager), [refreshDir]);
        }
        // this.autoRefreshAssetLazy(dirname(pathOrUrlOrUUID));
        console.debug(`refresh asset ${refreshDir} success`);
        return result;
    }

    private _pathToDbUrlIfInsideAssetDB(pathOrUrlOrUUID: string) {
        return pathToDbUrlIfAssetDBPath(pathOrUrlOrUUID, assetDBManager.assetDBInfo);
    }

    private _isSameFilesystemPath(source: string, target: string) {
        if (!isAbsolute(source) || !isAbsolute(target)) {
            return source === target;
        }

        let normalizedSource = utils.Path.normalize(source);
        let normalizedTarget = utils.Path.normalize(target);
        if (process.platform === 'win32') {
            normalizedSource = normalizedSource.toLowerCase();
            normalizedTarget = normalizedTarget.toLowerCase();
        }

        return normalizedSource === normalizedTarget;
    }

    private _dirnameForRefresh(pathOrUrlOrUUID: string) {
        return dirnameForDbUrlOrPath(pathOrUrlOrUUID);
    }

    private readonly _changeOrigins = new Map<string, AssetChangeOrigin>();

    changeOriginOf(uuid: string): AssetChangeOrigin | undefined {
        if (!uuid) return undefined;
        const direct = this._changeOrigins.get(uuid);
        if (direct) return direct;
        const mainUuid = uuid.split('@')[0];
        return mainUuid !== uuid ? this._changeOrigins.get(mainUuid) : undefined;
    }

    /**
     * 重新导入某个资源
     * @param pathOrUrlOrUUID 
     * @returns 
     */
    async reimportAsset(pathOrUrlOrUUID: string, options?: ReimportAssetOptions): Promise<IAssetInfo> {
        return this._runAnimationGraphExternalWrites(this._queryAnimationGraphAssetsAt(pathOrUrlOrUUID), async () => {
            return await assetDBManager.addTask(this._reimportAsset.bind(this), [pathOrUrlOrUUID, options]);
        });
    }

    private async _reimportAsset(pathOrUrlOrUUID: string, options?: ReimportAssetOptions): Promise<IAssetInfo> {
        // 底层的 reimport 不支持子资源的 url 改为使用 uuid 重新导入
        if (pathOrUrlOrUUID.startsWith('db://')) {
            pathOrUrlOrUUID = url2uuid(pathOrUrlOrUUID);
        }
        const origin = options?.origin;
        const existingForOrigin = origin ? assetQuery.queryAsset(pathOrUrlOrUUID) : undefined;
        const originKey = origin
            ? (existingForOrigin?.uuid ?? pathOrUrlOrUUID).split('@')[0]
            : undefined;
        if (origin && originKey) {
            this._changeOrigins.set(originKey, origin);
        }
        try {
            let asset = await reimport(pathOrUrlOrUUID);
            let busyDeadline = 0;
            while (!asset) {
                const existingAsset = assetQuery.queryAsset(pathOrUrlOrUUID);
                if (!existingAsset) {
                    throw new Error(`无法找到资源 ${pathOrUrlOrUUID}, 请检查参数是否正确`);
                }
                busyDeadline ||= Date.now() + REIMPORT_BUSY_TIMEOUT_MS;
                const remainingTime = busyDeadline - Date.now();
                if (remainingTime <= 0) {
                    throw new Error(`Reimport asset ${pathOrUrlOrUUID} timed out waiting for the current import to finish`);
                }
                if (!existingAsset.init) {
                    await waitForAssetInit(existingAsset, remainingTime, pathOrUrlOrUUID);
                }
                if (Date.now() >= busyDeadline) {
                    throw new Error(`Reimport asset ${pathOrUrlOrUUID} timed out waiting for the current import to finish`);
                }
                asset = await reimport(pathOrUrlOrUUID);
            }
            if (!asset.imported || asset.invalid) {
                throw asset.importError || new Error(`Reimport asset ${asset.source} failed`);
            }
            return assetQuery.encodeAsset(asset, ASSET_TREE_INFO_DATA_KEYS);
        } finally {
            if (originKey) {
                this._changeOrigins.delete(originKey);
            }
        }
    }

    /**
     * 移动资源
     * @param source 源文件的 url 或者绝对路径 db://assets/abc.txt
     * @param target 目标 url 或者绝对路径 db://assets/a.txt
     * @param option 导入资源的参数 { overwrite, xxx, rename }
     * @returns {Promise<IAssetInfo | null>}
     */
    async preflightMoveAsset(source: string, target: string): Promise<IAssetMovePreflightResult> {
        return this._enqueueMove(() => assetDBManager.addTask(async () => {
            return this._movePreflights.create(this._resolveMoveRequest(source, target));
        }, []));
    }

    async moveAsset(source: string, target: string, option?: AssetMoveOptions): Promise<IAssetInfo> {
        const options = option ? { ...option } : undefined;
        return this._enqueueMove(() => assetDBManager.addTask(this._moveAsset.bind(this), [source, target, options]));
    }

    private _getMoveTargetDB(target: string): IAsset['_assetDB'] | undefined {
        return Object.values(assetDBManager.assetDBMap)
            .filter(db => db && utils.Path.contains(resolve(db.options.target), resolve(target)))
            .sort((left, right) => right.options.target.length - left.options.target.length)[0];
    }

    /** Resolves filesystem and mount facts once for both preflight and guarded submission. */
    private _resolveMoveRequest(source: string, target: string, checkIndexedAliases = true): ResolvedAssetMove {
        const asset = assetQuery.queryAsset(source);
        if (!asset || asset._parent || !isAbsolute(asset.source)) {
            throw new Error('The move source must be an existing main asset.');
        }
        const sourceDB = asset._assetDB;
        if (assetDBManager.assetDBMap[sourceDB.options.name] !== sourceDB || sourceDB.flag.started === false) {
            throw new Error('The source Asset DB is no longer active.');
        }
        this._checkReadonly(asset);
        const sourcePath = resolve(asset.source);
        const urlMatch = /^db:\/\/([^/]+)(?:\/(.*))?$/.exec(target);
        const requestedDB = urlMatch ? assetDBManager.assetDBMap[urlMatch[1]] : undefined;
        if (target.startsWith('db://') && !requestedDB) {
            throw new Error(`Unknown move destination Asset DB: ${target}`);
        }
        if (!urlMatch && !isAbsolute(target)) {
            throw new Error('The move target must be an Asset DB URL or an absolute path.');
        }
        const targetPath = urlMatch
            ? resolve(url2path(target))
            : resolve(target);
        const targetDB = this._getMoveTargetDB(targetPath);
        if (!targetDB || (requestedDB && targetDB !== requestedDB) || targetDB.flag.started === false) {
            throw new Error(`Move destination is outside its active Asset DB: ${target}`);
        }
        if (targetDB.options.readonly) {
            throw new Error(`Move destination Asset DB is readonly: ${target}`);
        }
        const sourceEntryPath = resolveMoveEntryPath(sourcePath);
        const targetEntryPath = resolveMoveEntryPath(targetPath);
        const databases = Object.values(assetDBManager.assetDBMap).filter(db => db);
        if (databases.some(db => {
            const root = resolve(db.options.target);
            return utils.Path.contains(sourcePath, root) || utils.Path.contains(targetPath, root);
        })) {
            throw new Error('Asset DB roots cannot be moved or replaced.');
        }
        const mounts: Array<{ db: IAsset['_assetDB']; root: string | undefined; entry: string }> = [];
        for (const db of databases) {
            try {
                const entry = resolveMoveEntryPath(db.options.target);
                let root: string | undefined;
                try {
                    root = realpathSync(db.options.target);
                } catch (error) {
                    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                        throw error;
                    }
                }
                mounts.push({ db, root, entry });
            } catch (error) {
                if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                    continue;
                }
                throw error;
            }
        }
        mounts.sort((left, right) => (right.root?.length ?? 0) - (left.root?.length ?? 0));
        if (mounts.some(({ root, entry }) =>
            (root && utils.Path.contains(sourceEntryPath, root)) || utils.Path.contains(sourceEntryPath, entry)
            || (root && utils.Path.contains(targetEntryPath, root)) || utils.Path.contains(targetEntryPath, entry))) {
            throw new Error('Asset DB roots cannot be moved or replaced.');
        }
        if (mounts.find(({ root }) => root && utils.Path.contains(root, sourceEntryPath))?.db !== sourceDB
            || mounts.find(({ root }) => root && utils.Path.contains(root, targetEntryPath))?.db !== targetDB) {
            throw new Error('The move entry is outside its owning Asset DB.');
        }
        if (utils.Path.contains(sourcePath, targetPath) || utils.Path.contains(targetPath, sourcePath)) {
            throw new Error('Cannot move an asset into or over itself.');
        }
        if (utils.Path.contains(sourceEntryPath, targetEntryPath) || utils.Path.contains(targetEntryPath, sourceEntryPath)) {
            throw new Error('Cannot move an asset into or over itself.');
        }
        const roots = new Map(mounts.map(({ db, root }) => [db, root]));
        const expectedEntry = (file: string, db: IAsset['_assetDB']) => {
            const root = roots.get(db);
            return root ? join(root, relative(resolve(db.options.target), file)) : undefined;
        };
        if (!this._isSameFilesystemPath(sourceEntryPath, expectedEntry(sourcePath, sourceDB) ?? '')
            || !this._isSameFilesystemPath(targetEntryPath, expectedEntry(targetPath, targetDB) ?? '')) {
            throw new Error('Asset move preflight does not support parent directory aliases inside an Asset DB.');
        }

        // Reject ambiguous indexed identities instead of reconciling aliases during refresh.
        // This lookup is local to a move check; ordinary refreshes do not resolve the full index.
        const parents = new Map<string, string | null>([
            [dirname(sourcePath), dirname(sourceEntryPath)],
            [dirname(targetPath), dirname(targetEntryPath)],
        ]);
        for (const indexed of checkIndexedAliases ? assetQuery.queryAssets() : []) {
            if (indexed._parent || !isAbsolute(indexed.source)) {
                continue;
            }
            const parent = dirname(indexed.source);
            if (!parents.has(parent)) {
                try {
                    parents.set(parent, realpathSync(parent));
                } catch (error) {
                    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                        throw error;
                    }
                    parents.set(parent, null);
                }
            }
            const resolvedParent = parents.get(parent);
            const entry = resolvedParent ? join(resolvedParent, basename(indexed.source)) : null;
            const expected = expectedEntry(indexed.source, indexed._assetDB);
            if (entry && expected && this._isSameFilesystemPath(entry, expected)) {
                continue;
            }
            if (utils.Path.contains(sourcePath, indexed.source) || utils.Path.contains(targetPath, indexed.source)
                || (entry && (utils.Path.contains(sourceEntryPath, entry) || utils.Path.contains(targetEntryPath, entry)))) {
                throw new Error(`Asset move preflight does not support aliased asset indexes: ${indexed.source}`);
            }
        }
        const parent = dirname(targetPath);
        if (!statSync(parent).isDirectory()
            || !utils.Path.contains(realpathSync(targetDB.options.target), realpathSync(parent))) {
            throw new Error('The move destination parent must be a directory inside its Asset DB.');
        }
        if (this._reservedImportTargetPaths.has(this._getImportTargetKey(targetPath))) {
            throw new Error('The move destination is currently reserved by an asset import.');
        }
        return {
            source: sourcePath,
            target: targetPath,
            sourceUrl: asset.url,
            targetUrl: `db://${targetDB.options.name}/${relative(targetDB.options.target, targetPath).replace(/\\/g, '/')}`,
            sourceUuid: asset.uuid,
            sourceIsDirectory: asset.isDirectory(),
            sourceDB,
            targetDB,
            targetUuid: assetQuery.queryAsset(targetPath)?.uuid ?? null,
        };
    }

    private async _moveAsset(source: string, target: string, option?: AssetMoveOptions): Promise<IAssetInfo> {
        console.debug(`start move asset from ${source} -> ${target}...`);
        const sourceRequest = source;
        const targetRequest = target;
        const guard = option?.preflightToken !== undefined ? this._movePreflights.take(option.preflightToken) : undefined;
        let request: ResolvedAssetMove | undefined;
        if (guard) {
            // Scan all indexed parents once per submission, after the asynchronous checks.
            request = this._resolveMoveRequest(sourceRequest, targetRequest, false);
            guard(request);
            source = request.source;
            target = request.target;
        } else if (target.startsWith('db://')) {
            target = url2path(target);
        }
        const asset = assetQuery.queryAsset(source);
        if (!asset) {
            throw new Error(`asset in source file ${source} not exists`);
        }
        this._checkReadonly(asset);
        source = asset.source;
        const sourceUuid = asset.uuid;
        const requestedTarget = target;
        target = this._checkOverwrite(target, option, this._isMoveTargetOccupied);
        await assertTargetTreeFormat(source, target);
        assertNoConflictingSceneSibling(target, source);
        const queryTarget = (): IAsset | null => {
            if (request && target === request.target) {
                return request.targetUuid ? assetQuery.queryAsset(request.targetUuid) : null;
            }
            return assetQuery.queryAsset(target);
        };
        let indexedTarget = queryTarget();
        const affectedGraphs = this._queryAnimationGraphAssetsAt(source, indexedTarget?.uuid ?? target);
        return this._runAnimationGraphExternalWrites(affectedGraphs, async () => {
            if (guard) {
                request = this._resolveMoveRequest(sourceRequest, targetRequest);
                guard(request);
            }
            assertNoConflictingSceneSibling(target, source);
            indexedTarget = queryTarget();
            if (target !== requestedTarget && this._isMoveTargetOccupied(target)) {
                throw new Error('The generated asset move destination changed before writing. Run preflightMoveAsset again.');
            }
            if (this._reservedImportTargetPaths.has(this._getImportTargetKey(target))) {
                throw new Error('The move destination is currently reserved by an asset import.');
            }
            if (guard && target !== requestedTarget) {
                // The generated name must satisfy the same indexed-scope restriction.
                this._resolveMoveRequest(sourceRequest, target);
            }
            const fileOptions = option ? { ...option } : undefined;
            if (fileOptions) {
                delete fileOptions.preflightToken;
            }
            const targetIndexed = indexedTarget !== null;
            const targetDB = this._getMoveTargetDB(target);
            await moveAssetSource(source, target, fileOptions);

            if (!targetIndexed && targetDB === asset._assetDB) {
                // An unoccupied same-DB destination can reuse the source asset
                // and publish its normal change notification.
                await assetDBManager.addTask(this._refreshAsset.bind(this), [target]);
                // 因为文件被移走之后，文件夹的 mtime 会变化，所以要主动刷新一次被移走文件的文件夹
                // 必须在目标位置文件刷新完成后再刷新，如果放到前面，会导致先识别到文件被删除，触发 delete 后再发送 add
                await assetDBManager.addTask(this._refreshAsset.bind(this), [dirname(source)]);
            } else {
                // Release the source UUID before replacing an indexed target or
                // importing into another DB. Otherwise Asset DB rewrites the UUID
                // as a duplicate, or reuses an asset owned by the wrong DB.
                await assetDBManager.addTask(this._refreshAsset.bind(this), [source, false]);
                await assetDBManager.addTask(this._refreshAsset.bind(this), [target, true, { reloadMetadata: targetIndexed }]);
            }
            console.debug(`move asset from ${source} -> ${target} success`);
            const moved = assetQuery.queryAssetInfo(sourceUuid, ASSET_TREE_INFO_DATA_KEYS);
            const expectedUrl = targetDB
                ? `db://${targetDB.options.name}/${relative(targetDB.options.target, target).replace(/\\/g, '/')}`
                : queryUrl(target);
            const expectedDatabaseUrl = /^db:\/\/[^/]+/.exec(expectedUrl)?.[0];
            const matchesDestination = moved && (moved.url === expectedUrl || (
                expectedDatabaseUrl && moved.url.startsWith(`${expectedDatabaseUrl}/`)
                && this._isSameFilesystemPath(url2path(moved.url), target)
            ));
            if (!moved || moved.uuid !== sourceUuid || !matchesDestination) {
                throw new Error(`Asset was moved but its refreshed information is unavailable: ${target}`);
            }
            return moved;
        });
    }

    /**
     * 重命名某个资源
     * @param source 
     * @param newName
     */
    async renameAsset(source: string, newName: string, option?: AssetOperationOption) {
        return await assetDBManager.addTask(this._renameAsset.bind(this), [source, newName, option]);
    }

    private async _renameAsset(source: string, newName: string, option?: AssetOperationOption) {
        console.debug(`start rename asset from ${source} -> ${newName}...`);
        const asset = assetQuery.queryAsset(source);
        if (!asset) {
            throw new Error(`asset in source file ${source} not exists`);
        }
        this._checkReadonly(asset);
        source = asset.source;
        this._checkExists(source);
        this._checkRenameNewName(asset, newName);

        let target = join(dirname(source), newName);
        target = this._checkOverwrite(target, option);
        await assertTargetTreeFormat(source, target);
        assertNoConflictingSceneSibling(target, source);
        // 源地址不能被目标地址包含，也不能相等
        if (target.startsWith(join(source, '/'))) {
            throw new Error(`${i18n.t('assets.rename_asset.fail.parent')} \nsource: ${source}\ntarget: ${target}`);
        }

        const affectedGraphs = this._queryAnimationGraphAssetsAt(source, target);
        await this._runAnimationGraphExternalWrites(affectedGraphs, async () => {
            const temp = join(dirname(target), '.rename_temp');

            // 改到临时路径，然后刷新，删除原来的缓存
            await renamePath(source + '.meta', temp + '.meta');
            await renamePath(source, temp);
            await this._refreshAsset(source, false);

            // 改为真正的路径，然后刷新，用新名字重新导入
            await renamePath(temp + '.meta', target + '.meta');
            await renamePath(temp, target);
            await this._refreshAsset(target);
            // TODO 返回资源信息
            console.debug(`rename asset from ${source} -> ${target} success`);
        });
    }

    /**
     * 移除资源
     * @param path 
     * @returns 
     */
    async removeAsset(uuidOrURLOrPath: string, options: DeleteAssetOptions = { useTrash: true }): Promise<IAssetInfo | null> {
        const asset = assetQuery.queryAsset(uuidOrURLOrPath);
        if (!asset) {
            throw new Error(`${i18n.t('assets.delete_asset.fail.unexist')} \nsource: ${uuidOrURLOrPath}`);
        }
        this._checkReadonly(asset);

        if (asset._parent) {
            throw new Error(`子资源无法单独删除，请传递父资源的 URL 地址`);
        }
        const path = asset.source;
        return this._runAnimationGraphExternalWrites(this._queryAnimationGraphAssetsAt(asset.source), async () => {
            const res = await assetDBManager.addTask(this._removeAsset.bind(this), [path, options]);
            return res ? assetQuery.encodeAsset(asset) : null;
        });
    }

    private async _runAnimationGraphExternalWrite<T>(asset: IAsset | null | undefined, write: () => Promise<T>): Promise<T> {
        return this._runAnimationGraphExternalWrites(asset ? [asset] : [], write);
    }

    private _queryAnimationGraphAssetsAt(...pathsOrUrlsOrUuids: string[]): IAsset[] {
        const result = new Map<string, IAsset>();
        let allAssets: IAsset[] | undefined;
        const queryAllAssets = () => {
            if (allAssets) {
                return allAssets;
            }
            // Some embedders and tests expose only the single-asset query surface.
            // File operations do not need a full database scan in that case.
            allAssets = typeof assetQuery.queryAssets === 'function'
                ? assetQuery.queryAssets()
                : [];
            return allAssets;
        };
        for (const pathOrUrlOrUuid of pathsOrUrlsOrUuids) {
            const root = assetQuery.queryAsset(pathOrUrlOrUuid);
            if (!root) {
                continue;
            }
            const candidates = root.meta?.importer === 'database'
                ? queryAllAssets().filter((asset) => this._isAssetInDatabase(root, asset))
                : this._isAssetDirectory(root)
                    ? queryAllAssets().filter((asset) => this._isSameFilesystemPath(root.source, asset.source) || utils.Path.contains(root.source, asset.source))
                    : [root];
            for (const asset of candidates) {
                if (this._isAnimationGraphAsset(asset)) {
                    result.set(asset.uuid, asset);
                }
            }
        }
        return Array.from(result.values()).sort((left, right) => left.uuid.localeCompare(right.uuid));
    }

    private _isAssetDirectory(asset: IAsset): boolean {
        try {
            return typeof asset.isDirectory === 'function' && asset.isDirectory();
        } catch {
            return false;
        }
    }

    private _isAssetInDatabase(databaseRoot: IAsset, asset: IAsset): boolean {
        const databaseUrl = databaseRoot.source.replace(/[\\/]+$/, '');
        const assetUrl = typeof asset.url === 'string' ? asset.url : '';
        if (assetUrl === databaseUrl || assetUrl.startsWith(`${databaseUrl}/`) || assetUrl.startsWith(`${databaseUrl}@`)) {
            return true;
        }

        const databaseName = databaseRoot.meta?.name || databaseRoot.meta?.id || databaseUrl.slice('db://'.length);
        return asset._assetDB?.options?.name === databaseName;
    }

    private _isAnimationGraphAsset(asset: IAsset): boolean {
        return asset.meta?.importer === 'animation-graph' || (asset as any).type === 'cc.animation.AnimationGraph';
    }

    private async _runAnimationGraphExternalWrites<T>(assets: IAsset[], write: () => Promise<T>): Promise<T> {
        if (!assets.length) {
            return write();
        }
        // Dynamically require the service to keep the asset operation module independent from
        // the document service during module initialization.
        const animationGraph = require('../animation-graph-service').default as {
            runExternalWrites<TResult>(uuids: string[], task: () => Promise<TResult>): Promise<TResult>;
        };
        return animationGraph.runExternalWrites(assets.map((asset) => asset.uuid), write);
    }

    private async _removeAsset(path: string, options: DeleteAssetOptions = { useTrash: true }): Promise<boolean> {
        let res = false;
        await removeAssetSource(path, { useTrash: options.useTrash !== false });
        // removeAsset() may already be running inside the Animation Graph document queue.
        // Calling the public refreshAsset() here would enqueue the same graph again and
        // deadlock while the outer delete waits for this refresh to finish.
        await assetDBManager.addTask(this._refreshAsset.bind(this), [path]);
        res = true;
        console.debug(`remove asset ${path} success`);
        return res;
    }
}

export const assetOperation = new AssetOperation();
export default assetOperation;

/**
 * 移动文件
 * @param file
 */
export async function moveFile(source: string, target: string, options?: IMoveOptions) {

    if (!options || !options.overwrite) {
        options = { overwrite: false }; // fs move 要求实参 options 要有值
    }
    const tempDir = join(assetConfig.data.tempRoot, 'move-temp');
    const relativePath = relative(assetConfig.data.root, target);
    try {
        if (!utils.Path.contains(source, target)) {
            await move(source + '.meta', target + '.meta', { overwrite: true }); // meta 先移动
            await move(source, target, options);
            return;
        }
        // assets/scripts/scripts -> assets/scripts 直接操作会报错，需要分次执行
        // 清空临时目录
        await remove(join(tempDir, relativePath));
        await remove(join(tempDir, relativePath) + '.meta');

        // 先移动到临时目录
        await move(source + '.meta', join(tempDir, relativePath) + '.meta', { overwrite: true }); // meta 先移动
        await move(source, join(tempDir, relativePath), { overwrite: true });

        // 再移动到目标目录
        await move(join(tempDir, relativePath) + '.meta', target + '.meta', { overwrite: true }); // meta 先移动
        await move(join(tempDir, relativePath), target, options);
    } catch (error) {
        console.error(`asset db moveFile from ${source} -> ${target} fail!`);
        console.error(error);
    }
}
