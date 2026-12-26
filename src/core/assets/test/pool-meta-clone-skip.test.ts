import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import { prepareNodeDataEntry, prepareNodeIpcMeta, preparePoolJobMeta, prepareWorkerInputMeta } from '../distributed/job-meta-transfer';

describe('poolMetaIpcCloneSkip (Wave 106)', () => {
    const envKey = 'COCOS_PERF_POOL_META_CLONE_SKIP';
    let savedEnv: string | undefined;

    beforeEach(() => {
        savedEnv = process.env[envKey];
        delete process.env[envKey];
        refreshPerfSwitchCache();
    });

    afterEach(() => {
        if (savedEnv === undefined) delete process.env[envKey];
        else process.env[envKey] = savedEnv;
        refreshPerfSwitchCache();
    });

    it('defaults to enabled after Wave 106 default-on commit and honors explicit env values after refreshPerfSwitchCache', () => {
        expect(isPerfSwitchEnabled('poolMetaIpcCloneSkip')).toBe(true);
        process.env[envKey] = '1';
        expect(isPerfSwitchEnabled('poolMetaIpcCloneSkip')).toBe(true);
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('poolMetaIpcCloneSkip')).toBe(true);
        for (const v of ['0', 'false', 'off', 'no']) {
            process.env[envKey] = v;
            refreshPerfSwitchCache();
            expect(isPerfSwitchEnabled('poolMetaIpcCloneSkip')).toBe(false);
        }
    });

    it('OFF performs independent deep copy while ON reuses reference and IPC structured clone isolates receiver', () => {
        const makeMeta = () => ({ uuid: 'u-1', importer: 'image', userData: { nested: [1, 2, { k: 'v' }] }, subMetas: { a: { name: 'x' } } });
        for (const fn of [
            (m: Record<string, unknown>) => preparePoolJobMeta(m, false),
            (m: Record<string, unknown>) => prepareNodeIpcMeta(m, false),
        ]) {
            const src = makeMeta();
            const copied = fn(src);
            expect(copied).not.toBe(src);
            expect(copied.userData).not.toBe(src.userData);
            expect(copied).toEqual(src);
        }
        const srcMeta = makeMeta();
        expect(preparePoolJobMeta(srcMeta, true)).toBe(srcMeta);
        expect(prepareNodeIpcMeta(srcMeta, true)).toBe(srcMeta);

        // Simulate serialization:'advanced' synchronous V8 structured clone at process.send/child.send time:
        const outgoing = prepareNodeIpcMeta(srcMeta, true);
        const receiverGot = structuredClone(outgoing);
        (srcMeta.userData.nested as unknown[])[2] = { mutated: true };
        expect(receiverGot.userData).toEqual({ nested: [1, 2, { k: 'v' }] });
        expect(JSON.stringify(receiverGot)).toBe(JSON.stringify(makeMeta()));

        const wMeta = makeMeta();
        expect(prepareWorkerInputMeta(wMeta, true, false)).toBe(wMeta);
        expect(prepareWorkerInputMeta(wMeta, false, true)).toBe(wMeta);
        expect(prepareWorkerInputMeta(wMeta, false, false)).not.toBe(wMeta);
    });

    it('dataEntry helper handles undefined/falsy like original ternary and matches deep clone bytes on OFF', () => {
        expect(prepareNodeDataEntry(undefined, false)).toBeUndefined();
        expect(prepareNodeDataEntry(undefined, true)).toBeUndefined();
        const entry = { value: { list: [1, 2, 3], tag: 'abc' } };
        const off = prepareNodeDataEntry(entry, false)!;
        expect(off).not.toBe(entry);
        expect(JSON.stringify(off)).toBe(JSON.stringify(entry));
        expect(prepareNodeDataEntry(entry, true)).toBe(entry);
        const receiverGot = structuredClone(prepareNodeDataEntry(entry, true));
        entry.value.list.push(99);
        expect((receiverGot!.value as { list: number[] }).list).toEqual([1, 2, 3]);
    });
});
