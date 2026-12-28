import { PendingReaders } from './pending-readers';
import { modelEnd, modelStart } from '../utils/model-profile';
import { Asset } from '@cocos/asset-db';
import { GltfpackOptions, GlTFUserData, MeshOptimizerOption } from '../../../@types/userDatas';
import { i18nTranslate, linkToAssetTarget } from '../../utils';
import { GltfConverter, readGltf } from '../utils/gltf-converter';
import { validateGlTf } from './validation';
import { resolveStandaloneScriptPath } from '../../../../base/standalone-script-path';
import fs, { existsSync, readJSON, stat } from 'fs-extra';
import { fork } from 'child_process';
import path from 'path';
import { GlobalPaths } from '../../../../../global';
import assetConfig from '../../../asset-config';
import { createFbxConverter } from '../utils/fbx-converter';
import { modelConvertRoutine } from '../utils/model-convert-routine';
import { fbxToGlTf } from './fbx-to-gltf';
import { I18nKeys } from '../../../../../i18n/types/generated';
import { isPerfSwitchEnabled } from '../../../../base/perf-switches';

class GlTfReaderManager {
    private _map = new Map<string, GltfConverter>();
    private _pending = new PendingReaders<Asset, Awaited<ReturnType<typeof createGlTfReader>>>();

    /**
     *
     * @param asset
     * @param injectBufferDependencies 是否当创建 glTF 转换器的时候同时注入 glTF asset 对其引用的 buffer 文件的依赖。
     */
    public async getOrCreate(asset: Asset, importVersion: string, injectBufferDependencies = false) {
        let result = this._map.get(asset.uuid);
        if (!result) {
            const coalesce = isPerfSwitchEnabled('gltfReaderCoalesce');
            const { converter, referencedBufferFiles } = coalesce
                ? await this._pending.request(asset, importVersion, () => createGlTfReader(asset, importVersion),
                    reader => this._map.set(asset.uuid, reader.converter))
                : await createGlTfReader(asset, importVersion);
            result = converter;
            if (!coalesce) this._map.set(asset.uuid, result);
            if (injectBufferDependencies) {
                for (const referencedBufferFile of referencedBufferFiles) {
                    asset.depend(referencedBufferFile);
                }
            }
        }
        return result;
    }

    public delete(asset: Asset) {
        this._pending.delete(asset);
        this._map.delete(asset.uuid);
    }
}

export const glTfReaderManager = new GlTfReaderManager();

export async function buildFbxConvertOptions(userData: GlTFUserData): Promise<Parameters<typeof createFbxConverter>[0]> {
    if (typeof userData.fbx?.smartMaterialEnabled === 'undefined') {
        (userData.fbx ??= {}).smartMaterialEnabled = await assetConfig.getProject<boolean>('fbx.material.smart') ?? false;
    }
    const options: Parameters<typeof createFbxConverter>[0] = {};
    options.unitConversion = userData.fbx?.unitConversion;
    options.animationBakeRate = userData.fbx?.animationBakeRate;
    options.preferLocalTimeSpan = userData.fbx?.preferLocalTimeSpan;
    options.smartMaterialEnabled = userData.fbx?.smartMaterialEnabled ?? false;
    // fbx.ts propertySchemaConfig 与 migrateFbxMatchMeshNames 的默认值均为 false；
    // 早期 .meta 的 userData.fbx 未持久化该字段，缺省回退必须与 schema 默认一致，否则多 primitive 网格子资产后缀 ID 会漂移。
    const matchMeshNamesFallback = !isPerfSwitchEnabled('fbxMatchMeshNamesDefaultFix');
    options.matchMeshNames = userData.fbx?.matchMeshNames ?? matchMeshNamesFallback;
    return options;
}

/**
 * 启动预导入阶段提前执行 FBX 原生转换（与正常 getFbxFilePath 共用 buildFbxConvertOptions 与同一 temp workspace）。
 * 通过 modelConvertRoutine 的 in-flight 去重保证同一 workspace 不会并发跑两次转换；skipPrintLogs 使日志只在正常导入打印一次。
 */
export async function preConvertFbxAsset(
    asset: Pick<Asset, 'source' | 'uuid' | 'userData'> & { _assetDB?: unknown },
    assetDB: Parameters<typeof modelConvertRoutine>[2],
    importerVersion: string | undefined,
): Promise<void> {
    const userData = (asset.userData || {}) as GlTFUserData;
    if (userData.legacyFbxImporter) {
        return;
    }
    const options = await buildFbxConvertOptions(userData);
    const fbxConverter = createFbxConverter(options);
    await modelConvertRoutine('fbx.FBX-glTF-conv', asset as Asset, assetDB, importerVersion as string, fbxConverter, { skipPrintLogs: true });
}

