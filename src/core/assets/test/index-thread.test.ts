import { EventEmitter } from 'node:events';
import { Worker } from 'node:worker_threads';
import { runIndexThread } from '../distributed/index-thread';

jest.mock('node:worker_threads', () => ({ Worker: jest.fn() }));

describe('isolated UUID index publication', () => {
    const inputs = [{ name: 'assets', target: '/project/assets' }];
    let worker: EventEmitter & { terminate: jest.Mock };
    beforeEach(() => {
        worker = Object.assign(new EventEmitter(), { terminate: jest.fn() });
        jest.mocked(Worker).mockImplementation(() => worker as unknown as Worker);
    });

    it('returns the complete snapshot once even when exit follows the reply', async () => {
        const task = runIndexThread(inputs);
        const data = { version: 1, dbs: { assets: { a: '/project/assets/a' } } };
        worker.emit('message', data);
        worker.emit('exit', 0);
        await expect(task).resolves.toEqual(data);
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('rejects missing databases before publishing a snapshot', async () => {
        const task = runIndexThread(inputs);
        worker.emit('message', { version: 1, dbs: {} });
        await expect(task).rejects.toThrow('Incomplete');
    });

    it('discards late results after the deadline', async () => {
        await expect(runIndexThread(inputs, 2)).rejects.toThrow('deadline');
        worker.emit('message', { version: 1, dbs: { assets: {} } });
        expect(worker.terminate).toHaveBeenCalledTimes(1);
    });

    it('reports an early exit', async () => {
        const task = runIndexThread(inputs);
        worker.emit('exit', 1);
        await expect(task).rejects.toThrow('before reply');
    });
});
