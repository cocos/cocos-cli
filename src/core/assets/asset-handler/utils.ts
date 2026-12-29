'use strict';

import type { CCON } from 'cc/editor/serialization';
import i18n from '../../base/i18n';
import { isPerfSwitchEnabled } from '../../base/perf-switches';
import { tryGetDependUuidStringsWasm } from './assets/utils/wasm-ascii-scan';
import { computeMp3DurationFromHeader } from './assets/utils/mp3-duration';
import Utils from '../../base/utils';
import { MissingClass } from '../../engine/editor-extends/missing-reporter/missing-class-reporter';
import { Asset } from '@cocos/asset-db';
import { IAssetMeta } from '../@types/private';
import type { I18nKeys } from '../../../i18n/types/generated';
declare const cc: any;

export function i18nTranslate<Key extends I18nKeys>(
    key: Key,
    ...args: any[]
): string {
    let translated = i18n.t(key);

    if (typeof args[0] === 'object') {
        const paramArgument = args[0];
        const matches = translated.match(/{(\w+)}/g);
        if (matches) {
            for (const match of matches) {
                const name = match.substr(1, match.length - 2);
                translated = translated.replace(match, paramArgument[name]);
            }
        }
    }

    return translated;
}
export function getDependUUIDList(content: string | CCON | Object, uuid?: string) {
    if (typeof content === 'string') {
        const fastArr = tryGetDependUuidStringsWasm(content, uuid);
        if (fastArr !== null) return fastArr;
        // 注意：此方法无法匹配出脚本引用的 uuid
        let arr = content.match(/[a-z0-9]{8}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{12}(@[a-z0-9]+){0,}/g);
        if (arr) {
            // https://stackoverflow.com/questions/32813720/nodejs-profiling-parent-in-sliced-string
            arr = JSON.parse(JSON.stringify(Array.from(new Set(arr)).filter((id) => id !== uuid)));
        }
        // const arr = content.match(/"__uuid__":( )?"[^"]+/g);
        return arr || [];
    }
    if (isPerfSwitchEnabled('u8DependListFastpath') && isPlainUint8ArrayWithoutType(content)) {
        MissingClass.reset();
        MissingClass.hasMissingClass = false;
        return [];
    }

    return getDeserializeResult(content).uuids;
}

export function getDependList(content: string | CCON | Object) {
    if (typeof content === 'string') {
        // TODO 此方式依赖了目前的字符串格式，有风险，但由于目前脚本加载无法在导入之前完成，无法正常反序列化
        const uuids = getDependUUIDList(content);
        const classTypes = content.match(/"__type__":\s*"([0-9a-zA-Z+/]{22,23})"/g);
        if (!isPerfSwitchEnabled('jsonWorkDedup')) {
            const dependScriptUuids = classTypes ? classTypes.toString().match(/[0-9a-zA-Z+/]{22,23}/g) || [] : [];

            // https://stackoverflow.com/questions/32813720/nodejs-profiling-parent-in-sliced-string
            return {
                uuids,
                dependScriptUuids: Array.from(new Set(dependScriptUuids.map((classId) => Utils.UUID.decompressUUID(classId)))),
            };
        }
        const scriptClassIds: string[] = [];
        if (classTypes) {
            for (let i = 0; i < classTypes.length; i++) {
                const item = classTypes[i];
                const openQuote = item.lastIndexOf('"', item.length - 2);
                scriptClassIds.push(item.slice(openQuote + 1, -1));
            }
        }
        return {
            uuids,
            dependScriptUuids: Array.from(new Set(scriptClassIds.map((classId) => Utils.UUID.decompressUUID(classId)))),
        };
    }
    if (isPerfSwitchEnabled('u8DependListFastpath') && isPlainUint8ArrayWithoutType(content)) {
        MissingClass.reset();
        MissingClass.hasMissingClass = false;
        return { uuids: [], dependScriptUuids: [] };
    }
    const info = getDeserializeResult(content);

    return {
        uuids: info.uuids,
        dependScriptUuids: info.dependScriptUuids,
    };
}

export function deserialize(json: CCON | Object) {
    return getDeserializeResult(json).instance;
}

function isPlainUint8ArrayWithoutType(content: unknown): content is Uint8Array {
    return content instanceof Uint8Array && !(content as Uint8Array & { __type__?: unknown }).__type__;
}

