import {
    Animation,
    AnimationClip,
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

export async function queryNodeAnimationData(node: Node, preferredClipUuid?: string, options: { allowEmpty?: boolean; recoverClipBinding?: boolean } = {}): Promise<IAnimationData> {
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
    if (options.recoverClipBinding && (clips.length === 0 || !defaultClip) && preferredClipUuid && animComp instanceof Animation) {
        const recoveredClip = await loadAnimationClip(preferredClipUuid);
        if (recoveredClip?.name) {
            rebindAnimationComponentClip(animComp, recoveredClip);
            clips = uniqAnimationClips((animComp.clips || []).filter((clip): clip is AnimationClip => Boolean(clip?.name)));
            defaultClip = animComp.defaultClip?.name ? animComp.defaultClip : clips[0] || null;
        }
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
    const animData = await queryNodeAnimationData(rootNode, undefined, { allowEmpty: true });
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

export function rebindNodeAnimationClip(node: Node, clip: AnimationClip): void {
    const component = node.getComponent(Animation);
    if (!component) {
        return;
    }
    if (queryAnimationComponent(node) === component) {
        rebindAnimationComponentClip(component, clip);
        return;
    }

    // Assigning Animation.clips stops every state and may clear an unrelated default.
    const uuid = clipUuid(clip);
    const slots = component.clips;
    if (!Array.isArray(slots)) {
        return;
    }
    const isDefault = clipUuid(component.defaultClip) === uuid;
    if (!uuid || (!isDefault && !slots.some(item => clipUuid(item) === uuid))) {
        return;
    }
    ensureAnimationClipRuntimeArrays(clip);
    const previousNames = new Set<string>();
    slots.forEach((item, index) => {
        if (item && clipUuid(item) === uuid) {
            previousNames.add(item.name);
            slots[index] = clip;
        }
    });
    if (isDefault && component.defaultClip !== clip) {
        if (component.defaultClip) {
            previousNames.add(component.defaultClip.name);
        }
        setDefaultClipPreservingSlots(component, clip);
    }
    for (const name of previousNames) {
        if (name && name !== clip.name && clipUuid(component.getState(name)?.clip) === uuid) {
            component.removeState(name);
        }
    }
    if (clip.name) {
        const state = component.getState(clip.name);
        if (!state || clipUuid(state.clip) === uuid) {
            component.createState(clip);
        }
    }
}

export function rebindAnimationComponentClip(animComp: Animation, clip: AnimationClip): void {
    const uuid = clipUuid(clip);
    const currentDefaultUuid = animComp.defaultClip ? clipUuid(animComp.defaultClip) : '';
    let found = false;
    const clips: AnimationClip[] = [];
    ensureAnimationClipRuntimeArrays(clip);
    for (const item of animComp.clips || []) {
        if (!item) {
            continue;
        }
        if (clipUuid(item) === uuid) {
            found = true;
            clips.push(clip);
            continue;
        }
        if (!item.name) {
            continue;
        }
        ensureAnimationClipRuntimeArrays(item);
        clips.push(item);
    }
    if (!found) {
        clips.push(clip);
    }
    animComp.clips = uniqAnimationClips(clips);
    if (!currentDefaultUuid || currentDefaultUuid === uuid) {
        animComp.defaultClip = clip;
    }
}

function ensureAnimationClipRuntimeArrays(clip: AnimationClip): void {
    const clipAny = clip as any;
    ensureArrayProperty(clipAny, '_tracks');
    if (!Array.isArray(clipAny._events)) {
        clipAny.events = [];
        if (!Array.isArray(clipAny._events)) {
            clipAny._events = [];
        }
    }
    ensureArrayProperty(clipAny, '_embeddedPlayers');
    ensureArrayProperty(clipAny, '_auxiliaryCurveEntries');
}

function ensureArrayProperty(target: Record<string, unknown>, key: string): void {
    if (!Array.isArray(target[key])) {
        target[key] = [];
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
