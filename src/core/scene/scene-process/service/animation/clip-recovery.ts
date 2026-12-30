import { Animation, type AnimationClip, type Node } from 'cc';
import { Rpc } from '../../rpc';
import { Service } from '../core';
import { loadAnimationClip, setDefaultClipPreservingSlots, visitAnimationClipsInController } from './clip-library';
import { queryAnimationComponent } from './scene-node';
import { clipUuid } from './utils';

export function hasClipSource(uuid: string): Promise<boolean> {
    return Rpc.getInstance().request('assetManager', 'hasAssetSource', [uuid]);
}

function isBound(component: Animation | null, uuid: string): component is Animation {
    return !!component && (clipUuid(component.defaultClip) === uuid || component.clips?.some(item => clipUuid(item) === uuid));
}

/** Graph-only edits are exported without rewriting the controller or switching sessions. */
export async function recoverAnimationClip(
    root: Node, clip: AnimationClip, uuid: string, target: string, isCurrent: () => boolean,
): Promise<AnimationClip | null> {
    if (!target || !target.toLowerCase().endsWith('.anim')) {
        throw new Error('Animation recovery requires a new .anim file.');
    }
    const component = root.getComponent(Animation);
    const canRebind = isBound(component, uuid);
    if (!canRebind) {
        const controller = queryAnimationComponent(root);
        if (!controller || controller instanceof Animation
            || !(await visitAnimationClipsInController(controller)).some(item => clipUuid(item) === uuid)
            || !isCurrent()) {
            throw new Error('The deleted clip is no longer bound to the animation component.');
        }
    }
    const content = EditorExtends.serialize(clip);
    const info = await Rpc.getInstance().request('assetManager', 'createAsset', [{ target, content, overwrite: false }]);
    if (!info?.uuid || info.uuid === uuid) {
        throw new Error(`Failed to create recovered animation clip: ${target}`);
    }
    if (!canRebind) {
        return null;
    }
    const recovered = await loadAnimationClip(info.uuid);
    if (!recovered || clipUuid(recovered) !== info.uuid) {
        throw new Error(`Failed to load recovered animation clip: ${target}`);
    }
    if (!isCurrent() || root.getComponent(Animation) !== component
        || !isBound(component, uuid)) {
        throw new Error(`Animation binding changed during recovery. A copy was saved to ${target}`);
    }

    const previous = component.clips.slice();
    const previousDefault = component.defaultClip;
    const recording = Service.Undo.beginRecording([component.uuid], { label: 'Recover Animation Clip' });
    try {
        if (previous.some(item => clipUuid(item) === uuid)) {
            component.clips = previous.map(item => clipUuid(item) === uuid ? recovered : item);
        }
        const nextDefault = clipUuid(previousDefault) === uuid ? recovered : previousDefault;
        if (component.defaultClip !== nextDefault) {
            setDefaultClipPreservingSlots(component, nextDefault);
        }
        await Service.Undo.endRecording(recording);
    } catch (error) {
        Service.Undo.cancelRecording(recording);
        component.clips = previous;
        setDefaultClipPreservingSlots(component, previousDefault);
        throw error;
    }
    return recovered;
}
