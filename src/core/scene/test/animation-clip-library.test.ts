class FakeAnimationClip {
    constructor(
        public _uuid: string,
        public name: string,
        public _tracks: unknown,
        public _events: unknown = [],
        public _embeddedPlayers: unknown = [],
        public _auxiliaryCurveEntries: unknown = [],
    ) {}
}

class FakeAnimation {
    private _clips: FakeAnimationClip[] = [];
    private _defaultClip: FakeAnimationClip | null = null;
    get defaultClip() {
        return this._defaultClip;
    }
    set defaultClip(clip: FakeAnimationClip | null) {
        this._defaultClip = clip;
        if (clip && !this._clips.some(item => item === clip || (clip._uuid && item?._uuid === clip._uuid))) {
            this._clips.push(clip);
            this.createState(clip);
        }
    }
    getState = jest.fn();
    createState = jest.fn();
    removeState = jest.fn();

    get clips() {
        return this._clips;
    }

    set clips(value: FakeAnimationClip[]) {
        for (const clip of value) {
            if (clip && !Array.isArray(clip._tracks)) {
                throw new TypeError('invalid clip tracks');
            }
            if (clip && !Array.isArray(clip._events)) {
                throw new TypeError('invalid clip events');
            }
            if (clip && !Array.isArray(clip._embeddedPlayers)) {
                throw new TypeError('invalid clip embedded players');
            }
            if (clip && !Array.isArray(clip._auxiliaryCurveEntries)) {
                throw new TypeError('invalid clip auxiliary curves');
            }
        }
        this._clips = value;
    }

    setRawClips(value: FakeAnimationClip[]) {
        this._clips = value;
    }
}

jest.mock('cc', () => ({
    Animation: FakeAnimation,
    AnimationClip: FakeAnimationClip,
    Node: class Node {},
    Scene: class Scene {},
    SkeletalAnimation: class SkeletalAnimation extends FakeAnimation {},
    animation: {
        AnimationController: class AnimationController {},
    },
    assetManager: {
        assets: {
            get: jest.fn(),
        },
        loadAny: jest.fn(),
    },
    js: {
        getClassName: jest.fn(),
    },
}));

(globalThis as any).EditorExtends = {
    Node: {
        getNode: jest.fn(),
        getNodeByPath: jest.fn(),
        getNodePath: jest.fn(),
    },
};

jest.mock('cc/editor/new-gen-anim', () => ({
    visitAnimationClipsInController: (controller: { graphClips: FakeAnimationClip[] }) => controller.graphClips,
}), { virtual: true });

const { isUsingBakedAnimation } = require('../scene-process/service/animation/scene-node');
const { rebindNodeAnimationClip, queryNodeAnimationData, resolveAnimationClip, rebindAnimationComponentClip } = require('../scene-process/service/animation/clip-library');