export async function getFbxFilePath(asset: Asset, importerVersion: string,) {
    const userData = asset.userData as GlTFUserData;
    let outGLTFFile: string;
    if (userData.legacyFbxImporter) {
        if (typeof userData.fbx?.smartMaterialEnabled === 'undefined') {
            (userData.fbx ??= {}).smartMaterialEnabled = await assetConfig.getProject<boolean>('fbx.material.smart') ?? false;
        }
        outGLTFFile = await fbxToGlTf(asset, asset._assetDB, importerVersion);
    } else {
        const options = await buildFbxConvertOptions(userData);
        const fbxConverter = createFbxConverter(options);
        const converted = await modelConvertRoutine('fbx.FBX-glTF-conv', asset, asset._assetDB, importerVersion, fbxConverter);
        if (!converted) {
            throw new Error(`Failed to import ${asset.source}`);
        }
        outGLTFFile = converted;
    }

    if (!userData.meshSimplify || !userData.meshSimplify.enable) {
        return outGLTFFile;
    }
    return await getOptimizerPath(asset, outGLTFFile, importerVersion, userData.meshSimplify);
}
export async function getGltfFilePath(asset: Asset, importerVersion: string) {
    const userData = asset.userData as GlTFUserData;
    if (!userData.meshSimplify || !userData.meshSimplify.enable) {
        return asset.source;
    }
    return await getOptimizerPath(asset, asset.source, importerVersion, userData.meshSimplify);
}

export function getOptimizerPath(asset: Asset, source: string, importerVersion: string, options: MeshOptimizerOption) {
    if (options.algorithm === 'gltfpack' && options.gltfpackOptions) {
        return _getOptimizerPath(asset, source, importerVersion, options.gltfpackOptions);
    }

    // 新的减面库直接在 mesh 子资源上处理
    return source;
}

/**
 * gltfpackOptions
 * @param asset
 * @param source
 * @param options
 * @returns
 */
