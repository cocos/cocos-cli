import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { isEarlyInternalDirectory, matchesInternalSources } from '../distributed/early-internal-db';
import { DistributedImportPool } from '../distributed/pool';
import type { DistributedImportJob } from '../distributed/types';

const sources = { a: '/internal/a', b: '/internal/b' };
const directory: DistributedImportJob = {
    id: 1, dbName: 'internal', importerName: 'directory', source: sources.a,
    meta: { uuid: 'a', ver: '1.2.0', importer: 'directory', subMetas: {}, files: [] },
    imported: false, invalid: false, versionCode: 1, init: false, action: 1, dirty: true, size: 1,
};

describe('internal UUID snapshot eligibility', () => {
    it('rejects missing files, duplicate paths and removed files', () => {
        expect(matchesInternalSources([sources.b, sources.a], sources)).toBe(true);
        expect(matchesInternalSources([], {})).toBe(false);
        expect(matchesInternalSources([sources.a], sources)).toBe(false);
        expect(matchesInternalSources([sources.a, sources.a], sources)).toBe(false);
        expect(matchesInternalSources([sources.a, '/new'], sources)).toBe(false);
        expect(matchesInternalSources(Object.values(sources), { ...sources, a: sources.b })).toBe(false);
    });

    it('requires an exact directory match without migrations, library files or children', () => {
        expect(isEarlyInternalDirectory(directory, sources)).toBe(true);
        for (const patch of [{ dbName: 'pipeline' }, { dbName: 'assets' }, { importerName: 'image' }, { source: sources.b }]) {
            expect(isEarlyInternalDirectory({ ...directory, ...patch }, sources)).toBe(false);
        }
        for (const patch of [{ ver: '0.0.0' }, { importer: '*' }, { uuid: 'b' }, { subMetas: { child: {} } }, { files: ['.json'] }]) {
            expect(isEarlyInternalDirectory({ ...directory, meta: { ...directory.meta, ...patch } }, sources)).toBe(false);
        }
    });
});

describe('early DB dispatch keeps the normal worker gate', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    function start() {
        const child = Object.assign(new EventEmitter(), {
            send: jest.fn(),
            kill: () => { child.emit('exit', 0); },
        });
        const cp = require('node:child_process') as typeof import('node:child_process');
        jest.spyOn(cp, 'fork').mockReturnValue(child as unknown as ChildProcess);
        const pool = new DistributedImportPool(1, 1);
        pool.start({ projectPath: '/project', dbs: [] });
        const publish = pool.beginEarlyInternal();
        child.send.mockClear();
        return { pool, child, publish };
    }

    it('bypasses an unready head job only for internal directories and dispatches once', async () => {
        const { pool, child, publish } = start();
        const delayed = pool.runJob({ ...directory, dbName: 'pipeline', id: 2 });
        const early = pool.runJob(directory);
        publish('pipeline', sources);
        expect(child.send).not.toHaveBeenCalled();
        publish('internal', sources);
        publish('internal', sources);
        expect(child.send).toHaveBeenCalledTimes(1);
        child.emit('message', { type: 'internal-ready' });
        expect(child.send.mock.calls[1][0]).toEqual({ type: 'early-directory', job: directory });
        pool.endEarlyInternal();
        child.emit('message', { type: 'ready' });
        expect(child.send).toHaveBeenCalledTimes(2);
        child.emit('message', { type: 'result', id: 1, result: { ok: true } });
        await early;
        expect(child.send.mock.calls[2][0]).toMatchObject({ type: 'job', job: { id: 2 } });
        child.emit('message', { type: 'result', id: 2, result: { ok: true } });
        await delayed;
        expect(child.send).toHaveBeenCalledTimes(3);
        await pool.dispose();
    });

    it('times out an optional notice and ignores a late message before ordinary ready', async () => {
        jest.useFakeTimers();
        const { pool, child, publish } = start();
        const pending = pool.runJob(directory);
        await jest.advanceTimersByTimeAsync(15000);
        publish('internal', sources);
        child.emit('message', { type: 'internal-ready' });
        expect(child.send).not.toHaveBeenCalled();
        child.emit('message', { type: 'ready' });
        await Promise.resolve();
        expect(child.send.mock.calls[0][0]).toMatchObject({ type: 'job' });
        child.emit('message', { type: 'result', id: 1, result: { ok: true } });
        await pending;
        await pool.dispose();
    });

    it('rejects waiters if the worker exits before the early notice', async () => {
        const { pool, child } = start();
        const pending = pool.runJob(directory);
        child.emit('exit', 1);
        await expect(pending).rejects.toThrow('Import worker exited');
        await pool.dispose();
    });
});
