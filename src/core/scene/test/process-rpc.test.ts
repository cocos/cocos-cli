import { fork } from 'child_process';
import { EventEmitter } from 'events';
import middleware from '../scene.middleware';
import { ProcessRPC } from '../process-rpc';
import { toWireErrorDetails } from '../process-rpc/wire-error';
import { readSaveAsReopenFailure } from '../session/protocol';
import * as path from 'path';

const mockExecuteLocal = jest.fn();
jest.mock('../main-process/rpc', () => ({ Rpc: { getInstance: () => ({ executeLocal: mockExecuteLocal }) } }));

interface INodeService {
    failReopen(kind: string): Promise<never>;
    createNode(name: string): Promise<string>;
    longTask(): Promise<void>;
}

interface ISceneService {
    loadScene(id: string): Promise<boolean>;
    addReferenceImage(path: string): Promise<{ path: string; dataUrl: string }>;
}

interface IReferenceImageFiles {
    readDataUrl(path: string): Promise<string>;
}

// 测试用子进程文件路径
const workerPath = path.resolve(__dirname, './process-rpc/rpc-worker.js');

test.each(['resolve', 'reject', 'replace'])('drops late reverse RPC replies after detach (%s)', async outcome => {
    const rpc = new ProcessRPC<{ scene: ISceneService }>();
    const requester = Object.assign(new EventEmitter({ captureRejections: true }), { connected: true, send: jest.fn() });
    const replacement = Object.assign(new EventEmitter(), { connected: true, send: jest.fn() });
    const onError = jest.fn();
    requester.on('error', onError);
    rpc.attach(requester as unknown as ReturnType<typeof fork>);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const loadScene = jest.fn(async () => {
        await pending;
        if (outcome === 'reject') throw new Error('late failure');
        return true;
    });
    rpc.register({ scene: { loadScene } });
    requester.emit('message', { id: 1, type: 'request', module: 'scene', method: 'loadScene', args: ['Level01'] });
    expect(loadScene).toHaveBeenCalledWith('Level01');
    rpc.detach('reclaimed');
    if (outcome === 'replace') rpc.attach(replacement as unknown as ReturnType<typeof fork>);
    finish();
    await new Promise(resolve => setImmediate(resolve));
    expect(onError).not.toHaveBeenCalled();
    expect(requester.send).not.toHaveBeenCalled();
    expect(replacement.send).not.toHaveBeenCalled();
    rpc.dispose();
});

describe('Web RPC error details', () => {
    afterEach(() => jest.restoreAllMocks());

    test.each(['valid', 'absent', 'cycle', 'oversized'])('sanitizes %s details on both sides', async kind => {
        const details: Record<string, unknown> = { nested: { path: 'db://assets/B.tscene' } };
        if (kind === 'cycle') details.self = details;
        if (kind === 'oversized') details.text = 'x'.repeat(16 * 1024);
        const errorDetails = kind === 'absent' ? undefined : details;
        const code = 'SAVE_AS_REOPEN_REFUSED';
        mockExecuteLocal.mockRejectedValueOnce(Object.assign(new Error('refused'), { code, errorDetails }));
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const route = middleware.post!.find(item => item.url === '/rpc/:module/:method')!;
        const json = jest.fn();
        await route.handler({ params: { module: 'node', method: 'failReopen' }, body: [kind] } as any,
            { status: () => ({ json }) } as any, jest.fn());
        const payload = json.mock.calls[0][0];
        expect(payload).toMatchObject({ error: 'refused', errorCode: code });
        if (kind === 'valid') expect(payload.errorDetails).toEqual(details);
        else expect(payload).not.toHaveProperty('errorDetails');

        const rpc = new ProcessRPC<{ node: INodeService }>();
        rpc.setWebTransport('http://localhost');
        // Also exercise untrusted servers that did not run the sanitizer.
        const fetch = jest.spyOn(globalThis, 'fetch');
        for (const response of [JSON.parse(JSON.stringify(payload)), { ...payload, errorDetails }]) {
            fetch.mockResolvedValueOnce({ ok: true, json: async () => response } as Response);
            const error = await rpc.request('node', 'failReopen', [kind]).catch(err => err);
            expect(error).toMatchObject({ code, message: 'refused' });
            if (kind === 'valid') expect(error.errorDetails).toEqual(details);
            else expect(error).not.toHaveProperty('errorDetails');
        }
        rpc.dispose();
    });
});

