import { EventEmitter } from 'node:events';
import { ChildProcess, fork } from 'node:child_process';
import { DistributedImportPool } from '../distributed/pool';

jest.mock('node:child_process', () => ({ ...jest.requireActual('node:child_process'), fork: jest.fn() }));

describe('local Effect boot gate', () => {
    const children = [0, 1].map(() => Object.assign(new EventEmitter(), { send: jest.fn() }));
    let pool: DistributedImportPool;

    beforeEach(() => {
        jest.useFakeTimers();
        for (const child of children) {
            child.removeAllListeners();
            child.send.mockClear();
            const fake = Object.assign(child, { kill: () => child.emit('exit', 0) });
            jest.mocked(fork).mockReturnValueOnce(fake as unknown as ChildProcess);
        }
        pool = new DistributedImportPool(2, 1);
        pool.start({ projectPath: '/test', dbs: [] });
    });

    afterEach(async () => {
        await pool.dispose();
        jest.useRealTimers();
    });

    it('lets the UUID index and jobs progress while local Effects share one wait', async () => {
        const wait = pool.createEffectBootGate();
        const first = wait();
        expect(wait()).toBe(first);
        const done = jest.fn();
        void first.then(done);
        const result = pool.runJob({
            id: 1, dbName: 'assets', source: '/test/a.png', importerName: 'image', meta: {},
            imported: false, invalid: false, versionCode: 0, init: false, action: 1, dirty: true, size: 42,
        });
        pool.sendControlToAll({ type: 'lazy-uuid-index', path: '/test/index.json' });
        expect(children[1].send).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'lazy-uuid-index' }), expect.any(Function),
        );
        children[0].emit('message', { type: 'ready' });
        await Promise.resolve();
        expect(children[0].send).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'job' }), expect.any(Function),
        );
        expect(done).not.toHaveBeenCalled();
        children[0].emit('message', { type: 'result', id: 1, result: { ok: true } });
        expect((await result).ok).toBe(true);
        children[1].emit('message', { type: 'ready' });
        await first;
        expect(done).toHaveBeenCalledTimes(1);
        expect(wait()).toBe(first);
    });

    it('expires once for a stalled child and never starts another timer', async () => {
        const wait = pool.createEffectBootGate();
        const first = wait();
        jest.advanceTimersByTime(650);
        await first;
        expect(wait()).toBe(first);
        expect(jest.getTimerCount()).toBe(0);
    });

    it('releases local imports immediately on boot failure', async () => {
        const wait = pool.createEffectBootGate();
        const first = wait();
        children[0].emit('message', { type: 'boot-error', error: 'test' });
        await first;
        expect(jest.getTimerCount()).toBe(0);
    });
});
