export {};

const mockRequest = jest.fn();

class MockAnimation {}
class MockSkeletalAnimation extends MockAnimation {}

jest.mock('cc', () => ({
    Animation: MockAnimation,
    SkeletalAnimation: MockSkeletalAnimation,
    AnimationClip: class AnimationClip {},
    Node: class Node {},
}));

jest.mock('cc/editor/embedded-player', () => ({
    getEmbeddedPlayersTag: Symbol('getEmbeddedPlayers'),
}));

jest.mock('../scene-process/rpc', () => ({
    Rpc: {
        getInstance: jest.fn(() => ({
            request: mockRequest,
        })),
    },
}));

(globalThis as any).EditorExtends = {
    serialize: jest.fn(() => 'serialized-clip'),
};

const { saveAnimationServiceClip } = require('../scene-process/service/animation/service-save');

const animationRoot = { getComponent: (type: unknown) => type === MockAnimation ? new MockAnimation() : null };
const skeletalRoot = { getComponent: (type: unknown) => type === MockSkeletalAnimation ? new MockSkeletalAnimation() : null };

describe('saveAnimationServiceClip', () => {
    beforeEach(() => {
        mockRequest.mockReset();
        (globalThis as any).EditorExtends.serialize.mockClear();
    });

    describe.each([
        { component: 'Animation', rootNode: animationRoot },
        { component: 'SkeletalAnimation', rootNode: skeletalRoot },
    ])('$component', ({ rootNode }) => {
        it('saves a standalone clip to the .anim source', async () => {
            const clip = { name: 'Run', speed: 4, events: [] };
            mockRequest.mockResolvedValueOnce({ uuid: 'clip-uuid', url: 'db://assets/anims/Run.anim' });

            await expect(saveAnimationServiceClip({
                session: { clipUuid: 'clip-uuid' }, rootNode, clip,
            })).resolves.toBe(true);

            expect(EditorExtends.serialize).toHaveBeenCalledWith(clip);
            expect(mockRequest.mock.calls).toEqual([
                ['assetManager', 'queryAssetInfo', ['clip-uuid']],
                ['assetManager', 'saveAsset', ['clip-uuid', 'serialized-clip']],
            ]);
        });

        it('saves an embedded clip to its sub-asset meta', async () => {
            const clipUuid = 'model-uuid@walk';
            const events = [{ frame: 0.5, func: 'step', params: [] }];
            mockRequest.mockResolvedValueOnce({ uuid: clipUuid, userData: { gltfIndex: 0 } });

            await expect(saveAnimationServiceClip({
                session: { clipUuid }, rootNode, clip: { speed: 2, events },
            })).resolves.toBe(true);

            expect(mockRequest.mock.calls).toEqual([
                ['assetManager', 'queryAssetMeta', [clipUuid]],
                ['assetManager', 'saveAssetMeta', [clipUuid, {
                    uuid: clipUuid,
                    userData: expect.objectContaining({ gltfIndex: 0, speed: 2, events }),
                }]],
            ]);
        });
    });

    it('does not fall back to writing a source file when sub-asset meta is missing', async () => {
        mockRequest.mockResolvedValueOnce(null);

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'model-uuid@walk' },
            rootNode: animationRoot,
            clip: { name: 'Walk' },
        })).rejects.toThrow('Animation clip meta not found: model-uuid@walk');

        expect(mockRequest).toHaveBeenCalledTimes(1);
    });

    it('keeps Save As disabled for a standalone clip on a SkeletalAnimation root', async () => {
        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'clip-uuid' },
            rootNode: skeletalRoot,
            clip: { name: 'Run' },
            target: '/project/assets/anims/RunCopy.anim',
        })).rejects.toThrow('Save As is not supported for skeletal animation clips.');

        expect(mockRequest).not.toHaveBeenCalled();
    });

    it('saves a clip copy to the requested target without saving the source asset', async () => {
        mockRequest.mockResolvedValueOnce({ uuid: 'new-clip-uuid', url: 'db://assets/anims/RunCopy.anim' });

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'clip-uuid' },
            rootNode: animationRoot,
            clip: { name: 'Run' },
            target: '/project/assets/anims/RunCopy.anim',
        })).resolves.toBe(true);

        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'createAsset', [{
            target: '/project/assets/anims/RunCopy.anim',
            content: 'serialized-clip',
            overwrite: true,
        }]);
    });

    it('forwards a Windows Save As path without rewriting it', async () => {
        const target = 'C:\\project\\assets\\anims\\RunCopy.anim';
        mockRequest.mockResolvedValueOnce({ uuid: 'new-clip-uuid', url: 'db://assets/anims/RunCopy.anim' });

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'clip-uuid' },
            rootNode: animationRoot,
            clip: { name: 'Run' },
            target,
        })).resolves.toBe(true);

        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'createAsset', [expect.objectContaining({ target })]);
    });

    it('fails instead of creating a clip at a hard-coded fallback path when asset info is missing', async () => {
        mockRequest.mockResolvedValueOnce(null);

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'missing-clip-uuid' },
            rootNode: animationRoot,
            clip: { name: 'Run' },
        })).rejects.toThrow('Animation clip asset not found: missing-clip-uuid');

        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['missing-clip-uuid']);
    });
});
