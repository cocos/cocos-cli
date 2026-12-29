import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';


interface CachedModuleLike {
    exports: Record<string, unknown>;
    loaded?: boolean;
    id?: string;
    filename?: string;
    children?: unknown[];
}

interface InternalModuleApi {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    _resolveFilename: (request: string, parent: unknown, isMain: boolean) => string;
    _cache: Record<string, CachedModuleLike | undefined>;
    _extensions: Record<string, unknown>;
    _nodeModulePaths: (from: string) => string[];
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const InternalModule: InternalModuleApi = (require('node:module') as unknown as InternalModuleApi);

export type CjsFactory = (req: (id: string) => unknown, moduleObj: { exports: Record<string, unknown> }, exportsObj: Record<string, unknown>, filename: string, dirname: string) => void;

export interface CjsBundleTable {
    role?: string;
    modules: Record<string, CjsFactory>;
    json: Record<string, unknown>;
    edges?: Record<string, Record<string, string>>;
}

export interface CjsBundleLoaderOptions {
    cliRoot: string;
    bundleFile?: string;
    bundleObject?: CjsBundleTable;
}

interface BundleModuleObj extends CachedModuleLike {
    exports: Record<string, unknown>;
    paths?: string[];
    require?: (req: string) => unknown;
    __cjsBundleKey: string;
}

export interface CjsBundleRegistry {
    cliRoot: string;
    tablesLoaded: Set<string>;
    jsRaw: Map<string, CjsFactory>;
    jsonRaw: Map<string, unknown>;
    edges: Map<string, Record<string, string>>;
    jsKeys: Set<string>;
    jsonKeys: Set<string>;
    cache: Map<string, BundleModuleObj>;
    origLoad: InternalModuleApi['_load'];
    origResolve: InternalModuleApi['_resolveFilename'];
    installed: boolean;
    loadHits: number;
    nativeFalls: number;
    uninstall(): void;
}

const GLOBAL_STATE_KEY = Symbol.for('cocos.perf.cjsBundleLoaderRegistry');

function getRegistry(): CjsBundleRegistry | undefined {
    return (globalThis as unknown as Record<symbol, CjsBundleRegistry | undefined>)[GLOBAL_STATE_KEY];
}

export function isCjsBundleLoaderInstalled(): boolean {
    return Boolean(getRegistry()?.installed);
}

export function getCjsBundleLoaderStats(): { installed: boolean; moduleCount: number; jsonCount: number; loadHits: number; nativeFalls: number } {
    const st = getRegistry();
    if (!st || !st.installed) {
        return { installed: false, moduleCount: 0, jsonCount: 0, loadHits: 0, nativeFalls: 0 };
    }
    return { installed: true, moduleCount: st.jsKeys.size, jsonCount: st.jsonKeys.size, loadHits: st.loadHits, nativeFalls: st.nativeFalls };
}

export function installCjsBundleLoader(options: CjsBundleLoaderOptions): CjsBundleRegistry {
    const cliRootReal = fs.realpathSync(path.resolve(options.cliRoot));
    let st = getRegistry();
    if (st && st.installed) {
        if (st.cliRoot !== cliRootReal) {
            throw new Error(`CJS bundle loader already installed for different cliRoot: ${st.cliRoot} vs ${cliRootReal}`);
        }
    } else {
        st = {
            cliRoot: cliRootReal,
            tablesLoaded: new Set<string>(),
            jsRaw: new Map(),
            jsonRaw: new Map(),
            edges: new Map(),
            jsKeys: new Set(),
            jsonKeys: new Set(),
            cache: new Map(),
            origLoad: InternalModule._load,
            origResolve: InternalModule._resolveFilename,
            installed: true,
            loadHits: 0,
            nativeFalls: 0,
            uninstall(): void {
                if (!st || !st.installed) return;
                InternalModule._load = st.origLoad;
                st.installed = false;
                delete (globalThis as unknown as Record<symbol, unknown>)[GLOBAL_STATE_KEY];
            },
        };
        (globalThis as unknown as Record<symbol, CjsBundleRegistry>)[GLOBAL_STATE_KEY] = st;
    }

    const reg = st;
    let table: CjsBundleTable;
    let dedupKey: string;
    if (options.bundleObject) {
        table = options.bundleObject;
        dedupKey = options.bundleFile || `object:${table.role || 'inline'}`;
    } else {
        if (!options.bundleFile) {
            throw new Error('installCjsBundleLoader requires bundleFile or bundleObject');
        }
        const absBundle = path.resolve(options.bundleFile);
        dedupKey = absBundle;
        const nativeRequire = createRequire(path.join(cliRootReal, 'package.json'));
        table = nativeRequire(absBundle) as CjsBundleTable;
    }

    if (!reg.tablesLoaded.has(dedupKey)) {
        reg.tablesLoaded.add(dedupKey);
        for (const [k, fn] of Object.entries(table.modules || {})) {
            if (!reg.jsRaw.has(k)) {
                reg.jsRaw.set(k, fn);
                reg.jsKeys.add(k);
            }
        }
        for (const [k, val] of Object.entries(table.json || {})) {
            if (!reg.jsonRaw.has(k)) {
                reg.jsonRaw.set(k, val);
                reg.jsonKeys.add(k);
            }
        }
        for (const [fromK, map] of Object.entries(table.edges || {})) {
            if (!reg.edges.has(fromK)) {
                reg.edges.set(fromK, { ...map });
            } else {
                const merged = reg.edges.get(fromK)!;
                for (const [spec, target] of Object.entries(map)) {
                    if (!Object.prototype.hasOwnProperty.call(merged, spec)) merged[spec] = target;
                }
            }
        }
    }

    if (reg.origLoad !== InternalModule._load) {
        return reg;
    }

    function toCliRel(absPath: string): string | null {
        const rel = path.relative(cliRootReal, path.resolve(absPath)).replace(/\\/g, '/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
        if (rel.startsWith('cjs-bundle/') || rel.startsWith('dist/cjs-bundle/')) return null;
        return rel;
    }

    function resolveKeyFromCliRel(rel: string): string | null {
        if (reg.jsKeys.has(rel)) return rel;
        if (reg.jsonKeys.has(rel)) return 'json:' + rel;
        if (!rel.endsWith('.js') && !rel.endsWith('.json')) {
            if (reg.jsKeys.has(rel + '.js')) return rel + '.js';
            if (reg.jsonKeys.has(rel + '.json')) return 'json:' + (rel + '.json');
            if (reg.jsKeys.has(rel + '/index.js')) return rel + '/index.js';
        }
        return null;
    }

    function cliRelOfKey(k: string): string {
        return k.startsWith('json:') ? k.slice(5) : k;
    }

    const dirNr = new Map<string, NodeRequire>();
    function nrFor(absFile: string): NodeRequire {
        const d = path.dirname(absFile);
        let f = dirNr.get(d);
        if (!f) {
            f = createRequire(absFile);
            dirNr.set(d, f);
        }
        return f;
    }

    function loadKey(k: string, parentM?: BundleModuleObj): unknown {
        const relFile = cliRelOfKey(k);
        const absFile = path.join(cliRootReal, relFile);

        const nativeCached = reg.cache.get(k);
        if (nativeCached) {
            if (parentM && Array.isArray(parentM.children)) parentM.children.push(nativeCached);
            return nativeCached.exports;
        }
        const existingModuleCache = InternalModule._cache[absFile];
        if (existingModuleCache) {
            const wrappedExisting = existingModuleCache as BundleModuleObj;
            reg.cache.set(k, wrappedExisting);
            if (parentM && Array.isArray(parentM.children)) parentM.children.push(existingModuleCache);
            return existingModuleCache.exports;
        }

        if (k.startsWith('json:')) {
            const jm: BundleModuleObj = { id: absFile, filename: absFile, exports: reg.jsonRaw.get(relFile) as Record<string, unknown>, loaded: true, children: [], paths: InternalModule._nodeModulePaths(path.dirname(absFile)), __cjsBundleKey: k };
            reg.cache.set(k, jm);
            InternalModule._cache[absFile] = jm;
            if (parentM && Array.isArray(parentM.children)) parentM.children.push(jm);
            return jm.exports;
        }

        const dir = path.dirname(absFile);
        const m: BundleModuleObj = { id: absFile, filename: absFile, exports: {}, loaded: false, children: [], paths: InternalModule._nodeModulePaths(dir), __cjsBundleKey: k };
        reg.cache.set(k, m);
        InternalModule._cache[absFile] = m;
        if (parentM && Array.isArray(parentM.children)) parentM.children.push(m);

        const nr = nrFor(absFile);
        const localEdges = reg.edges.get(k);
        const localRequire = function (this: unknown, req: string): unknown {
            if (typeof req !== 'string') return (nr as unknown as (r: string) => unknown)(req);
            if (localEdges && Object.prototype.hasOwnProperty.call(localEdges, req)) {
                const tk = localEdges[req];
                const targetKey = reg.jsKeys.has(tk) ? tk : ('json:' + tk);
                return loadKey(targetKey, m);
            }
            if (req.startsWith('.') || req.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(req)) {
                const absT = path.resolve(dir, req);
                const relT = toCliRel(absT);
                if (relT) {
                    const rk = resolveKeyFromCliRel(relT);
                    if (rk) return loadKey(rk, m);
                }
            }
            return (nr as unknown as (r: string) => unknown)(req);
        } as unknown as NodeRequire;

        const resolveFn = (req: string): string => {
            if (localEdges && Object.prototype.hasOwnProperty.call(localEdges, req) && !req.startsWith('.')) {
                return path.join(cliRootReal, localEdges[req]);
            }
            if (req.startsWith('.') || req.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(req)) {
                const absT = path.resolve(dir, req);
                const relT = toCliRel(absT);
                if (relT) {
                    const rk = resolveKeyFromCliRel(relT);
                    if (rk) return path.join(cliRootReal, cliRelOfKey(rk));
                }
            }
            return nr.resolve(req);
        };
        try {
            localRequire.resolve = Object.assign(resolveFn, { paths: (_req: string) => InternalModule._nodeModulePaths(dir) });
            localRequire.cache = InternalModule._cache as unknown as Record<string, NodeModule>;
            localRequire.extensions = InternalModule._extensions as unknown as NodeRequire['extensions'];
            Object.defineProperty(localRequire, 'main', { enumerable: true, get: () => process.mainModule || m });
        } catch (err) {
            console.warn('[cjs-bundle] failed to attach localRequire metadata: ' + (err instanceof Error ? err.message : String(err)));
        }
        m.require = localRequire;

        try {
            const fn = reg.jsRaw.get(k)!;
            fn(localRequire as unknown as (id: string) => unknown, m, m.exports, absFile, dir);
            m.loaded = true;
            return m.exports;
        } catch (err) {
            reg.cache.delete(k);
            try {
                delete InternalModule._cache[absFile];
            } catch (cleanErr) {
                console.warn('[cjs-bundle] failed to clean Module._cache after module error: ' + (cleanErr instanceof Error ? cleanErr.message : String(cleanErr)));
            }
            throw err;
        }
    }

    const bareResolveMemo = new Map<string, string | null>();

    InternalModule._load = (request: string, parent: unknown, isMain: boolean): unknown => {
        if (!isMain && typeof request === 'string') {
            const p = parent as { filename?: string; __cjsBundleKey?: string } | null;
            let k: string | null = null;
            if (p && p.__cjsBundleKey) {
                const em = reg.edges.get(p.__cjsBundleKey);
                if (em && Object.prototype.hasOwnProperty.call(em, request)) {
                    const tk = em[request];
                    k = reg.jsKeys.has(tk) ? tk : ('json:' + tk);
                }
            }
            if (!k && (request.startsWith('.') || request.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(request))) {
                const parentFile = p && p.filename;
                const baseDir = request.startsWith('.') && parentFile && !String(parentFile).startsWith('node:') ? path.dirname(parentFile) : undefined;
                const guessAbs = (request.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(request)) ? path.resolve(request) : (baseDir ? path.resolve(baseDir, request) : null);
                if (guessAbs) {
                    const rel = toCliRel(guessAbs);
                    if (rel) k = resolveKeyFromCliRel(rel);
                }
            }
            if (!k && parent) {
                const parentDir = p && p.filename ? path.dirname(p.filename) : '';
                const memoKey = parentDir + '\u0000' + request;
                if (bareResolveMemo.has(memoKey)) {
                    const mk = bareResolveMemo.get(memoKey)!;
                    if (mk) k = mk;
                } else {
                    const resolved = reg.origResolve(request, parent, false);
                    if (typeof resolved === 'string' && (resolved.endsWith('.js') || resolved.endsWith('.json'))) {
                        const rel = toCliRel(resolved);
                        if (rel) k = resolveKeyFromCliRel(rel);
                    }
                    bareResolveMemo.set(memoKey, k);
                }
            }
            if (k) {
                reg.loadHits++;
                return loadKey(k, p as unknown as BundleModuleObj);
            }
        }
        reg.nativeFalls++;
        return reg.origLoad(request, parent, isMain);
    };

    return reg;
}
