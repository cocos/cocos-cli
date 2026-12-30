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

describe('AssetDBManager waiting tasks', () => {
    it('drains an active nested directory refresh and serializes installs even after a failure', async () => {
        const order: string[] = [];
        jest.mocked(refresh).mockImplementation(async () => { order.push('directory'); return undefined; });
        const active = assetDBManager.addTask(async () => {
            await Promise.resolve();
            await assetDBManager.addTask(assetDBManager.autoRefreshAssetLazy.bind(assetDBManager), ['db://assets']);
            order.push('done');
        }, []);
        const first = assetDBManager.runExclusive(async () => { order.push('first'); throw new Error('rollback'); });
        const second = assetDBManager.runExclusive(async () => { order.push('second'); });
        const queued = assetDBManager.addTask(() => order.push('after'), []);
        await expect(first).rejects.toThrow('rollback');
        await Promise.all([active, second, queued]);
        expect(order).toEqual(['directory', 'done', 'first', 'second', 'after']);
    });

    it('keeps the active waiter when a standalone lazy refresh resets its timer', async () => {
        jest.useFakeTimers();
        try {
            const order: string[] = [];
            jest.mocked(refresh).mockImplementation(async file => { order.push(String(file)); return undefined; });
            const active = assetDBManager.addTask(async () => {
                await assetDBManager.autoRefreshAssetLazy('first');
                order.push('drained');
            }, []);
            const install = assetDBManager.runExclusive(async () => { order.push('install'); });
            const reset = assetDBManager.autoRefreshAssetLazy('second');
            await jest.advanceTimersByTimeAsync(100);
            expect(order).toEqual(['first', 'second', 'drained', 'install']);
            await Promise.all([active, reset, install]);
        } finally {
            jest.useRealTimers();
        }
    });

    it('recovers from a throwing full refresh before admitting an install', async () => {
        jest.replaceProperty(assetDBManager, 'ready', true);
        const db = { options: { target: 'assets' }, refresh: jest.fn().mockRejectedValue(new Error('scan failed')) };
        jest.replaceProperty(assetDBManager as any, 'assetDBMap', { assets: db });
        try {
            const scan = assetDBManager.refresh();
            const install = assetDBManager.runExclusive(async () => 'installed');
            await expect(scan).rejects.toThrow('scan failed');
            await expect(install).resolves.toBe('installed');
        } finally {
            jest.restoreAllMocks();
        }
    });

    it('coalesces only matching primitive refreshes and drains the queue past callback-free tasks', async () => {
        const calls: unknown[] = [];
        function _refreshAsset(...args: unknown[]) { calls.push(args); return calls.length; }
        function _refreshAssetWithHooks(...args: unknown[]) { calls.push(args); return calls.length; }
        function copyAsset(...args: unknown[]) { calls.push(args); return calls.length; }
        assetDBManager['state'] = 'busy';
        const enqueue = (func: Function, ...args: unknown[]) => assetDBManager.addTask(func.bind(null), args);
        try {
            assetDBManager['_addTaskToQueue']({ func: copyAsset, args: ['background'] });
            const pending = [
                enqueue(_refreshAsset, 'a,b', 'c'),
                enqueue(_refreshAsset, 'a,b', 'c'),
                enqueue(_refreshAssetWithHooks, 'db://assets/main.tscene'),
                enqueue(_refreshAssetWithHooks, 'db://assets/main.tscene'),
                enqueue(_refreshAssetWithHooks, 'db://assets/other.tscene'),
                enqueue(_refreshAsset, 'a', 'b,c'),
                enqueue(_refreshAsset, { only: true }),
                enqueue(_refreshAsset, { only: false }),
                enqueue(copyAsset, 'a', 'b'),
                enqueue(copyAsset, 'a', 'b'),
                enqueue(copyAsset, { content: 'A' }),
                enqueue(copyAsset, { content: 'B' }),
            ];
            assetDBManager['state'] = 'free';
            await assetDBManager.step();
            expect(calls).toHaveLength(11);
            await expect(Promise.all(pending)).resolves.toEqual([2, 2, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
        } finally {
            assetDBManager['state'] = 'free';
        }
    });
});
