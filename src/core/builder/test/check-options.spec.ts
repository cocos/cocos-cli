const mockQueryAsset = jest.fn();
const mockQueryAssets = jest.fn();
const mockQueryUrl = jest.fn();

jest.mock('../../assets/manager/asset', () => ({
    __esModule: true,
    default: { queryAsset: mockQueryAsset, queryAssets: mockQueryAssets, queryUrl: mockQueryUrl },
}));
jest.mock('../../engine', () => ({ Engine: {} }));

import { checkBuildCommonOptionsByKey, checkScenes, checkStartScene, getBuildSceneImportError, getDefaultScenes, getDefaultStartScene } from '../share/common-options-validator';

describe('check-options', () => {
    beforeEach(() => {
        mockQueryAsset.mockReset();
        mockQueryAssets.mockReset().mockReturnValue([]);
        mockQueryUrl.mockReset().mockImplementation((id: string) =>
            ['f895c111-fd50-4ed6-b07c-f514972cfbd1', 'db://assets/scene-2d.scene'].includes(id)
                ? 'db://assets/scene-2d.scene' : undefined);
        mockQueryAsset.mockImplementation((id: string) =>
            ['f895c111-fd50-4ed6-b07c-f514972cfbd1', 'db://assets/scene-2d.scene'].includes(id)
                ? { url: 'db://assets/scene-2d.scene', uuid: 'f895c111-fd50-4ed6-b07c-f514972cfbd1' } : undefined);
    });
    
    describe('check-start-scene', () => {
        it('check-start-scene by uuid', () => {
            const startScene = 'f895c111-fd50-4ed6-b07c-f514972cfbd1';
            const result = checkStartScene(startScene);
            expect(result).toBe(true);
        });
        it('check-start-scene by url', async () => {
            const startScene = 'db://assets/scene-2d.scene';
            const result = checkStartScene(startScene);
            expect(result).toBe(true);
        });
        it('check-start-scene by invalid uuid', () => {
            const startScene = '123';
            const result = checkStartScene(startScene);
            expect(result).toBeInstanceOf(Error);
        });
        it('check-start-scene by invalid url', () => {
            const startScene = 'db://assets/scene-2d.scene1';
            const result = checkStartScene(startScene);
            expect(result).toBeInstanceOf(Error);
        });
        it('rejects a scene inside a bundle', () => {
            mockQueryAssets.mockReturnValue([{ url: 'db://assets' }]);
            expect(checkStartScene('db://assets/scene-2d.scene')).toBeInstanceOf(Error);
            expect(mockQueryAssets).toHaveBeenCalledWith({ isBundle: true });
        });
        it('does not treat a matching path prefix as a containing bundle', () => {
            mockQueryAssets.mockReturnValue([{ url: 'db://assets/scene' }]);
            expect(checkStartScene('db://assets/scene-2d.scene')).toBe(true);
        });
        it('rejects a start scene whose import failed', () => {
            mockQueryAsset.mockReturnValue({
                url: 'db://assets/qa.scene',
                uuid: 'qa-scene-uuid',
                invalid: true,
                imported: false,
            });
            const result = checkStartScene('db://assets/qa.scene');
            expect(result).toBeInstanceOf(Error);
            expect(String(result)).toContain('db://assets/qa.scene');
        });
        it('rejects a broken bundled scene as ineligible before reporting the import failure', () => {
            mockQueryAsset.mockReturnValue({
                url: 'db://assets/legacy/bad.scene',
                uuid: 'bad-scene-uuid',
                invalid: true,
                imported: false,
            });
            mockQueryAssets.mockReturnValue([{ url: 'db://assets/legacy' }]);
            const result = checkStartScene('bad-scene-uuid');
            expect(result).toBeInstanceOf(Error);
            expect(String(result)).toContain('is in bundle');
            expect(String(result)).not.toContain('db://assets/legacy/bad.scene');
        });
    });

    describe('start-scene preflight', () => {
        const broken = {
            url: 'db://assets/legacy/bad.scene',
            uuid: 'bad-scene-uuid',
            invalid: true,
            imported: false,
        };
        const good = {
            url: 'db://assets/good.scene',
            uuid: 'good-scene-uuid',
        };
        const setup = (legacyOutput?: boolean) => {
            mockQueryAsset.mockImplementation((id: string) => {
                if (id === broken.uuid || id === broken.url) {
                    return broken;
                }
                if (id === good.uuid || id === good.url) {
                    return good;
                }
                return undefined;
            });
            mockQueryAssets.mockImplementation((query: { ccType?: string; isBundle?: boolean }) => {
                if (query.isBundle) {
                    return [{ url: 'db://assets/legacy', meta: { userData: { isBundle: true, output: legacyOutput } } }];
                }
                if (query.ccType === 'cc.SceneAsset') {
                    return [broken, good];
                }
                return [];
            });
        };

        it('falls back when a stale startScene points at a broken scene inside a bundle', async () => {
            setup(false);
            await expect(checkBuildCommonOptionsByKey('startScene', broken.uuid, {
                bundleConfigs: [{ root: 'db://assets/legacy', name: 'legacy', output: false }],
            } as any)).resolves.toMatchObject({
                valid: false,
                fixedValue: good.uuid,
            });
        });

        it('still aborts when the eligible start scene failed to import', async () => {
            mockQueryAsset.mockReturnValue({
                url: 'db://assets/qa.scene',
                uuid: 'qa-scene-uuid',
                invalid: true,
                imported: false,
            });
            mockQueryAssets.mockImplementation((query: { ccType?: string }) => {
                if (query.ccType === 'cc.SceneAsset') {
                    return [{
                        url: 'db://assets/qa.scene',
                        uuid: 'qa-scene-uuid',
                        invalid: true,
                        imported: false,
                    }];
                }
                return [];
            });
            await expect(checkBuildCommonOptionsByKey('startScene', 'qa-scene-uuid', {} as any)).resolves.toMatchObject({
                valid: false,
                level: 'error',
                fixedValue: null,
            });
        });
    });

    describe('check-scenes', () => {
        it('rejects a scene whose import failed', () => {
            mockQueryAsset.mockReturnValue({
                url: 'db://assets/qa.scene',
                uuid: 'qa-scene-uuid',
                invalid: true,
                imported: false,
            });
            mockQueryUrl.mockReturnValue('db://assets/qa.scene');
            const result = checkScenes([{ url: 'db://assets/qa.scene', uuid: 'qa-scene-uuid' }]);
            expect(result).toBeInstanceOf(Error);
            expect(String(result)).toContain('db://assets/qa.scene');
        });

        it('names an unimported default scene when the build scene list is empty', () => {
            mockQueryAssets.mockImplementation((query: { ccType?: string }) => {
                if (query.ccType === 'cc.SceneAsset') {
                    return [{
                        url: 'db://assets/qa.scene',
                        uuid: 'qa-scene-uuid',
                        invalid: true,
                        imported: false,
                    }];
                }
                return [];
            });
            mockQueryAsset.mockReturnValue({
                url: 'db://assets/qa.scene',
                uuid: 'qa-scene-uuid',
                invalid: true,
                imported: false,
            });
            const result = getBuildSceneImportError([]);
            expect(result).toBeInstanceOf(Error);
            expect(String(result)).toContain('db://assets/qa.scene');
        });

        describe('a broken scene inside a bundle', () => {
            const broken = { url: 'db://assets/features/bad.scene', uuid: 'bad-scene-uuid', invalid: true, imported: false };
            const filter = [{ range: 'exclude', type: 'asset', assets: ['bad-scene-uuid'] }];
            const useBundle = (bundleFilterConfig?: unknown[]) => {
                mockQueryAsset.mockReturnValue(broken);
                mockQueryUrl.mockReturnValue(broken.url);
                mockQueryAssets.mockImplementation((query: { ccType?: string; isBundle?: boolean }) => {
                    if (query.isBundle) {
                        return [{ url: 'db://assets/features', meta: { userData: { isBundle: true, bundleFilterConfig } } }];
                    }
                    return query.ccType === 'cc.SceneAsset' ? [broken] : [];
                });
            };
            const listed = [{ url: broken.url, uuid: broken.uuid }];

            it('fails validation when the bundle has no filter', async () => {
                useBundle([]);
                for (const scenes of [[], listed]) {
                    await expect(checkBuildCommonOptionsByKey('scenes', scenes, {} as any)).resolves.toMatchObject({ valid: false, fixedValue: null });
                }
            });

            it('leaves the check to the build when the bundle folder has a filter', async () => {
                useBundle(filter);
                expect(getBuildSceneImportError([])).toBeNull();
                await expect(checkBuildCommonOptionsByKey('scenes', listed, {} as any)).resolves.toMatchObject({ valid: true });
            });

            it('fails validation when bundleConfigs is empty', async () => {
                useBundle();
                await expect(checkBuildCommonOptionsByKey('scenes', listed, { bundleConfigs: [] } as any)).resolves.toMatchObject({ valid: false, fixedValue: null });
            });

            it.each([
                ['has a filter', { root: 'db://assets/features', name: 'features', bundleFilterConfig: filter }],
                ['disables output', { root: 'db://assets/features', name: 'features', output: false }],
                ['selects another bundle', { root: 'db://assets/other', name: 'other' }],
            ])('leaves the check to the build when bundleConfigs %s', async (_name, config) => {
                useBundle();
                const options = { bundleConfigs: [config] } as any;
                await expect(checkBuildCommonOptionsByKey('scenes', listed, options)).resolves.toMatchObject({ valid: true });
                const result = await checkBuildCommonOptionsByKey('scenes', [], options);
                expect(result?.fixedValue).not.toBeNull();
            });
        });

        it('lets checkScenes report a null scene entry', async () => {
            expect(getBuildSceneImportError([null as any])).toBeNull();
            const checked = checkScenes([null as any]);
            expect(checked).toBeInstanceOf(Error);
            const result = await checkBuildCommonOptionsByKey('scenes', [null], {} as any);
            expect(result).toMatchObject({ valid: false });
            expect(String(result?.message || '')).not.toContain('uuid');
        });
    });

    describe('getDefaultStartScene', () => {
        it('returns undefined when every scene lives in a custom Asset Bundle', () => {
            mockQueryAsset.mockImplementation((id: string) => (
                id === 'bundled-scene-uuid' || id === 'db://assets/bundle-a/main.scene'
                    ? { url: 'db://assets/bundle-a/main.scene', uuid: 'bundled-scene-uuid' }
                    : undefined
            ));
            mockQueryAssets.mockImplementation((query: { ccType?: string; isBundle?: boolean; pattern?: string }) => {
                if (query.isBundle) {
                    return [{ url: 'db://assets/bundle-a' }];
                }
                if (query.ccType === 'cc.SceneAsset') {
                    return [{
                        url: 'db://assets/bundle-a/main.scene',
                        uuid: 'bundled-scene-uuid',
                    }];
                }
                return [];
            });

            expect(getDefaultScenes()).toEqual([{
                url: 'db://assets/bundle-a/main.scene',
                uuid: 'bundled-scene-uuid',
                bundle: 'db://assets/bundle-a',
            }]);
            expect(getDefaultStartScene()).toBeUndefined();
            expect(checkStartScene('bundled-scene-uuid')).toBeInstanceOf(Error);
        });

        it('prefers a scene outside custom Asset Bundles', () => {
            mockQueryAssets.mockImplementation((query: { ccType?: string; isBundle?: boolean }) => {
                if (query.isBundle) {
                    return [{ url: 'db://assets/bundle-a' }];
                }
                if (query.ccType === 'cc.SceneAsset') {
                    return [
                        { url: 'db://assets/bundle-a/main.scene', uuid: 'bundled-scene-uuid' },
                        { url: 'db://assets/start.scene', uuid: 'main-scene-uuid' },
                    ];
                }
                return [];
            });

            expect(getDefaultStartScene()).toBe('main-scene-uuid');
            // Preview boot uses the same prefer-non-bundled rule.
            expect(getDefaultStartScene() || getDefaultScenes()[0]?.uuid || '').toBe('main-scene-uuid');
        });
    });

    describe('preview boot start scene selection', () => {
        it('falls back to the first project scene when every scene is bundled', () => {
            mockQueryAssets.mockImplementation((query: { ccType?: string; isBundle?: boolean; pattern?: string }) => {
                if (query.isBundle) {
                    return [{ url: 'db://assets/bundle-a' }];
                }
                if (query.ccType === 'cc.SceneAsset') {
                    return [{
                        url: 'db://assets/bundle-a/main.scene',
                        uuid: 'bundled-scene-uuid',
                    }];
                }
                return [];
            });

            expect(getDefaultStartScene()).toBeUndefined();
            const previewBoot = getDefaultStartScene() || getDefaultScenes()[0]?.uuid || '';
            expect(previewBoot).toBe('bundled-scene-uuid');
            // Boot consumer must request a concrete scene asset, never /scene/.json.
            expect(`/scene/${previewBoot}.json`).toBe('/scene/bundled-scene-uuid.json');
        });

        it('returns empty when the project has no scene assets', () => {
            mockQueryAssets.mockReturnValue([]);
            expect(getDefaultStartScene() || getDefaultScenes()[0]?.uuid || '').toBe('');
        });
    });
});
