import { Animation, type AnimationClip, type Node } from 'cc';
import { Rpc } from '../../rpc';
import { Service } from '../core';
import { loadAnimationClip } from './clip-library';
import { clipUuid } from './utils';

export function hasClipSource(uuid: string): Promise<boolean> {
    return Rpc.getInstance().request('assetManager', 'hasAssetSource', [uuid]);
}

/** Save the in-memory clip before replacing any binding or releasing the deleted source. */
export async function recoverAnimationClip(
    root: Node, clip: AnimationClip, uuid: string, target: string, isCurrent: () => boolean,
): Promise<AnimationClip> {
    if (!target || !target.toLowerCase().endsWith('.anim')) {
        throw new Error('Animation recovery requires a new .anim file.');
    }
    const component = root.getComponent(Animation);
    if (!component || !component.clips.some(item => clipUuid(item) === uuid)) {
        throw new Error('The deleted clip is no longer bound to the animation component.');
    }
    const content = EditorExtends.serialize(clip);
    const info = await Rpc.getInstance().request('assetManager', 'createAsset', [{ target, content, overwrite: false }]);
    const recovered = info?.uuid && info.uuid !== uuid ? await loadAnimationClip(info.uuid) : null;
    if (!recovered || clipUuid(recovered) !== info?.uuid) {
        throw new Error(`Failed to load recovered animation clip: ${target}`);
    }
    if (!isCurrent() || root.getComponent(Animation) !== component
        || !component.clips.some(item => clipUuid(item) === uuid)) {
        throw new Error(`Animation binding changed during recovery. A copy was saved to ${target}`);
    }

    const previous = component.clips.slice();
    const previousDefault = component.defaultClip;
    const recording = Service.Undo.beginRecording([component.uuid], { label: 'Recover Animation Clip' });
    try {
        component.clips = previous.map(item => clipUuid(item) === uuid ? recovered : item);
        if (clipUuid(previousDefault) === uuid) {
            component.defaultClip = recovered;
        }
        await Service.Undo.endRecording(recording);
    } catch (error) {
        Service.Undo.cancelRecording(recording);
        component.clips = previous;
        component.defaultClip = previousDefault;
        throw error;
    }
    return recovered;
}
