jest.mock('@cocos/asset-db', () => ({ Asset: class {}, VirtualAsset: class {} }));
import { tryGetDependUuidStringsWasm, trySigMatchWasm } from '../asset-handler/assets/utils/wasm-ascii-scan';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

const sigRE = /(?:\w+p\s+)?\w+\s+(\w+)\s*$/;

describe('WASM ASCII scanners equivalence', () => {
    afterEach(() => {
        delete process.env.COCOS_PERF_WASM_ASCII_REGEX_SCAN;
        refreshPerfSwitchCache();
    });

    it('matches UUID string regex output OFF vs ON including chains, unicode and near misses', () => {
        const U = '12345678-abcd-1234-abcd-123456789abc';
        const inputs = [
            '', 'no uuid here', U, `${U} and ${U}@sub and ${U}@sub@tex`, `前缀${U}中文${U}@abc😀`,
            '12345678-abcd-1234-abcd-123456789ab', '12345678-ABCD-1234-ABCD-123456789ABC', `${U}@${U}`,
            '00000000-0000-0000-0000-000000000000@', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@1@2@_bad',
        ];
        const results: Record<string, string[][]> = { off: [], on: [] };
        process.env.COCOS_PERF_WASM_ASCII_REGEX_SCAN = '0'; refreshPerfSwitchCache();
        const { getDependUUIDList } = require('../asset-handler/utils') as typeof import('../asset-handler/utils');
        for (const s of inputs) results.off.push(getDependUUIDList(s));
        process.env.COCOS_PERF_WASM_ASCII_REGEX_SCAN = '1'; refreshPerfSwitchCache();
        for (const s of inputs) results.on.push(getDependUUIDList(s));
        expect(results.on).toEqual(results.off);

        // Also direct helper returns null when off
        process.env.COCOS_PERF_WASM_ASCII_REGEX_SCAN = '0'; refreshPerfSwitchCache();
        expect(tryGetDependUuidStringsWasm(U)).toBeNull();
    });

    it('matches sigRE on recorded-style snippets and 2000 fuzz strings with exact fallback on non-ASCII', () => {
        process.env.COCOS_PERF_WASM_ASCII_REGEX_SCAN = '1'; refreshPerfSwitchCache();
        const fixed = [
            'float fnName', 'highp float fnName', 'precision highp float fnName', 'p float fn', 'p p a b',
            'vec3 a\n  fnName  ', 'x\ny z\n', '', 'a', 'ab cd', 'highp a b', 'highp highp float f',
            'int   _x0   ', 'foo_bar baz_1  \t', 'layout(location=0) in', 'a=b; c d',
        ];
        let seed = 778899;
        const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
        const alpha = ['a','p','P','_','0','9','A','h','i','g','f','l','t',' ', '\t', '\n', '\r', '*', '&', ';'];
        const cases = [...fixed];
        for (let t = 0; t < 2000; t++) {
            let s = '';
            const n = rnd() % 30;
            for (let i = 0; i < n; i++) s += alpha[rnd() % alpha.length];
            cases.push(s);
        }
        for (const s of cases) {
            const m = trySigMatchWasm(s);
            const live = s.match(sigRE) || ['', ''];
            expect(m).not.toBeUndefined();
            if (m === false) expect(live).toEqual(['', '']);
            else expect(m).toEqual([live[0], live[1]]);
        }

        for (const s of ['float café x', '中文 float x', 'float x\u00a0y']) {
            expect(trySigMatchWasm(s)).toBeUndefined();
            // Caller fallback path result must match original
            const fast = trySigMatchWasm(s);
            const cap = fast === undefined ? (s.match(sigRE) || ['', '']) : (fast || ['', '']);
            const orig = s.match(sigRE) || ['', ''];
            expect(cap).toEqual(orig);
        }

        process.env.COCOS_PERF_WASM_ASCII_REGEX_SCAN = '0'; refreshPerfSwitchCache();
        expect(trySigMatchWasm('float fn')).toBeUndefined();
    });
});
