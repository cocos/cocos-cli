import {
    Animation,
    AnimationClip,
    Asset,
    deserialize,
    Node,
    animation,
    assetManager as ccAssetManager,
} from 'cc';
import type {
    IAnimationClipMenuItem,
    IAnimationClipsInfo,
} from '../../../common';
import type { IAnimationData } from './types';
import { clipUuid } from './utils';
import { getNodePath, queryAnimationComponent } from './scene-node';

// Only the editable clip is private. Referenced assets (sprite frames, embedded
// clips, etc.) keep their engine identity, even if they are no longer cached.
export function createWorkingClip(source: AnimationClip): AnimationClip {
    const references = new Map<string, Asset>();
    const data = EditorExtends.serialize(source, {
        stringify: false,
        valueReplacer(_owner: object, _key: string | number, value: unknown) {
            if (value instanceof Asset && value.uuid) {
                references.set(value.uuid, value);
            }
            return value;
        },
    });
    const details = new deserialize.Details();
    const clip = deserialize(data, details);
    if (!(clip instanceof AnimationClip) || clip === source) {
        throw new Error('Failed to copy animation clip.');
    }
    details.assignAssetsBy(uuid => {
        const asset = references.get(uuid);
        if (!asset) {
            throw new Error(`Missing animation dependency: ${uuid}`);
        }
        return asset;
    });
    clip.onLoaded();
    return clip;
}

export async function queryNodeAnimationData(node: Node, options: { allowEmpty?: boolean } = {}): Promise<IAnimationData> {
    const animComp = queryAnimationComponent(node);
    if (!animComp) {
        throw new Error(`Animation component not found on node: ${getNodePath(node)}`);
    }

    let clips: AnimationClip[] = [];
    let defaultClip: AnimationClip | null = null;
    if (animComp instanceof Animation) {
        clips = (animComp.clips || []).filter((clip): clip is AnimationClip => Boolean(clip?.name));
        defaultClip = animComp.defaultClip || clips[0] || null;
        if (defaultClip?.name) {
            clips.push(defaultClip);
        }
    } else {
        clips = (await visitAnimationClipsInController(animComp))
            .filter((clip): clip is AnimationClip => Boolean(clip?.name));
        const component = node.getComponent(Animation);
        defaultClip = clips[0] || component?.defaultClip || null;
        if (component) {
            clips.push(...(component.clips || []).filter((clip): clip is AnimationClip => Boolean(clip?.name)));
            if (component.defaultClip?.name) {
                clips.push(component.defaultClip);
            }
        }
    }

    clips = uniqAnimationClips(clips);
    if (!defaultClip?.name || !clipUuid(defaultClip)) {
        defaultClip = clips[0] || null;
    }
    if (clips.length === 0 || !defaultClip) {
        if (options.allowEmpty) {
            return { node, animComp, clips, defaultClip };
        }
        throw new Error(`Animation clips not found on node: ${getNodePath(node)}`);
    }

    return { node, animComp, clips, defaultClip };
}

export async function queryAnimationClipsInfo(rootNode: Node): Promise<IAnimationClipsInfo> {
    const animData = await queryNodeAnimationData(rootNode, { allowEmpty: true });
    return {
        rootUuid: rootNode.uuid,
        rootPath: getNodePath(rootNode),
        clipsMenu: decodeClipsMenu(animData.clips),
        defaultClip: clipUuid(animData.defaultClip),
    };
}

export function resolveAnimationClip(animData: IAnimationData, uuid?: string): AnimationClip {
    const targetUuid = uuid || clipUuid(animData.defaultClip);
    const clip = animData.clips.find((item) => clipUuid(item) === targetUuid);
    if (!clip) {
        throw new Error(`Animation clip not found: ${targetUuid}`);
    }
    return clip;
}

export function decodeClipsMenu(clips: AnimationClip[]): IAnimationClipMenuItem[] {
    return clips.map((clip) => ({
        uuid: clipUuid(clip),
        name: clip.name,
    }));
}

export function uniqAnimationClips(clips: AnimationClip[]): AnimationClip[] {
    const seen = new Set<string>();
    const result: AnimationClip[] = [];
    for (const clip of clips) {
        const uuid = clipUuid(clip);
        if (!uuid || seen.has(uuid)) {
            continue;
        }
        seen.add(uuid);
        result.push(clip);
    }
    return result;
}

export async function visitAnimationClipsInController(controller: animation.AnimationController): Promise<AnimationClip[]> {
    const system = (globalThis as any).System;
    if (system?.import) {
        const mod = await system.import('cc/editor/new-gen-anim');
        if (typeof mod?.visitAnimationClipsInController === 'function') {
            return Array.from(mod.visitAnimationClipsInController(controller) as Iterable<AnimationClip>);
        }
    }

    const mod = await import('cc/editor/new-gen-anim');
    if (typeof mod.visitAnimationClipsInController !== 'function') {
        throw new Error('visitAnimationClipsInController is not available.');
    }
    return Array.from(mod.visitAnimationClipsInController(controller) as Iterable<AnimationClip>);
}

export function setDefaultClipPreservingSlots(component: Animation, clip: AnimationClip | null): void {
    const slots = component.clips;
    // The engine otherwise appends a default-only clip and creates a state over a namesake.
    if (!clip || slots.includes(clip)) {
        component.defaultClip = clip;
        return;
    }
    slots.push(clip);
    try {
        component.defaultClip = clip;
    } finally {
        slots.pop();
    }
}

export async function loadAnimationClip(uuid: string): Promise<AnimationClip | null> {
    const cached = ccAssetManager.assets.get(uuid);
    if (cached instanceof AnimationClip) {
        return cached;
    }

    return await new Promise((resolve, reject) => {
        ccAssetManager.loadAny(uuid, (error, asset: AnimationClip) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(asset instanceof AnimationClip ? asset : null);
        });
    });
}
