import {
    AnimationClip,
    Node,
} from 'cc';
import { Rpc } from '../../rpc';
import { isSkeletonClip } from './scene-node';
import { saveSkeletonAnimationMeta } from './skeleton-meta';
import type { IAnimationSession } from './types';

export async function saveAnimationServiceClip(options: {
    session: IAnimationSession;
    rootNode: Node;
    clip: AnimationClip;
    target?: string;
}): Promise<boolean> {
    const { session, rootNode, clip, target } = options;
    if (target) {
        if (isSkeletonClip(session.clipUuid, rootNode)) {
            throw new Error('Save As is not supported for skeletal animation clips.');
        }

        const content = EditorExtends.serialize(clip);
        const assetInfo = await Rpc.getInstance().request('assetManager', 'createAsset', [{
            target,
            content,
            overwrite: true,
        }]);
        if (!assetInfo) {
            throw new Error(`Animation clip Save As failed: ${target}`);
        }
        return true;
    }

    const assetInfo = await Rpc.getInstance().request('assetManager', 'queryAssetInfo', [session.clipUuid, ['parent']]);
    if (!assetInfo) {
        throw new Error(`Animation clip asset not found: ${session.clipUuid}`);
    }
    if (assetInfo.parent) {
        await saveSkeletonAnimationMeta(assetInfo.uuid, clip);
        return true;
    }

    const content = EditorExtends.serialize(clip);
    await Rpc.getInstance().request('assetManager', 'saveAsset', [assetInfo.uuid, content]);
    return true;
}
