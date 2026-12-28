import { PendingReaders } from '../asset-handler/assets/gltf/pending-readers';

describe('concurrent glTF reader creation', () => {
    it('shares one parse only within the same import and parent', async () => {
        const readers = new PendingReaders<object, number>();
        const load = jest.fn(async () => 1);
        const publish = jest.fn();
        const parent = {};
        const first = readers.request(parent, 'v1', load, publish);
        expect(readers.request(parent, 'v1', load, publish)).toBe(first);
        expect(readers.request({}, 'v1', load, publish)).not.toBe(first);
        await first;
        expect(load).toHaveBeenCalledTimes(2);
        expect(publish).toHaveBeenCalledTimes(2);
        expect(readers.request(parent, 'v1', load, publish)).not.toBe(first);
    });

    it('does not republish after invalidation or version change', async () => {
        const readers = new PendingReaders<object, number>();
        const publish = jest.fn();
        const parent = {};
        const first = readers.request(parent, 'v1', async () => 1, publish);
        readers.delete(parent);
        const next = readers.request(parent, 'v1', async () => 2, publish);
        const last = readers.request(parent, 'v2', async () => 3, publish);
        await Promise.all([first, next, last]);
        expect(publish.mock.calls).toEqual([[3]]);
    });

    it('starts the first unversioned Worker request before sharing it', async () => {
        const readers = new PendingReaders<object, number>();
        const parent = {};
        const load = jest.fn(async () => 42);
        const publish = jest.fn();
        const first = readers.request(parent, undefined, load, publish);
        expect(readers.request(parent, undefined, load, publish)).toBe(first);
        await expect(first).resolves.toBe(42);
        expect(load).toHaveBeenCalledTimes(1);
        expect(publish).toHaveBeenCalledWith(42);
    });

    it('retries after a failed parse', async () => {
        const readers = new PendingReaders<object, number>();
        const parent = {};
        await expect(readers.request(parent, 'v1', async () => { throw new Error('bad data'); }, jest.fn())).rejects.toThrow('bad data');
        await expect(readers.request(parent, 'v1', async () => 4, jest.fn())).resolves.toBe(4);
    });
});
