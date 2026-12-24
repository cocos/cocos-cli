import { constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installImport } from '../manager/import-transaction';

describe('exclusive import installation', () => {
    const fs = require('node:fs/promises');
    let root: string;
    beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'install-import-')); });
    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(root, { recursive: true, force: true });
    });
    const install = () => installImport(root, new Set(), new Map([['asset', Buffer.from('planned')]]), new Map());

    it.each(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EMLINK', 'EINVAL'])(
        'uses COPYFILE_EXCL for %s without overwriting a concurrent file', async code => {
            const copy = jest.spyOn(fs, 'copyFile');
            jest.spyOn(fs, 'link').mockImplementation(async (_, to) => {
                writeFileSync(String(to), 'concurrent', { flag: 'wx' });
                throw Object.assign(new Error(code), { code });
            });
            await expect(install()).rejects.toMatchObject({ cause: { code: 'EEXIST' } });
            expect(copy).toHaveBeenCalledWith(expect.any(String), join(root, 'asset'), constants.COPYFILE_EXCL);
            expect(readFileSync(join(root, 'asset'), 'utf8')).toBe('concurrent');
        },
    );

    it.each(['EEXIST', 'EIO'])('propagates %s without retrying', async code => {
        const copy = jest.spyOn(fs, 'copyFile');
        jest.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error(code), { code }));
        await expect(install()).rejects.toMatchObject({ cause: { code } });
        expect(copy).not.toHaveBeenCalled();
    });
});
