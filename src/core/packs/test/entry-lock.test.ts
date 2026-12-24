/**
 * CLI 组件安装用的目录锁（src/entry/store.ts）。
 * 同样的情形在 workflow/test/cli-components.test.cjs 里对着构建产物测过一遍；那组测试 CI 不在 Windows 上跑，
 * 而这把锁靠的正是目录改名、删目录在各个系统上的行为，所以这里对着源码再测一遍。
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { hostname, tmpdir } from 'os';
import { join } from 'path';
import { dropLockOwners, readLockOwners, withDirectoryLock } from '../../../entry/store';

const options = (timeoutMs: number, more: { graceMs?: number; pollMs?: number } = {}) => ({
    timeoutMs, waiting: 'waiting', timedOut: (owner: string) => `timed out${owner}`, ...more,
});
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

describe('the lock CLI components are installed under', () => {
    let root: string;
    let lock: string;
    let error: jest.SpyInstance;
    const leave = (name: string, owner: object | string) => {
        mkdirSync(lock, { recursive: true });
        writeFileSync(join(lock, name), typeof owner === 'string' ? owner : JSON.stringify(owner));
    };

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'entry-lock-')));
        lock = join(root, 'lock');
        error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => {
        error.mockRestore();
        rmSync(root, { recursive: true, force: true });
    });

    it('lets one waiter at a time in after the owner died, and leaves nothing behind', async () => {
        for (let round = 0; round < 3; round++) {
            leave('abandoned.json', { pid: deadPid(), host: hostname(), since: Date.now() });
            let inside = 0;
            let maximum = 0;
            let entered = 0;
            await Promise.all(Array.from({ length: 8 }, () => withDirectoryLock(lock, options(20_000, { pollMs: 10 }), async () => {
                inside++; entered++;
                maximum = Math.max(maximum, inside);
                await new Promise(resolve => setTimeout(resolve, 10));
                inside--;
            })));
            expect(maximum).toBe(1);
            expect(entered).toBe(8);
            expect(readdirSync(root)).toEqual([]);
        }
    });

    it('keeps taking over when the owner file of an abandoned lock cannot be deleted because another waiter is deleting it, as Windows answers for a moment', async () => {
        const abandoned = join(lock, 'abandoned.json');
        const fsp = require('node:fs/promises') as typeof import('fs/promises');
        const rm = fsp.rm.bind(fsp) as (...args: unknown[]) => Promise<unknown>;
        const refuse = (code: string) => Object.assign(new Error(`${code}: operation not permitted, lstat '${abandoned}'`), { code });
        let refusals = 2;
        const removing = jest.spyOn(fsp, 'rm') as unknown as jest.SpyInstance<Promise<unknown>, unknown[]>;
        removing.mockImplementation(async (...args) => {
            if (args[0] === abandoned && refusals-- > 0) throw refuse('EPERM');
            return rm(...args);
        });
        try {
            leave('abandoned.json', { pid: deadPid(), host: hostname(), since: Date.now() });
            await expect(withDirectoryLock(lock, options(5000, { pollMs: 5 }), async () => 'entered')).resolves.toBe('entered');
            expect(refusals).toBeLessThanOrEqual(0);
            expect(readdirSync(root)).toEqual([]);

            // 一直删不掉、或者换成别的错误，就不是“别人正在删”，照原样报出来
            for (const code of ['EPERM', 'EIO']) {
                leave('abandoned.json', { pid: deadPid(), host: hostname(), since: Date.now() });
                removing.mockImplementation(async (...args) => {
                    if (args[0] === abandoned) throw refuse(code);
                    return rm(...args);
                });
                await expect(withDirectoryLock(lock, options(20_000, { pollMs: 5 }), async () => 'entered')).rejects.toThrow(`${code}: operation not permitted, lstat`);
                expect(readdirSync(root)).toEqual(['lock']);
                expect(readdirSync(lock)).toEqual(['abandoned.json']);
            }
        } finally {
            removing.mockRestore();
        }
    });

    it('a waiter stalled since it saw an abandoned lock cannot remove the lock taken after it', async () => {
        leave('abandoned.json', { pid: deadPid(), host: hostname(), since: Date.now() });
        // 第一个等待者看到了这把没人用的锁，然后停住。停多久都一样
        const seen = (await readLockOwners(lock))!.map(entry => entry.name);
        expect(seen).toEqual(['abandoned.json']);

        // 第二个等待者接手了，正在锁里干活
        let entered!: () => void;
        let finish!: () => void;
        const inside = new Promise<void>(resolve => { entered = resolve; });
        const holder = withDirectoryLock(lock, options(5000), () => { entered(); return new Promise<void>(resolve => { finish = resolve; }); });
        await inside;
        const held = readdirSync(lock);
        expect(held).toHaveLength(1);
        expect(held).not.toContain('abandoned.json');

        // 第一个等待者恢复，照它当时看到的去回收：删的是那把旧锁的名字，现在这把锁不受影响，别人也进不来
        await dropLockOwners(lock, seen);
        expect(readdirSync(lock)).toEqual(held);
        await expect(withDirectoryLock(lock, options(300, { pollMs: 20 }), async () => 'entered')).rejects.toThrow('timed out');
        expect(readdirSync(lock)).toEqual(held);

        finish();
        await holder;
        expect(readdirSync(root)).toEqual([]);
    });

    it('does not take over a lock held from another machine, and names the file to delete', async () => {
        const file = join(lock, 'elsewhere.json');
        leave('elsewhere.json', { pid: deadPid(), host: 'another-machine', since: 1, token: 'elsewhere' });
        await expect(withDirectoryLock(lock, options(300, { pollMs: 20 }), async () => 'stolen'))
            .rejects.toThrow(`It was started on another-machine, which cannot be checked from this machine. If it is no longer running, delete ${file} and try again.`);
        expect(readdirSync(lock)).toEqual(['elsewhere.json']);

        rmSync(file);
        await expect(withDirectoryLock(lock, options(2000, { pollMs: 20 }), async () => 'entered')).resolves.toBe('entered');
        expect(readdirSync(root)).toEqual([]);
    });

    it('takes over a file that names no owner only after the grace period', async () => {
        leave('another.json', '{"pid": 12');
        await expect(withDirectoryLock(lock, options(300, { pollMs: 20 }), async () => 'stolen')).rejects.toThrow('timed out');
        expect(readdirSync(lock)).toEqual(['another.json']);
        await expect(withDirectoryLock(lock, options(5000, { graceMs: 100, pollMs: 20 }), async () => 'entered')).resolves.toBe('entered');
        expect(readdirSync(root)).toEqual([]);
    });

    it('releases only its own owner file when the action fails', async () => {
        await expect(withDirectoryLock(lock, options(1000), async () => { throw new Error('install failed'); })).rejects.toThrow('install failed');
        expect(readdirSync(root)).toEqual([]);
    });
});
