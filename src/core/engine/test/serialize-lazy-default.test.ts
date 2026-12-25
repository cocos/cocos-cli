import serialize, { Parser } from '../editor-extends/utils/serialize/parser';
import CompiledBuilder from '../editor-extends/utils/serialize/compiled/builder';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

let factoryCalls = 0;

jest.mock('../../base/utils', () => ({
    __esModule: true,
    default: {
        UUID: { compressUUID: (u: string) => 'c' + String(u).slice(0, 8) },
    },
}));

jest.mock('cc', () => {
    class MockCCObject {}
    (MockCCObject as any).Flags = { PersistentMask: 1, DontSave: 2, DontDestroy: 4, EditorOnly: 8 };
    class MockAsset extends MockCCObject {}
    class MockNode extends MockCCObject {}
    (MockNode as any).isNode = (o: any) => o instanceof MockNode;
    (MockNode as any).reserveContentsForAllSyncablePrefabTag = 'reserveContentsForAllSyncablePrefab';
    class MockComponent extends MockCCObject {}
    class MockValueType {
        equals(other: any) { return other instanceof MockValueType && (this as any).x === (other as any).x && (this as any).y === (other as any).y; }
    }
    class MockScene extends MockNode {}
    class MockPrefab extends MockAsset {}
    class MissingScript extends MockCCObject {}
    return {
        CCObject: MockCCObject,
        Asset: MockAsset,
        Node: MockNode,
        Component: MockComponent,
        ValueType: MockValueType,
        Scene: MockScene,
        Prefab: MockPrefab,
        deserialize: { _macros: { ARRAY_ITEM_VALUES: 0, CLASS_KEYS: 1, CLASS_PROP_TYPE_OFFSET: 2, CLASS_TYPE: 3, CUSTOM_OBJ_DATA_CLASS: 4, CUSTOM_OBJ_DATA_CONTENT: 5, DICT_JSON_LAYOUT: 6, EMPTY_PLACEHOLDER: 7, MASK_CLASS: 8, OBJ_DATA_MASK: 9, PACKED_SECTIONS: 10 } },
        CCClass: {
            getDefault: (def: any) => (typeof def === 'function' ? def() : def),
            Attr: {
                DELIMETER: '|',
                getClassAttrs: (c: any) => c.__attrs__ || {},
            },
            isCCClassOrFastDefined: () => true,
        },
        js: {
            getClassId: (obj: any) => {
                const ctor = typeof obj === 'function' ? obj : obj && obj.constructor;
                return (ctor && ctor.__cid__) || '';
            },
            getSuper: () => null,
            isEmptyObject: (o: any) => !!o && Object.keys(o).length === 0,
        },
        getSerializationMetadata: () => undefined,
        editorExtrasTag: '__editorExtras__',
        serializeTag: '__serialize__',
        error: jest.fn(),
        warn: jest.fn(),
        cclegacy: { _MissingScript: MissingScript },
    };
}, { virtual: true });

jest.mock('cc/editor/serialization', () => ({
    BufferBuilder: class {
        alignAs() {}
        append() { return 0; }
        getData() { return new Uint8Array(0); }
    },
    CCON: class {},
    serializeBuiltinValueType: (v: any) => {
        if (v && v.__isMockVT) {
            (globalThis as any).__vtSerializedCount = ((globalThis as any).__vtSerializedCount || 0) + 1;
            return ['VT', v.x, v.y];
        }
        return null;
    },
}), { virtual: true });

jest.mock('cc/editor/populate-internal-constants', () => ({
    SERVER_MODE: false,
}), { virtual: true });

const ccMock = jest.requireMock('cc') as { ValueType: any; Asset: any };

class VVal extends ccMock.ValueType {
    static __cid__ = 'cc.MockVT';
    __isMockVT = true;
    x: number;
    y: number;
    constructor(x = 0, y = 0) { super(); this.x = x; this.y = y; }
}

class AssetStub extends ccMock.Asset {
    static __cid__ = 'LazyAssetStub';
    _uuid = '11112222-3333-4444-5555-666677778888';
    name = 'tex';
}

class SampleComp extends AssetStub {
    static __cid__ = 'LazySampleComp';
    static __values__ = ['num', 'str', 'vec', 'vecSameDefault', 'renamed', 'editorOnlyProp', 'arr', 'dict', 'assetRef', 'nested', 'fnProp', 'zeroDefault'];
    static __attrs__ = {
        'num|default': () => { factoryCalls++; return 42; },
        'str|default': () => { factoryCalls++; return 'default-str'; },
        'vec|default': () => { factoryCalls++; return new VVal(0, 0); },
        'vecSameDefault|default': () => new VVal(5, 6),
        'renamed|formerlySerializedAs': 'legacyName',
        'editorOnlyProp|editorOnly': true,
        'arr|default': () => { factoryCalls++; return []; },
        'dict|default': () => ({ d: 1 }),
        'assetRef|default': () => null,
        'zeroDefault|default': 0,
    };

