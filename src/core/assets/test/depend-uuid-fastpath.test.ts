export {};

jest.mock('@cocos/asset-db', () => ({
    setDistributedImportExecHandler: jest.fn(),
    Asset: class {},
    VirtualAsset: class {},
}));


describe('getDependUUIDList / getDependList Uint8Array fast path', () => {
    const originalEnv = process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH;
    const originalCc = (globalThis as any).cc;
    const originalEditorExtends = (globalThis as any).EditorExtends;
    const mockDeserialize = jest.fn();

    beforeEach(() => {
        jest.resetModules();
        mockDeserialize.mockReset();
        const mockDetails = {
            uuidList: [],
            reset: jest.fn(),
            init: jest.fn(),
            assignAssetsBy: jest.fn(),
        };
        (globalThis as any).cc = {
            deserialize: Object.assign(mockDeserialize.mockImplementation(() => ({ instance: true })), {
                Details: function () { return mockDetails; },
            }),
            Class: { attr: jest.fn() },
            Asset: function Asset() {},
            js: { isChildClassOf: jest.fn(() => false) },
        };
        (globalThis as any).EditorExtends = { serialize: { asAsset: jest.fn() } };
    });

    afterEach(() => {
        if (originalEnv === undefined) delete process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH;
        else process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH = originalEnv;
        (globalThis as any).cc = originalCc;
        (globalThis as any).EditorExtends = originalEditorExtends;
    });

    function cconLikeBytes(): Uint8Array {
        return new Uint8Array([0x43, 0x43, 0x4f, 0x4e, 2, 0, 0, 0, 24, 0, 0, 0, 129, 1, 0, 0]);
    }

    it('matches engine-off behavior and skips cc.deserialize when switch is on', () => {
        process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH = '0';
        const offUtils = require('../asset-handler/utils') as typeof import('../asset-handler/utils');
        const input = cconLikeBytes();
        const offUuids = offUtils.getDependUUIDList(input);
        const offDeps = offUtils.getDependList(input);
        const offCalls = mockDeserialize.mock.calls.length;
        expect(offCalls).toBe(2);

        jest.resetModules();
        process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH = '1';
        const onUtils = require('../asset-handler/utils') as typeof import('../asset-handler/utils');
        mockDeserialize.mockClear();
        const onUuids = onUtils.getDependUUIDList(input);
        const onDeps = onUtils.getDependList(input);

        expect(onUuids).toEqual(offUuids);
        expect(onDeps).toEqual(offDeps);
        expect(onUuids).toEqual([]);
        expect(onDeps).toEqual({ uuids: [], dependScriptUuids: [] });
        expect(mockDeserialize).not.toHaveBeenCalled();
    });

    it('still handles string content via regex regardless of switch', () => {
        process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH = '1';
        const { getDependUUIDList } = require('../asset-handler/utils') as typeof import('../asset-handler/utils');
        const text = '{ "a": { "__uuid__": "12345678-1234-1234-1234-123456789abc" } }';
        expect(getDependUUIDList(text)).toEqual(['12345678-1234-1234-1234-123456789abc']);
    });

    it('keeps getDeserializeResult and deserialize instance behavior untouched for Uint8Array', () => {
        process.env.COCOS_PERF_U8_DEPEND_LIST_FASTPATH = '1';
        const { getDeserializeResult, deserialize } = require('../asset-handler/utils') as typeof import('../asset-handler/utils');
        const input = cconLikeBytes();
        expect(getDeserializeResult(input).instance).toEqual({ instance: true });
        expect(deserialize(input)).toEqual({ instance: true });
        expect(mockDeserialize).toHaveBeenCalledTimes(2);
    });
});
