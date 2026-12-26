import { parentPort } from 'worker_threads';
import cp from 'child_process';
import os from 'os';
import { convertFbxWithParallelAnimStacks, ParallelFbxConvertParams } from './fbx-parallel-stack-converter';

interface SpawnJobMsg {
    type: 'spawn';
    id: number;
    tool: string;
    args: string[];
    cwd: string;
    highPriority: boolean;
}

interface CancelJobMsg {
    type: 'cancel';
    id: number;
}

interface ParallelFbxMsg {
    type: 'parallel-fbx';
    id: number;
    params: ParallelFbxConvertParams;
}

type InMsg = SpawnJobMsg | CancelJobMsg | ParallelFbxMsg;

if (!parentPort) {
    throw new Error('fbx-main-offload-worker-entry must run inside a worker_threads Worker');
}
const port = parentPort;
const runningChildren = new Map<number, cp.ChildProcess>();

function unquote(s: string): string {
    return s.length >= 2 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
}

function handleSpawn(msg: SpawnJobMsg): void {
    const { id, tool, args, cwd, highPriority } = msg;
    let child: cp.ChildProcess;
    try {
        if (highPriority) {
            child = cp.spawn(unquote(tool), args.map(unquote), { cwd, shell: false });
            const pid = child.pid;
            if (typeof pid === 'number') {
                try {
                    os.setPriority(pid, os.constants.priority.PRIORITY_HIGH);
                } catch (err) {
                    console.warn(`[fbx-main-offload-worker] setPriority HIGH failed on pid ${pid}, continuing at current priority: ${(err as Error)?.message || String(err)}`);
                }
            } else {
                console.warn('[fbx-main-offload-worker] child.pid undefined on highPriority spawn, cannot apply priority');
            }
        } else {
            const quotedTool = tool.length >= 2 && tool.startsWith('"') ? tool : `"${tool}"`;
            child = cp.spawn(quotedTool, args, { cwd, shell: true });
        }
    } catch (err) {
        port.postMessage({ type: 'spawn-error', id, errorMessage: (err as Error)?.message || String(err) });
        return;
    }

    runningChildren.set(id, child);
    let output = '';
    let errOutput = '';
    let finished = false;
    if (child.stdout) {
        child.stdout.on('data', d => { output += d.toString(); });
    }
    if (child.stderr) {
        child.stderr.on('data', d => { errOutput += d.toString(); });
    }
    child.on('error', err => {
        if (finished) return;
        finished = true;
        runningChildren.delete(id);
        port.postMessage({ type: 'spawn-error', id, errorMessage: err.message || String(err) });
    });
    child.on('close', code => {
        if (finished) return;
        finished = true;
        runningChildren.delete(id);
        port.postMessage({ type: 'spawn-result', id, code, output, errOutput });
    });
}

port.on('message', (msg: InMsg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'spawn') {
        handleSpawn(msg);
    } else if (msg.type === 'cancel') {
        const child = runningChildren.get(msg.id);
        if (child) {
            try {
                child.kill();
            } catch (err) {
                console.warn(`[fbx-main-offload-worker] kill child on cancel failed for job ${msg.id}: ${(err as Error)?.message || String(err)}`);
            }
            runningChildren.delete(msg.id);
        }
    } else if (msg.type === 'parallel-fbx') {
        const { id, params } = msg;
        convertFbxWithParallelAnimStacks(params)
            .then(result => {
                port.postMessage({ type: 'parallel-result', id, result });
            })
            .catch(err => {
                console.warn(`[fbx-main-offload-worker] parallel-fbx job ${id} threw unexpectedly: ${(err as Error)?.message || String(err)}`);
                port.postMessage({ type: 'parallel-result', id, result: { ok: false, reason: `worker exception: ${(err as Error)?.message || String(err)}` } });
            });
    }
});
