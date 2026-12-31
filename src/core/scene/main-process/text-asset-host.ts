import { existsSync, readFileSync } from 'node:fs';
import assetConfig from '../../assets/asset-config';
import assetQuery from '../../assets/manager/query';
import { assetOwner } from '../../assets/manager/asset-owner';
import { waitForTextAssetImport } from '../../assets/manager/operation';
import {
    recordTextToolEdit, assertTextToolWriteFresh, computeSourceDigest, CONSUMED_FACTS_KEY, type ConsumedFacts, SOURCE_DIGEST_KEY, isTsceneSource, readExpectedSource,
} from '../../assets/asset-handler/assets/scene/tscene';
import type { TextToolToken } from '../../tscene/tool-write';
import { TsceneSaveConflictError } from '../../tscene/errors';
import { assertProjectFormatAllowsPath } from '../../tscene/format-registry';

/** Reverse RPC for the scene runtime. These operations are not part of the public asset manager. */
export const textAssetHost = {
    waitForTextAssetImport,
    recordTextToolEdit,

    assertAssetFormatAllowed(uuid: string): void {
        textAssetHost.assertSceneOpenTarget(uuid, false);
    },

    assertSceneOpenTarget(uuid: string, requireSource: boolean): void {
        const asset = assetQuery.queryAsset(uuid);
        const owner = asset && assetOwner(asset);
        if (!owner?.source) throw new Error('Missing scene or prefab ' + uuid);
        assertProjectFormatAllowsPath(assetConfig.data.root, owner.source, owner.url);
        if (requireSource && !existsSync(owner.source)) throw new Error('Missing scene or prefab ' + owner.url);
    },

    /** Refuses a tool's result while nothing has been published yet, if the scene file changed under it. */
    assertToolWriteFresh(uuid: string, auth?: TextToolToken): void {
        const asset = assetQuery.queryAsset(uuid);
        if (!asset && auth) throw new TsceneSaveConflictError(uuid, 'missing');
        if (asset) assertTextToolWriteFresh(asset, auth);
    },

    /** Read the actual source in Node, never through the browser runtime's fs stub. */
    queryTextSourceDigest(uuid: string): string | null {
        const asset = assetQuery.queryAsset(uuid);
        if (!asset?.source || !isTsceneSource(asset.source)) return null;
        try {
            return computeSourceDigest(readFileSync(asset.source, 'utf8'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
    },

    /** Preserve comments, formatting and the exact digest expected by earlier undo commands. */
    readTextPrefabSource(uuid: string, expectedDigest: string): string {
        const asset = assetQuery.queryAsset(uuid);
        if (!asset?.source || !/\.tprefab$/i.test(asset.source)) throw new TsceneSaveConflictError(uuid, 'missing');
        return readExpectedSource(asset, expectedDigest);
    },

    /** The compiler records the transitive prefab closure, including references resolved via aliases. */
    queryTextPrefabDependencies(uuid: string) {
        const root = assetQuery.queryAsset(uuid);
        if (!root) throw new Error('Missing scene or prefab ' + uuid);
        const facts = root.getData(CONSUMED_FACTS_KEY as any) as unknown as ConsumedFacts | undefined;
        const seen = new Set([uuid]);
        const dependencies: Array<{ uuid: string; file: string; digest: string; importedDigest?: string }> = [];
        for (const { key, state } of facts?.observedPrefabs ?? []) {
            if (state === 'missing' || state === 'unreadable') throw new Error('Missing prefab dependency ' + key);
            const id = state.split(':')[0];
            if (seen.has(id) || id.includes('@')) continue;
            seen.add(id);
            const asset = assetQuery.queryAsset(id);
            if (!asset) throw new Error('Missing prefab dependency ' + key);
            if (!asset.source || !/\.tprefab$/i.test(asset.source)) continue;
            const digest = this.queryTextSourceDigest(id);
            if (!digest) throw new Error('Missing prefab source ' + asset.source);
            dependencies.push({
                uuid: id,
                file: asset.source,
                digest,
                importedDigest: asset.getData(SOURCE_DIGEST_KEY as any) as unknown as string | undefined,
            });
        }
        return dependencies;
    },
};
