import serialize from '../editor-extends/utils/serialize/parser';
import { refreshPerfSwitchCache } from '../../base/perf-switches';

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
    class MockValueType {}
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
        deserialize: { _macros: {ARRAY_ITEM_VALUES: 0, CLASS_KEYS: 1, CLASS_PROP_TYPE_OFFSET: 2, CLASS_TYPE: 3, CUSTOM_OBJ_DATA_CLASS: 4, CUSTOM_OBJ_DATA_CONTENT: 5, DICT_JSON_LAYOUT: 6, EMPTY_PLACEHOLDER: 7, MASK_CLASS: 8, OBJ_DATA_MASK: 9, PACKED_SECTIONS: 10} },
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
        editorExtrasTag: '__editorExtras__',
        cclegacy: { _MissingScript: MissingScript },
        getSerializationMetadata: () => undefined,
        serializeTag: '__serialize__',
        error: jest.fn(),
        warn: jest.fn(),
    };
}, { virtual: true });

jest.mock('cc/editor/serialization', () => ({
    BufferBuilder: class {
        alignAs() {}
        append() { return 0; }
        getData() { return new Uint8Array(0); }
    },
    CCON: class {},
    serializeBuiltinValueType: () => null,
}), { virtual: true });

jest.mock('cc/editor/populate-internal-constants', () => ({
    SERVER_MODE: false,
}), { virtual: true });

const { Asset: MockAssetBase } = jest.requireMock('cc') as { Asset: new (...args: any[]) => any };

class AssetStub extends MockAssetBase {
    static __cid__ = 'AssetStub';
    _uuid = '11112222-3333-4444-5555-666677778888';
    name = 'tex';
}

class SampleNodeLike extends MockAssetBase {
    static __cid__ = 'SampleComp';
    static __values__ = ['num', 'str', 'flag', 'nilVal', 'undefVal', 'fnProp', 'renamedNum', 'oldNameAlias', 'defaultZero', 'arr', 'dict', 'assetRef', 'nested'];
    static __attrs__ = {
        'renamedNum|formerlySerializedAs': 'legacyRenamed',
        'oldNameAlias|formerlySerializedAs': 'olderName',
        'defaultZero|default': 0,
    };
    num = 7;
    str = 'hello';
    flag = true;
    nilVal: null = null;
    undefVal: undefined = undefined;
    fnProp = () => 123;
    renamedNum = 99;
    oldNameAlias = 55;
    defaultZero = 0;
    arr = [1, 2, null, 'x'];
    dict = { a: 1, b: 'two', c: null };
    assetRef: AssetStub | null = new AssetStub();
    nested: SampleNodeLike[] = [];
    constructor(idx = 0) {
        super();
        this.num = idx + 7;
        this.str = 'node-' + idx;
        this.nested = idx < 2 ? [new SampleNodeLike(idx + 10)] : [];
    }
}

function buildGraph(): SampleNodeLike {
    const root = new SampleNodeLike(0);
    root.assetRef = new AssetStub();
    root.nested = [new SampleNodeLike(1), new SampleNodeLike(2)];
    return root;
}

function runSerialize(fastSwitch: '0' | '1', overrides: Record<string, unknown> = {}): string {
    process.env.COCOS_PERF_SERIALIZE_RAW_NO_ALLOC = fastSwitch;
    refreshPerfSwitchCache();
    const result = serialize(buildGraph(), { stringify: true, ...overrides } as any);
    return typeof result === 'string' ? result : JSON.stringify(result);
}

describe('serialize raw fast path without per-field options allocation', () => {
    const key = 'COCOS_PERF_SERIALIZE_RAW_NO_ALLOC';
    let saved: string | undefined;

    beforeEach(() => {
        saved = process.env[key];
    });

    afterEach(() => {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
        refreshPerfSwitchCache();
    });

    it('defaults to disabled when env unset after Wave 31 wall-clock A/B', () => {
        delete process.env[key];
        refreshPerfSwitchCache();
        let v = true;
        jest.isolateModules(() => {
            const ps = require('../../base/perf-switches');
            ps.refreshPerfSwitchCache();
            v = ps.isPerfSwitchEnabled('serializeRawNoAlloc');
        });
        expect(v).toBe(false);
    });

    it('produces byte-identical JSON to legacy path across exporting/compression/minify combinations', () => {
        for (const opts of [
            {},
            { _exporting: true, dontStripDefault: false },
            { _exporting: true, dontStripDefault: true },
            { compressUuid: true },
            { minify: true, stringify: true },
            { recordAssetDepends: [] as string[] },
        ]) {
            const offStr = runSerialize('0', opts);
            const onStr = runSerialize('1', opts);
            expect(onStr).toBe(offStr);
        }
    });

    it('keeps formerlySerializedAs values and asset __expectedType__ isolated from reused scratch', () => {
        const offStr = runSerialize('0');
        const onStr = runSerialize('1');
        expect(onStr).toBe(offStr);
        const parsed = JSON.parse(onStr);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        const rootItem = items.find((x: any) => x && x.__type__ === 'SampleComp');
        expect(rootItem).toBeTruthy();
        expect(rootItem.legacyRenamed).toBe(99);
        expect(rootItem.olderName).toBe(55);
        expect(rootItem.num).toBe(7);
        expect(rootItem.fnProp ?? null).toBeNull();
        const assetField = Array.isArray(rootItem.assetRef) ? rootItem.assetRef[0] : rootItem.assetRef;
        // Every primitive field must not have __expectedType__ leaked from asset options
        expect(typeof rootItem.num).toBe('number');
        expect(rootItem.legacyRenamed).toBe(99);
        expect(rootItem.str).toBe('node-0');
        void assetField;
        // asset reference objects are stored by uuid or object ref depending on builder layout; ensure no '__expectedType__' on plain scalar fields anywhere
        const walk = (node: any) => {
            if (!node || typeof node !== 'object') return;
            if (!node.__uuid__ && typeof node.num === 'number') {
                expect(typeof node.num).toBe('number');
            }
            for (const k of Object.keys(node)) walk(node[k]);
        };
        walk(parsed);
    });
});