export function getDeserializeResult(json: CCON | Object) {
    const deserializeDetails = new cc.deserialize.Details();
    deserializeDetails.reset();
    MissingClass.reset();
    MissingClass.hasMissingClass = false;
    const dependScriptID = new Set();
    function classFinder(classId: string) {
        if (Utils.UUID.isUUID(classId)) {
            dependScriptID.add(Utils.UUID.decompressUUID(classId));
        }
        return MissingClass.classFinder(classId);
    }
    const deserializedAsset = cc.deserialize(json, deserializeDetails, {
        classFinder,
    });
    deserializeDetails.assignAssetsBy(function (uuid: string, options: { owner: object; prop: string; type: Function }) {
        const declaredType = options.type === cc.Asset ? cc.Class.attr(options.owner, options.prop).ctor : undefined;
        const type = declaredType && cc.js.isChildClassOf(declaredType, cc.Asset) ? declaredType : options.type;
        return EditorExtends.serialize.asAsset(uuid, type);
    });
    return {
        instance: deserializedAsset,
        uuids: deserializeDetails.uuidList,
        dependScriptUuids: Array.from(dependScriptID),
        classFinder: MissingClass.classFinder,
    };
}

export function linkToAssetTarget(uuid: string) {
    return `{asset(${uuid})}`;
}

/**
 * 判断 val 的值是否超出
 * @param val
 * @param min
 * @param max
 */
export function clamp(val: number, min: number, max: number) {
    return val < min ? min : val > max ? max : val;
}

/**
 * 获取一个像素的颜色值
 * @param data
 * @param x
 * @param y
 * @param imgWidth
 */
export function getPixiel(buffer: Buffer, x: number, y: number, imgWidth: number) {
    const idx = x * 4 + y * imgWidth * 4;
    return {
        r: buffer[idx],
        g: buffer[idx + 1],
        b: buffer[idx + 2],
        a: buffer[idx + 3],
    };
}

/**
 * 获取非透明像素的矩形大小
 * @param data
 * @param w
 * @param h
 * @param trimThreshold
 */
export function getTrimRect(buffer: Buffer, w: number, h: number, trimThreshold: number) {
    // A B C
    // D x F
    // G H I

    const threshold = trimThreshold;
    let tx = w;
    let ty = h;
    let tw = 0;
    let th = 0;
    let x;
    let y;

    // trim A B C
    for (y = 0; y < h; y++) {
        for (x = 0; x < w; x++) {
            if (getPixiel(buffer, x, y, w).a >= threshold) {
                ty = y;
                y = h;
                break;
            }
        }
    }
    // trim G H I
    for (y = h - 1; y >= ty; y--) {
        for (x = 0; x < w; x++) {
            if (getPixiel(buffer, x, y, w).a >= threshold) {
                th = y - ty + 1;
                y = 0;
                break;
            }
        }
    }
    // trim D
    for (x = 0; x < w; x++) {
        for (y = ty; y < ty + th; y++) {
            if (getPixiel(buffer, x, y, w).a >= threshold) {
                tx = x;
                x = w;
                break;
            }
        }
    }
    // trim F
    for (x = w - 1; x >= tx; x--) {
        for (y = ty; y < ty + th; y++) {
            if (getPixiel(buffer, x, y, w).a >= threshold) {
                tw = x - tx + 1;
                x = 0;
                break;
            }
        }
    }

    return [tx, ty, tw, th];
}

export function removeNull(sceneData: any, assetUuid: string): boolean {
    let hasNull = false;

    for (const nodeData of sceneData) {
        if (nodeData._children && nodeData._children.length) {
            for (let i = 0; i < nodeData._children.length; i++) {
                const el = nodeData._children[i];
                if (!el) {
                    nodeData._children.splice(i, 1);
                    hasNull = true;
                    console.warn(
                        i18n.t('importer.invalid_node_data', {
                            assetUuid,
                            type: i18n.t('importer.node'),
                            value: String(el),
                        }),
                    );
                    i--;
                    continue;
                }
            }
        }

        if (nodeData._components) {
            for (let i = 0; i < nodeData._components.length; i++) {
                const el = nodeData._components[i];
                if (!el) {
                    nodeData._components.splice(i, 1);
                    console.warn(
                        i18n.t('importer.invalid_node_data', {
                            assetUuid,
                            type: i18n.t('importer.component'),
                            value: String(el),
                        }),
                    );
                    hasNull = true;
                    i--;
                    continue;
                }
            }
        }
    }
    return hasNull;
}

