let constructedState: any = null;

jest.mock('cc', () => ({
    AnimationClip: class AnimationClip {},
    Node: class Node {},
    AnimationState: class AnimationState {
        clip: unknown;
        initialize = jest.fn();
        destroy = jest.fn();

        constructor(clip: unknown) {
            this.clip = clip;
            constructedState = this;
            Object.defineProperty(this, '_curveLoaded', {
                set() {
                    throw new Error('private curve flag should not be written');
                },
            });
        }
    },
}));

const { AnimationStateRegistry } = require('../scene-process/service/animation/state-registry');

describe('AnimationStateRegistry', () => {
    beforeEach(() => {
        constructedState = null;
    });

    it('creates and initializes animation state without touching private curve flags', () => {
        const rootNode = {};
        const clip = {};
        const registry = new AnimationStateRegistry(() => rootNode);

        const state = registry.create('clip-uuid', clip);

        expect(state).toBe(constructedState);
        expect(state.initialize).toHaveBeenCalledWith(rootNode);
    });

    it('normalizes null clip events before initializing animation state', () => {
        const rootNode = {};
        const clip = { events: null };
        const registry = new AnimationStateRegistry(() => rootNode);

        registry.create('clip-uuid', clip);

        expect(clip.events).toEqual([]);
    });

    it('keeps working clips across state rebuilds and drops them at session end', () => {
        const registry = new AnimationStateRegistry(() => ({}));
        const clip = { events: [] };
        const first = registry.create('a', clip);
        const second = registry.create('b', { events: [] });
        registry.reset('a');
        expect(first.destroy).toHaveBeenCalledTimes(1);
        expect(registry.getOrCreate('a').clip).toBe(clip);
        expect(registry.getOrCreate('b')).toBe(second);
        registry.clear();
        expect(() => registry.getOrCreate('a')).toThrow('not open');
    });
});
