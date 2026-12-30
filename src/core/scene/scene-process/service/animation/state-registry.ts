import {
    AnimationClip,
    AnimationState,
    Node,
} from 'cc';
import { ensureClipEvents } from './utils';

export class AnimationStateRegistry {
    // Keep the working clip across evaluator rebuilds, including intermediate
    // frame queries in a batch of operations. Never reload it from a component.
    private readonly _entries = new Map<string, { clip: AnimationClip; state?: AnimationState }>();

    constructor(private readonly _getRootNode: () => Node) {}

    get(uuid: string): AnimationState | undefined {
        return this._entries.get(uuid)?.state;
    }

    getOrCreate(uuid: string): AnimationState {
        const entry = this._entries.get(uuid);
        if (!entry) {
            throw new Error(`Animation clip is not open: ${uuid}`);
        }
        return entry.state ?? this.create(uuid, entry.clip);
    }

    create(uuid: string, clip: AnimationClip): AnimationState {
        this.reset(uuid);
        ensureClipEvents(clip);
        const state = new AnimationState(clip);
        state.initialize(this._getRootNode());
        this._entries.set(uuid, { clip, state });
        return state;
    }

    reset(uuid: string): void {
        const entry = this._entries.get(uuid);
        if (entry?.state) {
            destroyAnimationState(entry.state);
            entry.state = undefined;
        }
    }

    retarget(uuid: string, nextUuid: string, name: string): void {
        const entry = this._entries.get(uuid);
        if (!entry) {
            throw new Error(`Animation clip is not open: ${uuid}`);
        }
        entry.clip.name = name;
        this._entries.delete(uuid);
        this._entries.set(nextUuid, entry);
    }

    remove(uuid: string): void {
        this.reset(uuid);
        this._entries.delete(uuid);
    }

    clear(): void {
        for (const uuid of this._entries.keys()) {
            this.remove(uuid);
        }
    }
}

function destroyAnimationState(state: AnimationState): void {
    try {
        state.destroy();
    } catch (e) {
        console.warn('[Animation] destroy animation state failed:', e);
    }
}