async function _getOptimizerPath(asset: Asset, source: string, importerVersion: string, options: GltfpackOptions = {}): Promise<string> {
    const tmpDirDir = asset._assetDB.options.temp;
    const tmpDir = path.join(tmpDirDir, `gltfpack-${asset.uuid}`);
    fs.ensureDirSync(tmpDir);

    const out = path.join(tmpDir, 'out.gltf');
    const statusPath = path.join(tmpDir, 'status.json');

    const expectedStatus = {
        mtimeMs: (await stat(asset.source)).mtimeMs,
        version: importerVersion,
        options: JSON.stringify(options),
    };

    if (existsSync(out) && existsSync(statusPath)) {
        try {
            const json = await readJSON(statusPath);
            if (
                json.mtimeMs === expectedStatus.mtimeMs &&
                json.version === expectedStatus.version &&
                json.options === expectedStatus.options
            ) {
                return out;
            }
        } catch (error) { }
    }

    return new Promise((resolve) => {
        try {
            const cmd = resolveStandaloneScriptPath(path.join(GlobalPaths.workspace, 'node_modules/gltfpack/bin/gltfpack.js'));

            const args = [
                '-i',
                source, // 输入 GLTF
                '-o',
                out, // 输出 GLTF
            ];

            const cVlaue = options.c;
            if (cVlaue === '1') {
                args.push('-c');
            } else if (cVlaue === '2') {
                args.push('-cc');
            }

            // textures
            if (options.te) {
                args.push('-te');
            } // 主缓冲
            if (options.tb) {
                args.push('-tb');
            } //
            if (options.tc) {
                args.push('-tc');
            }
            if (options.tq !== 50 && options.tq !== undefined) {
                args.push('-tq');
                args.push(options.tq);
            }
            if (options.tu) {
                args.push('-tu');
            }

            // simplification
            if (options.si !== 1 && options.si !== undefined) {
                args.push('-si');
                args.push(options.si);
            }
            if (options.sa) {
                args.push('-sa');
            }

            // vertices
            if (options.vp !== 14 && options.vp !== undefined) {
                args.push('-vp');
                args.push(options.vp);
            }
            if (options.vt !== 12 && options.vt !== undefined) {
                args.push('-vt');
                args.push(options.vt);
            }
            if (options.vn !== 8 && options.vn !== undefined) {
                args.push('-vn');
                args.push(options.vn);
            }

            // animation
            if (options.at !== 16 && options.at !== undefined) {
                args.push('-at');
                args.push(options.at);
            }
            if (options.ar !== 12 && options.ar !== undefined) {
                args.push('-ar');
                args.push(options.ar);
            }
            if (options.as !== 16 && options.as !== undefined) {
                args.push('-as');
                args.push(options.as);
            }
            if (options.af !== 30 && options.af !== undefined) {
                args.push('-af');
                args.push(options.af);
            }
            if (options.ac) {
                args.push('-ac');
            }

            // scene
            if (options.kn) {
                args.push('-kn');
            }
            if (options.ke) {
                args.push('-ke');
            }

            // miscellaneous
            if (options.cf) {
                args.push('-cf');
            }
            if (options.noq || options.noq === undefined) {
                args.push('-noq');
            }
            if (options.v || options.v === undefined) {
                args.push('-v');
            }
            // if (options.h) { args.push'-h'; }

            const child = fork(cmd, args);
            child.on('exit', async (code) => {
                // if (error) { console.error(`Error: ${error}`); }
                // if (stderr) { console.error(`Error: ${stderr}`); }
                // if (stdout) { console.log(`${stdout}`); }

                await fs.writeFile(statusPath, JSON.stringify(expectedStatus, undefined, 2));
                resolve(out);
            });
        } catch (error) {
            console.error(error);
            resolve(source);
        }
    });
}
async function createGlTfReader(asset: Asset, importVersion: string) {
    let getFileFun: Function;
    if (asset.meta.importer === 'fbx') {
        getFileFun = getFbxFilePath;
    } else {
        getFileFun = getGltfFilePath;
    }

    const prepStart = modelStart();
    const glTfFilePath: string = await getFileFun(asset, importVersion);
    modelEnd(prepStart, 'prepare', asset.source, undefined, { file: glTfFilePath, version: importVersion });

    const isConvertedGlTf = glTfFilePath !== asset.source; // TODO: Better solution?

    // Validate.
    const userData = asset.userData as GlTFUserData;
    const skipValidation = userData.skipValidation === undefined ? true : userData.skipValidation;
    if (!skipValidation) {
        await validateGlTf(glTfFilePath, asset.source);
    }

    // Create.
    const parseStart = modelStart();
    const { glTF, buffers } = await readGltf(glTfFilePath);
    modelEnd(parseStart, 'parse', asset.source);
    const buffersStart = modelStart();

    const referencedBufferFiles: string[] = [];
    const loadedBuffers = await Promise.all(
        buffers.map(async (buffer): Promise<Buffer> => {
            if (Buffer.isBuffer(buffer)) {
                return buffer;
            } else {
                if (!isConvertedGlTf) {
                    // TODO: Better solution?
                    referencedBufferFiles.push(buffer);
                }
                return await fs.readFile(buffer);
            }
        }),
    );

    function getRepOfGlTFResource(group: string, index: number) {
        if (!Array.isArray(glTF[group])) {
            return '';
        } else {
            let groupNameI18NKey: I18nKeys;
            switch (group) {
                case 'meshes':
                    groupNameI18NKey = 'importer.gltf.gltf_asset_group_mesh';
                    break;
                case 'animations':
                    groupNameI18NKey = 'importer.gltf.gltf_asset_group_animation';
                    break;
                case 'nodes':
                    groupNameI18NKey = 'importer.gltf.gltf_asset_group_node';
                    break;
                case 'skins':
                    groupNameI18NKey = 'importer.gltf.gltf_asset_group_skin';
                    break;
                case 'samplers':
                    groupNameI18NKey = 'importer.gltf.gltf_asset_group_sampler';
                    break;
                default:
                    groupNameI18NKey = group as I18nKeys;
                    break;
            }
            const asset = glTF[group][index];
            if (typeof asset.name === 'string' && asset.name) {
                return i18nTranslate('importer.gltf.gltf_asset', {
                    group: i18nTranslate(groupNameI18NKey),
                    name: asset.name,
                    index,
                });
            } else {
                return i18nTranslate('importer.gltf.gltf_asset_no_name', {
                    group: i18nTranslate(groupNameI18NKey),
                    index,
                });
            }
        }
    }

    const logger: GltfConverter.Logger = (level, error, args) => {
        let message: string | undefined;
        switch (error) {
            case GltfConverter.ConverterError.UnsupportedAlphaMode: {
                const tArgs = args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.UnsupportedAlphaMode];
                message = i18nTranslate('importer.gltf.unsupported_alpha_mode', {
                    material: getRepOfGlTFResource('materials', tArgs.material),
                    mode: tArgs.mode,
                });
                break;
            }
            case GltfConverter.ConverterError.UnsupportedTextureParameter: {
                const tArgs = args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.UnsupportedTextureParameter];
                message = i18nTranslate('importer.gltf.unsupported_texture_parameter', {
                    sampler: '',
                    texture: getRepOfGlTFResource('textures', tArgs.texture),
                    type: i18nTranslate(
                        tArgs.type === 'minFilter'
                            ? 'importer.gltf.texture_parameter_min_filter'  
                            : tArgs.type === 'magFilter'
                                ? 'importer.gltf.texture_parameter_mag_filter'
                                : 'importer.texture.wrap_mode',
                    ),
                    value: '',
                });
                break;
            }
            case GltfConverter.ConverterError.UnsupportedChannelPath: {
                const tArgs = args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.UnsupportedChannelPath];
                message = i18nTranslate('importer.gltf.unsupported_channel_path', {
                    animation: getRepOfGlTFResource('animations', tArgs.animation),
                    channel: tArgs.channel,
                    path: tArgs.path,
                });
                break;
            }
            case GltfConverter.ConverterError.ReferenceSkinInDifferentScene: {
                const tArgs =
                    args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.ReferenceSkinInDifferentScene];
                message = i18nTranslate('importer.gltf.reference_skin_in_different_scene', {
                    node: getRepOfGlTFResource('nodes', tArgs.node),
                    skin: getRepOfGlTFResource('skins', tArgs.skin),
                });
                break;
            }
            case GltfConverter.ConverterError.DisallowCubicSplineChannelSplit: {
                const tArgs =
                    args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.DisallowCubicSplineChannelSplit];
                message = i18nTranslate('importer.gltf.disallow_cubic_spline_channel_split', {
                    animation: getRepOfGlTFResource('animations', tArgs.animation),
                    channel: tArgs.channel,
                });
                break;
            }
            case GltfConverter.ConverterError.FailedToCalculateTangents: {
                const tArgs = args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.FailedToCalculateTangents];
                message = i18nTranslate(
                    tArgs.reason === 'normal'
                        ? 'importer.gltf.failed_to_calculate_tangents_due_to_lack_of_normals'
                        : 'importer.gltf.failed_to_calculate_tangents_due_to_lack_of_uvs',
                    {
                        mesh: getRepOfGlTFResource('meshes', tArgs.mesh),
                        primitive: tArgs.primitive,
                    },
                );
                break;
            }
            case GltfConverter.ConverterError.EmptyMorph: {
                const tArgs = args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.EmptyMorph];
                message = i18nTranslate('importer.gltf.empty_morph', {
                    mesh: getRepOfGlTFResource('meshes', tArgs.mesh),
                    primitive: tArgs.primitive,
                });
                break;
            }
            case GltfConverter.ConverterError.UnsupportedExtension: {
                const tArgs = args as GltfConverter.ConverterErrorArgumentFormat[GltfConverter.ConverterError.UnsupportedExtension];
                message = i18nTranslate('importer.gltf.unsupported_extension', {
                    name: tArgs.name,
                    // required, // 是否在 glTF 里被标记为“必需”
                });
                break;
            }
        }

        const link = linkToAssetTarget(asset.uuid);
        switch (level) {
            case GltfConverter.LogLevel.Info:
            default:
                console.log(message, link);
                break;
            case GltfConverter.LogLevel.Warning:
                console.warn(message, link);
                break;
            case GltfConverter.LogLevel.Error:
                console.error(message, link);
                break;
            case GltfConverter.LogLevel.Debug:
                console.debug(message, link);
                break;
        }
    };

    if (buffersStart !== undefined) {
        modelEnd(buffersStart, 'buffers', asset.source, loadedBuffers.reduce((n, b) => n + b.byteLength, 0));
    }
    const converterStart = modelStart();
    const converter = new GltfConverter(glTF, loadedBuffers, glTfFilePath, {
        logger,
        userData: asset.userData as GlTFUserData,
        promoteSingleRootNode: (asset.userData as GlTFUserData)?.promoteSingleRootNode ?? false,
        generateLightmapUVNode: (asset.userData as GlTFUserData)?.generateLightmapUVNode ?? false,
    });

    modelEnd(converterStart, 'converter', asset.source);
    return { converter, referencedBufferFiles };
}
