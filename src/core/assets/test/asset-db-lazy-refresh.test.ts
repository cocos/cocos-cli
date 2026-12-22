import { refresh } from '@cocos/asset-db';
import { assetDBManager } from '../index';

jest.mock('@cocos/asset-db', () => ({
    ...jest.requireActual('@cocos/asset-db'),
    refresh: jest.fn(),
}));

describe('AssetDBManager.autoRefreshAssetLazy', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.mocked(refresh).mockReset();
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('rejects every waiter after all files settle and leaves the next batch independent', async () => {
        const step = jest.spyOn(assetDBManager, 'step').mockResolvedValue(undefined);
        const error = new Error('refresh failed');
        let finish!: () => void;
        const pending = new Promise<undefined>(resolve => { finish = () => resolve(undefined); });
        jest.mocked(refresh).mockRejectedValueOnce(error).mockReturnValueOnce(pending).mockResolvedValueOnce(undefined);
        const batch = Promise.allSettled([
            assetDBManager.autoRefreshAssetLazy('db://assets/Scenes'),
            assetDBManager.autoRefreshAssetLazy('db://assets/Art'),
        ]);
        await jest.advanceTimersByTimeAsync(100);
        expect(assetDBManager['assetBusyTask'].size).toBe(1);
        expect(step).not.toHaveBeenCalled();
        const next = assetDBManager.autoRefreshAssetLazy('db://assets/Scenes');
        finish();
        await jest.advanceTimersByTimeAsync(0);
        expect(assetDBManager['assetBusyTask'].size).toBe(0);
        expect(step).toHaveBeenCalledTimes(1);
        await expect(batch).resolves.toEqual([
            { status: 'rejected', reason: error },
            { status: 'rejected', reason: error },
        ]);
        await jest.advanceTimersByTimeAsync(100);
        await expect(next).resolves.toBe(true);
        expect(refresh).toHaveBeenCalledTimes(3);
        expect(assetDBManager['assetBusyTask'].size).toBe(0);
        expect(step).toHaveBeenCalledTimes(2);
    });
});
