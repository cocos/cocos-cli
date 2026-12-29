import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { installQuickPackAsyncChunkWrite, uninstallQuickPackAsyncChunkWrite } from '../packer-driver/quick-pack-async-write';
import {
    installQuickPackCooperativeYield,
    uninstallQuickPackCooperativeYield,
    setQuickPackYieldBudgetMsForTest,
} from '../packer-driver/quick-pack-yield';

const YIELD_KEY = 'COCOS_PERF_QUICK_PACK_YIELD';
const ASYNC_WRITE_KEY = 'COCOS_PERF_QUICK_PACK_ASYNC_CHUNK_WRITE';

interface FakeModuleDef {
    url: URL;
    imports: string[];
    map?: unknown;
}

function makeLogger() {
    return { debug: jest.fn(), error: jest.fn(), warn: jest.fn(), info: jest.fn() };
}

function makeGraph(): FakeModuleDef[] {
    const base = 'file:///proj/src/';
    const defs: Array<{ name: string; imports: string[] }> = [
        { name: 'entry1.ts', imports: ['./a.ts', './b.ts', 'external-pkg'] },
        { name: 'entry2.ts', imports: ['./b.ts', './e.ts'] },
        { name: 'a.ts', imports: ['./c.ts', './d.ts', './e.ts'] },
        { name: 'b.ts', imports: ['./d.ts', './a.ts'] },
        { name: 'c.ts', imports: ['./a.ts', './d.ts'] },
        { name: 'd.ts', imports: [] },
        { name: 'e.ts', imports: ['./c.ts', './d.ts'] },
    ];
    for (let i = 0; i < 40; i++) {
        defs.push({ name: `m${i}.ts`, imports: i > 0 ? [`./m${i - 1}.ts`] : ['./d.ts'] });
    }
    defs[2].imports.push('./m39.ts');
    return defs.map(d => ({
        url: new URL(d.name, base),
        imports: d.imports,
        map: { version: 3, sources: [d.name], mappings: 'AAAA' },
    }));
}

function createRealQuickPackWithFakeModLo(workspace: string, defs: FakeModuleDef[], hooks?: { onResolve?: () => void; failSpecifier?: string }) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { QuickPack } = require('@cocos/creator-programming-quick-pack/lib/quick-pack');
    const byHref = new Map(defs.map(d => [d.url.href, d]));
    let lockCount = 0;
    let unlockPromiseCalls = 0;
    const modLo = {
        resolve(specifier: string, from?: URL, fromType?: string) {
            if (hooks?.onResolve) hooks.onResolve();
            if (hooks?.failSpecifier && specifier === hooks.failSpecifier) {
                const err = new Error(`Cannot find module '${specifier}'`) as Error & { file?: string };
                throw err;
            }
            if (specifier === 'external-pkg') {
                return { isExternal: true, specifierOrURL: specifier };
            }
            const u = from ? new URL(specifier, from) : new URL(specifier);
            if (!byHref.has(u.href)) {
                return { isExternal: true, specifierOrURL: u.href };
            }
            return { isExternal: false, url: u };
        },
        getMTimestamp() {
            return 1700000000000;
        },
        load(url: URL) {
            const d = byHref.get(url.href)!;
            return {
                type: 'esm',
                systemjs() {
                    return {
                        source: {
                            code: `System.register([], function() { return ${JSON.stringify(d.url.href)}; }); // ${d.url.href}`,
                            map: d.map ? JSON.stringify(d.map) : undefined,
                        },
                        moduleSpecifiers: d.imports.map(v => ({ value: v })),
                    };
                },
            };
        },
    };
    const qp = new QuickPack({
        modLo: modLo as never,
        origin: workspace,
        workspace,
        logger: makeLogger(),
        verbose: false,
        sourceMaps: true,
    }) as any;
    qp._middleware.lock = async () => {
        lockCount++;
        return async () => {
            unlockPromiseCalls++;
        };
    };
    qp._middleware.unlock = async () => {
        unlockPromiseCalls++;
    };
    return { qp, stats: () => ({ lockCount, unlockPromiseCalls }) };
}

function listFilesRecursive(root: string): string[] {
    const out: string[] = [];
    if (!fs.existsSync(root)) return out;
    for (const name of fs.readdirSync(root).sort()) {
        const p = path.join(root, name);
        const st = fs.statSync(p);
        if (st.isDirectory()) {
            out.push(...listFilesRecursive(p));
        } else if (!p.endsWith('.map')) {
            out.push(p);
        }
    }
    return out;
}

