import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mockEditor = { uuid: null as string | null, dirty: false, digest: '', failClose: false, failReload: false, calls: [] as string[] };
const mockConfig = { data: { root: '' } };
const mockWrites: any[] = [];
const mockFile = () => join(mockConfig.data.root, 'assets/Main.tscene');

jest.mock('../../assets', () => ({
    assetManager: {
        refreshAsset: jest.fn(async () => undefined),
        queryAsset: jest.fn(() => ({ uuid: 'main', url: 'db://assets/Main.tscene' })),
    },
}));
jest.mock('../../assets/asset-config', () => ({ __esModule: true, default: mockConfig }));
jest.mock('../../assets/asset-handler/assets/scene/tscene', () => ({
    computeSourceDigest: (text: string) => `digest:${text}`,
    decodeSceneText: jest.fn(),
    beginTextToolWrite: (uuid: string, sourceText: string) => {
        const write = { uuid, sourceText, changed: new Set<string>() };
        mockWrites.push(write);
        return write;
    },
    endTextToolWrite: (write: any) => { write.ended = true; },
}));
jest.mock('../main-process/lifecycle-registry', () => ({ getSceneWorkerLifecycle: () => null }));
jest.mock('../main-process/rpc', () => ({
    Rpc: {
        requestHostEditor: async () => ({ uuid: mockEditor.uuid, dirty: mockEditor.dirty, sourceDigest: mockEditor.digest }),
        getInstance: () => ({
            request: async (_module: string, method: string, [options]: any[] = []) => {
                mockEditor.calls.push(method === 'close' ? `close save=${options.save}` : method);
                if (method === 'open') {
                    mockEditor.uuid = options.urlOrUUID;
                    mockEditor.digest = `digest:${jest.requireActual('node:fs').readFileSync(mockFile(), 'utf8')}`;
                }
                if (method === 'reloadFromDisk') {
                    if (mockEditor.failReload) return { ok: false, message: 'busy' };
                    mockEditor.digest = `digest:${jest.requireActual('node:fs').readFileSync(mockFile(), 'utf8')}`;
                    return { ok: true };
                }
                if (method === 'close') {
                    if (mockEditor.failClose) throw new Error('close timed out');
                    mockEditor.uuid = null;
                }
                return '[]';
            },
        }),
    },
}));

import { TsceneSaveConflictError } from '../../tscene/errors';
import { cancelLoadingTextSceneTool, isTextSceneToolRunning, runTextSceneTool, startTextSceneTask } from '../main-process/text-scene-session';

const options = { scenePath: 'db://assets/Main.tscene', tool: 'bake', write: { fields: ['LODGroup'] } };

