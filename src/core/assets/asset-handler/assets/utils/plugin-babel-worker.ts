import { parentPort } from 'worker_threads';
import { transformPluginScript } from './script-compiler';

interface WorkerRequest {
    id: number;
    code: string;
    options: transformPluginScript.Options;
}

if (parentPort) {
    parentPort.on('message', async (msg: WorkerRequest) => {
        try {
            const result = await transformPluginScript(msg.code, msg.options);
            parentPort?.postMessage({ id: msg.id, code: result.code });
        } catch (error) {
            const message = error instanceof Error ? (error.stack || error.message) : String(error);
            parentPort?.postMessage({ id: msg.id, error: message });
        }
    });
}
