class FakeAnimationClip {
    constructor(
        public _uuid: string,
        public name: string,
        public _tracks: unknown,
    ) {}
}

class FakeAnimation {
    clips: (FakeAnimationClip | null)[] | null = [];
    defaultClip: FakeAnimationClip | null = null;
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
const { queryNodeAnimationData, resolveAnimationClip } = require('../scene-process/service/animation/clip-library');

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
        skeletal.clips = null;
        const node = { getComponent: (ctor: unknown) => ctor === animation.AnimationController ? controller : skeletal };
        expect((await queryNodeAnimationData(node)).clips).toEqual([graph]);
        expect(skeletal.clips).toBeNull();
    });

    it('reports baked state alongside a controller', async () => {
        const { SkeletalAnimation, animation } = require('cc');
        const skeletal = new SkeletalAnimation();
        const controller = new animation.AnimationController();
        skeletal.useBakedAnimation = true;
        const node = {
            getComponent: (ctor: unknown) => ctor === animation.AnimationController ? controller : skeletal,
        };

        expect(isUsingBakedAnimation(node)).toBe(true);
        skeletal.useBakedAnimation = false;
        expect(isUsingBakedAnimation(node)).toBe(false);
    });

    it('does not rewrite empty slots or missing bindings while querying clips', async () => {
        const anim = new FakeAnimation();
        const placeholder = new FakeAnimationClip('deleted', '', null);
        const slots = [null, placeholder];
        anim.clips = slots;
        const node = { getComponent: (ctor: unknown) => ctor === FakeAnimation ? anim : null };
        await expect(queryNodeAnimationData(node)).rejects.toThrow('Animation clips not found');
        expect((await queryNodeAnimationData(node, { allowEmpty: true })).clips).toEqual([]);
        expect(anim.clips).toBe(slots);
        expect(placeholder._tracks).toBeNull();
    });
});