async function findVsCode() {
    const appPath = '';
    // TODO

    return appPath;
}

export class MigrateStep {
    private resolveQueue: any[] = [];
    hold() {
        return new Promise<void>((resolve) => {
            this.resolveQueue.push(resolve);
            if (this.resolveQueue.length === 1) {
                resolve();
                // @ts-ignore
                resolve.hasResolve = true;
            }
        });
    }

    step() {
        const resolve = this.resolveQueue.shift();
        resolve && resolve();
        if (resolve && resolve.hasResolve) {
            this.step();
        }
    }
}

export async function openCode(asset: Asset): Promise<boolean> {
    return false;
}

/**
 * 将两个 meta 合并
 * 因为 meta 的可能被其他 asset 直接引用，所以不能直接覆盖
 * subMetas 里的数据是另一个 asset 的 meta，所以也需要拷贝
 * @param a 
 * @param b 
 */
export function mergeMeta(a: IAssetMeta, b: IAssetMeta) {
    Object.keys(b).map((key) => {
        if (key === 'subMetas') {
            Object.keys(b.subMetas).forEach((id) => {
                if (!a.subMetas[id]) {
                    a.subMetas[id] = {} as IAssetMeta;
                }
                mergeMeta(a.subMetas[id], b.subMetas[id]);
            });
            if (a.subMetas) {
                Object.keys(a.subMetas).forEach((id) => {
                    if (!(id in b.subMetas)) {
                        delete a.subMetas[id];
                    }
                });
            }
        } else {
            // @ts-ignore
            a[key] = b[key];
        }
    });
}

const mediaDurationCache = new Map<string, Promise<number>>();
const ffprobeWaitQueue: Array<() => void> = [];
let activeFfprobeCount = 0;
const MAX_CONCURRENT_FFPROBE = 8;

function drainFfprobeQueue() {
    while (activeFfprobeCount < MAX_CONCURRENT_FFPROBE && ffprobeWaitQueue.length > 0) {
        const next = ffprobeWaitQueue.shift()!;
        next();
    }
}

function runLimitedFfprobe<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const run = () => {
            activeFfprobeCount++;
            task().then(
                (value) => {
                    activeFfprobeCount--;
                    drainFfprobeQueue();
                    resolve(value);
                },
                (error) => {
                    activeFfprobeCount--;
                    drainFfprobeQueue();
                    reject(error);
                },
            );
        };
        if (activeFfprobeCount < MAX_CONCURRENT_FFPROBE) {
            run();
        } else {
            ffprobeWaitQueue.push(run);
        }
    });
}

export async function getMediaDuration(filePath: string) {
    const ffprobe = require('@ffprobe-installer/ffprobe');
    const ffprobePath = ffprobe.path;
    if (!isPerfSwitchEnabled('asyncMediaDuration')) {
        const { execSync } = require('child_process');
        const command = `"${ffprobePath}" -v error -show_entries format=duration -of csv=p=0 "${filePath}"`;
        try {
            const result = execSync(command).toString().trim();
            return parseFloat(result);
        } catch (error: any) {
            throw new Error(`获取媒体时长失败: ${error.message}`);
        }
    }

    const cached = mediaDurationCache.get(filePath);
    if (cached) {
        return cached;
    }
    const { execFile } = require('child_process');
    const runFfprobe = () => runLimitedFfprobe(() => new Promise<number>((resolve, reject) => {
        execFile(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath], {
            encoding: 'utf8',
            maxBuffer: 4 * 1024 * 1024,
        }, (error: Error | null, stdout: string | Buffer) => {
            if (error) {
                reject(new Error(`获取媒体时长失败: ${error.message}`));
                return;
            }
            resolve(parseFloat(String(stdout).trim()));
        });
    }));
    let task: () => Promise<number> = runFfprobe;
    if (isPerfSwitchEnabled('mp3FastDuration') && /\.mp3$/i.test(filePath)) {
        task = async () => {
            try {
                const { readFile } = require('fs-extra');
                const buf = await readFile(filePath);
                return computeMp3DurationFromHeader(buf);
            } catch (err) {
                console.warn(`[mp3-duration] fast header parse failed for ${filePath}, falling back to ffprobe: ${(err as Error)?.message || err}`);
                return runFfprobe();
            }
        };
    }
    const promise = task();
    mediaDurationCache.set(filePath, promise);
    try {
        return await promise;
    } catch (error) {
        mediaDurationCache.delete(filePath);
        throw error;
    }
}
