const mockSession = { current: false };
const mockCached = { uuid: 'prefab' };
const mockRelease = jest.fn();
const mockChanged = jest.fn(async () => undefined);
jest.mock('cc', () => ({
    Asset: class {}, Component: class {}, Node: class {}, Prefab: class {},
    assetManager: { assets: new Map([['prefab', mockCached]]), releaseAsset: mockRelease },
}));
jest.mock('../scene-process/service/core', () => ({
    BaseService: class { emit = jest.fn(); }, register: () => () => undefined,
    queryRegisteredService: () => ({ getEditorSession: () => ({}), isCurrentEditorSession: () => mockSession.current }),
}));
jest.mock('../scene-process/service/asset/asset-watcher', () => ({ assetWatcherManager: { onAssetChanged: mockChanged } }));
jest.mock('../scene-process/service/node/node-utils', () => ({ isEditorNode: () => false }));

import { AssetService } from '../scene-process/service/asset';

it.each([false, true])('drops the cached version of a changed asset (document open: %p)', async open => {
    mockSession.current = open;
    mockRelease.mockClear();
    mockChanged.mockClear();
    await new AssetService().assetChanged('prefab');
    expect(mockRelease).toHaveBeenCalledWith(mockCached);
    expect(mockChanged).toHaveBeenCalledTimes(open ? 1 : 0);
});