describe('ProcessRPC 双向调用测试', () => {
    let child: ReturnType<typeof fork>;
    let rpc: ProcessRPC<{ node: INodeService; scene: ISceneService; referenceImageFiles: IReferenceImageFiles }>;

    beforeAll(() => {
        child = fork(workerPath, [], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
        child.stdout?.on('data', (chunk) => {
            console.log(chunk.toString());
        });

        child.stderr?.on('data', (chunk) => {
            console.log(chunk.toString());
        });
        rpc = new ProcessRPC<{ node: INodeService; scene: ISceneService; referenceImageFiles: IReferenceImageFiles }>();
        rpc.attach(child);
    });

    afterAll(() => {
        child.kill();
    });

    test('主进程调用子进程方法', async () => {
        const result = await rpc.request('node', 'createNode', ['Player']);
        expect(result).toBe('Node:Player');
    });

    test('preserves a worker reopen refusal and the recovery details over IPC', async () => {
        const details = {
            code: 'SAVE_AS_REOPEN_REFUSED', targetUuid: 'dest', targetUrl: 'db://assets/B.tscene',
            sourceUuid: 'src', sourceBound: true, causeCode: 'STALE_SNAPSHOT',
        };
        const error = await rpc.request('node', 'failReopen', ['valid'], { timeout: 2000 }).catch(err => err);
        expect(error).toMatchObject({ code: details.code, errorDetails: details });
        expect(readSaveAsReopenFailure(error)).toStrictEqual(details);
    });

    test.each(['cycle', 'bigint', 'absent', 'oversized'])('still rejects with the original code for %s details', async kind => {
        const error = await rpc.request('node', 'failReopen', [kind], { timeout: 2000 }).catch(err => err);
        expect(error.code).toBe('SAVE_AS_REOPEN_REFUSED');
        expect(error).not.toHaveProperty('errorDetails');
    });

    test('snapshots bounded plain objects only and does not throw on invalid input', () => {
        const raw = Object.assign(Object.create(null), { nested: { value: 1 } });
        const snapshot = toWireErrorDetails(raw);
        raw.nested.value++;
        expect(snapshot).toStrictEqual({ nested: { value: 1 } });
        for (const invalid of [null, 42, [], new Error(), { text: 'a'.repeat(16 * 1024) },
            new Proxy({}, { getPrototypeOf() { throw new Error('unavailable'); } })]) {
            expect(toWireErrorDetails(invalid)).toBeUndefined();
        }
    });

    test('子进程调用主进程方法', async () => {
        // 主进程注册模块供子进程调用
        rpc.register({
            scene: {
                loadScene: async (id: string) => {
                    return id === 'Level01';
                },
            }
        });

        const result = await rpc.request('scene', 'loadScene', ['Level01']);
        expect(result).toBe(true);
    });

    test('Node → Scene → Node nested reference-image RPC completes', async () => {
        rpc.register({
            referenceImageFiles: {
                async readDataUrl(filePath: string) {
                    return `data:image/png;base64,${Buffer.from(filePath).toString('base64')}`;
                },
            },
        });

        await expect(rpc.request('scene', 'addReferenceImage', ['C:\\reference.png'], { timeout: 1000 }))
            .resolves.toEqual({
                path: 'C:\\reference.png',
                dataUrl: `data:image/png;base64,${Buffer.from('C:\\reference.png').toString('base64')}`,
            });
    });

    test('超时处理', async () => {
        await expect(
            rpc.request('node', 'longTask', [], { timeout: 100 })
        ).rejects.toThrow(/RPC request timeout/);
    });

    test('replacing a connection rejects pending calls and keeps subsequent requests usable', async () => {
        const pending = rpc.request('node', 'longTask', []);
        const rejected = expect(pending).rejects.toThrow('RPC connection disposed');
        rpc.attach(child);
        await rejected;
        await expect(rpc.request('node', 'createNode', ['AfterReconnect'])).resolves.toBe('Node:AfterReconnect');
    });

    test('detach rejects pending calls with its reason and later calls at once, leaving nothing behind', async () => {
        const pending = rpc.request('node', 'longTask', [], { timeout: 60000 });
        const rejected = expect(pending).rejects.toThrow('Scene worker stopped');
        rpc.detach('Scene worker stopped');
        await rejected;
        expect(rpc.isConnect()).toBeUndefined();

        const callbacks = (rpc as unknown as { callbacks: Map<number, unknown> }).callbacks;
        await expect(rpc.request('node', 'createNode', ['Detached'], { timeout: 60000 })).rejects.toThrow('RPC 尚未挂载进程');
        // No callback and no pending timeout: nothing keeps waiting for a process that cannot answer.
        expect(callbacks.size).toBe(0);

        rpc.attach(child);
        await expect(rpc.request('node', 'createNode', ['Reattached'])).resolves.toBe('Node:Reattached');
        const defaulted = rpc.request('node', 'longTask', []);
        const reason = expect(defaulted).rejects.toThrow('RPC process detached');
        rpc.detach();
        await reason;
        rpc.attach(child);
    });
});
