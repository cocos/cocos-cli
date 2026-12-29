import { resolveStandaloneScriptPath } from '../../base/standalone-script-path';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { LazyUuidIndexTargetInput, LazyUuidSourceIndexFile } from './lazy-uuid-index';

export function runIndexThread(inputs: LazyUuidIndexTargetInput[], timeoutMs = 6000): Promise<LazyUuidSourceIndexFile> {
    return new Promise((resolve, reject) => {
        const thread = new Worker(resolveStandaloneScriptPath(join(__dirname, 'index-thread-entry.js')), { workerData: inputs });
        let finished = false;
        const finish = (error?: Error, data?: LazyUuidSourceIndexFile) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            void thread.terminate();
            if (error) reject(error);
            else resolve(data!);
        };
        const timer = setTimeout(() => finish(new Error('UUID index deadline exceeded')), timeoutMs);
        thread.once('error', error => finish(error));
        thread.once('exit', code => finish(new Error('UUID index thread exited before reply: ' + code)));
        thread.once('message', (data: LazyUuidSourceIndexFile & { error?: string }) => {
            if (data?.version !== 1 || !inputs.every(({ name }) => Object.hasOwn(data.dbs ?? {}, name))) {
                finish(new Error(data?.error ?? 'Incomplete UUID index'));
                return;
            }
            finish(undefined, data);
        });
    });
}
