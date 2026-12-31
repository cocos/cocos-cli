import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ensureProjectBackend, startProjectBackend, stopProjectBackend } from '../src/core/project-backend/client';
import { discoverProjectBackend, type ProjectBackendDescriptor } from '../src/core/project-backend/ownership';
import { SceneSessionClient } from '../src/core/scene/session/client';

const integration = process.env.COCOS_TEST_PROJECT_BACKEND === '1' ? describe : describe.skip;
integration('real managed CLI backend lifecycle', () => {
    it('reuses one ready MCP/Scene backend, stops it explicitly and starts a replacement', async () => {
        const project = resolve(__dirname, 'fixtures/projects/asset-operation');
        if (await discoverProjectBackend(project)) throw new Error('Integration fixture already has a live owner; do not run this test against an active project');
        let owner: ProjectBackendDescriptor | undefined;
        try {
            const attempts = await Promise.allSettled([ensureProjectBackend(project), ensureProjectBackend(project)]);
            owner = attempts.find((result): result is PromiseFulfilledResult<ProjectBackendDescriptor> => result.status === 'fulfilled')?.value;
            for (const result of attempts) if (result.status === 'rejected') throw result.reason;
            const results = attempts as PromiseFulfilledResult<ProjectBackendDescriptor>[];
            expect(results[1].value.ownerId).toBe(owner!.ownerId);
            if (!owner) throw new Error('No backend was started');
            expect(owner.pid).not.toBe(process.pid);
            expect(owner.state).toBe('ready');
            expect(owner.mcpUrl).toMatch(/\/mcp$/);
            const snapshot = await new SceneSessionClient(owner.sceneSession!).snapshot();
            expect(snapshot.project).toBe(owner.project);
            expect((await ensureProjectBackend(project)).ownerId).toBe(owner.ownerId);
            const first = owner;
            await stopProjectBackend(first);
            expect(JSON.parse(await readFile(resolve(project, 'temp/.cocos-cli-backend/owner.json'), 'utf8')).ownerId).toBe(first.ownerId);
            owner = undefined;
            expect(await discoverProjectBackend(project)).toBeNull();
            owner = await ensureProjectBackend(project);
            expect(owner.ownerId).not.toBe(first.ownerId);
            await stopProjectBackend(first).catch(error => { if (error.code !== 'OWNER_CHANGED') throw error; });
            expect((await new SceneSessionClient(owner.sceneSession!).snapshot()).project).toBe(owner.project);
        } finally {
            // Only stop the owner started by this test, never a separately replaced owner.
            if (owner) {
                try { await stopProjectBackend(owner); }
                catch (error) {
                    const live = await discoverProjectBackend(project);
                    if (live?.ownerId === owner.ownerId && live.pid === owner.pid) process.kill(owner.pid, 'SIGKILL');
                    throw error;
                }
            }
        }
    }, 420000);

    it('starts a backend whose scene worker waits for the first call that needs it', async () => {
        const fixture = resolve(__dirname, 'fixtures/projects/asset-operation');
        const project = realpathSync(mkdtempSync(join(tmpdir(), 'cocos-backend-lazy-')));
        mkdirSync(join(project, 'assets'));
        mkdirSync(join(project, 'settings'));
        copyFileSync(join(fixture, 'package.json'), join(project, 'package.json'));
        const config = JSON.parse(readFileSync(join(fixture, 'settings/cocos.config.json'), 'utf8'));
        writeFileSync(join(project, 'settings/cocos.config.json'), JSON.stringify({ ...config, sceneFormat: 'text' }));
        writeFileSync(join(project, 'assets/Main.tscene'), 'format: tscene\n\n.:\n  name: Main\n\nFirst:\n  position: [1, 2, 3]\n');

        // The backend inherits this process's environment.
        const eventLog = join(project, 'scene-worker-events.log');
        const previous = process.env.COCOS_SCENE_WORKER_EVENT_LOG;
        process.env.COCOS_SCENE_WORKER_EVENT_LOG = eventLog;
        const events = (name: string) => (existsSync(eventLog) ? readFileSync(eventLog, 'utf8') : '').split('\n').filter(Boolean)
            .map(line => JSON.parse(line.slice('[SceneWorkerEvent] '.length))).filter(event => event.event === name);
        let owner: ProjectBackendDescriptor | undefined;
        try {
            owner = await startProjectBackend(project, { sceneWorker: 'lazy', sceneIdleMs: 60000 });
            expect(owner.state).toBe('ready');
            const client = new SceneSessionClient(owner.sceneSession!);

            // Ready, probed and snapshotted without a worker process.
            expect(await client.snapshot(undefined, { ifRunning: true })).toMatchObject({ idle: true, dirty: false, current: null });
            const snapshot = await client.snapshot();
            expect(snapshot.current).toBeNull();
            expect(snapshot.idle).toBeUndefined();
            expect(events('fork')).toHaveLength(0);

            // The first call that needs the scene starts it, once.
            const [opened, concurrent] = await Promise.all([
                client.command({ module: 'Editor', method: 'open', args: [{ urlOrUUID: 'db://assets/Main.tscene' }], source: 'test', operationId: 'open', expected: snapshot.version }),
                client.snapshot().catch(error => error),
            ]);
            expect(opened.value).toBeTruthy();
            expect(concurrent).toBeTruthy();
            expect(events('fork')).toHaveLength(1);
            expect(events('fork')[0].ownerPid).toBe(owner.pid);
            const live = await client.snapshot(undefined, { ifRunning: true });
            expect(live.idle).toBeUndefined();
            expect(live.current).toBeTruthy();

            // A normal shutdown stops the worker with the backend.
            const stopped = owner;
            await stopProjectBackend(stopped);
            owner = undefined;
            expect(events('exit')).toEqual([expect.objectContaining({ pid: events('fork')[0].pid, code: 0 })]);
            expect(await discoverProjectBackend(project)).toBeNull();
        } finally {
            if (previous === undefined) delete process.env.COCOS_SCENE_WORKER_EVENT_LOG; else process.env.COCOS_SCENE_WORKER_EVENT_LOG = previous;
            // Only reached with a backend still running when an assertion above failed: make sure it does not outlive the test.
            const leftover = owner;
            if (leftover) {
                await stopProjectBackend(leftover).catch(async () => {
                    const live = await discoverProjectBackend(project).catch(() => null);
                    if (live?.ownerId === leftover.ownerId && live.pid === leftover.pid) process.kill(leftover.pid, 'SIGKILL');
                });
            }
            rmSync(project, { recursive: true, force: true });
        }
    }, 420000);
});
