'use strict';

import { Asset } from '@cocos/asset-db';
import { readJSON } from 'fs-extra';
import { basename, extname } from 'path';

import { AssetHandler } from '../../../@types/protected';
import { writePath } from '../../../manager/filesystem';
import { getDependList, removeNull } from '../../utils';
import { resolveAssetReferencesForImporter } from '../../utils/resolve-asset-references';
import {
    ALL_SCENE_EXTS,
    resolveFreshProjectFormatMode,
    TEXT_SCENE_EXT,
} from '../../../../tscene/format-registry';
import {
    compileTsceneSource,
    CONSUMED_FACTS_KEY,
    findImportSibling,
    isTsceneSource,
    liveProjectFormatMode,
    resolveLiveProjectPaths,
    SOURCE_DIGEST_KEY,
    UNKNOWN_FIELDS_KEY,
    UNRESOLVED_TYPES_KEY,
} from './tscene';

// Reserve importer versions for common contract changes. Text-only changes bump TSCENE_COMPILER_VERSION.
export const version = '1.1.50';
export const versionCode = 2;

export const SceneHandler: AssetHandler = {
    name: 'scene',
    assetType: 'cc.SceneAsset',
    createInfo: {
        async generateMenuInfo() {
            const templateDir = 'db://internal/default_file_content/scene';
            let useText = false;
            try {
                const { projectPath } = resolveLiveProjectPaths();
                useText = resolveFreshProjectFormatMode(projectPath) === 'text';
            } catch {
                useText = false;
            }
            const ext = useText ? TEXT_SCENE_EXT : '.scene';
            return ['3d', '2d', 'quality'].map((name) => ({
                group: 'scene',
                label: `i18n:assets.create_asset.scene.${name}`,
                name,
                fullFileName: name === '3d' ? `scene${ext}` : `scene-${name}${ext}`,
                template: `${templateDir}/${name}.scene`,
            }));
        },
    },

    importer: {
        version,
        versionCode,

        async import(asset: Asset) {
            if (asset instanceof Asset && !ALL_SCENE_EXTS.includes(asset.extname)) {
                throw new Error(`Invalid scene source extension: ${asset.source}`);
            }
            const sibling = findImportSibling(asset.source, 'scene');
            if (sibling) {
                asset.depend(sibling);
                throw new Error(
                    `[ASSET_FORMAT_COLLISION] Conflicting scene formats coexist in the same directory: ${basename(asset.source)} and ${basename(sibling)}`,
                );
            }

            const isText = isTsceneSource(asset.source);
            let source: any[];
            if (isText) {
                const compiled = compileTsceneSource(asset, 'scene');
                source = compiled.objects;
                asset.setData(UNRESOLVED_TYPES_KEY as any, compiled.unresolvedTypes);
                asset.setData(UNKNOWN_FIELDS_KEY as any, compiled.unknownFields);
                asset.setData(CONSUMED_FACTS_KEY as any, compiled.consumedFacts);
                asset.setData(SOURCE_DIGEST_KEY as any, compiled.sourceDigest);
            } else {
                source = await readJSON(asset.source);
                const name = basename(asset.source, extname(asset.source));
                let dirty = source[0]._name !== name;
                if (dirty) {
                    source[0]._name = name;
                    const index = findSceneNodeIndex(source);
                    if (index !== -1) source[index]._name = name;
                }
                try {
                    dirty = dirty || removeNull(source, asset.uuid);
                } catch (error) {
                    console.debug(error);
                }
                dirty = changeSceneUuid(source, asset.uuid) || dirty;
                if (dirty && !asset._assetDB?.options?.readonly && liveProjectFormatMode() !== 'text') {
                    const content = JSON.stringify(source, undefined, 2);
                    await writePath(asset.source, content);
                }
            }

            resolveAssetReferencesForImporter(asset, source);

            const serializeJSON = JSON.stringify(source, undefined, 2);
            await asset.saveToLibrary('.json', serializeJSON);
            const dependInfo = getDependList(serializeJSON);
            const sceneIndex = dependInfo.uuids.indexOf(asset.uuid);
            if (sceneIndex !== -1) dependInfo.uuids.splice(sceneIndex, 1);
            asset.setData('depends', dependInfo.uuids);
            asset.setData('dependScripts', dependInfo.dependScriptUuids);

            return true;
        },
    },
};

export default SceneHandler;

function changeSceneUuid(scene: any, uuid: string) {
    if (scene[1]._id !== uuid) {
        scene[1]._id = uuid;
        return true;
    }
    return false;
}

function findSceneNodeIndex(scene: Record<string, any>[]) {
    for (let i = 0; i < scene.length; i++) {
        if (scene[i].__type__ === 'cc.Scene') return i;
    }
    return -1;
}