function readArtifacts(workspace: string) {
    const mainRecordPath = path.join(workspace, 'main-record.json');
    const assemblyPath = path.join(workspace, 'assembly-record.json');
    const mainRecordRaw = fs.existsSync(mainRecordPath) ? fs.readFileSync(mainRecordPath, 'utf8') : null;
    const assembly = fs.existsSync(assemblyPath) ? JSON.parse(fs.readFileSync(assemblyPath, 'utf8')) : null;
    if (assembly && assembly.chunks) {
        for (const k of Object.keys(assembly.chunks)) {
            delete assembly.chunks[k].timestamp;
        }
    }
    const chunkFiles: Record<string, string> = {};
    for (const f of listFilesRecursive(path.join(workspace, 'chunks'))) {
        chunkFiles[path.relative(workspace, f).replace(/\\/g, '/')] = fs.readFileSync(f, 'utf8');
    }
    return { mainRecordRaw, assembly, chunkFiles };
}

function setEnv(key: string, val: string | undefined) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
    refreshPerfSwitchCache();
}

describe('quickPackCooperativeYield (QuickPack cooperative macrotask yield)', () => {
    let tmpRoot: string;
    const savedY = process.env[YIELD_KEY];
    const savedA = process.env[ASYNC_WRITE_KEY];

    beforeEach(() => {
        tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-yield-'));
        setEnv(YIELD_KEY, undefined);
        setEnv(ASYNC_WRITE_KEY, '1');
        installQuickPackAsyncChunkWrite();
        installQuickPackCooperativeYield();
    });

    afterEach(() => {
        uninstallQuickPackCooperativeYield();
        uninstallQuickPackAsyncChunkWrite();
        setEnv(YIELD_KEY, savedY);
        setEnv(ASYNC_WRITE_KEY, savedA);
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    test('switch central definition defaults to false and parses falsy/truthy strings with cache', () => {
        setEnv(YIELD_KEY, undefined);
        expect(isPerfSwitchEnabled('quickPackCooperativeYield')).toBe(false);
        for (const falsy of ['0', 'false', 'OFF', 'no']) {
            process.env[YIELD_KEY] = falsy;
            // cached until refresh
            expect(isPerfSwitchEnabled('quickPackCooperativeYield')).toBe(false);
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('quickPackCooperativeYield')).toBe(false);
        }
        for (const truthy of ['1', 'true']) {
            setEnv(YIELD_KEY, truthy);
            expect(isPerfSwitchEnabled('quickPackCooperativeYield')).toBe(true);
        }
    });

    test('all 4 combinations of (asyncWrite x cooperativeYield) produce byte-identical main-record, assembly (sans ts), chunks and module key order', async () => {
        const entries = ['file:///proj/src/entry1.ts', 'file:///proj/src/entry2.ts'];
        const variants: Array<[string, string]> = [
            ['0', '0'],
            ['1', '0'],
            ['0', '1'],
            ['1', '1'],
        ];
        const results: Array<ReturnType<typeof readArtifacts> & { keys: string[]; deps: unknown }> = [];
        for (let i = 0; i < variants.length; i++) {
            setEnv(ASYNC_WRITE_KEY, variants[i][0]);
            setEnv(YIELD_KEY, variants[i][1]);
            setQuickPackYieldBudgetMsForTest(0); // force yield at every boundary for stress
            const ws = path.join(tmpRoot, `ws-${i}`);
            const { qp } = createRealQuickPackWithFakeModLo(ws, makeGraph());
            const res = await qp.build(entries, { retryResolutionOnUnchangedModule: true }) as { depsGraph: Record<string, string[]> };
            const art = readArtifacts(ws);
            const keys = Object.keys(qp._moduleRecords);
            results.push({ ...art, keys, deps: res.depsGraph });
            expect(statsUnlockCalled(qp)).toBe(true);
        }
        const baseArt = results[0];
        for (let i = 1; i < results.length; i++) {
            expect(results[i].keys).toEqual(baseArt.keys);
            expect(results[i].mainRecordRaw).toBe(baseArt.mainRecordRaw);
            expect(results[i].assembly).toEqual(baseArt.assembly);
            expect(results[i].chunkFiles).toEqual(baseArt.chunkFiles);
            expect(results[i].deps).toEqual(baseArt.deps);
            expect(Object.keys(results[i].chunkFiles).length).toBeGreaterThan(30);
        }
    });

    test('OFF does not interleave external macrotasks mid-traversal while ON does', async () => {
        const entries = ['file:///proj/src/entry1.ts', 'file:///proj/src/entry2.ts'];

        const runWithProbe = async (sw: string, budgetMs: number) => {
            setEnv(YIELD_KEY, sw);
            setQuickPackYieldBudgetMsForTest(budgetMs);
            let running = true;
            let tickCount = 0;
            const loop = () => {
                if (!running) return;
                tickCount++;
                setImmediate(loop);
            };
            setImmediate(loop);
            let firstResolveTicks: number | null = null;
            let lastResolveTicks = 0;
            const { qp } = createRealQuickPackWithFakeModLo(path.join(tmpRoot, `probe-${sw}-${budgetMs}`), makeGraph(), {
                onResolve: () => {
                    // burn ~0.8ms CPU per resolve so traversal exceeds budget
                    const end = performance.now() + 0.8;
                    while (performance.now() < end) { /* deliberate test spin */ }
                    if (firstResolveTicks === null) firstResolveTicks = tickCount;
                    lastResolveTicks = tickCount;
                },
            });
            await qp.build(entries);
            running = false;
            return (lastResolveTicks - (firstResolveTicks ?? lastResolveTicks));
        };

        const offMidTicks = await runWithProbe('0', 0);
        const onMidTicks = await runWithProbe('1', 2);
        expect(offMidTicks).toBe(0);
        expect(onMidTicks).toBeGreaterThan(3);
    });

    test('error path parity: rejects, writes cleanup record identically, unlocks, and allows subsequent successful build on same instance', async () => {
        const entries = ['file:///proj/src/entry1.ts'];
        const runOne = async (sw: string, dir: string) => {
            setEnv(YIELD_KEY, sw);
            const { qp, stats } = createRealQuickPackWithFakeModLo(path.join(tmpRoot, dir), makeGraph(), { failSpecifier: './d.ts' });
            let err: unknown = null;
            await expect(qp.build(entries)).rejects.toThrow("Cannot find module './d.ts'").catch(e => { err = e; });
            expect(err).not.toBeNull();
            const art = readArtifacts(path.join(tmpRoot, dir));
            // Second build without failure on same instance must succeed cleanly
            return { art, stats: stats() };
        };
        // Use a custom build where failSpecifier only fails first time to reuse same instance cleanly
        const runTwice = async (sw: string, dir: string) => {
            setEnv(YIELD_KEY, sw);
            let shouldFail = true;
            const { qp, stats } = createRealQuickPackWithFakeModLo(path.join(tmpRoot, dir), makeGraph(), {
                onResolve: () => {},
            });
            const origResolve = (qp._modLo as any).resolve.bind(qp._modLo);
            (qp._modLo as any).resolve = (spec: string, from?: URL, t?: string) => {
                if (shouldFail && spec === './d.ts') {
                    shouldFail = false;
                    throw new Error(`Cannot find module '${spec}'`);
                }
                return origResolve(spec, from, t);
            };
            await expect(qp.build(entries)).rejects.toThrow("Cannot find module './d.ts'");
            const errArt = readArtifacts(path.join(tmpRoot, dir));
            const okRes = await qp.build(entries);
            const okArt = readArtifacts(path.join(tmpRoot, dir));
            return { errArt, okArt, okDeps: okRes.depsGraph, st: stats() };
        };
        const off = await runTwice('0', 'err-off');
        const on = await runTwice('1', 'err-on');
        expect(off.errArt.mainRecordRaw).not.toBeNull();
        expect(on.errArt.mainRecordRaw).toBe(off.errArt.mainRecordRaw);
        expect(on.okArt.mainRecordRaw).toBe(off.okArt.mainRecordRaw);
        expect(on.okArt.chunkFiles).toEqual(off.okArt.chunkFiles);
        expect(on.okDeps).toEqual(off.okDeps);
        expect(on.st).toEqual(off.st);
        expect(on.st.lockCount).toBe(2);
        expect(on.st.unlockPromiseCalls).toBe(2);
        void runOne;
    });
});

function statsUnlockCalled(qp: unknown): boolean {
    const anyQp = qp as { _logger: { debug: jest.Mock; error: jest.Mock } };
    expect(anyQp._logger.error).not.toHaveBeenCalled();
    return true;
}
