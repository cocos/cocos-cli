const mockGetDefaultStartScene = jest.fn();
const mockGetDefaultScenes = jest.fn();

jest.mock('../../builder/share/common-options-validator', () => ({
    getDefaultStartScene: (...args: unknown[]) => mockGetDefaultStartScene(...args),
    getDefaultScenes: (...args: unknown[]) => mockGetDefaultScenes(...args),
}));

import { resolveDefaultStartScene } from '../runtime/resources/settings';

describe('preview default start scene', () => {
    beforeEach(() => {
        mockGetDefaultStartScene.mockReset();
        mockGetDefaultScenes.mockReset();
    });

    it('returns empty when the project only has bundled scenes', async () => {
        mockGetDefaultStartScene.mockReturnValue(undefined);
        mockGetDefaultScenes.mockReturnValue([{
            url: 'db://assets/bundle-a/main.scene',
            uuid: 'bundled-scene-uuid',
            bundle: 'db://assets/bundle-a',
        }]);

        await expect(resolveDefaultStartScene()).resolves.toBe('');
        expect(mockGetDefaultScenes).not.toHaveBeenCalled();
    });

    it('uses the same launchable scene the build validator would accept', async () => {
        mockGetDefaultStartScene.mockReturnValue('main-scene-uuid');

        await expect(resolveDefaultStartScene()).resolves.toBe('main-scene-uuid');
        expect(mockGetDefaultScenes).not.toHaveBeenCalled();
    });
});
