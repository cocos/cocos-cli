'use strict';

import { Asset } from '@cocos/asset-db';
import { readJSON } from 'fs-extra';
import { basename } from 'path';

import { AssetHandler } from '../../../@types/protected';
import { writePath } from '../../../manager/filesystem';
import { getDependList, removeNull } from '../../utils';
import { resolveAssetReferencesForImporter } from '../../utils/resolve-asset-references';
import {
    ALL_PREFAB_EXTS,
    resolveFreshProjectFormatMode,
    TEXT_PREFAB_EXT,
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
const version = '1.1.50';
const versionCode = 2;

export const PrefabHandler: AssetHandler = {
    name: 'prefab',
    assetType: 'cc.Prefab',
    open() {
        return false;
    },
    createInfo: {
        generateMenuInfo() {
            let useText = false;
            try {
                const { projectPath } = resolveLiveProjectPaths();
                useText = resolveFreshProjectFormatMode(projectPath) === 'text';
            } catch {
                useText = false;
            }
            const ext = useText ? TEXT_PREFAB_EXT : '.prefab';
            return [
                {
                    label: 'i18n:assets.create_asset.prefab',
                    fullFileName: `Node${ext}`,
                    template: `db://internal/default_file_content/${PrefabHandler.name}/default.prefab`,
                    group: 'scene',
                    name: 'default',
                },
            ];
        },
    },

    importer: {
        version,
        versionCode,

        async import(asset: Asset) {
            if (asset instanceof Asset && !ALL_PREFAB_EXTS.includes(asset.extname)) {
                throw new Error(`Invalid prefab source extension: ${asset.source}`);
            }
            const sibling = findImportSibling(asset.source, 'prefab');
            if (sibling) {
                asset.depend(sibling);
                throw new Error(
                    `[ASSET_FORMAT_COLLISION] Conflicting prefab formats coexist in the same directory: ${basename(asset.source)} and ${basename(sibling)}`,
                );
            }

            const isText = isTsceneSource(asset.source);
            const base = asset.basename || '';
            let source: any[];
            if (isText) {
                const compiled = compileTsceneSource(asset, 'prefab');
                source = compiled.objects;
                asset.setData(UNRESOLVED_TYPES_KEY as any, compiled.unresolvedTypes);
                asset.setData(UNKNOWN_FIELDS_KEY as any, compiled.unknownFields);
                asset.setData(CONSUMED_FACTS_KEY as any, compiled.consumedFacts);
                asset.setData(SOURCE_DIGEST_KEY as any, compiled.sourceDigest);
            } else {
                source = await readJSON(asset.source);
                let dirty =
                    source[0]._name !== base || source[1]._name !== base || source[0].persistent !== !!asset.userData.persistent;
                if (dirty) {
                    source[0]._name = base;
                    source[1]._name = base;
                    source[0].persistent = !!asset.userData.persistent;
                }
                try {
                    dirty = dirty || removeNull(source, asset.uuid);
                } catch (error) {
                    console.debug(error);
                }
                if (dirty && !asset._assetDB?.options?.readonly && liveProjectFormatMode() !== 'text') {
                    try {
                        await writePath(asset.source, JSON.stringify(source, undefined, 2));
                    } catch {
                        // Ignore read-only source files.
                    }
                }
            }

            resolveAssetReferencesForImporter(asset, source);

            const serializeJSON = JSON.stringify(source, undefined, 2);
            await asset.saveToLibrary('.json', serializeJSON);
            const dependInfo = getDependList(serializeJSON);
            asset.setData('depends', dependInfo.uuids);
            asset.setData('dependScripts', dependInfo.dependScriptUuids);
            asset.userData.syncNodeName = base;

            return true;
        },
    },
};

export default PrefabHandler;
