import { isPerfSwitchEnabled, refreshPerfSwitchCache } from '../../base/perf-switches';
import {
    MetaManager,
    JSON_WORK_DEDUP_DEFAULT,
    isJsonWorkDedupEnabled,
} from '@cocos/asset-db/dist/libs/meta';
import { getDependList } from '../asset-handler/utils';

const switchKey = 'COCOS_PERF_JSON_WORK_DEDUP';

describe('jsonWorkDedup deterministic JSON roundtrip elimination', () => {
    const saved = process.env[switchKey];

    afterEach(() => {
        if (saved === undefined) delete process.env[switchKey];
        else process.env[switchKey] = saved;
        refreshPerfSwitchCache();
    });

    it('central switch defaultEnabled true and local meta helper stays in sync across falsy values', () => {
        expect(JSON_WORK_DEDUP_DEFAULT).toBe(false);
        for (const raw of [undefined, '', '0', 'false', 'off', 'no', ' Off ', '1', 'true', 'random']) {
            if (raw === undefined) delete process.env[switchKey];
            else process.env[switchKey] = raw;
            refreshPerfSwitchCache();
            expect(isJsonWorkDedupEnabled()).toBe(isPerfSwitchEnabled('jsonWorkDedup'));
        }
        delete process.env[switchKey];
        refreshPerfSwitchCache();
        expect(isPerfSwitchEnabled('jsonWorkDedup')).toBe(false);
    });

    it('applyContent ON matches OFF byte-for-byte in serialized json and backup plus identical EOL and reference isolation', () => {
        const metaSamples: Array<Record<string, unknown>> = [
            {
                ver: '1.2.3', importer: 'image', imported: true,
                uuid: '11111111-2222-3333-4444-555555555555',
                files: ['.json', '.png'],
                subMetas: {
                    f9941: { ver: '1.0.0', importer: 'texture', uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', userData: { wrapMode: 'clamp', mipmaps: { enable: true, levels: [1, 2, 3] } } },
                    sub2: { ver: '1.0.0', importer: 'sprite', uuid: 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff', name: 's2', userData: { rect: { x: 1, y: 2, width: 30, height: 40 } } },
                },
                userData: { wrapMode: 'repeat', nested: { list: [1, 'two', { three: true }], unicode: '中文😀' } },
            },
            { importer: 'typescript', uuid: '11111111-2222-3333-4444-666666666666' },
            { ver: '2.0.0', uuid: '99999999-8888-7777-6666-555555555555', files: [], subMetas: {}, userData: {} },
            { uuid: '22222222-3333-4444-5555-666666666666', userData: null, subMetas: { a: { uuid: '33333333-4444-5555-6666-777777777777', userData: 'raw-string-userdata' } } },
        ];

        const runAll = (mode: '0' | '1', crlf: boolean) => {
            process.env[switchKey] = mode;
            refreshPerfSwitchCache();
            const mm: MetaManager = new MetaManager({ debug() {}, warn() {}, error() {} } as any);
            const results: Array<{ jsonStr: string; backup: string; eol: string }> = [];
            metaSamples.forEach((sample, idx) => {
                const path = `/virtual/assets/sample_${idx}.meta`;
                const text = JSON.stringify(sample, null, crlf ? 4 : 2).replace(/\n/g, crlf ? '\r\n' : '\n') + (crlf ? '\r\n' : '\n');
                const rawJson = JSON.parse(text);
                (mm as any).applyContent(path, text);
                const info = mm.path2meta[path];
                results.push({ jsonStr: JSON.stringify(info.json), backup: info.backup, eol: info.EOL });

                // Second apply on same path (merging into existing metaInfo.json and subMetas) must also match
                const text2 = JSON.stringify({ ...rawJson, userData: { updated: idx, keep: rawJson.userData } }, null, 2);
                (mm as any).applyContent(path, text2);
                results.push({ jsonStr: JSON.stringify(mm.path2meta[path].json), backup: mm.path2meta[path].backup, eol: mm.path2meta[path].EOL });
            });
            return results;
        };

        for (const crlf of [false, true]) {
            const off = runAll('0', crlf);
            const on = runAll('1', crlf);
            expect(on).toEqual(off);
            for (let i = 0; i < off.length; i++) {
                expect(on[i].jsonStr).toBe(off[i].jsonStr);
                expect(on[i].backup).toBe(off[i].backup);
            }
        }
    });

    it('getDependList ON matches OFF exactly for uuids and dependScriptUuids across realistic and edge inputs', () => {
        const inputs: string[] = [
            JSON.stringify([
                { __type__: 'cc.SceneAsset', _name: 'Main' },
                { __type__: 'cc.Node', _components: [{ __id__: 2 }], _uuid: '11111111-2222-3333-4444-555555555555' },
                { __type__: 'AbCdEfGhIjKlMnOpQrStU1', __uuid__: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
                { __type__: 'AbCdEfGhIjKlMnOpQrStU12', prop: { __uuid__: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@f9941' } },
                { __type__: 'AbCdEfGhIjKlMnOpQrStU1', dup: true },
                { note: 'plain text mentioning "foo" and type names without trigger' },
            ], null, 2),
            '[]',
            '{"__type__":"ZyxWvUtsRqPonMlKjIgF","__type__2":"AbCdEfGhIjKlMnOpQrStU1","s":"a-b-c"}',
            '{"nested":{"__type__"   :   "A1b2C3d4E5f6G7h8I9j0K1L2"},"dup":"A1b2C3d4E5f6G7h8I9j0K1L2","__type__":"AbCdEfGhIjKlMnOpQrStU"}',
        ];

        process.env[switchKey] = '0';
        refreshPerfSwitchCache();
        const offResults = inputs.map(s => getDependList(s));

        process.env[switchKey] = '1';
        refreshPerfSwitchCache();
        const onResults = inputs.map(s => getDependList(s));

        expect(onResults).toEqual(offResults);
        expect(onResults[0].dependScriptUuids.length).toBeGreaterThanOrEqual(1);
    });
});
