import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fg from 'fast-glob';
import { listMetaFilesFastGlob } from '@cocos/asset-db';
import { streamUuidMap } from '../distributed/uuid-stream';

jest.mock('@cocos/asset-db', () => ({
    ...jest.requireActual('@cocos/asset-db'),
    listMetaFilesFastGlob: jest.fn(jest.requireActual('@cocos/asset-db').listMetaFilesFastGlob),
}));

describe('UUID read window', () => {
    let root: string;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), 'uuid-stream-'));
    });
    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });

    it('refills slots before a stalled first read and commits duplicates in input order', async () => {
        const files = ['a.meta', 'b.meta', 'c.meta', 'd.meta'];
        let release!: () => void;
        const stalled = new Promise<void>(resolve => { release = resolve; });
        let active = 0;
        let peak = 0;
        let finishedFirst = false;
        const end = jest.fn();
        const map = await streamUuidMap(root, 2, async file => {
            peak = Math.max(peak, ++active);
            if (file === 'a.meta') {
                await stalled;
                finishedFirst = true;
            }
            if (file === 'c.meta') {
                expect(finishedFirst).toBe(false);
                release();
            }
            --active;
            return file === 'd.meta' ? undefined : 'same';
        }, end, files);
        expect(peak).toBe(2);
        expect(end).toHaveBeenCalledWith(4);
        expect(map).toEqual({ same: 'a' });
    });

    it('matches the existing glob for hidden entries, nested paths and links', async () => {
        for (const name of ['.hidden', 'node_modules', 'nested']) {
            mkdirSync(join(root, name));
            writeFileSync(join(root, name, 'item.meta'), '');
        }
        for (const name of ['x.meta', 'not-meta', '.hidden.meta', 'x.META']) writeFileSync(join(root, name), '');
        symlinkSync(join(root, 'nested'), join(root, 'linked'), 'junction');
        const expected = await listMetaFilesFastGlob(root);
        const end = jest.fn();
        const map = await streamUuidMap(root, 1, async file => file, end);
        expect(Object.keys(map).sort()).toEqual(expected.sort());
        expect(end).toHaveBeenCalledTimes(1);
        expect(end).toHaveBeenCalledWith(expected.length);
    });

    it('falls back to the authoritative list on duplicate streamed UUIDs', async () => {
        for (const name of ['a.meta', 'b.meta']) writeFileSync(join(root, name), '');
        const expected = ['b.meta', 'a.meta'].map(name => join(root, name));
        jest.mocked(listMetaFilesFastGlob).mockResolvedValueOnce(expected);
        const end = jest.fn();
        const map = await streamUuidMap(root, 2, async () => 'same', end);
        expect(map).toEqual({ same: join(root, 'b') });
        expect(end).toHaveBeenCalledTimes(1);
    });

    it('drains outstanding reads before propagating a failure', async () => {
        let drained = false;
        const read = jest.fn(async (file: string) => {
            if (file === 'b.meta') throw new Error('invalid UUID');
            await new Promise<void>(resolve => setImmediate(resolve));
            drained = true;
            return file;
        });
        await expect(streamUuidMap(root, 2, read, jest.fn(), ['a.meta', 'b.meta', 'c.meta']))
            .rejects.toThrow('invalid UUID');
        expect(drained).toBe(true);
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('never publishes a partial snapshot after an enumeration error', async () => {
        const end = jest.fn();
        jest.spyOn(fg, 'stream').mockImplementationOnce(() => { throw new Error('unreadable directory'); });
        await expect(streamUuidMap(root, 4, async file => file, end)).rejects.toThrow('unreadable directory');
        expect(end).not.toHaveBeenCalled();
    });

    it('handles empty inputs and rejects an invalid limit', async () => {
        const end = jest.fn();
        await expect(streamUuidMap(root, 1, jest.fn(), end)).resolves.toEqual({});
        expect(end).toHaveBeenCalledWith(0);
        await expect(streamUuidMap(root, 0, jest.fn(), end)).rejects.toThrow(RangeError);
    });
});
