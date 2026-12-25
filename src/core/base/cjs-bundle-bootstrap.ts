import fs from 'node:fs';
import path from 'node:path';
import { installCjsBundleLoader } from './cjs-bundle-loader';

const FALSY_VALUES = new Set(['0', 'false', 'off', 'no']);
const WRAP_KEY = Symbol.for('cocos.perf.cjsBundleWorkerWrapped');
const DONE_KEY = Symbol.for('cocos.perf.cjsBundleBootstrapped');

/**
 * Reads COCOS_PERF_CJS_BUNDLE_DIST with the exact same parsing rule as perf-switches
 * (defaultEnabled: false) without importing perf-switches before the loader is installed.
 */
export function isCjsBundleDistEnvEnabled(raw: string | undefined = process.env.COCOS_PERF_CJS_BUNDLE_DIST): boolean {
    if (raw === undefined || raw === '') return false;
    return !FALSY_VALUES.has(raw.trim().toLowerCase());
}

function resolveRole(): string | null {
    const { isMainThread } = require('node:worker_threads') as { isMainThread: boolean };
    if (!isMainThread) return 'thread';
    const entry = String(process.argv[1] || '').replace(/\\/g, '/');
    if (process.env.COCOS_DISTRIBUTED_IMPORT_WORKER === '1' || entry.endsWith('/worker-entry.js')) return 'worker';
    if (entry.includes('/scene-process/') && entry.endsWith('main.js')) return 'scene';
    if (entry.endsWith('/dist/cli.js') || entry.endsWith('/dist/entry/cli.js')) return 'main';
    return null;
}

export function installCjsBundleBootstrap(): boolean {
    const g = globalThis as unknown as Record<symbol, unknown>;
    if (g[DONE_KEY]) return false;
    if (!isCjsBundleDistEnvEnabled()) return false;
    g[DONE_KEY] = true;

    const cliRoot = path.resolve(__dirname, '..', '..', '..');
    const bootstrapPath = path.join(cliRoot, 'dist', 'core', 'base', 'cjs-bundle-bootstrap.js');

    try {
        const role = resolveRole();
        if (role) {
            const bundleFile = path.join(cliRoot, 'dist', 'cjs-bundle', `${role}.cjs`);
            if (fs.existsSync(bundleFile)) {
                installCjsBundleLoader({ cliRoot, bundleFile });
            } else {
                console.warn(`[cjs-bundle] role ${role} bundle file missing at ${bundleFile}, keep native unbundled loading for this process`);
            }
        }

        // Propagate bootstrap to forked child Node processes via NODE_OPTIONS --require
        const reqFlag = `--require ${bootstrapPath.includes(' ') ? JSON.stringify(bootstrapPath) : bootstrapPath}`;
        const curNodeOptions = process.env.NODE_OPTIONS || '';
        if (!curNodeOptions.includes('cjs-bundle-bootstrap.js')) {
            process.env.NODE_OPTIONS = (curNodeOptions ? curNodeOptions + ' ' : '') + reqFlag;
        }

        // Wrap worker_threads.Worker once so worker threads also preload this bootstrap before their script
        const wt = require('node:worker_threads') as { Worker: typeof import('node:worker_threads').Worker };
        if (!wt[WRAP_KEY as unknown as keyof typeof wt]) {
            const OrigWorker = wt.Worker;
            const PatchedWorker = new Proxy(OrigWorker, {
                construct(target, argArray) {
                    const [script, opts] = argArray as [unknown, Record<string, unknown> | undefined];
                    if (typeof script === 'string' && script.replace(/\\/g, '/').includes('/dist/')) {
                        const options = { ...(opts || {}) };
                        const baseExecArgv = Array.isArray(options.execArgv) ? [...(options.execArgv as string[])] : [];
                        if (!baseExecArgv.some(a => String(a).includes('cjs-bundle-bootstrap'))) {
                            options.execArgv = [...baseExecArgv, '--require', bootstrapPath];
                        }
                        return Reflect.construct(target, [script, options], target);
                    }
                    return Reflect.construct(target, argArray, target);
                },
            });
            wt.Worker = PatchedWorker as typeof wt.Worker;
            (wt as unknown as Record<symbol, boolean>)[WRAP_KEY] = true;
        }
        return true;
    } catch (err) {
        console.warn('[cjs-bundle] bootstrap failed, fallback to native unbundled loading: ' + (err instanceof Error ? err.stack || err.message : String(err)));
        return false;
    }
}
