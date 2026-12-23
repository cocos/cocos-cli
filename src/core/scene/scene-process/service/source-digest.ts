import type { Prefab } from 'cc';
import { queryRegisteredService } from './core';
import { getRootSourceDigest } from './component/explicit-state';
import type { IAssetInfo } from '../../../assets/@types/public';
import { TsceneSaveConflictError } from '../../../tscene/errors';
import { Rpc } from '../rpc';

export async function assertTextSourceFresh(info: Pick<IAssetInfo, 'uuid' | 'url'>, expectedDigest?: string): Promise<string> {
    if (!expectedDigest) throw new TsceneSaveConflictError(info.url, 'baseline');
    const digest = await Rpc.getInstance().request('textAssetHost', 'queryTextSourceDigest', [info.uuid]);
    if (!digest) throw new TsceneSaveConflictError(info.url, 'missing');
    if (digest !== expectedDigest) throw new TsceneSaveConflictError(info.url, 'opened');
    return digest;
}

export function protectsPrefabWrites(): boolean {
    return queryRegisteredService<{ checksImplicitSaves: boolean }>('Editor')?.checksImplicitSaves === true;
}

export async function preflightLoadedPrefab(asset: Prefab) {
    const info = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [asset._uuid]);
    if (!info) {
        if (protectsPrefabWrites() && getRootSourceDigest(asset.data)) throw new TsceneSaveConflictError(asset._uuid, 'missing');
        return null;
    }
    if (!protectsPrefabWrites() || !/\.tprefab$/i.test(info.file || info.url || info.source)) return { info };
    const expectedDigest = getRootSourceDigest(asset.data);
    if (!expectedDigest) throw new TsceneSaveConflictError(info.url, 'baseline');
    const originalText = await Rpc.getInstance().request('textAssetHost', 'readTextPrefabSource', [info.uuid, expectedDigest]);
    return { info, expectedDigest, originalText };
}

export async function assertPrefabTargetFresh(asset: Prefab | undefined, info: IAssetInfo, confirmed?: string): Promise<string | undefined> {
    const text = /\.tprefab$/i.test(info.file || info.url || info.source);
    if (confirmed !== undefined) {
        if (!text) throw new Error('expectedDigest is only supported for text prefab targets');
        return assertTextSourceFresh(info, confirmed);
    }
    if (!protectsPrefabWrites() || !text) return undefined;
    if (asset) return assertTextSourceFresh(info, getRootSourceDigest(asset.data));
    // No loaded baseline for a new overwrite. Guard the window from preflight to write.
    const digest = await Rpc.getInstance().request('textAssetHost', 'queryTextSourceDigest', [info.uuid]);
    if (!digest) throw new TsceneSaveConflictError(info.url, 'missing');
    return digest;
}