describe('text scene tool session', () => {
    beforeEach(() => {
        mockConfig.data.root = mkdtempSync(join(tmpdir(), 'text-scene-session-'));
        mkdirSync(join(mockConfig.data.root, 'assets'));
        writeFileSync(mockFile(), 'format: tscene\n');
        Object.assign(mockEditor, { uuid: null, dirty: false, digest: '', failClose: false, failReload: false, calls: [] });
        mockWrites.length = 0;
    });
    afterEach(() => rmSync(mockConfig.data.root, { recursive: true, force: true }));

    it('opens the file, reports the written fields and closes without saving', async () => {
        const result = await runTextSceneTool(options, async () => {
            mockWrites[0].changed.add('Box/LODGroup/LODs');
            return 42;
        });
        expect(result).toEqual({ data: 42, change: { scenePath: 'db://assets/Main.tscene', changedFields: ['Box/LODGroup/LODs'], changedFieldCount: 1 } });
        expect(mockEditor.calls).toEqual(['open', 'querySaveData', 'close save=false']);
        expect(mockWrites[0].ended).toBe(true);
        expect(isTextSceneToolRunning()).toBe(false);
    });

    it('closes the scene when the tool fails', async () => {
        await expect(runTextSceneTool(options, async () => { throw new Error('no probe'); })).rejects.toThrow('no probe');
        expect(mockEditor.uuid).toBeNull();
        expect(isTextSceneToolRunning()).toBe(false);
    });

    it('reports a refused save as a conflict even when the tool wrapped or swallowed it', async () => {
        for (const swallow of [true, false]) {
            const run = runTextSceneTool(options, async () => {
                mockWrites.at(-1).failure = new TsceneSaveConflictError('db://assets/Main.tscene', 'saving');
                if (!swallow) throw new Error('wrapped');
            });
            await expect(run).rejects.toMatchObject({ code: 'SAVE_CONFLICT', message: expect.stringContaining('Call "bake" again') });
        }
    });

    it('never touches a document the user has open', async () => {
        const tool = jest.fn();
        mockEditor.uuid = 'other';
        await expect(runTextSceneTool(options, tool)).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        Object.assign(mockEditor, { uuid: 'main', dirty: true });
        await expect(runTextSceneTool(options, tool)).rejects.toMatchObject({ code: 'SCENE_IN_USE' });
        expect(tool).not.toHaveBeenCalled();
        expect(mockEditor.calls).toEqual([]);
    });

    it('works in place on the same scene when it is open and saved, and leaves it open', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n' });
        await runTextSceneTool(options, async () => undefined);
        expect(mockEditor.calls).toEqual(['querySaveData']);
        expect(mockEditor.uuid).toBe('main');
    });

    it('reloads a clean open scene that is older than the file, and says so when it cannot', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:older' });
        await expect(runTextSceneTool(options, async () => 1)).resolves.toMatchObject({ data: 1 });
        expect(mockEditor.calls).toEqual(['reloadFromDisk', 'querySaveData']);
        Object.assign(mockEditor, { digest: 'digest:older', failReload: true });
        await expect(runTextSceneTool(options, async () => 1)).rejects.toMatchObject({ code: 'SCENE_IN_USE', message: expect.stringContaining('older version') });
    });

    it('tells an editor user to reload after a conflict', async () => {
        Object.assign(mockEditor, { uuid: 'main', digest: 'digest:format: tscene\n' });
        await expect(runTextSceneTool(options, async () => {
            mockWrites.at(-1).failure = new TsceneSaveConflictError('db://assets/Main.tscene', 'saving');
        })).rejects.toMatchObject({ code: 'SAVE_CONFLICT', message: expect.stringContaining('Reload the scene in the editor') });
    });

    it('cancels a tool that is still loading its scene, before it does anything', async () => {
        const tool = jest.fn();
        const run = runTextSceneTool(options, tool);
        await Promise.resolve();
        expect(cancelLoadingTextSceneTool(['other'])).toBeUndefined();
        expect(cancelLoadingTextSceneTool(['bake'])).toBe('bake');
        await expect(run).rejects.toThrow('was cancelled');
        expect(tool).not.toHaveBeenCalled();
        expect(mockEditor.uuid).toBeNull();
    });

    it('does not report success when a result that must change the file never reached it', async () => {
        await expect(runTextSceneTool({ ...options, mustChange: true }, async () => 1)).rejects.toThrow('did not reach');
    });

    it('queues short tools, and refuses others while a long one runs', async () => {
        let finish!: () => void;
        const long = runTextSceneTool({ ...options, long: true }, () => new Promise<void>(resolve => { finish = resolve; }));
        await expect(runTextSceneTool({ ...options, tool: 'lod' }, async () => 1)).rejects.toMatchObject({ code: 'SCENE_TOOL_BUSY', message: expect.stringContaining('"bake" is still running') });
        while (!finish) await new Promise(resolve => setTimeout(resolve, 1));
        finish();
        await long;
        const order: number[] = [];
        await Promise.all([1, 2].map(id => runTextSceneTool(options, async () => { order.push(id); })));
        expect(order).toEqual([1, 2]);
    });

    it('revokes the write of a scene it could not close and lets the next tool replace it', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        mockEditor.failClose = true;
        await runTextSceneTool(options, async () => undefined);
        expect(mockWrites[0]).toMatchObject({ revoked: true });
        expect(mockWrites[0].ended).toBeUndefined();
        mockEditor.failClose = false;
        await runTextSceneTool(options, async () => undefined);
        expect(mockEditor.uuid).toBeNull();
    });

    it.each(['', '/etc/passwd', '../Main.tscene', 'db://assets/../x.tscene', 'db://assets/Main.scene', 'db://assets/None.tscene', 'db://assets/A.tprefab'])(
        'rejects %p before loading anything', async scenePath => {
            await expect(runTextSceneTool({ ...options, scenePath }, async () => 1)).rejects.toMatchObject({ code: 'INVALID_SCENE_PATH' });
            expect(mockEditor.calls).toEqual([]);
        });

    it('keeps the scene loaded for a background task and turns a refused save into its failure', async () => {
        let status = 'baking';
        const handle = await startTextSceneTask<{ status: string; error?: string }>(options, {
            start: async () => ({ status }), query: async () => ({ status }), pollMs: 1,
            isFinished: state => state.status !== 'baking',
            fail: (state, error) => ({ ...state, status: 'failed', error: (error as { code: string }).code }),
        });
        expect(await handle.query()).toEqual({ status: 'baking' });
        expect(mockEditor.uuid).toBe('main');
        mockWrites[0].failure = new TsceneSaveConflictError('db://assets/Main.tscene', 'saving');
        status = 'completed';
        expect(await handle.query()).toEqual({ status: 'failed', error: 'SAVE_CONFLICT' });
        expect(mockEditor.uuid).toBeNull();
        expect(isTextSceneToolRunning()).toBe(false);
    });
});
