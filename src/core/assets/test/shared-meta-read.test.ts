import { promises as fs, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beginSharedMetaReads, readSharedIndexMeta } from '../distributed/shared-meta-read';

describe('startup metadata sharing', () => {
    const text = '{"uuid":"first"}';
    const reader = jest.fn((path: string) => fs.readFile(path, 'utf8'));
    const manager: Parameters<typeof beginSharedMetaReads>[0][number] = {};
    let root: string;
    let file: string;
    let close: ReturnType<typeof beginSharedMetaReads>;
    const prefetch = () => manager.startupMetaReads!.read(file, reader);
    const index = () => readSharedIndexMeta(file, reader);

    beforeEach(() => {
        reader.mockClear();
        root = mkdtempSync(join(tmpdir(), 'uuid-sharing-'));
        file = join(root, 'hero.meta');
        writeFileSync(file, text);
        close = beginSharedMetaReads([manager]);
    });

    afterEach(() => {
        if (manager.startupMetaReads) close();
        rmSync(root, { recursive: true, force: true });
        jest.restoreAllMocks();
    });

    it.each(['assetDB', 'index'])('reuses one unchanged raw read from %s only once', async source => {
        const [first, second] = source === 'assetDB' ? [prefetch, index] : [index, prefetch];
        expect(await first()).toBe(text);
        expect(await second()).toBe(text);
        expect(reader).toHaveBeenCalledTimes(1);
        expect(await second()).toBe(text);
        expect(reader).toHaveBeenCalledTimes(2);
    });

    it('preserves the normal read failure after deletion', async () => {
        await prefetch();
        unlinkSync(file);
        await expect(index()).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('rejects a replacement of equal length', async () => {
        await index();
        writeFileSync(file + '.new', '{"uuid":"other"}');
        renameSync(file + '.new', file);
        expect(await prefetch()).toBe('{"uuid":"other"}');
        expect(reader).toHaveBeenCalledTimes(2);
    });

    it('does not serve a cached UUID after truncation or after explicit invalidation', async () => {
        await prefetch();
        writeFileSync(file, '');
        expect(await index()).toBe('');
        writeFileSync(file, text);
        await index();
        manager.startupMetaReads!.invalidate(file);
        expect(await prefetch()).toBe(text);
        expect(reader).toHaveBeenCalledTimes(4);
    });

    it('drops the snapshot if invalidated while the read is active', async () => {
        const load = jest.fn(async () => {
            manager.startupMetaReads!.invalidate(file);
            return text;
        });
        expect(await readSharedIndexMeta(file, load)).toBe(text);
        await prefetch();
        expect(reader).toHaveBeenCalledTimes(1);
    });

    it('limits reuse to the startup generation and avoids stat calls outside it', async () => {
        await prefetch();
        close();
        const stat = jest.spyOn(fs, 'lstat');
        expect(await index()).toBe(text);
        expect(stat).not.toHaveBeenCalled();
        close = beginSharedMetaReads([manager]);
        expect(await index()).toBe(text);
        expect(reader).toHaveBeenCalledTimes(3);
    });

    it('does not retain incomplete input', async () => {
        writeFileSync(file, '{"uuid":"first","userData":{}');
        await index();
        await expect(prefetch()).rejects.toThrow('Incomplete metadata');
        expect(reader).toHaveBeenCalledTimes(5);
    });

    it('retries a transient truncated read without publishing the prefix', async () => {
        reader.mockResolvedValueOnce('{"uuid":"first","userData":{}');
        expect(await prefetch()).toBe(text);
        expect(await index()).toBe(text);
        expect(reader).toHaveBeenCalledTimes(3);
    });

    it('does not memoize symlink targets', async () => {
        if (process.platform === 'win32') return;
        symlinkSync(file, file + '.link.meta');
        file += '.link.meta';
        await index();
        await prefetch();
        expect(reader).toHaveBeenCalledTimes(2);
    });
});
