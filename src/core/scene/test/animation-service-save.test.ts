const mockRequest = jest.fn();
const mockIsSkeletonClip = jest.fn();
const mockSaveSkeletonAnimationMeta = jest.fn();

jest.mock('cc', () => ({
    AnimationClip: class AnimationClip {},
    Node: class Node {},
}));

jest.mock('../scene-process/rpc', () => ({
    Rpc: {
        getInstance: jest.fn(() => ({
            request: mockRequest,
        })),
    },
}));

jest.mock('../scene-process/service/animation/scene-node', () => ({
    isSkeletonClip: mockIsSkeletonClip,
}));

jest.mock('../scene-process/service/animation/skeleton-meta', () => ({
    saveSkeletonAnimationMeta: mockSaveSkeletonAnimationMeta,
}));

(globalThis as any).EditorExtends = {
    serialize: jest.fn(() => 'serialized-clip'),
};

const { saveAnimationServiceClip } = require('../scene-process/service/animation/service-save');

describe('saveAnimationServiceClip', () => {
    beforeEach(() => {
        mockRequest.mockReset();
        mockIsSkeletonClip.mockReturnValue(false);
        mockSaveSkeletonAnimationMeta.mockClear();
        (globalThis as any).EditorExtends.serialize.mockClear();
    });

    it.each([false, true])('saves an embedded clip through its metadata (skeletal: %s)', async (skeletal) => {
        mockIsSkeletonClip.mockReturnValue(skeletal);
        mockRequest.mockResolvedValueOnce({ uuid: 'embedded-clip', parent: { uuid: 'model' } });
        const clip = { name: 'Walk' };

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'embedded-clip' },
            rootNode: {},
            clip,
        })).resolves.toBe(true);

        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['embedded-clip', ['parent']]);
        expect(mockSaveSkeletonAnimationMeta).toHaveBeenCalledWith('embedded-clip', clip);
        expect((globalThis as any).EditorExtends.serialize).not.toHaveBeenCalled();
    });

    it.each([false, true])('saves a standalone clip to its source file (skeletal: %s)', async (skeletal) => {
        mockIsSkeletonClip.mockReturnValue(skeletal);
        mockRequest
            .mockResolvedValueOnce({ uuid: 'clip-uuid', url: 'db://assets/anims/Run.anim' })
            .mockResolvedValueOnce(true);

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'clip-uuid' },
            rootNode: {},
            clip: { name: 'Run' },
        })).resolves.toBe(true);

        expect(mockSaveSkeletonAnimationMeta).not.toHaveBeenCalled();
        expect(mockRequest).toHaveBeenNthCalledWith(1, 'assetManager', 'queryAssetInfo', ['clip-uuid', ['parent']]);
        expect(mockRequest).toHaveBeenNthCalledWith(2, 'assetManager', 'saveAsset', ['clip-uuid', 'serialized-clip']);
    });

    it('saves a clip copy to the requested target without saving the source asset', async () => {
        mockRequest.mockResolvedValueOnce({ uuid: 'new-clip-uuid', url: 'db://assets/anims/RunCopy.anim' });

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'clip-uuid' },
            rootNode: {},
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
            rootNode: {},
            clip: { name: 'Run' },
            target,
        })).resolves.toBe(true);

        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'createAsset', [expect.objectContaining({ target })]);
    });

    it('fails instead of creating a clip at a hard-coded fallback path when asset info is missing', async () => {
        mockRequest.mockResolvedValueOnce(null);

        await expect(saveAnimationServiceClip({
            session: { clipUuid: 'missing-clip-uuid' },
            rootNode: {},
            clip: { name: 'Run' },
        })).rejects.toThrow('Animation clip asset not found: missing-clip-uuid');

        expect(mockRequest).toHaveBeenCalledTimes(1);
        expect(mockRequest).toHaveBeenCalledWith('assetManager', 'queryAssetInfo', ['missing-clip-uuid', ['parent']]);
    });
});
