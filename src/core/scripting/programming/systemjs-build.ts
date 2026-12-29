import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { resolveStandaloneScriptPath } from '../../base/standalone-script-path';

/**
 * 在独立 worker_thread 中构建固定的 SystemJS 预览运行时包（@cocos/module-system）。
 * Rollup 的 bundle.write 在 resolve 前已关闭输出文件句柄；主进程收到 ok 消息后终止 worker 并 resolve。
 */
export function buildSystemJsInWorker(outFile: string, moduleSystemPath?: string): Promise<void> {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    const workerFile = path.join(__dirname, 'systemjs-build-worker.js');
    const resolvedModuleSystem = moduleSystemPath || require.resolve('@cocos/module-system');

    return new Promise<void>((resolve, reject) => {
        const worker = new Worker(resolveStandaloneScriptPath(workerFile), {
            workerData: {
                outFile,
                moduleSystemPath: resolvedModuleSystem,
            },
        });
        let settled = false;

        const fail = (err: unknown): void => {
            if (settled) {
                return;
            }
            settled = true;
            const error = err instanceof Error ? err : new Error(String(err));
            console.error('[systemjs-build] background SystemJS worker failed:', error);
            worker.terminate().catch((termErr: unknown) => {
                console.error('[systemjs-build] failed to terminate failed worker:', termErr);
            });
            reject(error);
        };

        worker.on('message', (msg: { ok?: boolean; error?: string } | undefined) => {
            if (settled) {
                return;
            }
            if (msg && msg.ok) {
                settled = true;
                worker.terminate().then(
                    () => resolve(),
                    (termErr: unknown) => {
                        const err = termErr instanceof Error ? termErr : new Error(String(termErr));
                        console.error('[systemjs-build] failed to terminate completed worker:', err);
                        reject(err);
                    }
                );
            } else {
                fail(new Error(msg && msg.error ? msg.error : 'Unknown system.js worker build failure'));
            }
        });

        worker.on('error', (err: Error) => {
            fail(err);
        });

        worker.on('exit', (code: number) => {
            if (!settled) {
                fail(new Error(`system.js worker exited before completing build (exitCode=${code})`));
            }
        });
    });
}