    num = 7;
    str = 'hello';
    vec = new VVal(3, 4);
    vecSameDefault = new VVal(5, 6);
    renamed = 99;
    editorOnlyProp = 'secret';
    arr = [1, 2, 'x'];
    dict: Record<string, unknown> = { a: 1, b: 'two' };
    assetRef: AssetStub | null = new AssetStub();
    nested: SampleComp | null = null;
    fnProp = () => 123;
    zeroDefault = 0;
    constructor(depth = 0) {
        super();
        this.num = depth + 7;
        this.nested = depth < 2 ? new SampleComp(depth + 1) : null;
    }
}

function runDynamic(lazy: '0' | '1', rawNoAlloc: '0' | '1', overrides: Record<string, unknown> = {}): { text: string; factories: number } {
    process.env.COCOS_PERF_SERIALIZE_LAZY_DEFAULT = lazy;
    process.env.COCOS_PERF_SERIALIZE_RAW_NO_ALLOC = rawNoAlloc;
    refreshPerfSwitchCache();
    factoryCalls = 0;
    const res = serialize(new SampleComp(0), { stringify: true, builder: 'dynamic', ...overrides } as any);
    const text = typeof res === 'string' ? res : JSON.stringify(res);
    return { text, factories: factoryCalls };
}

function runCompiled(lazy: '0' | '1', rawNoAlloc: '0' | '1', overrides: Record<string, unknown> = {}) {
    process.env.COCOS_PERF_SERIALIZE_LAZY_DEFAULT = lazy;
    process.env.COCOS_PERF_SERIALIZE_RAW_NO_ALLOC = rawNoAlloc;
    refreshPerfSwitchCache();
    const options = { stringify: false, builder: 'compiled', ...overrides } as any;
    const builder = new CompiledBuilder(options);
    const parser = new Parser(builder, options);
    parser.parse(new SampleComp(0));
    return builder;
}

describe('serializeLazyDefault switch and byte-equivalence', () => {
    const envKey = 'COCOS_PERF_SERIALIZE_LAZY_DEFAULT';
    const rawKey = 'COCOS_PERF_SERIALIZE_RAW_NO_ALLOC';
    let savedLazy: string | undefined;
    let savedRaw: string | undefined;

    beforeEach(() => {
        savedLazy = process.env[envKey];
        savedRaw = process.env[rawKey];
    });

    afterEach(() => {
        if (savedLazy === undefined) delete process.env[envKey]; else process.env[envKey] = savedLazy;
        if (savedRaw === undefined) delete process.env[rawKey]; else process.env[rawKey] = savedRaw;
        refreshPerfSwitchCache();
    });

    it('defaults to false and honors env values with cache refresh', () => {
        delete process.env[envKey];
        refreshPerfSwitchCache();
        expect(require('../../base/perf-switches').isPerfSwitchEnabled('serializeLazyDefault')).toBe(false);
        process.env[envKey] = '1';
        refreshPerfSwitchCache();
        expect(require('../../base/perf-switches').isPerfSwitchEnabled('serializeLazyDefault')).toBe(true);
        for (const f of ['0', 'false', 'OFF', 'no']) {
            process.env[envKey] = f;
            refreshPerfSwitchCache();
            expect(require('../../base/perf-switches').isPerfSwitchEnabled('serializeLazyDefault')).toBe(false);
        }
    });

    it('DynamicBuilder produces byte-identical strings across 4 switch combinations and 5 option sets', () => {
        const optionSets = [
            {},
            { _exporting: true, dontStripDefault: false },
            { _exporting: true, dontStripDefault: true },
            { _exporting: true, dontStripDefault: false, compressUuid: true, minify: true },
            { compressUuid: true, minify: true },
        ];
        for (const opts of optionSets) {
            const off = runDynamic('0', '0', opts).text;
            for (const [l, r] of [['0', '1'], ['1', '0'], ['1', '1']] as const) {
                expect(runDynamic(l, r, opts).text).toBe(off);
            }
        }
    });

    it('skips unused default factory executions when needEquals is false and factories still run when needed', () => {
        const offNoStrip = runDynamic('0', '0', { _exporting: true, dontStripDefault: true });
        const onNoStrip = runDynamic('1', '0', { _exporting: true, dontStripDefault: true });
        expect(onNoStrip.text).toBe(offNoStrip.text);
        expect(onNoStrip.factories).toBeLessThan(offNoStrip.factories);

        expect(onNoStrip.text).toContain('legacyName');
    });

    it('CompiledBuilder internal node tree (including ValueTypeCreated dataTypeID) is identical', () => {
        for (const opts of [
            { _exporting: true, dontStripDefault: true },
            { _exporting: true, dontStripDefault: false },
            { _exporting: false },
        ]) {
            (globalThis as any).__vtSerializedCount = 0;
            const base = runCompiled('0', '0', opts);
            expect((globalThis as any).__vtSerializedCount).toBeGreaterThan(0);
            for (const [l, r] of [['0', '1'], ['1', '0'], ['1', '1']] as const) {
                const b = runCompiled(l, r, opts);
                const snap = (x: CompiledBuilder) => ({
                    rootNode: (x as unknown as { rootNode: unknown }).rootNode,
                    normalNodes: (x as unknown as { normalNodes: unknown[] }).normalNodes,
                    advancedNodes: (x as unknown as { advancedNodes: unknown[] }).advancedNodes,
                    dependAssets: (x as unknown as { dependAssets: unknown[] }).dependAssets,
                });
                expect(snap(b)).toEqual(snap(base));
            }
        }
    });
});
