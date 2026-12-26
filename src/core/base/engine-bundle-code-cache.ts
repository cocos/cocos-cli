import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { isPerfSwitchEnabled } from './perf-switches';

const MIN_SYSTEM_BUNDLE_BODY_LEN = 5 * 1024 * 1024;
const CACHE_DIR_NAME = 'cocos-cli-engine-bundle-code-cache';

function defaultCacheDir(): string {
    return path.join(os.tmpdir(), CACHE_DIR_NAME);
}

function writeCacheAtomically(cacheDir: string, cacheFile: string, data: Buffer | Uint8Array): void {
    try {
        fs.mkdirSync(cacheDir, { recursive: true });
        const tmpFile = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpFile, data);
        try {
            fs.renameSync(tmpFile, cacheFile);
        } catch (renameErr) {
            try {
                if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
            } catch (cleanErr) {
                console.warn('[engine-code-cache] temp cache cleanup failed:', (cleanErr as Error)?.message || String(cleanErr));
            }
            console.warn('[engine-code-cache] cache rename skipped (another process may have written it):', (renameErr as Error)?.message || String(renameErr));
        }
    } catch (writeErr) {
        console.warn('[engine-code-cache] cache write failed:', (writeErr as Error)?.message || String(writeErr));
    }
}

export function installEngineBundleCodeCacheHook(options?: { cacheDir?: string }): () => void {
    if (!isPerfSwitchEnabled('engineBundleCodeCache')) {
        return () => {};
    }
    const cacheDir = options?.cacheDir || defaultCacheDir();
    const OrigFunction = globalThis.Function;
    let logged = false;

    const handler: ProxyHandler<FunctionConstructor> = {
        construct(target, argList, newTarget) {
            if (
                Array.isArray(argList)
                && argList.length === 2
                && argList[0] === 'System'
                && typeof argList[1] === 'string'
                && argList[1].length >= MIN_SYSTEM_BUNDLE_BODY_LEN
            ) {
                try {
                    const body = argList[1] as string;
                    const m = body.match(/\/\/# sourceURL=(.+?)\s*$/);
                    const sourcePath = m ? m[1].trim() : '';
                    let st: fs.Stats | null = null;
                    if (sourcePath) {
                        try {
                            st = fs.statSync(sourcePath);
                        } catch (statErr) {
                            if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                                throw statErr;
                            }
                        }
                    }
                    const keySeed = `${sourcePath}|${st ? st.size : body.length}|${st ? st.mtimeMs : 0}|${process.version}`;
                    const key = crypto.createHash('sha256').update(keySeed).digest('hex');
                    const cacheFile = path.join(cacheDir, `${key}.bin`);
                    const wrapped = `(function anonymous(System\n) {\n${body}\n})`;
                    const scriptFilename = sourcePath || 'engine-bundle.js';

                    let script: vm.Script | null = null;
                    let mode: 'hit' | 'generated' = 'generated';
                    let cachedBuf: Buffer | null = null;
                    try {
                        cachedBuf = fs.readFileSync(cacheFile);
                    } catch (readErr) {
                        const code = (readErr as NodeJS.ErrnoException)?.code;
                        if (code !== 'ENOENT') {
                            console.warn('[engine-code-cache] cache read failed, will compile from source:', (readErr as Error)?.message || String(readErr));
                        }
                    }

                    if (cachedBuf && cachedBuf.length > 0 && cachedBuf.length < 64) {
                        console.warn('[engine-code-cache] cache file too small to be valid bytecode, recompiling:', cacheFile, cachedBuf.length);
                    }
                    if (cachedBuf && cachedBuf.length >= 64) {
                        const candidate = new vm.Script(wrapped, { filename: scriptFilename, cachedData: cachedBuf });
                        if (!candidate.cachedDataRejected) {
                            script = candidate;
                            mode = 'hit';
                        } else {
                            console.warn('[engine-code-cache] cachedData rejected by V8, recompiling from source for key', key.slice(0, 8));
                        }
                    }

                    if (!script) {
                        script = new vm.Script(wrapped, { filename: scriptFilename, produceCachedData: true });
                    }
                    const fn = script.runInThisContext();
                    if (mode === 'generated') {
                        const data = (script as unknown as { cachedData?: Buffer }).cachedData;
                        if (data && data.length > 0) {
                            writeCacheAtomically(cacheDir, cacheFile, data);
                        }
                    }
                    if (!logged) {
                        logged = true;
                        console.log(`[engine-code-cache] system bundle compiled via vm.Script mode=${mode} key=${key.slice(0, 8)}`);
                    }
                    return fn;
                } catch (err) {
                    console.warn('[engine-code-cache] code-cache compile failed, falling back to native Function:', (err as Error)?.message || String(err));
                    return Reflect.construct(target, argList, newTarget);
                }
            }
            return Reflect.construct(target, argList, newTarget);
        },
        apply(target, thisArg, argList) {
            return Reflect.apply(target, thisArg, argList);
        },
    };

    const proxyFn = new Proxy(OrigFunction, handler);
    globalThis.Function = proxyFn;

    let restored = false;
    return () => {
        if (restored) return;
        restored = true;
        globalThis.Function = OrigFunction;
    };
}