describe('animation clip library', () => {
    it('keeps skeletal clips outside the graph selectable when both components share a node', async () => {
        const { SkeletalAnimation, animation } = require('cc');
        const skeletal = new SkeletalAnimation();
        const controller = new animation.AnimationController();
        const clips = Array.from({ length: 18 }, (_, i) => new FakeAnimationClip('model@' + i, 'Clip' + i, []));
        skeletal.clips = clips;
        skeletal.defaultClip = clips[17];
        controller.graphClips = clips.slice(0, 13);
        const node = {
            getComponent: (ctor: unknown) => ctor === FakeAnimation ? skeletal : controller,
        };

        const data = await queryNodeAnimationData(node);
        expect(data.clips).toEqual(clips);
        expect(data.defaultClip).toBe(clips[0]);
        expect(resolveAnimationClip(data, 'model@17')).toBe(clips[17]);

        controller.graphClips = [];
        expect((await queryNodeAnimationData(node)).defaultClip).toBe(clips[17]);
        skeletal.defaultClip = new FakeAnimationClip('', 'Unbound', []);
        expect((await queryNodeAnimationData(node)).defaultClip).toBe(clips[0]);
    });

    it('keeps graph clips usable when component slots are missing', async () => {
        const { SkeletalAnimation, animation } = require('cc');
        const skeletal = new SkeletalAnimation();
        const controller = new animation.AnimationController();
        const graph = new FakeAnimationClip('graph', 'Graph', []);
        controller.graphClips = [graph];
        skeletal.setRawClips(null);
        const node = { getComponent: (ctor: unknown) => ctor === animation.AnimationController ? controller : skeletal };
        expect((await queryNodeAnimationData(node)).clips).toEqual([graph]);
        rebindNodeAnimationClip(node, graph);
        expect(skeletal.createState).not.toHaveBeenCalled();
    });

    it('refreshes only bound component clips and reports baked state alongside a controller', async () => {
        const { SkeletalAnimation, animation } = require('cc');
        const skeletal = new SkeletalAnimation();
        const controller = new animation.AnimationController();
        const graph = new FakeAnimationClip('graph', 'Graph', []);
        const old = new FakeAnimationClip('model@clip', 'Old', []);
        const updated = new FakeAnimationClip('model@clip', 'Updated', []);
        skeletal.clips = [old];
        skeletal.useBakedAnimation = true;
        controller.graphClips = [graph];
        const node = {
            getComponent: (ctor: unknown) => ctor === animation.AnimationController ? controller : skeletal,
        };

        expect(isUsingBakedAnimation(node)).toBe(true);
        skeletal.useBakedAnimation = false;
        expect(isUsingBakedAnimation(node)).toBe(false);
        rebindNodeAnimationClip(node, graph);
        expect(skeletal.clips).toEqual([old]);
        rebindNodeAnimationClip(node, updated);
        expect(skeletal.createState).toHaveBeenCalledWith(updated);
        expect(skeletal.defaultClip).toBeNull();
        expect(resolveAnimationClip(await queryNodeAnimationData(node), updated._uuid)).toBe(updated);
        skeletal.defaultClip = old;
        skeletal.setRawClips([]);
        skeletal.createState.mockClear();
        rebindNodeAnimationClip(node, updated);
        expect(skeletal.createState).toHaveBeenCalledTimes(1);
        expect(skeletal.defaultClip).toBe(updated);
        expect(skeletal.clips).toEqual([]);
    });

    it('refreshes only matching mixed-node slots without resetting other playback or the default', () => {
        const { SkeletalAnimation, animation } = require('cc');
        const skeletal = new SkeletalAnimation();
        const controller = new animation.AnimationController();
        const node = { getComponent: (ctor: unknown) => ctor === animation.AnimationController ? controller : skeletal };
        const old = new FakeAnimationClip('model@clip', 'Old', []);
        const updated = new FakeAnimationClip('model@clip', 'New', []);
        const unnamed = new FakeAnimationClip('model@other', '', null);
        const unrelated = new FakeAnimationClip('', 'New', []);
        const slots = [null, old, unnamed, unrelated, old, unnamed];
        skeletal.setRawClips(slots);
        skeletal.defaultClip = unnamed;
        skeletal.getState.mockImplementation((name: string) => ({ clip: name === 'Old' ? old : unrelated }));
        rebindNodeAnimationClip(node, updated);
        expect(skeletal.clips).toBe(slots);
        expect(slots).toEqual([null, updated, unnamed, unrelated, updated, unnamed]);
        expect(skeletal.defaultClip).toBe(unnamed);
        expect(unnamed._tracks).toBeNull();
        expect(skeletal.removeState).toHaveBeenCalledWith('Old');
        expect(skeletal.createState).not.toHaveBeenCalled();
    });

    it('rebindAnimationComponentClip drops stale unnamed clips before assigning Animation.clips', () => {
        const anim = new FakeAnimation();
        const stale = new FakeAnimationClip('stale-clip', '', null, null);
        const current = new FakeAnimationClip('current-clip', 'CurrentClip', []);
        anim.setRawClips([stale]);
        anim.defaultClip = current;

        expect(() => rebindAnimationComponentClip(anim as any, current as any)).not.toThrow();
        expect(anim.clips).toEqual([current]);
        expect(anim.defaultClip).toBe(current);
    });

    it('rebindAnimationComponentClip normalizes null runtime arrays on the bound clip', () => {
        const anim = new FakeAnimation();
        const current = new FakeAnimationClip('current-clip', 'CurrentClip', null, null, null, null);
        anim.defaultClip = current;

        expect(() => rebindAnimationComponentClip(anim as any, current as any)).not.toThrow();
        expect(current._tracks).toEqual([]);
        expect(current._events).toEqual([]);
        expect(current._embeddedPlayers).toEqual([]);
        expect(current._auxiliaryCurveEntries).toEqual([]);
        expect(anim.clips).toEqual([current]);
    });

    it('rebindAnimationComponentClip normalizes retained named clips before assigning Animation.clips', () => {
        const anim = new FakeAnimation();
        const retained = new FakeAnimationClip('retained-clip', 'RetainedClip', null, null, null, null);
        const current = new FakeAnimationClip('current-clip', 'CurrentClip', [], []);
        anim.setRawClips([retained]);
        anim.defaultClip = current;

        expect(() => rebindAnimationComponentClip(anim as any, current as any)).not.toThrow();
        expect(retained._tracks).toEqual([]);
        expect(retained._events).toEqual([]);
        expect(retained._embeddedPlayers).toEqual([]);
        expect(retained._auxiliaryCurveEntries).toEqual([]);
        expect(anim.clips).toEqual([retained, current]);
    });
});
